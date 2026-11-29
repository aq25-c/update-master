import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { login, registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let app: App;
let s3: FakeS3;
let admin: any;
let erin: any;
let erinId = 0;
let privateId = 0;
let publicId = 0;

before(async () => {
  app = await startApp();
  s3 = await startFakeS3();
  admin = (await login(app.base, "admin", "admin-pass-123")).client;
  const reg = await registerUser(app.base, "erin5");
  erin = reg.client;
  erinId = reg.user.id;

  const priv = await admin.post("/api/storages", {
    name: "配额私有库",
    endpoint: s3.endpoint,
    bucket: "priv2",
    accessKey: "AKID",
    secretKey: "SECRET",
    forcePathStyle: true,
  });
  privateId = priv.json.storage.id;

  const pub = await admin.post("/api/storages", {
    name: "公共库",
    endpoint: s3.endpoint,
    bucket: "pub2",
    accessKey: "AKID",
    secretKey: "SECRET",
    isPublic: true,
    forcePathStyle: true,
  });
  publicId = pub.json.storage.id;
});

after(async () => {
  await app.close();
  await s3.close();
});

async function initUpload(client: any, softId: string, size: number) {
  return client.post(`/api/software/${softId}/versions/1.0.0/files/init`, {
    originalFileName: "a.bin",
    size,
    md5: "d41d8cd98f00b204e9800998ecf8427e",
  });
}

describe("授权配额与库改名", () => {
  it("授权时设置配额，上传超过剩余空间被拦", async () => {
    const grant = await admin.post(`/api/admin/storages/${privateId}/grants`, {
      userId: erinId,
      granted: true,
      quotaBytes: 100,
    });
    assert.equal(grant.status, 200);

    const created = await erin.post("/api/software", {
      name: "配额软件",
      version: "1.0.0",
      storageId: privateId,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const softId = created.json.software.id;

    const first = await initUpload(erin, softId, 80);
    assert.equal(first.status, 200, JSON.stringify(first.json));

    // 上传 80 字节后剩 20，再要 50 应被拦
    const payload = Buffer.alloc(80, 7);
    const put = await fetch(first.json.url, { method: "PUT", body: payload });
    assert.equal(put.status, 200);
    const done = await erin.post(`/api/software/${softId}/versions/1.0.0/files/complete`, {
      reservationId: first.json.reservationId,
      storageKey: first.json.storageKey,
      fileName: first.json.fileName,
      originalFileName: "a.bin",
      size: 80,
      md5: "d41d8cd98f00b204e9800998ecf8427e",
    });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.quota.quotaBytes, 100);
    assert.equal(done.json.quota.usedBytes, 80);

    const second = await initUpload(erin, softId, 50);
    assert.equal(second.status, 403);
    assert.equal(second.json.error.code, "QUOTA_EXCEEDED");
    assert.match(second.json.error.message, /剩余/);
  });

  it("库里能看到已用和配额；改配额后立即生效", async () => {
    const me = await erin.get("/api/me");
    const store = me.json.storages.find((s: any) => s.id === privateId);
    assert.equal(store.quota.quotaBytes, 100);
    assert.equal(store.quota.usedBytes, 80);
    assert.equal(store.quota.unlimited, false);

    await admin.post(`/api/admin/storages/${privateId}/grants`, {
      userId: erinId,
      granted: true,
      quotaBytes: 1024,
    });
    const after = await erin.get("/api/me");
    assert.equal(after.json.storages.find((s: any) => s.id === privateId).quota.quotaBytes, 1024);

    const ok = await initUpload(erin, (await erin.get("/api/software")).json.items[0].id, 500);
    assert.equal(ok.status, 200);
  });

  it("创建和修改库都能改名，公共库由管理员改", async () => {
    const renamed = await admin.patch(`/api/storages/${privateId}`, { name: "改过名的私有库" });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.storage.name, "改过名的私有库");

    const pub = await admin.patch(`/api/storages/${publicId}`, { name: "团队公共库" });
    assert.equal(pub.status, 200);
    assert.equal(pub.json.storage.name, "团队公共库");

    const denied = await erin.patch(`/api/storages/${publicId}`, { name: "我也想改" });
    assert.equal(denied.status, 403);
  });
});
