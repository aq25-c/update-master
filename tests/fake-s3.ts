/**
 * 测试用内存 S3：实现 PUT/GET/HEAD/DELETE 和 ListObjectsV2。
 * 不校验签名（签名正确性由单元测试单独覆盖）。
 */
import { createServer } from "node:http";
import type { Server } from "node:http";
import { createHash } from "node:crypto";

export type FakeS3 = {
  server: Server;
  endpoint: string;
  objects: Map<string, Buffer>;
  requests: Array<{ method: string; url: string; auth: string; md5: string }>;
  cors: string[];
  close: () => Promise<void>;
};

export function startFakeS3(port = 0, opts: { corsFails?: boolean } = {}): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const requests: Array<{ method: string; url: string; auth: string; md5: string }> = [];
  const cors: string[] = [];

  const server = createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,PUT,HEAD,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Access-Control-Expose-Headers", "ETag,Content-Length");
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://localhost");
    const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ""));
    requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      auth: String(req.headers.authorization ?? ""),
      md5: String(req.headers["content-md5"] ?? ""),
    });

    const signed =
      req.headers.authorization?.startsWith("AWS4-HMAC-SHA256") ||
      url.searchParams.has("X-Amz-Signature");
    if (!signed) {
      res.statusCode = 403;
      res.end("<Error><Code>AccessDenied</Code><Message>missing sign</Message></Error>");
      return;
    }

    if (url.searchParams.has("cors")) {
      if (req.method === "PUT") {
        if (opts.corsFails) {
          res.statusCode = 403;
          res.setHeader("Content-Type", "application/xml");
          res.end("<Error><Code>AccessDenied</Code><Message>no PutBucketCors permission</Message></Error>");
          return;
        }
        cors.push(body.toString("utf8"));
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method === "GET") {
        if (!cors.length) {
          res.statusCode = 404;
          res.setHeader("Content-Type", "application/xml");
          res.end("<Error><Code>NoSuchCORSConfiguration</Code></Error>");
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/xml");
        res.end(cors[cors.length - 1]);
        return;
      }
    }

    if (req.method === "HEAD" && (url.pathname === "/" || url.pathname.endsWith("/"))) {
      res.statusCode = 200;
      res.end();
      return;
    }

    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const items = [...objects.entries()].filter(([k]) => k.startsWith(prefix));
      const contents = items
        .map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents>`)
        .join("");
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/xml");
      res.end(`<?xml version="1.0"?><ListBucketResult>${contents}</ListBucketResult>`);
      return;
    }

    if (req.method === "PUT") {
      objects.set(key, body);
      res.statusCode = 200;
      res.setHeader("ETag", `"${createHash("md5").update(body).digest("hex")}"`);
      res.end();
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const data = objects.get(key);
      if (!data) {
        res.statusCode = 404;
        res.end("<Error><Code>NoSuchKey</Code><Message>not found</Message></Error>");
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Length", String(data.length));
      if (req.method === "GET") res.end(data);
      else res.end();
      return;
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 400;
    res.end("bad request");
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        server,
        endpoint: `http://127.0.0.1:${port}`,
        objects,
        requests,
        cors,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
