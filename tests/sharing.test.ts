import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { login, registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let app: App;
let s3: FakeS3;
let admin: any;
let carol: any;
let carolId = 0;
let privateId = 0;
let publicId = 0;
let softId = "";
let appKey = "";

before(async () => {
  app = await startApp();
  s3 = await startFakeS3();
  admin = (await login(app.base, "admin", "admin-pass-123")).client;
  const carolReg = await registerUser(app.base, "carol4");
  carol = carolReg.client;
  carolId = carolReg.user.id;

  const priv = await admin.post("/api/storages", {
    name: "管理员私有库",
    endpoint: s3.endpoint,
    bucket: "private",
    accessKey: "AKID",
    secretKey: "SECRET",
    forcePathStyle: true,
  });
  privateId = priv.json.storage.id;

  const pub = await admin.post("/api/storages", {
    name: "公共库",
    endpoint: s3.endpoint,
    bucket: "public",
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

describe("库授权与版本换库", () => {
  it("未授权的私有库看不到；授权后可以用", async () => {
    const before = await carol.get("/api/me");
    assert.equal(before.json.storages.some((s: any) => s.id === privateId), false);

    const grant = await admin.post(`/api/admin/storages/${privateId}/grants`, {
      userId: carolId,
      granted: true,
    });
    assert.equal(grant.status, 200);

    const after = await carol.get("/api/me");
    const store = after.json.storages.find((s: any) => s.id === privateId);
    assert.ok(store, "授权后应该能看到");
    assert.equal(store.access, "granted");
  });

  it("在授权库里建软件、传文件，客户端能下载", async () => {
    const created = await carol.post("/api/software", {
      name: "私有库软件",
      version: "1.0.0",
      storageId: privateId,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    softId = created.json.software.id;
    appKey = created.json.appKey;

    const crypto = await import("node:crypto");
    const payload = Buffer.from("private-storage-file");
    const md5 = crypto.createHash("md5").update(payload).digest("hex");
    const base = `/api/software/${softId}/versions/1.0.0`;
    const init = await carol.post(`${base}/files/init`, {
      originalFileName: "setup.exe",
      size: payload.length,
      md5,
    });
    assert.equal(init.status, 200, JSON.stringify(init.json));
    const put = await fetch(init.json.url, { method: "PUT", body: payload });
    assert.equal(put.status, 200);
    const done = await carol.post(`${base}/files/complete`, {
      reservationId: init.json.reservationId,
      storageKey: init.json.storageKey,
      fileName: init.json.fileName,
      originalFileName: "setup.exe",
      size: payload.length,
      md5,
    });
    assert.equal(done.status, 200, JSON.stringify(done.json));

    const pub = await (await fetch(`${app.base}/api/v1/update/${appKey}`)).json();
    assert.equal(pub.files.length, 1);
    assert.equal(await (await fetch(pub.files[0].url)).text(), "private-storage-file");
  });

  it("取消授权后：软件标记不可用，不能直接建新版本", async () => {
    await admin.post(`/api/admin/storages/${privateId}/grants`, { userId: carolId, granted: false });

    const me = await carol.get("/api/me");
    assert.equal(me.json.storages.some((s: any) => s.id === privateId), false);

    const detail = await carol.get(`/api/software/${softId}`);
    assert.equal(detail.json.software.storageRevoked, true);

    const denied = await carol.post(`/api/software/${softId}/versions`, { version: "2.0.0" });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, "STORAGE_REVOKED");
  });

  it("换库时不能复制旧文件，必须全新上传", async () => {
    const res = await carol.post(`/api/software/${softId}/versions`, {
      version: "2.0.0",
      storageId: publicId,
      copyFrom: "1.0.0",
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "CROSS_STORAGE_COPY");
  });

  it("选择新库建版本成功，旧版本文件仍可下载", async () => {
    const res = await carol.post(`/api/software/${softId}/versions`, {
      version: "2.0.0",
      storageId: publicId,
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.config.files.length, 0);
    assert.equal(res.json.storage.id, publicId);

    const latest = await (await fetch(`${app.base}/api/v1/update/${appKey}`)).json();
    assert.equal(latest.software.version, "2.0.0");

    const old = await (await fetch(`${app.base}/api/v1/update/${appKey}?version=1.0.0`)).json();
    assert.equal(old.software.version, "1.0.0");
    assert.equal(await (await fetch(old.files[0].url)).text(), "private-storage-file");
  });

  it("新版本上传走新库，配额算在新库上", async () => {
    const crypto = await import("node:crypto");
    const payload = Buffer.from("new-storage-binary");
    const md5 = crypto.createHash("md5").update(payload).digest("hex");
    const base = `/api/software/${softId}/versions/2.0.0`;
    const init = await carol.post(`${base}/files/init`, {
      originalFileName: "setup2.exe",
      size: payload.length,
      md5,
    });
    assert.equal(init.status, 200, JSON.stringify(init.json));
    await fetch(init.json.url, { method: "PUT", body: payload });
    const done = await carol.post(`${base}/files/complete`, {
      reservationId: init.json.reservationId,
      storageKey: init.json.storageKey,
      fileName: init.json.fileName,
      originalFileName: "setup2.exe",
      size: payload.length,
      md5,
    });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.quota.usedBytes, payload.length);
  });

  it("授权变更写审计", async () => {
    const res = await admin.get("/api/admin/audit?limit=100");
    const actions = res.json.items.map((r: any) => r.action);
    assert.ok(actions.includes("storage.grant"));
    assert.ok(actions.includes("storage.revoke"));
  });
});
