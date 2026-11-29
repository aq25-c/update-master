import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { login, registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let app: App;
let s3: FakeS3;
let admin: Awaited<ReturnType<typeof login>>["client"];
let storageId = 0;
let userId = 0;

before(async () => {
  app = await startApp();
  s3 = await startFakeS3();
  admin = (await login(app.base, "admin", "admin-pass-123")).client;
  const created = await admin.post("/api/storages", {
    name: "配额库",
    endpoint: s3.endpoint,
    bucket: "b",
    accessKey: "AKID",
    secretKey: "SECRET",
    isPublic: true,
    forcePathStyle: true,
  });
  storageId = created.json.storage.id;
  const alice = await registerUser(app.base, "quota-alice");
  userId = alice.user.id;
});

after(async () => {
  await app.close();
  await s3.close();
});

describe("管理员配额与审计", () => {
  it("公共库按人显示配额与用量", async () => {
    const res = await admin.get("/api/admin/quotas");
    assert.equal(res.status, 200);
    const store = res.json.storages.find((s: { id: number }) => s.id === storageId);
    assert.ok(store);
    assert.equal(store.defaultQuotaBytes, 1024 * 1024 * 1024);
    const row = store.users.find((u: { userId: number }) => u.userId === userId);
    assert.equal(row.quotaBytes, 1024 * 1024 * 1024);
    assert.equal(row.usedBytes, 0);
  });

  it("改默认配额和单独配额都生效", async () => {
    const def = await admin.patch("/api/admin/quotas", {
      storageId,
      userId: 0,
      quotaBytes: 2 * 1024 * 1024 * 1024,
    });
    assert.equal(def.status, 200);

    const one = await admin.patch("/api/admin/quotas", {
      storageId,
      userId,
      quotaBytes: 50 * 1024 * 1024,
    });
    assert.equal(one.status, 200);

    const res = await admin.get(`/api/admin/quotas?storageId=${storageId}`);
    const store = res.json.storages[0];
    assert.equal(store.defaultQuotaBytes, 2 * 1024 * 1024 * 1024);
    assert.equal(store.users.find((u: { userId: number }) => u.userId === userId).quotaBytes, 50 * 1024 * 1024);
  });

  it("普通用户不能看也不能改配额，但自己的 /api/me 会反映新配额", async () => {
    const alice = (await login(app.base, "quota-alice", "password-123")).client;
    const denied = await alice.get("/api/admin/quotas");
    assert.equal(denied.status, 403);
    const deniedPatch = await alice.patch("/api/admin/quotas", { storageId, userId: 0, quotaBytes: 1 });
    assert.equal(deniedPatch.status, 403);

    const me = await alice.get("/api/me");
    const store = me.json.storages.find((s: { id: number }) => s.id === storageId);
    assert.equal(store.quota.quotaBytes, 50 * 1024 * 1024);
  });

  it("私有库不能设配额", async () => {
    const privateStore = await admin.post("/api/storages", {
      name: "私有",
      endpoint: s3.endpoint,
      bucket: "p",
      accessKey: "AKID",
      secretKey: "SECRET",
      forcePathStyle: true,
    });
    const res = await admin.patch("/api/admin/quotas", {
      storageId: privateStore.json.storage.id,
      userId: 0,
      quotaBytes: 100,
    });
    assert.equal(res.status, 400);
  });

  it("配额变更写入审计，管理员能查到", async () => {
    const res = await admin.get("/api/admin/audit?limit=50");
    assert.equal(res.status, 200);
    const item = res.json.items.find((r: { action: string }) => r.action === "quota.set");
    assert.ok(item, "应有一条 quota.set 审计");
    assert.equal(item.detail.to, 50 * 1024 * 1024);
  });
});
