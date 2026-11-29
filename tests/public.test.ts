import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";
import { S3Client } from "../src/store/s3.ts";

let app: App;
let s3: FakeS3;
let slug = "";
let appKey = "";

before(async () => {
  app = await startApp();
  s3 = await startFakeS3();
  const { client } = await registerUser(app.base, "pubuser");
  const created = await client.post("/api/storages", {
    name: "发布库",
    endpoint: s3.endpoint,
    region: "us-east-1",
    bucket: "bucket",
    accessKey: "AKID",
    secretKey: "SECRET",
    prefix: "apps",
    publicUrl: "",
    forcePathStyle: true,
  });
  slug = created.json.storage.slug;
  appKey = `${slug}-S1001`;

  const s3c = new S3Client({
    endpoint: s3.endpoint,
    region: "us-east-1",
    bucket: "bucket",
    accessKey: "AKID",
    secretKey: "SECRET",
    prefix: "apps",
    forcePathStyle: true,
  });
  await s3c.put(
    "software-list.json",
    JSON.stringify([{ id: "S1001", name: "示例工具", version: "1.2.3", configUrl: "configs/S1001.json" }]),
    "application/json",
  );
  await s3c.put(
    "configs/S1001.json",
    JSON.stringify({
      softwareId: "S1001",
      name: "示例工具",
      version: "1.2.3",
      log: "修复了若干问题",
      styleType: 1,
      files: [
        {
          fileName: "bin/setup",
          originalFileName: "setup.exe",
          size: 12,
          md5: "d41d8cd98f00b204e9800998ecf8427e",
          active: true,
          selfExtract: false,
          storageKey: "UPdate/S1001/bin/setup",
        },
        {
          fileName: "bin/old",
          originalFileName: "old.exe",
          size: 3,
          active: false,
          storageKey: "UPdate/S1001/bin/old",
        },
      ],
    }),
    "application/json",
  );
  await s3c.put("UPdate/S1001/bin/setup", "hello world!");
  await s3c.put("UPdate/S1001/bin/old", "old");
});

after(async () => {
  await app.close();
  await s3.close();
});

describe("客户端更新接口（桶保持私有）", () => {
  it("不登录即可用程序标识拿到版本与预签名地址", async () => {
    const res = await fetch(`${app.base}/api/v1/update/${appKey}`);
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.software.id, "S1001");
    assert.equal(json.software.version, "1.2.3");
    assert.equal(json.software.styleType, 1);
    assert.equal(json.software.log, "修复了若干问题");
    assert.equal(json.expiresIn > 0, true);
  });

  it("只返回启用的文件，地址是预签名而不是公开直链", async () => {
    const json = await (await fetch(`${app.base}/api/v1/update/${appKey}`)).json();
    assert.equal(json.files.length, 1);
    const file = json.files[0];
    assert.equal(file.name, "setup.exe");
    assert.equal(file.path, "bin/setup");
    assert.equal(file.active, true);
    assert.equal(file.selfExtracting, false);
    assert.ok(file.url.includes("/api/v1/download/"), file.url);
    const direct = new URL(file.directUrl);
    assert.equal(direct.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    assert.match(direct.searchParams.get("X-Amz-Signature") ?? "", /^[0-9a-f]{64}$/);
    assert.ok(direct.pathname.includes("/apps/UPdate/S1001/bin/setup"), direct.pathname);
  });

  it("预签名地址真的能下载到文件（私桶语义）", async () => {
    const json = await (await fetch(`${app.base}/api/v1/update/${appKey}`)).json();
    const res = await fetch(json.files[0].url);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "hello world!");
  });

  it("老客户端兼容接口返回原结构，地址换成签名", async () => {
    const json = await (await fetch(`${app.base}/api/v1/config/${appKey}`)).json();
    assert.equal(json.ok, true);
    assert.equal(json.config.files.length, 2);
    const inactive = json.config.files.find((f: { active: boolean }) => f.active === false);
    assert.ok(inactive.downloadUrl.includes("/api/v1/download/"));
    assert.ok(inactive.directUrl.includes("X-Amz-Signature"));
  });

  it("标识不存在 / 格式不对都返回 404，并提示格式", async () => {
    const missing = await fetch(`${app.base}/api/v1/update/${slug}-S9999`);
    assert.equal(missing.status, 404);
    const bad = await fetch(`${app.base}/api/v1/update/notakey`);
    assert.equal(bad.status, 404);
    const body = await bad.json();
    assert.equal(body.error.code, "BAD_APP_KEY");
    assert.match(body.error.message, /库标识-软件ID/);
  });
});
