import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { login, registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let app: App;
let fake: FakeS3;
let admin: any;
let storageId = 0;

before(async () => {
  fake = await startFakeS3();
  app = await startApp();
  admin = (await login(app.base, "admin", "admin-pass-123")).client;
  const st = await admin.post("/api/storages", {
    name: "S3 库",
    endpoint: fake.endpoint,
    bucket: "updates",
    accessKey: "AKID",
    secretKey: "SECRET",
    forcePathStyle: true,
  });
  assert.equal(st.status, 201, JSON.stringify(st.json));
  storageId = st.json.storage.id;
});

after(async () => {
  await app.close();
  await fake.close();
});

describe("一键写 CORS", () => {
  it("写入桶级 CORS，规则带当前后台来源和全部方法", async () => {
    const res = await admin.post(`/api/storages/${storageId}/cors`, { origin: "http://192.168.1.10:8877" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.origin, "http://192.168.1.10:8877");
    assert.equal(fake.cors.length, 1);
    const xml = fake.cors[0];
    assert.ok(xml.includes("<AllowedOrigin>http://192.168.1.10:8877</AllowedOrigin>"), xml);
    for (const m of ["GET", "POST", "PUT", "DELETE", "HEAD"]) {
      assert.ok(xml.includes(`<AllowedMethod>${m}</AllowedMethod>`), m);
    }
    assert.ok(xml.includes("<ExposeHeader>ETag</ExposeHeader>"));
    assert.ok(xml.includes("<ExposeHeader>x-oss-request-id</ExposeHeader>"));
    assert.ok(xml.includes("<MaxAgeSeconds>1</MaxAgeSeconds>"));
  });

  it("请求带 Content-MD5（S3 规范要求），并能读回现有规则", async () => {
    const put = fake.requests.filter((r) => r.method === "PUT" && r.url.includes("cors="));
    assert.ok(put.length >= 1);
    assert.match(put[put.length - 1].md5, /^[A-Za-z0-9+/]{22}==$/);

    const got = await admin.get(`/api/storages/${storageId}/cors`);
    assert.equal(got.status, 200, JSON.stringify(got.json));
    assert.ok(String(got.json.cors).includes("http://192.168.1.10:8877"));
  });

  it("来源格式不对直接拒绝", async () => {
    const res = await admin.post(`/api/storages/${storageId}/cors`, { origin: "192.168.1.10" });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "BAD_ORIGIN");
  });

  it("别人的库不能改 CORS", async () => {
    const carol = (await registerUser(app.base, "corsuser")).client;
    const res = await carol.post(`/api/storages/${storageId}/cors`, { origin: "http://evil.local" });
    assert.equal(res.status, 403);
  });

  it("本地库提示不需要 CORS", async () => {
    const st = await admin.post("/api/storages", { name: "本地", kind: "local", maxBytes: 1024 * 1024 });
    const res = await admin.post(`/api/storages/${st.json.storage.id}/cors`, { origin: "http://a.local" });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "NOT_NEEDED");
  });

  it("写 CORS 会记审计", async () => {
    const audit = await admin.get("/api/admin/audit?limit=50");
    const actions = audit.json.items.map((x: any) => x.action);
    assert.ok(actions.includes("storage.cors"), actions.join(","));
  });
});
