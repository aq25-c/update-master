import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { login, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";

let app: App;
let admin: any;
let storageId = 0;
let slug = "";
let softId = "";
let appKey = "";

before(async () => {
  app = await startApp();
  admin = (await login(app.base, "admin", "admin-pass-123")).client;
  const st = await admin.post("/api/storages", {
    name: "本地库",
    kind: "local",
    maxBytes: 2 * 1024 * 1024,
  });
  assert.equal(st.status, 201, JSON.stringify(st.json));
  storageId = st.json.storage.id;
  slug = st.json.storage.slug;
});

after(async () => {
  await app.close();
});

async function upload(text: string) {
  const data = Buffer.from(text);
  const crypto = await import("node:crypto");
  const md5 = crypto.createHash("md5").update(data).digest("hex");
  const base = `/api/software/${softId}/versions/1.0.0`;
  const init = await admin.post(`${base}/files/init`, {
    originalFileName: "setup.exe",
    size: data.length,
    md5,
  });
  assert.equal(init.status, 200, JSON.stringify(init.json));
  const put = await fetch(app.base + init.json.url, { method: "PUT", body: data });
  assert.equal(put.status, 200);
  const done = await admin.post(`${base}/files/complete`, {
    reservationId: init.json.reservationId,
    storageKey: init.json.storageKey,
    fileName: init.json.fileName,
    originalFileName: "setup.exe",
    size: data.length,
    md5,
  });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  return done.json;
}

describe("本地库", () => {
  it("管理员可建本地库，目录按库编码生成", async () => {
    const me = await admin.get("/api/me");
    const store = me.json.storages.find((s: any) => s.id === storageId);
    assert.equal(store.kind, "local");
    assert.equal(store.quota.quotaBytes, 2 * 1024 * 1024);
    const dir = join(process.env.DATA_DIR!, "local", slug);
    assert.equal(existsSync(dir), true, dir);
  });

  it("上传走服务端直传，文件真的落在本地目录", async () => {
    const created = await admin.post("/api/software", {
      name: "本地软件",
      version: "1.0.0",
      storageId,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    softId = created.json.software.id;
    appKey = created.json.appKey;

    const done = await upload("local-binary-content");
    assert.equal(done.file.size, 20);

    const onDisk = join(process.env.DATA_DIR!, "local", slug, done.file.storageKey);
    assert.equal(existsSync(onDisk), true, onDisk);
    assert.equal(readFileSync(onDisk, "utf8"), "local-binary-content");
  });

  it("客户端接口返回本地下载地址，能取到文件", async () => {
    const pub = await (await fetch(`${app.base}/api/v1/update/${appKey}`)).json();
    assert.equal(pub.files.length, 1);
    assert.ok(pub.files[0].url.includes("/api/v1/download/"));
    const res = await fetch(pub.files[0].url);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "local-binary-content");
  });

  it("超过本地库容量在上传前拦截", async () => {
    const base = `/api/software/${softId}/versions/1.0.0`;
    const res = await admin.post(`${base}/files/init`, {
      originalFileName: "huge.bin",
      size: 3 * 1024 * 1024,
      md5: "d41d8cd98f00b204e9800998ecf8427e",
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, "QUOTA_EXCEEDED");
  });

  it("普通用户不能建本地库", async () => {
    const { registerUser } = await import("./helpers.ts");
    const user = (await registerUser(app.base, "localuser")).client;
    const res = await user.post("/api/storages", { name: "我的本地库", kind: "local", maxBytes: 1024 * 1024 });
    assert.equal(res.status, 403);
  });
});
