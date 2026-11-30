const categoryOf = (category) => category === "military" ? "military" : "news";
const sameTarget = (a, b) => a?.name === b?.name && a?.avatar === b?.avatar && a?.route === b?.route;
const workRank = { scheduled: 4, saved: 3, uploading: 2, review: 2, queued: 1 };
const reportIds = (id, job) => job.remoteIds || (job.reportToKpos ? [id] : []);
const reportKey = (owner, id) => `${owner}\0${id}`;

class WeChatChannelsUpload {
  constructor({ store, account, receivedWork, page, canRun, reportWork, workAliases = async () => new Map() }) {
    Object.assign(this, { store, account, receivedWork, page, canRun, reportWork, workAliases });
    this.active = null;
    this.loginWindow = null;
    this.reporting = false;
    this.rejectedReports = new Map();
  }

  group(owner) {
    return this.store.data.wechatChannelsUploads?.[owner] || { enabled: false, jobs: {} };
  }

  lane(group, category) {
    return categoryOf(category) === "military" ? group.military || {} : group;
  }

  saveLane(owner, group, category, changes) {
    this.save(owner, categoryOf(category) === "military"
      ? { ...group, military: { ...this.lane(group, category), ...changes } }
      : { ...group, ...changes });
  }

  enabled(group) {
    return group.enabled && (this.page.acceptsTarget?.(group.target) ?? true);
  }

  selectCanonical(owner, works) {
    const { jobs } = this.group(owner);
    const rank = ({ id }) => workRank[jobs[id]?.state] ?? 0;
    return works.reduce((selected, work) => rank(work) > rank(selected) ? work : selected);
  }

  save(owner, group) {
    const previous = this.store.data.wechatChannelsUploads;
    this.store.data.wechatChannelsUploads = { ...previous, [owner]: group };
    try {
      this.store.flush();
    } catch (error) {
      this.store.data.wechatChannelsUploads = previous;
      throw error;
    }
  }

  mark(owner, id, state, note) {
    const group = this.group(owner);
    this.save(owner, {
      ...group,
      jobs: { ...group.jobs, [id]: { ...group.jobs[id], state, note } },
    });
  }

  status(works) {
    const owner = this.account();
    if (!owner) return null;
    const group = this.group(owner);
    const jobs = Object.fromEntries(works.map(({ id }) => {
      const job = group.jobs[id];
      if (!job) return [id, { state: "received" }];
      if (this.active?.owner === owner && this.active.id === id && this.active.waiting)
        return [id, { state: "waitingForIdle" }];
      if (job.state === "uploading" && (this.active?.id !== id || this.active.owner !== owner))
        return [id, { state: "review", note: "上次上传中断，请先核对视频管理中的定时发表记录。" }];
      const lane = this.lane(group, job.category);
      if (job.category === "military" && !this.enabled(lane) && job.state === "queued")
        return [id, { state: "received", note: "等待绑定军事视频号" }];
      if (job.state === "queued" && !sameTarget(job.target, lane.target))
        return [id, { state: "review", note: "视频号已更换，请确认目标后重新排队。" }];
      return [id, { state: job.state, note: job.note }];
    }));
    const enabled = this.enabled(group);
    const hasRejectedReport = [...this.rejectedReports.keys()].some((key) => key.startsWith(`${owner}\0`));
    const reportError = hasRejectedReport ? "KPOS 暂未接收定时发表状态，微响会自动重试。" : "";
    const military = this.lane(group, "military");
    return { enabled, name: group.target?.name, error: enabled ? group.error : "", reportError, jobs,
      military: { enabled: this.enabled(military), name: military.target?.name, error: military.error } };
  }

  async open() {
    const owner = this.account();
    if (!owner) throw new Error("请先连接泰国 KPOS。");
    if (this.active) throw new Error("正在处理视频号上传，请等当前作品处理结束。");
    if (this.loginWindow?.owner === owner && !this.loginWindow.window.isDestroyed()) {
      await this.loginWindow.window.show();
      return;
    }
    if (this.loginWindow && !this.loginWindow.window.isDestroyed())
      this.loginWindow.window.destroy();
    const window = this.page.open(owner);
    this.loginWindow = { owner, window };
    try {
      await this.page.load(window, "/");
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  }

  async enable(name, category = "news") {
    const owner = this.account();
    let login = this.loginWindow;
    if (!owner) throw new Error("请先连接泰国 KPOS。");
    if (login?.owner !== owner || login.window.isDestroyed()) {
      await this.open();
      login = this.loginWindow;
    }
    if (this.account() !== owner || login?.owner !== owner || login.window.isDestroyed())
      throw new Error("KPOS 账号已变化，请重新确认视频号。");
    const target = await this.page.readAccount(login.window, name);
    if (this.account() !== owner || this.loginWindow !== login || login.window.isDestroyed() || this.active)
      throw new Error("请等当前上传完成，再启用或更换视频号。");
    const group = this.group(owner);
    const jobs = Object.fromEntries(Object.entries(group.jobs).map(([id, job]) => {
      const sameAccount = job.target?.name === target.name;
      return [id, categoryOf(job.category) === categoryOf(category) && job.state === "queued" && (!job.target || sameAccount) ? { ...job, target } : job];
    }));
    this.saveLane(owner, { ...group, jobs }, category, { enabled: true, target, error: "" });
    login.window.destroy();
    this.loginWindow = null;
  }

  disable(category = "news") {
    const owner = this.account();
    if (owner) this.saveLane(owner, this.group(owner), category, { enabled: false, error: "" });
  }

  enqueue(owner, id, { manual = false, remoteId, category } = {}) {
    const group = this.group(owner);
    const previous = group.jobs[id];
    category = categoryOf(category ?? previous?.category);
    const lane = this.lane(group, category);
    if (owner !== this.account()) return;
    const existingIds = previous ? reportIds(id, previous) : [];
    const addRemote = remoteId && !existingIds.includes(remoteId);
    const remoteIds = addRemote ? [...existingIds, remoteId] : existingIds;
    if (previous && (!manual || ["saved", "scheduled"].includes(previous.state) || this.active?.id === id)) {
      if (addRemote) this.save(owner, { ...group, jobs: { ...group.jobs, [id]: { ...previous, remoteIds } } });
      return;
    }
    this.save(owner, {
      ...group,
      jobs: {
        ...group.jobs,
        [id]: { ...previous, category, state: "queued", note: "", target: this.enabled(lane) ? lane.target : null,
          queuedAt: new Date().toISOString(), remoteIds },
      },
    });
  }

  async queueExisting(id) {
    const owner = this.account();
    if (!owner) throw new Error("请先连接泰国 KPOS。");
    const aliases = await this.workAliases();
    const primary = aliases.get(id) ?? id;
    const previous = this.group(owner).jobs[primary];
    if (["saved", "scheduled"].includes(previous?.state)) return;
    const work = await this.receivedWork(primary);
    const category = categoryOf(work.category ?? previous?.category);
    if (!this.enabled(this.lane(this.group(owner), category)))
      throw new Error(category === "military" ? "请先绑定军事视频号。" : "请先启用桌面微信定时发表。");
    this.enqueue(owner, primary, { manual: true, category });
  }

  uploadReport(owner, id, job, group) {
    if (job.state === "uploading" && (this.active?.id !== id || this.active.owner !== owner)) {
      return { state: "review", note: "上次上传中断，请核对视频管理中的定时发表记录。" };
    }
    const lane = this.lane(group, job.category);
    const enabled = this.enabled(lane);
    if (job.state === "queued" && (!enabled || lane.error || !sameTarget(job.target, lane.target))) {
      return { state: "paused", note: enabled
        ? lane.error || "视频号已更换，请确认目标后重新排队。"
        : job.category === "military" ? "等待绑定军事视频号。" : "微响的定时发表已关闭。" };
    }
    return { state: job.state, note: job.note || "" };
  }

  async syncReports() {
    const owner = this.account();
    if (!owner || !this.reportWork || this.reporting || !this.canRun()) return;
    this.reporting = true;
    try {
      const aliases = await this.workAliases();
      const group = this.group(owner);
      const attempted = new Set();
      for (const [id, job] of Object.entries(group.jobs)) {
        const primary = aliases.get(id) ?? id;
        const report = this.uploadReport(owner, primary, group.jobs[primary] ?? job, group);
        const stamp = JSON.stringify(report);
        for (const remoteId of reportIds(id, job)) {
          if (this.account() !== owner) return;
          if (attempted.has(remoteId)) continue;
          attempted.add(remoteId);
          const key = reportKey(owner, remoteId);
          const accepted = job.reports?.[remoteId] ?? (remoteId === id ? job.reported : undefined);
          if (accepted === stamp) {
            this.rejectedReports.delete(key);
            continue;
          }
          const rejected = this.rejectedReports.get(key);
          if (rejected?.stamp === stamp && rejected.retryAt > Date.now()) continue;
          try {
            await this.reportWork(owner, remoteId, report);
          } catch (error) {
            if (error.status === 404) continue;
            if (report.state === "scheduled" && [400, 422].includes(error.status)) {
              this.rejectedReports.set(key, { stamp, retryAt: Date.now() + 300_000 });
              console.warn("KPOS 端暂不接受视频号定时发表状态。");
              continue;
            }
            throw error;
          }
          this.rejectedReports.delete(key);
          const latest = this.group(owner);
          const pending = latest.jobs[id];
          if (pending && reportIds(id, pending).includes(remoteId)) {
            this.save(owner, { ...latest, jobs: { ...latest.jobs,
              [id]: { ...pending, reports: { ...pending.reports, [remoteId]: stamp } } } });
          }
        }
      }
    } finally {
      this.reporting = false;
    }
  }

  async poll() {
    const owner = this.account();
    if (!owner || this.active || !this.canRun() || this.page.isAvailable?.() === false) return;
    let group = this.group(owner);
    if (!Object.values(group.jobs).some(({ state }) => state === "queued")) return;
    const aliases = await this.workAliases();
    if (this.account() !== owner || this.active || !this.canRun() || this.page.isAvailable?.() === false) return;
    if (this.loginWindow?.owner === owner && !this.loginWindow.window.isDestroyed()) return;
    group = this.group(owner);
    const next = Object.entries(group.jobs)
      .filter(([id, job]) => {
        const lane = this.lane(group, job.category);
        return (aliases.get(id) ?? id) === id && job.state === "queued" && this.enabled(lane) &&
          !lane.error && sameTarget(job.target, lane.target);
      })
      .sort(([, a], [, b]) => a.queuedAt.localeCompare(b.queuedAt))[0];
    if (!next) return;
    const [id, { target, category }] = next;
    this.active = { owner, id };
    let transferred = false;
    try {
      let work;
      try {
        work = await this.receivedWork(id);
      } catch {
        this.mark(owner, id, "failed", "本机成片或标题无法读取，请检查素材。");
        return;
      }
      const assertActive = () => {
        const current = this.lane(this.group(owner), category);
        if (this.account() !== owner || !this.enabled(current) ||
            !sameTarget(target, current.target) || !this.canRun())
          throw new Error("视频号定时发表已暂停。");
      };
      const result = await this.page.upload({
        owner,
        target,
        title: work.title,
        videoPath: work.videoPath,
        assertActive,
        onWaiting: (waiting) => { this.active.waiting = waiting; },
        onTransfer: () => {
          assertActive();
          this.mark(owner, id, "uploading");
          transferred = true;
        },
        beforeSubmit: assertActive,
      });
      if (result?.state !== "scheduled") throw new Error("微信没有返回已核对的定时发表回执。");
      this.mark(owner, id, "scheduled", result.label);
    } catch (error) {
      if (transferred) {
        this.mark(owner, id, "review", error.message);
        const current = this.group(owner);
        if (this.enabled(this.lane(current, category))) {
          this.saveLane(owner, current, category,
            { error: "上一条作品需要核对。检查视频管理中的定时发表记录后，可确认账号并继续。" });
        }
      } else if (owner === this.account() && this.enabled(this.lane(this.group(owner), category)) && this.canRun()) {
        this.saveLane(owner, this.group(owner), category, { error: error.message });
      }
    } finally {
      this.active = null;
    }
  }
}

module.exports = { WeChatChannelsUpload };
