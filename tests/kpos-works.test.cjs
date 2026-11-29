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
