const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { KPOSWorks } = require("../app/lib/kpos-works.cjs");
const { Store } = require("../app/lib/store.cjs");
const { WeChatChannelsUpload } = require("../app/lib/wechat-channels-upload.cjs");
const { WeChatChannelsDesktop, scheduledMinute } = require("../app/lib/wechat-channels-desktop.cjs");

const workId = "cb8ad41f-d632-4575-bb95-a5837d48c798";
const jobId = "391028f1-9b8d-44b0-9301-e0685c1400b5";
const duplicateId = "45fa0707-116e-42c1-9c47-3275f609d0cf";
const videoRoute = `/weixiang/jobs/${jobId}/video`;
const video = Buffer.from("fixture video bytes");
const title = "KPOS 保存的原标题";
const target = { name: "测试视频号", route: "desktop-wechat" };
const receipt = { state: "scheduled", label: "2026-11-30 03:31" };

async function setup(t, upload) {
  const directory = await mkdtemp(path.join(tmpdir(), "wechat-channels-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let owner = "operator-a";
  let channels;
  let claimId = jobId;
  let category;
  const results = [];
  const reports = [];
  const downloads = [];
  const kpos = new KPOSWorks({
    directory: path.join(directory, "kpos"),
    credentials: { account: () => ({ owner }), get: () => "fixture-token" },
    onReceived: (account, id, remoteId, category) => channels.enqueue(account, id, { remoteId, category }),
    selectCanonical: (account, works) => channels.selectCanonical(account, works),
    fetcher: async (url, { headers, body }) => {
      const route = new URL(url).pathname;
      if (route.endsWith("/claim")) {
        assert.deepEqual(JSON.parse(body).categories, ["news", "military"]);
        return Response.json({
          job: { id: claimId, work_id: workId, title, lease: "fixture-lease",
            video_path: `/weixiang/jobs/${claimId}/video`, video_bytes: video.length, category },
        });
      }
      if (route.endsWith(videoRoute)) {
        assert.equal(headers["X-Weixiang-Lease"], "fixture-lease");
        downloads.push(route);
        return new Response(video, { headers: {
          "Content-Type": "video/mp4", "Content-Length": String(video.length),
        } });
      }
      assert(route.endsWith(`/weixiang/jobs/${claimId}/result`));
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
      workAliases: async () => (await kpos.catalog()).aliases,
      page,
      canRun: () => true,
      reportWork: async (account, id, report) => reports.push({ account, id, ...report }),
    });
    return channels;
  };
  restart();
  return { kpos, channels, page, results, reports, downloads, restart,
    switchOwner: (next) => { owner = next; },
    setClaimId: (id) => { claimId = id; },
    setCategory: (next) => { category = next; } };
}

async function enable(channels) {
  await channels.open();
  await channels.enable();
}

test("KPOS 落盘后自动入队，收到微信定时发表回执后不重复上传", async (t) => {
  let uploads = 0;
  const { channels, kpos, results, restart } = await setup(t, async (work) => {
    assert.deepEqual(work.target, target);
    assert.equal(work.title, title);
    assert.deepEqual(await readFile(work.videoPath), video);
    work.onTransfer();
    assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "uploading");
    uploads++;
    work.beforeSubmit();
    return receipt;
  });
  await channels.enable();
  await kpos.poll();
  assert.deepEqual(results, ["received"]);
  assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "queued");
  await channels.poll();
  assert.deepEqual(channels.status([{ id: jobId }]).jobs[jobId], { state: "scheduled", note: receipt.label });
  const reopened = restart();
  await kpos.poll();
  await reopened.queueExisting(jobId);
  await reopened.poll();
  assert.equal(reopened.status([{ id: jobId }]).jobs[jobId].state, "scheduled");
  assert.equal(uploads, 1);
});

test("相同作品换交接编号后只回执和同步原状态，重启及清理成片后仍去重", async (t) => {
  let uploads = 0;
  const { channels, kpos, results, reports, downloads, restart, setClaimId } = await setup(t, async (work) => {
    uploads++;
    work.onTransfer();
    return receipt;
  });
  await enable(channels);
  await kpos.poll();
  await channels.poll();
  await channels.syncReports();
  await rm((await kpos.receivedWork(jobId)).videoPath);

  setClaimId(duplicateId);
  const reopened = restart();
  await kpos.poll();
  await Promise.all([reopened.poll(), reopened.poll()]);
  await reopened.syncReports();
  await restart().syncReports();

  assert.deepEqual(results, ["received", "received"]);
  assert.equal(downloads.length, 1);
  assert.equal(uploads, 1);
  assert.deepEqual((await kpos.status()).jobs.map(({ id }) => id), [jobId]);
  assert.deepEqual(reports, [jobId, duplicateId].map((id) => ({
    account: "operator-a", id, state: "scheduled", note: receipt.label,
  })));
});

test("旧版本已有同作品的两条记录时优先沿用已发表的记录", async (t) => {
  const { channels, kpos, reports } = await setup(t, async () => assert.fail("旧的重复任务不能重发"));
  await enable(channels);
  await kpos.poll();
  const folder = path.join(kpos.accountDirectory(), duplicateId);
  await mkdir(folder);
  await writeFile(path.join(folder, "work.json"), JSON.stringify({
    work_id: workId, title, date: "2030-01-01T00:00:00Z", video: "video.mp4",
  }));
  channels.enqueue("operator-a", duplicateId, { remoteId: duplicateId });
  channels.mark("operator-a", duplicateId, "scheduled", receipt.label);
  await channels.poll();
  await channels.syncReports();
  assert.deepEqual((await kpos.status()).jobs.map(({ id }) => id), [duplicateId]);
  assert.deepEqual(reports.map(({ id, state, note }) => [id, state, note]),
    [[jobId, "scheduled", receipt.label], [duplicateId, "scheduled", receipt.label]]);
});

test("账号变化时保留未上传作品，微信结果不明时不会自动重传", async (t) => {
  let uploads = 0;
  const { channels, kpos, page, restart, switchOwner } = await setup(t, async (work) => {
    work.onTransfer();
    uploads++;
    throw new Error("未收到定时发表回执");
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
    { state: "review", note: "未收到定时发表回执" });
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
  page.upload = async (work) => {
    work.onTransfer();
    return receipt;
  };
  await enable(channels);
  await channels.poll();
  assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "scheduled");
});

test("自动收到作品后回传暂停、待上传、上传中和定时发表状态，重启不重复回传", async (t) => {
  let release, transferring;
  const uploadCanFinish = new Promise((resolve) => { release = resolve; });
  const transferStarted = new Promise((resolve) => { transferring = resolve; });
  const { channels, kpos, reports, results, restart } = await setup(t, async (work) => {
    work.onTransfer();
    transferring();
    await uploadCanFinish;
    return receipt;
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
  assert.deepEqual(reports.map(({ state }) => state), ["paused", "queued", "uploading", "scheduled"]);
  assert(reports.every(({ account, id }) => account === "operator-a" && id === jobId));
});

test("定时发表至少等待十分钟，按整分钟提交且支持跨日", () => {
  const exact = new Date(2026, 10, 30, 23, 50);
  const nextDay = scheduledMinute(exact.getTime());
  assert.equal(nextDay.value, "2026-12-01 00:00");
  assert.equal(nextDay.time.getTime() - exact.getTime(), 600_000);
  const after = scheduledMinute(exact.getTime() + 1);
  assert.equal(after.value, "2026-12-01 00:01");
});

test("文件上传过程中暂停后，不能继续提交定时发表", async (t) => {
  const { channels, kpos } = await setup(t, async (work) => {
    work.onTransfer();
    channels.disable();
    work.beforeSubmit();
    assert.fail("暂停后不能提交");
  });
  await enable(channels);
  await kpos.poll();
  await channels.poll();
  assert.equal(channels.status([{ id: jobId }]).jobs[jobId].state, "review");
});

test("可识别无窗口标题的独立微信发表页", async () => {
  const view = { windowId: 2, title: "", items: [], frame: { w: 900, h: 700 } };
  const main = { windowId: 1, title: "WeChat", frame: view.frame,
    items: [{ id: "main_window_main_splitter_view" }] };
  const page = new WeChatChannelsDesktop({ native: { control: {} }, tools: { views: () => [main, view] } });
  const line = (text, y) => ({ text, box: { x: 0.4, y, w: 0.2, h: 0.02 } });
  const editor = { view, lines: [line("视频号助手", 0.06), line("添加描述", 0.3), line("20GB的视频", 0.4)] };
  page.focus = async (selected) => assert.equal(selected, view);
  page.shot = async () => editor;
  assert.equal(await page.openComposer(), editor);
});

test("桌面微信的发表按钮仅在时间和账号均已核对时触发", async (t) => {
  for (const scenario of ["定时时间正确", "时间不符", "操作中断后继续"]) {
    await t.test(scenario, async () => {
      const changedTime = scenario === "时间不符";
      const interrupted = scenario === "操作中断后继续";
      const view = { pid: 7, frame: {} };
      const line = (text, y, x = 0.4) => ({ text, box: { x, y, w: 0.1, h: 0.03 } });
      const base = [line("视频号·助手", 0.02, 0.06), line(target.name, 0.93, 0.06)];
      const shot = (...lines) => ({ view, width: 1400, height: 900, lines: [...base, ...lines] });
      const steps = [];
      let description = "", scheduled, idleSeconds = 90, pauses = 0;
      const waiting = [], waitAt = [];
      const page = new WeChatChannelsDesktop({
        native: { control: { typeChunk: ({ text }) => { description += text; } } },
        tools: { views: () => [view] },
        isAvailable: () => true,
        inputIdleSeconds: () => idleSeconds,
        wait: async () => {
          waitAt.push(idleSeconds);
          idleSeconds = idleSeconds === 0 ? 59 : 60;
        },
      });
      page.assertReady = () => {};
      page.openComposer = async () => shot();
      page.pickFile = async (_shot, _path, onTransfer) => onTransfer();
      page.click = (_shot, { text }) => steps.push(text);
      page.focus = async (chosen) => assert.equal(chosen, view);
      page.current = async () => steps.includes("发表")
        ? shot(line("已发表", 0.5))
        : shot(line("封面预览", 0.23), line("编辑", 0.35), line(description || "添加描述", 0.42));
      page.findSchedule = async () => ({ shot: shot(), radio: line("定时", 0.64) });
      page.scroll = () => {};
      page.pickTime = async (_view, time) => {
        if (interrupted && pauses++ === 0) {
          idleSeconds = 0;
          page.checkInput();
        }
        scheduled = time;
      };
      page.dateField = async () => {
        const value = line(changedTime ? "2020-01-01 00:00" : scheduled?.value, 0.58);
        return { line: value, shot: shot(value, line("发表", 0.84), line("手机预览", 0.84, 0.51)) };
      };
      const result = page.upload({
        target, title, videoPath: "/fake/video.mp4",
        onTransfer: () => steps.push("transfer"),
        beforeSubmit: () => steps.push("approved"),
        onWaiting: (paused) => waiting.push(paused),
      });
      if (changedTime) {
        await assert.rejects(result, /发表时间与预计时间不符/);
        assert.deepEqual(steps, ["transfer", "添加描述", "定时"]);
      } else {
        assert.equal((await result).state, "scheduled");
        assert.deepEqual(steps, interrupted
          ? ["transfer", "添加描述", "定时", "定时", "approved", "发表"]
          : ["transfer", "添加描述", "定时", "approved", "发表"]);
      }
      assert.deepEqual(waiting, interrupted ? [true, false] : []);
      assert.deepEqual(waitAt, interrupted ? [0, 59] : []);
    });
  }
});

test("军事作品接收有标签，等待军事账号并只发到军事视频号", async (t) => {
  const targets = [];
  const { channels, kpos, page, setCategory, reports } = await setup(t, async (work) => {
    targets.push(work.target.name);
    work.onTransfer();
    work.beforeSubmit();
    return receipt;
  });
  await channels.enable();
  setCategory("military");
  await kpos.poll();
  assert.equal((await kpos.status()).jobs[0].category, "military");
  await channels.poll();
  assert.deepEqual(targets, []);
  await channels.syncReports();
  assert.equal(reports[0].state, "paused");
  assert.match(reports[0].note, /军事/);
  page.readAccount = async () => ({ ...target, name: "军事视频号" });
  await channels.enable("军事视频号", "military");
  await channels.poll();
  await channels.syncReports();
  assert.deepEqual(targets, ["军事视频号"]);
  assert.equal(reports.at(-1).state, "scheduled");
  assert.equal(channels.group("operator-a").target.name, target.name);
});
