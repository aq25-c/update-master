import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { login, registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let app: App;
let s3: FakeS3;
let admin: Awaited<ReturnType<typeof login>>["client"];
let alice: Awaited<ReturnType<typeof login>>["client"];
let storageId = 0;
let slug = "";
let softId = "";
let appKey = "";
let sharedKey = "";
let fileSize = 0;

before(async () => {
  app = await startApp();
  s3 = await startFakeS3();
  admin = (await login(app.base, "admin", "admin-pass-123")).client;
  alice = (await registerUser(app.base, "alice3")).client;
  const storage = await admin.post("/api/storages", {
    name: "公共库",
    endpoint: s3.endpoint,
    bucket: "bucket",
    accessKey: "AKID",
    secretKey: "SECRET",
    isPublic: true,
    forcePathStyle: true,
  });
  storageId = storage.json.storage.id;
  slug = storage.json.storage.slug;
});

after(async () => {
  await app.close();
  await s3.close();
});

async function upload(client: any, version: string, payload: Buffer, name = "setup.exe", dir = "") {
  const crypto = await import("node:crypto");
  const md5 = crypto.createHash("md5").update(payload).digest("hex");
  const init = await client.post(`/api/software/${softId}/versions/${version}/files/init`, {
    originalFileName: name,
    size: payload.length,
    md5,
    dir,
  });
  assert.equal(init.status, 200, JSON.stringify(init.json));
  const put = await fetch(init.json.url, { method: "PUT", body: payload });
  assert.equal(put.status, 200);
  const done = await client.post(`/api/software/${softId}/versions/${version}/files/complete`, {
    reservationId: init.json.reservationId,
    storageKey: init.json.storageKey,
    fileName: init.json.fileName,
    originalFileName: name,
    size: payload.length,
    md5,
  });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  return { init: init.json, done: done.json };
}

describe("软件 → 版本 → 文件", () => {
  it("新建软件时选择库，返回程序标识", async () => {
    const res = await alice.post("/api/software", {
      name: "海报大师",
      version: "1.0.0",
      storageId,
      desc: "门店海报",
      log: "首个版本",
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    softId = res.json.software.id;
    appKey = res.json.appKey;
    assert.match(softId, /^S\d{4}$/);
    assert.equal(appKey, `${slug}-${softId}`);
    assert.equal(res.json.version, "1.0.0");
  });

  it("上传文件到指定版本，客户端接口返回该版本", async () => {
    const payload = Buffer.from("binary-content");
    fileSize = payload.length;
    const { init, done } = await upload(alice, "1.0.0", payload, "setup.exe", "bin");
    sharedKey = init.storageKey;
    assert.equal(done.file.size, fileSize);
    assert.ok(!done.file.fileName.includes("."), "存储名不带后缀");

    const pub = await (await fetch(`${app.base}/api/v1/update/${appKey}`)).json();
    assert.equal(pub.software.version, "1.0.0");
    assert.equal(pub.files.length, 1);
    assert.ok(pub.files[0].url.includes("/api/v1/download/"));

    const raw = await fetch(pub.files[0].url);
    assert.equal(await raw.text(), "binary-content");
  });

  it("版本号只能向上：等于或小于当前最高版本都拒绝", async () => {
    const same = await alice.post(`/api/software/${softId}/versions`, { version: "1.0.0" });
    assert.equal(same.status, 409);
    const lower = await alice.post(`/api/software/${softId}/versions`, { version: "0.9" });
    assert.equal(lower.status, 409);
    assert.equal(lower.json.error.code, "VERSION_NOT_ASCENDING");
  });

  it("新版本复制上一版本：文件共享对象，不重复占空间", async () => {
    const before = await alice.get(`/api/software/${softId}/versions/1.0.0/config`);
    const usedBefore = before.json.quota.usedBytes;

    const created = await alice.post(`/api/software/${softId}/versions`, {
      version: "1.1.0",
      copyFrom: "1.0.0",
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.config.files.length, 1);
    assert.equal(created.json.config.files[0].storageKey, sharedKey);

    const after = await alice.get(`/api/software/${softId}/versions/1.1.0/config`);
    assert.equal(after.json.quota.usedBytes, usedBefore, "复制不应重复计数");

    const pub = await (await fetch(`${app.base}/api/v1/update/${appKey}`)).json();
    assert.equal(pub.software.version, "1.1.0", "默认返回最高版本");

    const old = await (await fetch(`${app.base}/api/v1/update/${appKey}?version=1.0.0`)).json();
    assert.equal(old.software.version, "1.0.0", "旧版本仍可访问");
  });

  it("删除旧版本：还被新版本引用的对象不删", async () => {
    const del = await alice.del(`/api/software/${softId}/versions/1.0.0`);
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(del.json.deletedFiles, 0, "1.1.0 还引用着这个对象");
    assert.equal([...s3.objects.keys()].includes(`bucket/${sharedKey}`) || s3.objects.has(sharedKey), true);

    const gone = await fetch(`${app.base}/api/v1/update/${appKey}?version=1.0.0`);
    assert.equal(gone.status, 404);
  });

  it("删除文件时，最后一个引用没了才真删对象，额度回退", async () => {
    const res = await alice.del(`/api/software/${softId}/versions/1.1.0/files/0`);
    assert.equal(res.status, 200);
    assert.equal(res.json.freedBytes, fileSize);
    assert.equal(s3.objects.has(sharedKey), false);

    const cfg = await alice.get(`/api/software/${softId}/versions/1.1.0/config`);
    assert.equal(cfg.json.config.files.length, 0);
    assert.equal(cfg.json.quota.usedBytes, 0);
  });

  it("别人看不到也改不了我的软件", async () => {
    const bob = (await registerUser(app.base, "bob3")).client;
    const detail = await bob.get(`/api/software/${softId}`);
    assert.equal(detail.status, 403);
    const cfg = await bob.get(`/api/software/${softId}/versions/1.1.0/config`);
    assert.equal(cfg.status, 403);
    const list = await bob.get("/api/software");
    assert.equal(list.json.items.length, 0);
  });

  it("列表按用户返回软件和最高版本", async () => {
    const res = await alice.get("/api/software");
    assert.equal(res.status, 200);
    const item = res.json.items.find((s: { id: string }) => s.id === softId);
    assert.equal(item.latestVersion, "1.1.0");
    assert.equal(item.storageName, "公共库");
  });

  it("删除软件：清掉所有版本配置和对象", async () => {
    await upload(alice, "1.1.0", Buffer.from("abc"), "a.bin");
    const res = await alice.del(`/api/software/${softId}`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal([...s3.objects.keys()].some((k) => k.includes(`UPdate/${softId}/`)), false);
    assert.equal(s3.objects.has(`configs/${softId}/1.1.0.json`), false);
    assert.equal(s3.objects.has(`configs/${softId}/1.0.0.json`), false);
    const pub = await fetch(`${app.base}/api/v1/update/${appKey}`);
    assert.equal(pub.status, 404);
  });
});
