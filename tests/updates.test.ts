import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client, login, registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let app: App;
let s3: FakeS3;
let admin: Client;
let alice: Client;
let bob: Client;
let storageId = 0;
let slug = "";

before(async () => {
  app = await startApp();
  s3 = await startFakeS3();
  admin = (await login(app.base, "admin", "admin-pass-123")).client;
  alice = (await registerUser(app.base, "alice2")).client;
  bob = (await registerUser(app.base, "bob2")).client;

  const storage = await admin.post("/api/storages", {
    name: "公共库",
    endpoint: s3.endpoint,
    region: "us-east-1",
    bucket: "bucket",
    accessKey: "AKID",
    secretKey: "SECRET",
    prefix: "",
    publicUrl: "",
    forcePathStyle: true,
    isPublic: true,
  });
  assert.equal(storage.status, 201, JSON.stringify(storage.json));
  storageId = storage.json.storage.id;
  slug = storage.json.storage.slug;
});

after(async () => {
  await app.close();
  await s3.close();
});

async function uploadFile(
  client: Client,
  softId: string,
  payload: Buffer,
  originalFileName = "setup.exe",
  dir = "",
) {
  const crypto = await import("node:crypto");
  const md5 = crypto.createHash("md5").update(payload).digest("hex");
  const init = await client.post(`/api/storages/${storageId}/software/${softId}/files/init`, {
    originalFileName,
    size: payload.length,
    md5,
    dir,
  });
  assert.equal(init.status, 200, JSON.stringify(init.json));
  const put = await fetch(init.json.url, { method: "PUT", body: payload });
  assert.equal(put.status, 200, `presigned put failed: ${put.status}`);
  const done = await client.post(`/api/storages/${storageId}/software/${softId}/files/complete`, {
    reservationId: init.json.reservationId,
    storageKey: init.json.storageKey,
    fileName: init.json.fileName,
    originalFileName,
    size: payload.length,
    md5,
  });
  return { init: init.json, done };
}

describe("发布与上传", () => {
  it("新建程序返回 4 位 ID 和程序标识", async () => {
    const res = await alice.post(`/api/storages/${storageId}/software`, {
      name: "测试程序",
      version: "1.0.0",
      desc: "演示",
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.match(res.json.software.id, /^S\d{4}$/);
    assert.equal(res.json.appKey, `${slug}-${res.json.software.id}`);
    assert.equal(res.json.config.files.length, 0);
  });

  it("上传走预签名直传，完成后记账并出现在客户端接口", async () => {
    const created = await alice.post(`/api/storages/${storageId}/software`, { name: "上传测试", version: "1.0.0" });
    const softId = created.json.software.id;
    const payload = Buffer.from("hello-update-master");
    const { init, done } = await uploadFile(alice, softId, payload, "setup.exe", "bin");

    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.file.size, payload.length);
    assert.equal(done.json.file.active, true);
    assert.equal(done.json.file.selfExtracting, false);
    assert.ok(!done.json.file.fileName.includes("."), "存储名不能带后缀");
    assert.match(done.json.file.fileName, /^bin\/\d{10}_[a-z0-9]{5}_[0-9a-f]{32}$/);
    assert.equal(done.json.quota.usedBytes, payload.length);
    assert.equal(init.reservationId.length > 0, true);

    const pub = await (await fetch(`${app.base}/api/v1/update/${slug}-${softId}`)).json();
    assert.equal(pub.files.length, 1);
    assert.equal(pub.files[0].name, "setup.exe");
    assert.ok(pub.files[0].url.includes("X-Amz-Signature"));

    // 删文件后额度回退，对象也从桶里消失
    const del = await alice.del(`/api/storages/${storageId}/software/${softId}/files/0`);
    assert.equal(del.status, 200);
    assert.equal(del.json.freedBytes, payload.length);
    const after = await alice.get(`/api/storages/${storageId}/software/${softId}/config`);
    assert.equal(after.json.config.files.length, 0);
    assert.equal(after.json.quota.usedBytes, 0);
    assert.equal([...s3.objects.keys()].some((k) => k.includes(`UPdate/${softId}/`)), false);
  });

  it("超出配额在上传前拦截，并说明剩余和需要", async () => {
    const created = await alice.post(`/api/storages/${storageId}/software`, { name: "配额测试", version: "1.0.0" });
    const softId = created.json.software.id;
    const res = await alice.post(`/api/storages/${storageId}/software/${softId}/files/init`, {
      originalFileName: "huge.bin",
      size: 1.5 * 1024 * 1024 * 1024,
      md5: "d41d8cd98f00b204e9800998ecf8427e",
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, "QUOTA_EXCEEDED");
    assert.match(res.json.error.message, /剩余/);
  });

  it("别人不能改我的程序；换库前也看不到", async () => {
    const created = await alice.post(`/api/storages/${storageId}/software`, { name: "私有程序", version: "1.0.0" });
    const softId = created.json.software.id;
    const res = await bob.patch(`/api/storages/${storageId}/software/${softId}`, { version: "9.9.9" });
    assert.equal(res.status, 403);
    const cfg = await bob.get(`/api/storages/${storageId}/software/${softId}/config`);
    assert.equal(cfg.status, 403);
  });

  it("版本与日志可改，客户端接口跟着变", async () => {
    const created = await alice.post(`/api/storages/${storageId}/software`, { name: "版本测试", version: "1.0.0" });
    const softId = created.json.software.id;
    const res = await alice.patch(`/api/storages/${storageId}/software/${softId}`, {
      version: "1.0.1",
      log: "修复若干问题",
      styleType: 1,
    });
    assert.equal(res.status, 200);
    const pub = await (await fetch(`${app.base}/api/v1/update/${slug}-${softId}`)).json();
    assert.equal(pub.software.version, "1.0.1");
    assert.equal(pub.software.log, "修复若干问题");
    assert.equal(pub.software.styleType, 1);
  });

  it("自解压只能给 .zip 开，启停即时生效", async () => {
    const created = await alice.post(`/api/storages/${storageId}/software`, { name: "标记测试", version: "1.0.0" });
    const softId = created.json.software.id;
    await uploadFile(alice, softId, Buffer.from("exe"), "app.exe");
    const exe = await alice.patch(`/api/storages/${storageId}/software/${softId}/files/0`, { selfExtracting: true });
    assert.equal(exe.status, 400);
    assert.equal(exe.json.error.code, "NOT_ZIP");

    await uploadFile(alice, softId, Buffer.from("zip"), "pack.zip");
    const zip = await alice.patch(`/api/storages/${storageId}/software/${softId}/files/1`, { selfExtracting: true });
    assert.equal(zip.status, 200);
    assert.equal(zip.json.file.selfExtracting, true);

    const off = await alice.patch(`/api/storages/${storageId}/software/${softId}/files/1`, { active: false });
    assert.equal(off.json.file.active, false);
    const pub = await (await fetch(`${app.base}/api/v1/update/${slug}-${softId}`)).json();
    assert.equal(pub.files.length, 1, "关闭的文件不应出现在客户端接口");
  });

  it("删程序：配置和列表先摘掉，对象按前缀清空", async () => {
    const created = await alice.post(`/api/storages/${storageId}/software`, { name: "待删", version: "1.0.0" });
    const softId = created.json.software.id;
    await uploadFile(alice, softId, Buffer.from("aaaa"), "a.bin", "deep/dir");
    await uploadFile(alice, softId, Buffer.from("bbbb"), "b.bin");

    const res = await alice.del(`/api/storages/${storageId}/software/${softId}`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.deletedObjects, 2);
    assert.equal([...s3.objects.keys()].some((k) => k.includes(`UPdate/${softId}/`)), false);
    assert.equal(s3.objects.has(`configs/${softId}.json`), false);

    const pub = await fetch(`${app.base}/api/v1/update/${slug}-${softId}`);
    assert.equal(pub.status, 404);
  });

  it("对账把账目纠正到真实大小", async () => {
    const recon = (await registerUser(app.base, "recon")).client;
    const created = await recon.post(`/api/storages/${storageId}/software`, { name: "对账", version: "1.0.0" });
    const softId = created.json.software.id;
    await uploadFile(recon, softId, Buffer.from("12345"), "x.bin");

    // 人为把账面改大，模拟上传中断后的虚高
    const { db } = await import("../src/db.ts");
    db.prepare(
      "UPDATE usage SET used_bytes = 999999 WHERE storage_id = ? AND user_id = (SELECT id FROM users WHERE username = 'recon')",
    ).run(storageId);

    const res = await recon.post(`/api/storages/${storageId}/reconcile`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.after, 5);
    assert.equal(res.json.diff < 0, true);
  });
});
