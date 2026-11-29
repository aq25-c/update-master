import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { S3Client } from "../src/store/s3.ts";
import { startFakeS3 } from "./fake-s3.ts";
import type { FakeS3 } from "./fake-s3.ts";

let fake: FakeS3;
before(async () => {
  fake = await startFakeS3();
});
after(async () => {
  await fake.close();
});

function client(prefix = "") {
  return new S3Client({
    endpoint: fake.endpoint,
    region: "us-east-1",
    bucket: "bucket",
    accessKey: "AKID",
    secretKey: "SECRET",
    prefix,
    forcePathStyle: true,
  });
}

describe("S3 客户端", () => {
  it("fullKey 幂等地补前缀", () => {
    const c = client("updates");
    assert.equal(c.fullKey("a.txt"), "updates/a.txt");
    assert.equal(c.fullKey("updates/a.txt"), "updates/a.txt");
    assert.equal(c.fullKey("/updates/a.txt"), "updates/a.txt");
    assert.equal(client().fullKey("a.txt"), "a.txt");
  });

  it("预签名 URL 含签名、有效期和凭证", () => {
    const url = new URL(client().presignGet("UPdate/S1/a", 3600));
    assert.equal(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    assert.equal(url.searchParams.get("X-Amz-Expires"), "3600");
    assert.match(url.searchParams.get("X-Amz-Credential") ?? "", /AKID\/\d{8}\/us-east-1\/s3\/aws4_request/);
    assert.match(url.searchParams.get("X-Amz-Signature") ?? "", /^[0-9a-f]{64}$/);
    assert.ok(url.pathname.startsWith("/bucket/"));
  });

  it("有效期被限制在 60 秒到 7 天之间", () => {
    const short = new URL(client().presignGet("k", 1));
    assert.equal(short.searchParams.get("X-Amz-Expires"), "60");
    const long = new URL(client().presignGet("k", 999999));
    assert.equal(long.searchParams.get("X-Amz-Expires"), "604800");
  });

  it("PUT/GET/HEAD/DELETE 走通（带前缀）", async () => {
    const c = client("apps");
    await c.put("UPdate/S1/readme", "hello", "text/plain");
    assert.ok(fake.objects.has("apps/UPdate/S1/readme"));
    assert.equal(await c.getText("UPdate/S1/readme"), "hello");
    assert.deepEqual(await c.head("UPdate/S1/readme"), { size: 5 });
    await c.delete("UPdate/S1/readme");
    assert.equal(await c.getText("UPdate/S1/readme"), null);
    assert.equal(await c.head("UPdate/S1/readme"), null);
  });

  it("list 解析 XML 并返回大小", async () => {
    const c = client("list");
    await c.put("a/one", "12345");
    await c.put("a/two", "678");
    const items = await c.list("a/");
    assert.equal(items.length, 2);
    const one = items.find((i) => i.key === "list/a/one");
    assert.equal(one?.size, 5);
  });

  it("每个请求都带 AWS4 签名和 payload 哈希", async () => {
    const c = client();
    await c.put("signed", "x");
    const last = fake.requests[fake.requests.length - 1];
    assert.match(last.auth, /^AWS4-HMAC-SHA256 Credential=AKID\//);
    assert.match(last.auth, /SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date/);
  });

  it("HEAD 桶成功；连接失败抛 S3Error", async () => {
    await client().test();
    const bad = new S3Client({
      endpoint: "http://127.0.0.1:65534",
      region: "us-east-1",
      bucket: "b",
      accessKey: "a",
      secretKey: "b",
      forcePathStyle: true,
    });
    await assert.rejects(() => bad.test(), /连接存储失败|ECONNREFUSED/);
  });
});
