/**
 * 极简 S3 客户端：SigV4 签名 + 常用操作 + 预签名下载。
 * 只用 node:crypto / fetch，零依赖。
 */
import { createHash, createHmac } from "node:crypto";

export type S3Config = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  prefix?: string;
  forcePathStyle?: boolean;
};

export class S3Error extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "S3Error";
    this.status = status;
    this.code = code;
  }
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** 路径按段编码，保留斜杠 */
function encodePath(path: string): string {
  return path
    .split("/")
    .map((seg) => rfc3986(seg))
    .join("/");
}

function amzDate(now: Date): { date: string; stamp: string } {
  const iso = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return { date: iso.slice(0, 8), stamp: iso };
}

export class S3Client {
  private cfg: Required<S3Config>;
  private base: URL;

  constructor(cfg: S3Config) {
    this.cfg = {
      endpoint: cfg.endpoint.replace(/\/+$/, ""),
      region: cfg.region || "us-east-1",
      bucket: cfg.bucket,
      accessKey: cfg.accessKey,
      secretKey: cfg.secretKey,
      prefix: (cfg.prefix ?? "").replace(/^\/+|\/+$/g, ""),
      forcePathStyle: cfg.forcePathStyle !== false,
    };
    this.base = new URL(this.cfg.endpoint);
  }

  /** 把外部 key 补上库前缀（幂等） */
  fullKey(key: string): string {
    const clean = key.replace(/^\/+/, "");
    const p = this.cfg.prefix;
    if (!p) return clean;
    return clean === p || clean.startsWith(`${p}/`) ? clean : `${p}/${clean}`;
  }

  private target(pathKey: string, bucket = this.cfg.bucket): { protocol: string; host: string; path: string } {
    const protocol = this.base.protocol;
    if (this.cfg.forcePathStyle) {
      return { protocol, host: this.base.host, path: `/${bucket}/${encodePath(pathKey)}` };
    }
    return { protocol, host: `${bucket}.${this.base.host}`, path: `/${encodePath(pathKey)}` };
  }

  private sign(
    method: string,
    path: string,
    host: string,
    query: Record<string, string>,
    headers: Record<string, string>,
    payloadHash: string,
    now: Date,
  ): string {
    const { date, stamp } = amzDate(now);
    const signedHeaderNames = Object.keys(headers)
      .map((h) => h.toLowerCase())
      .sort();
    const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h].trim()}\n`).join("");
    const signedHeaders = signedHeaderNames.join(";");

    const canonicalQuery = Object.keys(query)
      .sort()
      .map((k) => `${rfc3986(k)}=${rfc3986(query[k])}`)
      .join("&");

    const canonicalRequest = [
      method,
      path || "/",
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const scope = `${date}/${this.cfg.region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256hex(canonicalRequest)].join("\n");

    const kDate = hmac(`AWS4${this.cfg.secretKey}`, date);
    const kRegion = hmac(kDate, this.cfg.region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

    return `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  }

  private async request(
    method: string,
    key: string,
    opts: {
      body?: Buffer | string;
      contentType?: string;
      query?: Record<string, string>;
      extraHeaders?: Record<string, string>;
      bucketLevel?: boolean;
    } = {},
  ): Promise<Response> {
    const fullKey = opts.bucketLevel ? "" : this.fullKey(key);
    const { protocol, host, path } = this.target(fullKey);
    const canonicalQuery = Object.keys(opts.query ?? {})
      .sort()
      .map((k) => `${rfc3986(k)}=${rfc3986((opts.query ?? {})[k])}`)
      .join("&");
    const url = new URL(`${protocol}//${host}${path}${canonicalQuery ? `?${canonicalQuery}` : ""}`);

    const bodyBuf = opts.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf8");
    const payloadHash = bodyBuf.length ? sha256hex(bodyBuf) : EMPTY_SHA256;
    const now = new Date();
    const { stamp } = amzDate(now);

    const headers: Record<string, string> = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": stamp,
    };
    if (opts.contentType) headers["content-type"] = opts.contentType;
    for (const [k, v] of Object.entries(opts.extraHeaders ?? {})) headers[k.toLowerCase()] = v;

    const auth = this.sign(method, path, host, opts.query ?? {}, headers, payloadHash, now);
    const finalHeaders: Record<string, string> = { ...headers, authorization: auth };
    delete finalHeaders.host;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      return await fetch(url, {
        method,
        headers: finalHeaders,
        body: method === "GET" || method === "HEAD" ? undefined : bodyBuf,
        signal: controller.signal,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new S3Error(0, "NETWORK", `连接存储失败：${reason}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async fail(res: Response): Promise<never> {
    const text = await res.text().catch(() => "");
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? `HTTP_${res.status}`;
    const msg = /<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? res.statusText;
    throw new S3Error(res.status, code, `${res.status} ${msg}`);
  }

  async headBucket(): Promise<void> {
    const { protocol, host } = this.target("");
    const path = this.cfg.forcePathStyle ? `/${this.cfg.bucket}/` : "/";
    const url = new URL(`${protocol}//${host}${path}`);
    const now = new Date();
    const { stamp } = amzDate(now);
    const headers: Record<string, string> = { host, "x-amz-content-sha256": EMPTY_SHA256, "x-amz-date": stamp };
    const auth = this.sign("HEAD", path, host, {}, headers, EMPTY_SHA256, now);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "HEAD",
        headers: { "x-amz-content-sha256": EMPTY_SHA256, "x-amz-date": stamp, authorization: auth },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new S3Error(0, "NETWORK", `连接存储失败：${reason}`);
    }
    if (!res.ok) await this.fail(res);
  }

  async list(prefix = "", maxKeys = 1000): Promise<Array<{ key: string; size: number; lastModified: string }>> {
    const page = await this.listPage(prefix, { maxKeys });
    return page.items;
  }

  /** 分页列出，返回下一页 token（用于删整个目录） */
  async listPage(
    prefix = "",
    opts: { maxKeys?: number; token?: string } = {},
  ): Promise<{ items: Array<{ key: string; size: number; lastModified: string }>; nextToken: string | null }> {
    const p = this.cfg.prefix ? this.fullKey(prefix) : prefix;
    const query: Record<string, string> = {
      "list-type": "2",
      prefix: p,
      "max-keys": String(opts.maxKeys ?? 1000),
    };
    if (opts.token) query["continuation-token"] = opts.token;
    const res = await this.request("GET", "", { query });
    if (!res.ok) await this.fail(res);
    const xml = await res.text();
    const out: Array<{ key: string; size: number; lastModified: string }> = [];
    const re = /<Contents>([\s\S]*?)<\/Contents>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml))) {
      const block = m[1];
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(block)?.[1] ?? "";
      const size = Number(/<Size>(\d+)<\/Size>/.exec(block)?.[1] ?? 0);
      const lastModified = /<LastModified>([^<]+)<\/LastModified>/.exec(block)?.[1] ?? "";
      if (key) out.push({ key: decodeXml(key), size, lastModified });
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const nextToken = truncated ? decodeXml(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "") : null;
    return { items: out, nextToken: nextToken || null };
  }

  async getText(key: string): Promise<string | null> {
    const res = await this.request("GET", key);
    if (res.status === 404) return null;
    if (!res.ok) await this.fail(res);
    return await res.text();
  }

  async head(key: string): Promise<{ size: number } | null> {
    const res = await this.request("HEAD", key);
    if (res.status === 404) return null;
    if (!res.ok) await this.fail(res);
    return { size: Number(res.headers.get("content-length") ?? 0) };
  }

  async put(key: string, body: Buffer | string, contentType = "application/octet-stream"): Promise<void> {
    const res = await this.request("PUT", key, { body, contentType });
    if (!res.ok) await this.fail(res);
  }

  async delete(key: string): Promise<void> {
    const res = await this.request("DELETE", key);
    if (!res.ok && res.status !== 404) await this.fail(res);
  }

  /** 预签名 GET，返回完整 URL */
  presignGet(key: string, expiresSec = 7200): string {
    return this.presign("GET", key, expiresSec);
  }

  /** 预签名 PUT（浏览器直传，桶保持私有） */
  presignPut(key: string, expiresSec = 3600): string {
    return this.presign("PUT", key, expiresSec);
  }

  private presign(method: string, key: string, expiresSec: number, extra: Record<string, string> = {}): string {
    const fullKey = this.fullKey(key);
    const { protocol, host, path } = this.target(fullKey);
    const now = new Date();
    const { date, stamp } = amzDate(now);
    const scope = `${date}/${this.cfg.region}/s3/aws4_request`;
    const query: Record<string, string> = {
      ...extra,
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.cfg.accessKey}/${scope}`,
      "X-Amz-Date": stamp,
      "X-Amz-Expires": String(Math.min(Math.max(expiresSec, 60), 604800)),
      "X-Amz-SignedHeaders": "host",
    };
    const canonicalQuery = Object.keys(query)
      .sort()
      .map((k) => `${rfc3986(k)}=${rfc3986(query[k])}`)
      .join("&");
    const canonicalRequest = [method, path || "/", canonicalQuery, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
    const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256hex(canonicalRequest)].join("\n");
    const kDate = hmac(`AWS4${this.cfg.secretKey}`, date);
    const kRegion = hmac(kDate, this.cfg.region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
    return `${protocol}//${host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  }

  /** 测试连通性：HEAD 桶 + 列 1 个对象 */
  /** 写入桶级 CORS（需要 s3:PutBucketCORS 权限） */
  async putBucketCors(origins: string[]): Promise<void> {
    const xml = `<CORSConfiguration><CORSRule>${origins
      .map((o) => `<AllowedOrigin>${o.replace(/[<>&]/g, "")}</AllowedOrigin>`)
      .join("")}<AllowedMethod>GET</AllowedMethod><AllowedMethod>POST</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedMethod>DELETE</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><ExposeHeader>x-oss-request-id</ExposeHeader><ExposeHeader>x-cos-request-id</ExposeHeader><MaxAgeSeconds>1</MaxAgeSeconds></CORSRule></CORSConfiguration>`;
    const md5 = createHash("md5").update(xml).digest("base64");
    const res = await this.request("PUT", "", {
      body: xml,
      contentType: "application/xml",
      query: { cors: "" },
      extraHeaders: { "content-md5": md5 },
      bucketLevel: true,
    });
    if (!res.ok) await this.fail(res);
  }

  /** 读取现有 CORS，没有返回 null */
  async getBucketCors(): Promise<string | null> {
    const res = await this.request("GET", "", { query: { cors: "" }, bucketLevel: true });
    if (res.status === 404) return null;
    if (!res.ok) await this.fail(res);
    return res.text();
  }

  async test(): Promise<{ ok: true; objects: number }> {
    await this.headBucket();
    const items = await this.list("", 1);
    return { ok: true, objects: items.length };
  }
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}
