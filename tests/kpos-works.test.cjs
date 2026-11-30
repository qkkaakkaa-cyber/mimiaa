const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { KPOSWorks } = require("../app/lib/kpos-works.cjs");

const base = "https://thais.com/kpos-th/api/mobile/v1";
const work = "5c401edb-8cc4-4a08-a7f5-0653446d99ff";
const route = "/works/" + work;
const reference = { work_id: work, video_url: base + route + "/video", title: "旧标题" };
const savedTitle = "服务器上保存的原标题";
const bytes = Buffer.from("example-video");
const metadata = { id: work, video_bytes: bytes.length, title: savedTitle, can_share: true };
const headers = { "Content-Type": "video/mp4", "Content-Length": String(bytes.length), ETag: '"saved-version"' };

async function setup(t, fetcher) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "kpos-import-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const instance = new KPOSWorks({
    directory, fetcher,
    credentials: { account: () => ({ owner: "fixture" }), get: () => "fixture-token" },
  });
  return { instance, directory };
}

test("导入交接指令从服务器读取原标题，断线重试后只留下完整文件", async (t) => {
  let transfers = 0;
  const { instance } = await setup(t, async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer fixture-token");
    assert.equal(options.redirect, "error");
    if (url === base + route) return Response.json(metadata);
    assert.equal(url, reference.video_url);
    if (options.method === "HEAD") return new Response(null, { headers });
    transfers++;
    return new Response(transfers === 1 ? bytes.subarray(0, 4) : bytes, { headers });
  });
  const imported = await instance.importWork(reference);
  assert.equal(imported.title, savedTitle);
  assert.deepEqual(await fs.readFile(imported.video_path), bytes);
  assert.equal(await fs.readFile(path.join(path.dirname(imported.video_path), "title.txt"), "utf8"), savedTitle);
  assert.deepEqual(await instance.importWork(reference), imported);
  assert.equal(transfers, 2);
});

test("交接指令限定泰国 KPOS，不发送凭证给其他网站", async (t) => {
  const { instance } = await setup(t, async () => assert.fail("不应发出网络请求"));
  await assert.rejects(instance.importWork({ ...reference, video_url: "https://example.com" + route }), /泰国 KPOS/);
});

test("成片在确认后换版时不接收混用版本", async (t) => {
  const { instance, directory } = await setup(t, async (url, options) => {
    if (url === base + route) return Response.json(metadata);
    if (options.method === "HEAD") return new Response(null, { headers });
    return new Response(bytes, { headers: { ...headers, ETag: '"new-version"' } });
  });
  await assert.rejects(instance.importWork(reference), /版本不一致/);
  const [account] = await fs.readdir(directory);
  assert.deepEqual(await fs.readdir(path.join(directory, account)), []);
});

test("一轮查收领取队列中的多件作品，并在队列为空时结束", async (t) => {
  const ids = ["e92a72db-4313-45f6-9da0-694fefccf286", "3013b6c7-e830-49bf-93ba-01e8b275e7be"];
  const works = [work, "1b08bd04-57dc-43fa-8765-6133dd25a6fa"];
  const received = [];
  let claims = 0;
  const { instance } = await setup(t, async (url, options) => {
    const jobs = base + "/weixiang/jobs/";
    if (url === jobs + "claim") {
      const workId = works[claims];
      const id = ids[claims++];
      return Response.json({ job: id ? {
        id, work_id: workId, title: savedTitle, video_bytes: bytes.length,
        video_path: `/weixiang/jobs/${id}/video`, lease: id,
      } : null });
    }
    const lease = options.headers["X-Weixiang-Lease"];
    assert.ok(ids.includes(lease));
    if (url === jobs + lease + "/video") return new Response(bytes, { headers });
    assert.equal(url, jobs + lease + "/result");
    assert.equal(JSON.parse(options.body).state, "received");
    received.push(lease);
    return Response.json({});
  });
  await Promise.all([instance.poll(), instance.poll()]);
  assert.deepEqual(received, ids);
  assert.equal(claims, 3);
  for (const id of ids) {
    const result = await instance.receivedWork(id);
    assert.deepEqual(await fs.readFile(result.videoPath), bytes);
  }
});

test("最近查收只记录服务器成功响应，登录失效会单独提示", async (t) => {
  let expired = false;
  const { instance } = await setup(t, async (url, options) => {
    assert.equal(url, base + "/weixiang/jobs/claim");
    assert.equal(options.method, "POST");
    return expired ? Response.json({ error: "登录已过期" }, { status: 401 }) : Response.json({ job: null });
  });
  assert.equal((await instance.status()).lastCheckedAt, null);
  await instance.poll();
  const good = (await instance.status()).lastCheckedAt;
  assert.ok(Date.parse(good) > 0);
  expired = true;
  await instance.poll();
  const status = await instance.status();
  assert.equal(status.lastCheckedAt, good);
  assert.match(status.error, /登录已失效/);
});

test("自动交接先保存原封面再回执，封面下载中断会重试", async (t) => {
  const id = "e92a72db-4313-45f6-9da0-694fefccf286";
  const jobRoute = `/weixiang/jobs/${id}`;
  const cover = Buffer.from("selected-jpeg");
  let coverTransfers = 0;
  const { instance } = await setup(t, async (url, options) => {
    assert.equal(options.headers["X-Weixiang-Lease"], "fixture-lease");
    if (url === base + jobRoute + "/video") return new Response(bytes, { headers });
    if (url === base + jobRoute + "/cover") {
      coverTransfers++;
      return new Response(coverTransfers === 1 ? cover.subarray(0, 4) : cover, {
        headers: { "Content-Type": "image/jpeg", "Content-Length": String(cover.length) },
      });
    }
    assert.equal(url, base + jobRoute + "/result");
    assert.equal(JSON.parse(options.body).state, "received");
    assert.deepEqual(await fs.readFile(path.join(instance.jobDirectory(id), "cover.jpg")), cover);
    return Response.json({});
  });
  const job = {
    id, work_id: work, title: savedTitle, video_bytes: bytes.length, lease: "fixture-lease",
    video_path: jobRoute + "/video", cover_path: jobRoute + "/cover", cover_bytes: cover.length,
  };
  await instance.receive(job);
  assert.equal((await instance.status()).jobs[0].hasCover, true);
  await instance.receive(job);
  assert.equal(coverTransfers, 2);
  await assert.rejects(instance.receive({ ...job, cover_path: "https://example.com/cover" }), /封面下载指令无效/);
});

test("打开之前收到的素材只补取封面，无需重新接收视频", async (t) => {
  const id = "e92a72db-4313-45f6-9da0-694fefccf286";
  const cover = Buffer.from("selected-jpeg");
  let requests = 0;
  const { instance } = await setup(t, async (url, options) => {
    requests++;
    assert.equal(url, base + `/weixiang/jobs/${id}/cover`);
    assert.equal(options.headers["X-Weixiang-Lease"], undefined);
    return new Response(cover, { headers: { "Content-Type": "image/jpeg", "Content-Length": String(cover.length) } });
  });
  const folder = instance.jobDirectory(id);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "work.json"), "{}");
  await fs.writeFile(path.join(folder, "video.mp4"), bytes);
  assert.equal(await instance.receivedFolder(id), folder);
  assert.equal(await instance.receivedFolder(id), folder);
  assert.deepEqual(await fs.readFile(path.join(folder, "cover.jpg")), cover);
  assert.deepEqual(await fs.readFile(path.join(folder, "video.mp4")), bytes);
  assert.equal(requests, 1);
});
