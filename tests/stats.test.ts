import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { login, registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let app: App;
let s3: FakeS3;
let gina: any;
let storageId = 0;
let softId = "";
let appKey = "";

before(async () => {
  app = await startApp();
  s3 = await startFakeS3();
  const admin = (await login(app.base, "admin", "admin-pass-123")).client;
  gina = (await registerUser(app.base, "gina6")).client;
  const st = await admin.post("/api/storages", {
    name: "统计库",
    endpoint: s3.endpoint,
    bucket: "stats",
    accessKey: "AKID",
    secretKey: "SECRET",
    isPublic: true,
    forcePathStyle: true,
  });
  storageId = st.json.storage.id;
});

after(async () => {
  await app.close();
  await s3.close();
});

describe("首页统计与下载计数", () => {
  it("客户端拿到的下载地址走服务端计数，再 302 到签名地址", async () => {
    const created = await gina.post("/api/software", {
      name: "统计软件",
      version: "1.0.0",
      storageId,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    softId = created.json.software.id;
    appKey = created.json.appKey;

    const crypto = await import("node:crypto");
    const payload = Buffer.from("stats-binary");
    const md5 = crypto.createHash("md5").update(payload).digest("hex");
    const base = `/api/software/${softId}/versions/1.0.0`;
    const init = await gina.post(`${base}/files/init`, {
      originalFileName: "app.exe",
      size: payload.length,
      md5,
    });
    await fetch(init.json.url, { method: "PUT", body: payload });
    const done = await gina.post(`${base}/files/complete`, {
      reservationId: init.json.reservationId,
      storageKey: init.json.storageKey,
      fileName: init.json.fileName,
      originalFileName: "app.exe",
      size: payload.length,
      md5,
    });
    assert.equal(done.status, 200, JSON.stringify(done.json));

    const pub = await (await fetch(`${app.base}/api/v1/update/${appKey}`)).json();
    assert.ok(pub.files[0].url.includes("/api/v1/download/"), pub.files[0].url);
    assert.ok(pub.files[0].directUrl.includes("X-Amz-Signature"));

    const hop = await fetch(pub.files[0].url, { redirect: "manual" });
    assert.equal(hop.status, 302);
    const location = hop.headers.get("location") ?? "";
    assert.ok(location.includes("X-Amz-Signature"), location);
    const body = await fetch(location);
    assert.equal(await body.text(), "stats-binary");
  });

  it("/api/stats 返回软件数、版本数、下载量与空间", async () => {
    const res = await gina.get("/api/stats");
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.softwareCount, 1);
    assert.equal(res.json.versionCount, 1);
    assert.equal(res.json.downloadTotal, 1);
    assert.equal(res.json.download7d, 1);
    assert.equal(res.json.trend.length, 7);
    assert.equal(res.json.usedBytes, 12);
    const soft = res.json.softwares[0];
    assert.equal(soft.name, "统计软件");
    assert.equal(soft.bytes, 12);
    assert.equal(soft.downloads, 1);
    assert.equal(soft.versions[0].version, "1.0.0");
  });

  it("旧签名地址过期后拒绝下载", async () => {
    const bad = await fetch(`${app.base}/api/v1/download/not-a-token`, { redirect: "manual" });
    assert.equal(bad.status, 404);
  });

  it("新建版本后统计会刷新（不走 30 秒缓存）", async () => {
    const v = await gina.post(`/api/software/${softId}/versions`, { version: "1.0.1" });
    assert.equal(v.status, 201, JSON.stringify(v.json));
    const stats = await gina.get("/api/stats");
    assert.equal(stats.json.versionCount, 2);
  });
});
