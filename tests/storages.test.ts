import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let app: App;
let s3: FakeS3;

before(async () => {
  app = await startApp();
  s3 = await startFakeS3();
});
after(async () => {
  await app.close();
  await s3.close();
});

const base = () => ({
  name: "测试库",
  endpoint: s3.endpoint,
  region: "us-east-1",
  bucket: "updates",
  accessKey: "AKIDTEST",
  secretKey: "SECRETKEY-should-never-leak",
  prefix: "",
  publicUrl: s3.endpoint + "/updates",
  forcePathStyle: true,
});

describe("库管理", () => {
  it("创建库后 SecretKey 不回显，列表里只显示掩码", async () => {
    const { client } = await registerUser(app.base, "bob");
    const res = await client.post("/api/storages", base());
    assert.equal(res.status, 201);
    const storage = res.json.storage;
    assert.equal(storage.name, "测试库");
    assert.equal(storage.secretKey, "****");
    assert.equal(storage.isPublic, false);
    assert.equal(storage.quota.unlimited, true, "私有库不限配额");
    assert.ok(!JSON.stringify(res.json).includes("SECRETKEY"), "响应里不能出现明文密钥");

    const list = await client.get("/api/storages");
    assert.equal(list.status, 200);
    assert.equal(list.json.storages.length, 1);
    assert.ok(!JSON.stringify(list.json).includes("SECRETKEY"));
  });

  it("测试连接走真实签名请求", async () => {
    const { client } = await registerUser(app.base, "carol");
    const created = await client.post("/api/storages", base());
    const id = created.json.storage.id;
    const res = await client.post(`/api/storages/${id}/test`, {});
    assert.equal(res.status, 200);
    assert.equal(res.json.connected, true, JSON.stringify(res.json));
    assert.ok(s3.requests.some((r) => r.method === "HEAD" && r.auth.startsWith("AWS4-HMAC-SHA256")));
  });

  it("连接失败返回 connected=false，不抛 500", async () => {
    const { client } = await registerUser(app.base, "dave");
    const created = await client.post("/api/storages", { ...base(), endpoint: "http://127.0.0.1:1" });
    const id = created.json.storage.id;
    const res = await client.post(`/api/storages/${id}/test`, {});
    assert.equal(res.status, 200);
    assert.equal(res.json.connected, false);
  });

  it("用户之间看不到、改不了对方的库", async () => {
    const a = await registerUser(app.base, "erin");
    const b = await registerUser(app.base, "frank");
    const created = await a.client.post("/api/storages", base());
    const id = created.json.storage.id;

    const list = await b.client.get("/api/storages");
    assert.equal(list.json.storages.length, 0);

    const patch = await b.client.patch(`/api/storages/${id}`, { name: "被改了" });
    assert.equal(patch.status, 403);

    const del = await b.client.del(`/api/storages/${id}`);
    assert.equal(del.status, 403);
  });

  it("设为默认库后 /api/me 返回 defaultStorageId", async () => {
    const { client } = await registerUser(app.base, "grace");
    const created = await client.post("/api/storages", base());
    const id = created.json.storage.id;
    const res = await client.post(`/api/storages/${id}/default`, {});
    assert.equal(res.status, 200);
    const me = await client.get("/api/me");
    assert.equal(me.json.defaultStorageId, id);
  });

  it("读取 software-list.json；没有该文件时返回空列表", async () => {
    const { client } = await registerUser(app.base, "heidi");
    const created = await client.post("/api/storages", base());
    const id = created.json.storage.id;

    const empty = await client.get(`/api/storages/${id}/software`);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.items, []);
    assert.equal(empty.json.empty, true);

    s3.objects.set(
      "software-list.json",
      Buffer.from(JSON.stringify([{ id: "S1001", name: "示例工具", version: "1.0.0", configUrl: "configs/S1001.json" }])),
    );
    const list = await client.get(`/api/storages/${id}/software`);
    assert.equal(list.json.items.length, 1);
    assert.equal(list.json.items[0].name, "示例工具");
  });

  it("删除库成功；管理员才能创建公共库", async () => {
    const { client } = await registerUser(app.base, "ivan");
    const created = await client.post("/api/storages", base());
    const id = created.json.storage.id;
    const del = await client.del(`/api/storages/${id}`);
    assert.equal(del.status, 200);

    const denied = await client.post("/api/storages", { ...base(), name: "公共", isPublic: true });
    assert.equal(denied.status, 403);
  });
});
