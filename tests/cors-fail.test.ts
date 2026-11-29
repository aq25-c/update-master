import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { login, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let app: App;
let fake: FakeS3;
let admin: any;
let storageId = 0;

before(async () => {
  fake = await startFakeS3(0, { corsFails: true });
  app = await startApp();
  admin = (await login(app.base, "admin", "admin-pass-123")).client;
  const st = await admin.post("/api/storages", {
    name: "拒绝 CORS 的库",
    endpoint: fake.endpoint,
    bucket: "updates",
    accessKey: "AKID",
    secretKey: "SECRET",
    forcePathStyle: true,
  });
  storageId = st.json.storage.id;
});

after(async () => {
  await app.close();
  await fake.close();
});

describe("CORS 自动设置失败", () => {
  it("返回 400 并明确提示需要手动设置", async () => {
    const res = await admin.post(`/api/storages/${storageId}/cors`, { origin: "http://127.0.0.1:9000" });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "CORS_FAILED");
    const msg = res.json.error.message as string;
    assert.ok(msg.includes("自动设置 CORS 失败"), msg);
    assert.ok(msg.includes("需要手动设置"), msg);
    assert.ok(msg.includes("AccessDenied"), msg);
  });

  it("失败时不写入任何规则", async () => {
    assert.equal(fake.cors.length, 0);
  });
});
