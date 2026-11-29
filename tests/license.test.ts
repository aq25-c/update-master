import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { login, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeLicense } from "./fake-license.ts";
import type { FakeLicense } from "./fake-license.ts";

let app: App;
let fake: FakeLicense;
let admin: any;
let storageId = 0;
const softIds: string[] = [];

before(async () => {
  process.env.FREE_SOFTWARE_LIMIT = "3";
  process.env.FREE_VERSION_LIMIT = "2";
  fake = await startFakeLicense();
  app = await startApp();
  admin = (await login(app.base, "admin", "admin-pass-123")).client;
  const st = await admin.post("/api/storages", { name: "本地库", kind: "local", maxBytes: 50 * 1024 * 1024 });
  assert.equal(st.status, 201, JSON.stringify(st.json));
  storageId = st.json.storage.id;
});

after(async () => {
  await app.close();
  await fake.close();
});

describe("未激活限额", () => {
  it("默认未激活，额度 3 个软件 / 每软件 2 个版本", async () => {
    const res = await admin.get("/api/license");
    assert.equal(res.status, 200);
    assert.equal(res.json.license.activated, false);
    assert.equal(res.json.license.reason, "inactive");
    assert.deepEqual(res.json.license.limits, { software: 3, versions: 2 });
  });

  it("能建 3 个软件，第 4 个被拦", async () => {
    for (let i = 1; i <= 3; i++) {
      const res = await admin.post("/api/software", { name: `软件${i}`, version: "1.0.0", storageId });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      softIds.push(res.json.software.id);
    }
    const fourth = await admin.post("/api/software", { name: "软件4", version: "1.0.0", storageId });
    assert.equal(fourth.status, 403);
    assert.equal(fourth.json.error.code, "LICENSE_LIMIT");
    assert.match(fourth.json.error.message, /未激活最多 3 个软件/);
  });

  it("每个软件 2 个版本，第 3 个被拦", async () => {
    const second = await admin.post(`/api/software/${softIds[0]}/versions`, { version: "1.1.0" });
    assert.equal(second.status, 201, JSON.stringify(second.json));
    const third = await admin.post(`/api/software/${softIds[0]}/versions`, { version: "1.2.0" });
    assert.equal(third.status, 403);
    assert.equal(third.json.error.code, "LICENSE_LIMIT");
    assert.match(third.json.error.message, /每个软件最多 2 个版本/);
  });

  it("设备 ID 稳定", async () => {
    const a = await admin.get("/api/license");
    const b = await admin.get("/api/license");
    assert.equal(a.json.license.deviceId, b.json.license.deviceId);
    assert.ok(a.json.license.deviceId.length >= 16);
  });
});

describe("激活", () => {
  it("密码错时不放行", async () => {
    const res = await admin.post("/api/license/activate", {
      serverUrl: fake.url,
      username: "test",
      password: "wrong-pass",
      productCode: "2",
      moduleCode: "1",
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, "ACTIVATION_FAILED");
  });

  it("登录授权账号后激活，额度解除", async () => {
    const res = await admin.post("/api/license/activate", {
      serverUrl: fake.url,
      username: "test",
      password: "12345678",
      productCode: "2",
      moduleCode: "1",
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.license.activated, true);
    assert.equal(res.json.license.reason, "active");
    assert.equal(res.json.license.limits.software, null);
    assert.equal(res.json.license.licenseNo, "LIC-2026-00002");

    // 登录时带了设备号
    const loginCall = fake.calls.find((c) => c.path === "/api/v1/auth/login");
    assert.equal(loginCall?.body.product_code, "2");
    assert.ok(loginCall?.body.device_id);
  });

  it("激活后可以继续加软件和版本", async () => {
    const fourth = await admin.post("/api/software", { name: "软件4", version: "1.0.0", storageId });
    assert.equal(fourth.status, 201, JSON.stringify(fourth.json));

    const third = await admin.post(`/api/software/${softIds[0]}/versions`, { version: "1.2.0" });
    assert.equal(third.status, 201, JSON.stringify(third.json));
  });
});

describe("到期与吊销", () => {
  it("授权到期后回到限额", async () => {
    fake.mode.value = "expired";
    const hb = await admin.post("/api/license/heartbeat", {});
    assert.equal(hb.status, 200);
    assert.equal(hb.json.license.activated, false);
    assert.equal(hb.json.license.reason, "expired");
    assert.deepEqual(hb.json.license.limits, { software: 3, versions: 2 });

    const res = await admin.post("/api/software", { name: "软件5", version: "1.0.0", storageId });
    assert.equal(res.status, 403);
  });

  it("续费后重新激活恢复不限", async () => {
    fake.mode.value = "active";
    const res = await admin.post("/api/license/activate", {
      serverUrl: fake.url,
      username: "test",
      password: "12345678",
      productCode: "2",
      moduleCode: "1",
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.license.activated, true);

    const fifth = await admin.post("/api/software", { name: "软件5", version: "1.0.0", storageId });
    assert.equal(fifth.status, 201);
  });

  it("吊销后立刻降级", async () => {
    fake.mode.value = "revoked";
    const hb = await admin.post("/api/license/heartbeat", {});
    assert.equal(hb.status, 200);
    assert.equal(hb.json.license.activated, false);
    assert.equal(hb.json.license.reason, "revoked");
  });

  it("解除激活后清空授权", async () => {
    const res = await admin.del("/api/license");
    assert.equal(res.status, 200);
    assert.equal(res.json.license.activated, false);
    assert.equal(res.json.license.reason, "inactive");
  });
});
