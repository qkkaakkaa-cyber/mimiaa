const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { KPOSWorks } = require("../app/lib/kpos-works.cjs");
const { Store } = require("../app/lib/store.cjs");
const { WeChatChannelsUpload } = require("../app/lib/wechat-channels-upload.cjs");

const workId = "cb8ad41f-d632-4575-bb95-a5837d48c798";
const jobId = "391028f1-9b8d-44b0-9301-e0685c1400b5";
const videoRoute = `/weixiang/jobs/${jobId}/video`;
const video = Buffer.from("fixture video bytes");
const title = "KPOS 保存的原标题";
const target = { name: "测试视频号", avatar: "https://example.test/avatar" };

async function setup(t, upload) {
  const directory = await mkdtemp(path.join(tmpdir(), "wechat-channels-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let owner = "operator-a";
  let channels;
  const results = [];
  const reports = [];
  const kpos = new KPOSWorks({
    directory: path.join(directory, "kpos"),
    credentials: { account: () => ({ owner }), get: () => "fixture-token" },
    onReceived: (account, id) => channels.enqueue(account, id),
    fetcher: async (url, { headers, body }) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/claim")) {
        return Response.json({
          job: { id: jobId, work_id: workId, title, lease: "fixture-lease",
            video_path: videoRoute, video_bytes: video.length },
        });
      }
      if (route.endsWith(videoRoute)) {
        assert.equal(headers["X-Weixiang-Lease"], "fixture-lease");
        return new Response(video, { headers: {
          "Content-Type": "video/mp4", "Content-Length": String(video.length),
        } });
      }
      assert(route.endsWith(`/weixiang/jobs/${jobId}/result`));
      results.push(JSON.parse(body).state);
      return Response.json({});
    },
  });
  const storeDir = path.join(directory, "workspace");
  const page = {
    open: () => ({ isDestroyed: () => false, destroy: () => {} }),
    load: async () => {},
    readAccount: async () => target,
    upload,
  };
  const restart = () => {
    channels = new WeChatChannelsUpload({
      store: new Store(storeDir),
      account: () => owner,
      receivedWork: (id) => kpos.receivedWork(id),
      page,
      canRun: () => true,
      reportWork: async (account, id, report) => reports.push({ account, id, ...report }),
    });
    return channels;
  };
  restart();
  return { kpos, channels, page, results, reports, restart, switchOwner: (next) => { owner = next; } };
}

async function enable(channels) {
  await channels.open();
  await channels.enable();
}

test("KPOS 落盘后自动入队，收到微信保存回执后标记草稿且不重复上传", async (t) => {
  let uploads = 0;
  const { channels, kpos, results, restart } = await setup(t, async (work) => {
    assert.deepEqual(work.target, target);
    assert.equal(work.title, title);
    assert.deepEqual(await readFile(work.videoPath), video);
    work.onTransfer();
    assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "uploading");
    uploads++;
  });
  await enable(channels);
  await kpos.poll();
  assert.deepEqual(results, ["received"]);
  assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "queued");
  await channels.poll();
  assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "saved");
  const reopened = restart();
  await kpos.poll();
  await reopened.poll();
  assert.equal(reopened.status([{ id: jobId }]).jobs[jobId].state, "saved");
  assert.equal(uploads, 1);
});

test("账号变化时保留未上传作品，微信结果不明时不会自动重传", async (t) => {
  let uploads = 0;
  const { channels, kpos, page, restart, switchOwner } = await setup(t, async (work) => {
    work.onTransfer();
    uploads++;
    throw new Error("未收到草稿回执");
  });
  await enable(channels);
  await kpos.poll();
  switchOwner("operator-b");
  await channels.poll();
  assert.equal(uploads, 0);
  switchOwner("operator-a");
  page.readAccount = async () => ({ ...target, name: "另一个视频号" });
  await enable(channels);
  assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "review");
  await channels.poll();
  assert.equal(uploads, 0);
  await channels.queueExisting(jobId);
  await channels.poll();
  const reopened = restart();
  await reopened.poll();
  assert.equal(uploads, 1);
  assert.deepEqual(reopened.status([{ id: jobId }]).jobs[jobId],
    { state: "review", note: "未收到草稿回执" });
});

test("微信要求重新登录时暂停发送并保留待上传任务", async (t) => {
  let attempts = 0;
  const { channels, kpos, page } = await setup(t, async () => {
    attempts++;
    throw new Error("微信登录已失效");
  });
  await enable(channels);
  await kpos.poll();
  await channels.poll();
  await channels.poll();
  assert.equal(attempts, 1);
  assert.equal(channels.status([{ id: jobId }]).error, "微信登录已失效");
  assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "queued");
  page.upload = async (work) => work.onTransfer();
  await enable(channels);
  await channels.poll();
  assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "saved");
});

test("自动收到作品后回传暂停、待上传、上传中和草稿保存状态，重启不重复回传", async (t) => {
  let release, transferring;
  const uploadCanFinish = new Promise((resolve) => { release = resolve; });
  const transferStarted = new Promise((resolve) => { transferring = resolve; });
  const { channels, kpos, reports, results, restart } = await setup(t, async (work) => {
    work.onTransfer();
    transferring();
    await uploadCanFinish;
  });
  await kpos.poll();
  assert.deepEqual(results, ["received"]);
  await channels.syncReports();
  assert.equal(reports.at(-1).state, "paused");
  assert.match(reports.at(-1).note, /未开启|已关闭/);
  await enable(channels);
  await channels.syncReports();
  const processing = channels.poll();
  await transferStarted;
  try { await channels.syncReports(); } finally { release(); }
  await processing;
  await channels.syncReports();
  await restart().syncReports();
  assert.deepEqual(reports.map(({ state }) => state), ["paused", "queued", "uploading", "saved"]);
  assert(reports.every(({ account, id }) => account === "operator-a" && id === jobId));
});
