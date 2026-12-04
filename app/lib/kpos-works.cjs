const fs = require("node:fs/promises");
const { createWriteStream } = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const BASE = "https://thais.com/kpos-th/api/mobile/v1";
const UUID_PATTERN = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function publicationCode(id, work) {
  if (work.category === "military") return undefined;
  if (work.publication_code === id) return id;
  // Earlier queue deliveries already used the outbox ID as the directory name.
  if (!work.publication_code && UUID_PATTERN.test(work.work_id || "") && work.work_id.toLowerCase() !== id)
    return id;
  return undefined;
}

async function smallReceipt(file) {
  const info = await fs.lstat(file).catch(() => null);
  if (!info?.isFile() || info.size > 4096) return "";
  return (await fs.readFile(file, "utf8")).trim();
}

class KPOSWorks {
  constructor({ directory, credentials, fetcher = fetch, onReceived, onAcknowledged, selectCanonical }) {
    this.directory = directory;
    this.credentials = credentials;
    this.fetcher = fetcher;
    this.onReceived = onReceived;
    this.onAcknowledged = onAcknowledged;
    this.selectCanonical = selectCanonical;
    this.running = false;
    this.error = "";
    this.lastCheckedAt = null;
  }

  async request(route, { token = this.credentials.get(), body, lease, asset = false, method, timeout } = {}) {
    const headers = { Accept: asset ? "*/*" : "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (lease) headers["X-Weixiang-Lease"] = lease;
    const response = await this.fetcher(BASE + route, {
      method: method || (body === undefined ? "GET" : "POST"),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeout ?? (asset ? 8 * 60 * 1000 : 15 * 1000)),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw Object.assign(new Error(error.error || "泰国 KPOS 暂时无法连接"), { status: response.status });
    }
    return asset ? response : response.json();
  }

  async connect(code) {
    if (this.running || this.credentials.account()) throw new Error("请先断开当前 KPOS 连接");
    if (!this.credentials.available()) throw new Error("请先解锁本机钥匙串");
    const employee = String(code || "").trim();
    if (!/^(?:MK-)?\d{7}$/i.test(employee)) throw new Error("请输入泰国 KPOS 的工号");
    const result = await this.request("/login", { token: "", body: { employee_id: employee } });
    if (result.user?.workspace !== "th" || !result.token) throw new Error("请连接泰国 KPOS 账号");
    this.credentials.save(result.token, result.user.employee_id, result.user.name);
    this.error = "";
    this.lastCheckedAt = null;
    return this.status();
  }

  async disconnect() {
    if (this.running) throw new Error("正接收作品，请等本次交接结束");
    if (this.credentials.get()) await this.request("/logout", { body: {} }).catch(() => {});
    this.credentials.clear();
    this.error = "";
    this.lastCheckedAt = null;
    return this.status();
  }

  async status() {
    const account = this.credentials.account();
    if (!account) return { account: null, jobs: [], error: this.error };
    const { works } = await this.catalog();
    const jobs = await Promise.all(works.slice(0, 30).map(async ({ id, title, date, category, publicationCode }) => {
      const receipt = await fs.readFile(path.join(this.jobDirectory(id), "xiaohongshu-published.json"), "utf8")
        .then(JSON.parse).catch(() => null);
      return { id, title, date, category, publicationCode, xiaohongshuPublished: Boolean(receipt?.at) };
    }));
    return { account, jobs, error: this.error, receiving: this.running, lastCheckedAt: this.lastCheckedAt };
  }

  async catalog() {
    const owner = this.credentials.account()?.owner;
    if (!owner) return { works: [], aliases: new Map() };
    const ownerDirectory = this.accountDirectory();
    const ids = await fs.readdir(ownerDirectory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const copies = new Map();
    for (const id of ids.filter((name) => UUID_PATTERN.test(name))) {
      try {
        const job = JSON.parse(await fs.readFile(path.join(ownerDirectory, id, "work.json"), "utf8"));
        if (typeof job.title !== "string" || typeof job.date !== "string") continue;
        const workId = UUID_PATTERN.test(job.work_id || "") ? job.work_id.toLowerCase() : id;
        const key = (job.category === "military" ? "military:" : "news:") + workId;
        const group = copies.get(key) || [];
        group.push({ id, work_id: workId, title: job.title, date: job.date,
          category: job.category === "military" ? "military" : "news", publicationCode: publicationCode(id, job) });
        copies.set(key, group);
      } catch { /* An incomplete local copy is not a draft. */ }
    }
    const aliases = new Map();
    const works = [...copies.values()].map((group) => {
      group.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
      const primary = this.selectCanonical?.(owner, group) ?? group[0];
      for (const { id } of group) aliases.set(id, primary.id);
      return primary;
    });
    works.sort((a, b) => b.date.localeCompare(a.date));
    return { works, aliases };
  }

  accountDirectory() {
    const account = this.credentials.account();
    if (!account) throw new Error("请先连接泰国 KPOS");
    const space = createHash("sha256").update(account.owner).digest("hex");
    return path.join(this.directory, space);
  }

  jobDirectory(id) {
    if (!UUID_PATTERN.test(id || "")) throw new Error("作品编号无效");
    return path.join(this.accountDirectory(), id);
  }

  async poll(canReceive = () => true) {
    if (!this.credentials.account() || this.running || !canReceive()) return;
    this.running = true;
    try {
      const publicationError = await this.syncXiaohongshuPublications();
      const received = new Set();
      while (canReceive()) {
        const { job } = await this.request("/weixiang/jobs/claim", { body: { categories: ["news", "military"] } });
        this.error = publicationError || "";
        this.lastCheckedAt = new Date().toISOString();
        if (!job || received.has(job.id)) return;
        await this.receive(job);
        received.add(job.id);
      }
    } catch (error) {
      this.error = error.status === 401 ? "KPOS 登录已失效，请重新连接。" : error.message;
    } finally {
      this.running = false;
    }
  }

  async receive(job) {
    const route = `/weixiang/jobs/${job.id}/video`;
    if (!UUID_PATTERN.test(job.id || "") || !UUID_PATTERN.test(job.work_id || "") || job.video_path !== route)
      throw new Error("作品下载指令无效。");
    const uploadState = (state, note = "") => this.request(`/weixiang/jobs/${job.id}/result`, {
      lease: job.lease, body: { state, note },
    });
    let primary;
    try {
      const { works } = await this.catalog();
      primary = works.find((work) => work.work_id === job.work_id.toLowerCase() &&
        work.category === (job.category === "military" ? "military" : "news"));
      if (!primary) await this.saveWork(job, route, { lease: job.lease });
      this.onReceived?.(this.credentials.account().owner, primary?.id ?? job.id, job.id, job.category);
    } catch (error) {
      await uploadState("failed", error.message).catch(() => {});
      throw error;
    }
    await uploadState("received", primary && primary.id !== job.id ? "作品已接收，沿用原任务状态。" : "");
    this.onAcknowledged?.();
  }

  async reportUploadStatus(owner, id, status) {
    if (this.credentials.account()?.owner !== owner || !UUID_PATTERN.test(id)) {
      throw new Error("KPOS 交接账号已变更。");
    }
    return this.request(`/weixiang/jobs/${id}/upload-status`, { body: status });
  }

  async reportXiaohongshuPublication(id, code) {
    const folder = await this.receivedFolder(id);
    const info = JSON.parse(await fs.readFile(path.join(folder, "work.json"), "utf8"));
    const expected = publicationCode(id, info);
    if (!expected || typeof code !== "string" || code.trim().toLowerCase() !== expected) {
      throw new Error("小红书回执编号和这条交接作品不匹配。");
    }
    const receipt = await this.request(`/weixiang/jobs/${expected}/publications`, { method: "POST" });
    await fs.writeFile(path.join(folder, "xiaohongshu-published.json"), JSON.stringify(receipt), { mode: 0o600 });
    return receipt;
  }

  async syncXiaohongshuPublications() {
    let failure;
    const { works } = await this.catalog();
    for (const { id, publicationCode } of works) {
      if (!publicationCode) continue;
      const folder = this.jobDirectory(id);
      if (await fs.stat(path.join(folder, "xiaohongshu-published.json")).catch(() => null)) continue;
      try {
        let code = await smallReceipt(path.join(folder, "xiaohongshu-result.txt"));
        if (!code) {
          const evidence = await smallReceipt(path.join(folder, "xiaohongshu-result.json")).then(JSON.parse).catch(() => null);
          if (evidence?.platform !== "xiaohongshu" || evidence.state !== "published") continue;
          code = evidence.publication_code ?? publicationCode;
        }
        await this.reportXiaohongshuPublication(id, code);
      } catch (error) {
        failure ||= error.message;
      }
    }
    return failure;
  }

  async importFile(file) {
    const input = await fs.stat(file);
    if (!input.isFile() || input.size > 16 * 1024) throw new Error("请选择有效的 KPOS 交接指令。");
    let instruction;
    try {
      instruction = JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      throw new Error("交接指令不是有效的 JSON。");
    }
    return this.importWork(instruction);
  }

  async importWork(instruction) {
    if (this.running) throw new Error("正接收另一条作品，请稍后重试。");
    const work = instruction?.work_id;
    if (typeof work !== "string" || !UUID_PATTERN.test(work)) throw new Error("交接指令缺少有效的作品编号。");
    const route = `/works/${work}/weixiang-video`;
    if (instruction.video_url !== BASE + `/works/${work}/video` && instruction.video_url !== BASE + route)
      throw new Error("交接指令必须指向泰国 KPOS 的这条作品。");
    this.accountDirectory();
    this.running = true;
    try {
      const { works } = await this.catalog();
      const primary = works.find((entry) => entry.work_id === work.toLowerCase());
      if (primary) {
        this.onReceived?.(this.credentials.account().owner, primary.id, null, primary.category);
        this.onAcknowledged?.();
        this.error = "";
        return { work_id: primary.work_id, title: primary.title, video_path: path.join(this.jobDirectory(primary.id), "video.mp4") };
      }
      const saved = await this.request(`/works/${work}`);
      if (saved.id !== work || !saved.can_share) throw new Error("当前 KPOS 账号无法导出这条作品。");
      const deadline = Date.now() + 120_000;
      let meta;
      do {
        meta = await this.request(route, { method: "HEAD", asset: true });
        if (meta.status !== 202) break;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      } while (Date.now() < deadline);
      if (meta.status === 202) throw new Error("合成视频仍在准备，可稍后重新导入。");
      const etag = meta.headers.get("ETag");
      const bytes = Number(meta.headers.get("Content-Length"));
      if (!etag || !Number.isSafeInteger(bytes) || bytes < 1) {
        throw new Error("作品版本刚更新，请重新读取交接指令。");
      }
      const revision = createHash("sha256").update(JSON.stringify([work, saved.title, etag])).digest("hex");
      const id = [revision.slice(0, 8), revision.slice(8, 12), revision.slice(12, 16),
        revision.slice(16, 20), revision.slice(20, 32)].join("-");
      const category = saved.category === "military" || saved.tag === "军事" ? "military" : "news";
      const result = await this.saveWork({ id, work_id: work, title: saved.title, video_bytes: bytes, category }, route, { etag });
      this.onReceived?.(this.credentials.account().owner, id, null, category);
      this.onAcknowledged?.();
      this.error = "";
      return result;
    } finally {
      this.running = false;
    }
  }

  async saveWork(job, route, { lease, etag } = {}) {
    if (!UUID_PATTERN.test(job.work_id || "") || typeof job.title !== "string" || !job.title.trim() ||
        !Number.isSafeInteger(job.video_bytes) || job.video_bytes < 1) {
      throw new Error("作品标题或视频大小无效。");
    }
    const folder = this.jobDirectory(job.id);
    const result = { work_id: job.work_id, title: job.title, video_path: path.join(folder, "video.mp4") };
    const complete = await fs.stat(path.join(folder, "work.json")).catch(() => null);
    if (complete) return result;

    await fs.mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
    const scratch = await fs.mkdtemp(path.join(path.dirname(folder), ".import-"));
    try {
      await this.getAsset(route, path.join(scratch, "video.mp4"),
        { lease, etag, size: job.video_bytes });
      await fs.writeFile(path.join(scratch, "title.txt"), job.title, { mode: 0o600 });
      await fs.writeFile(path.join(scratch, "work.json"), JSON.stringify({
        work_id: job.work_id, title: job.title, video: "video.mp4", date: new Date().toISOString(),
        category: job.category === "military" ? "military" : "news",
        publication_code: lease ? publicationCode(job.id, job) : undefined,
      }), { mode: 0o600 });
      await fs.rename(scratch, folder);
      return result;
    } finally {
      await fs.rm(scratch, { force: true, recursive: true });
    }
  }

  async getAsset(route, file, { lease, etag, size }) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await this.request(route, { lease, asset: true });
        const length = Number(response.headers.get("Content-Length"));
        if (!response.body || response.headers.get("Content-Type") !== "video/mp4" ||
            !Number.isSafeInteger(length) || length < 1 || size !== undefined && length !== size ||
            etag && response.headers.get("ETag") !== etag) {
          await response.body?.cancel();
          throw Object.assign(new Error("收到的素材与保存作品版本不一致。"), { status: 409 });
        }
        await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { flags: "wx", mode: 0o600 }));
        if ((await fs.stat(file)).size !== length) throw new Error("视频下载中断。");
        return;
      } catch (error) {
        await fs.rm(file, { force: true });
        if (attempt || error.status && error.status < 500) throw error;
      }
    }
  }

  async receivedFolder(id) {
    const folder = this.jobDirectory(id);
    await fs.access(path.join(folder, "work.json"));
    return folder;
  }

  async receivedWork(id) {
    const folder = this.jobDirectory(id);
    if (!(await fs.lstat(folder)).isDirectory()) throw new Error("作品目录无效。");
    const info = JSON.parse(await fs.readFile(path.join(folder, "work.json"), "utf8"));
    const { title, video, category } = info;
    if (typeof title !== "string" || !title.trim() || video !== "video.mp4")
      throw new Error("已接收的作品资料无效。");
    const videoPath = path.join(folder, video);
    const file = await fs.lstat(videoPath);
    if (!file.isFile() || file.size < 1) throw new Error("找不到完整的本机成片。");
    return { title, videoPath, publicationCode: publicationCode(id, info),
      ...(category === "military" ? { category } : {}) };
  }
}

module.exports = { KPOSWorks };
