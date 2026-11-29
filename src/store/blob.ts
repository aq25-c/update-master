/**
 * 存储适配层：S3 兼容存储 和 本地库（服务器磁盘）。
 * 本地库目录：DATA_DIR/local/<库标识>/
 * 本地库的上传/下载走服务端签发的一次性令牌，浏览器体验与 S3 直传一致。
 */
import { createReadStream, createWriteStream, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, join, normalize, relative, sep } from "node:path";
import { config } from "../config.ts";
import { signPayload } from "../crypto.ts";
import { S3Client, S3Error } from "./s3.ts";
import type { StorageRow } from "./storages.ts";
import { decryptSecret } from "../crypto.ts";

export type BlobItem = { key: string; size: number; lastModified: string };

export type BlobStore = {
  fullKey(key: string): string;
  put(key: string, body: Buffer | string, contentType?: string): Promise<void>;
  getText(key: string): Promise<string | null>;
  head(key: string): Promise<{ size: number } | null>;
  delete(key: string): Promise<void>;
  list(prefix?: string, maxKeys?: number): Promise<BlobItem[]>;
  listPage(prefix: string, opts?: { maxKeys?: number; token?: string }): Promise<{ items: BlobItem[]; nextToken: string | null }>;
  presignPut(key: string, expiresSec?: number): string;
  presignGet(key: string, expiresSec?: number): string;
  test(): Promise<{ ok: true; objects: number }>;
  /** 仅 S3 库：读写桶级 CORS */
  putCors?(origins: string[]): Promise<void>;
  getCors?(): Promise<string | null>;
};

export function localRoot(slug: string): string {
  return join(config.localRoot, slug);
}

function safeJoin(root: string, key: string): string {
  const target = normalize(join(root, key));
  const base = normalize(root + sep);
  if (!target.startsWith(base)) throw new S3Error(400, "BAD_KEY", "路径不合法");
  return target;
}

class LocalStore implements BlobStore {
  private root: string;
  private storageId: number;
  private prefix: string;

  constructor(storage: StorageRow) {
    this.root = localRoot(storage.slug);
    this.storageId = storage.id;
    this.prefix = (storage.prefix ?? "").replace(/^\/+|\/+$/g, "");
    mkdirSync(this.root, { recursive: true });
  }

  fullKey(key: string): string {
    const clean = key.replace(/^\/+/, "");
    if (!this.prefix) return clean;
    return clean === this.prefix || clean.startsWith(`${this.prefix}/`) ? clean : `${this.prefix}/${clean}`;
  }

  private pathOf(key: string): string {
    return safeJoin(this.root, this.fullKey(key));
  }

  async put(key: string, body: Buffer | string): Promise<void> {
    const file = this.pathOf(key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }

  async getText(key: string): Promise<string | null> {
    try {
      return readFileSync(this.pathOf(key), "utf8");
    } catch {
      return null;
    }
  }

  async head(key: string): Promise<{ size: number } | null> {
    try {
      const st = statSync(this.pathOf(key));
      return st.isFile() ? { size: st.size } : null;
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      unlinkSync(this.pathOf(key));
    } catch {
      /* 不存在就算了 */
    }
  }

  private walk(dir: string, out: string[]): void {
    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) this.walk(full, out);
      else out.push(full);
    }
  }

  private files(): BlobItem[] {
    const out: string[] = [];
    this.walk(this.root, out);
    return out.map((full) => {
      const st = statSync(full);
      return {
        key: relative(this.root, full).split(sep).join("/"),
        size: st.size,
        lastModified: st.mtime.toISOString(),
      };
    });
  }

  async list(prefix = "", maxKeys = 1000): Promise<BlobItem[]> {
    const page = await this.listPage(prefix, { maxKeys });
    return page.items;
  }

  async listPage(prefix = "", opts: { maxKeys?: number; token?: string } = {}): Promise<{ items: BlobItem[]; nextToken: string | null }> {
    const p = this.fullKey(prefix);
    const all = this.files().filter((f) => (p ? f.key === p || f.key.startsWith(`${p}/`) : true));
    const start = opts.token ? Number(opts.token) : 0;
    const limit = Math.min(opts.maxKeys ?? 1000, 1000);
    const items = all.slice(start, start + limit);
    const next = start + limit < all.length ? String(start + limit) : null;
    return { items, nextToken: next };
  }

  presignPut(key: string, expiresSec = 3600): string {
    const token = signPayload(
      { t: "lu", sid: this.storageId, k: this.fullKey(key), e: Date.now() + expiresSec * 1000 },
      config.masterKey,
    );
    return `/api/v1/local-upload/${token}`;
  }

  presignGet(key: string, expiresSec = 7200): string {
    const token = signPayload(
      { t: "ld", sid: this.storageId, k: this.fullKey(key), e: Date.now() + expiresSec * 1000 },
      config.masterKey,
    );
    return `/api/v1/local-download/${token}`;
  }

  async test(): Promise<{ ok: true; objects: number }> {
    mkdirSync(this.root, { recursive: true });
    const probe = join(this.root, ".write-test");
    writeFileSync(probe, "ok");
    unlinkSync(probe);
    return { ok: true, objects: this.files().length };
  }
}

export function blobFor(storage: StorageRow): BlobStore {
  if (storage.kind === "local") return new LocalStore(storage);
  const client = new S3Client({
    endpoint: storage.endpoint,
    region: storage.region,
    bucket: storage.bucket,
    accessKey: storage.access_key,
    secretKey: decryptSecret(storage.secret_enc, storage.secret_iv, config.masterKey),
    prefix: storage.prefix,
    forcePathStyle: storage.force_path_style === 1,
  });
  return {
    fullKey: (k) => client.fullKey(k),
    put: (k, b, ct) => client.put(k, b, ct),
    getText: (k) => client.getText(k),
    head: (k) => client.head(k),
    delete: (k) => client.delete(k),
    list: (p, n) => client.list(p, n),
    listPage: (p, o) => client.listPage(p, o),
    presignPut: (k, e) => client.presignPut(k, e),
    presignGet: (k, e) => client.presignGet(k, e),
    putCors: (origins) => client.putBucketCors(origins),
    getCors: () => client.getBucketCors(),
    test: () => client.test(),
  };
}

/** 本地库直传：把请求流写进磁盘，超过上限立刻中断 */
export async function writeLocalStream(
  slug: string,
  key: string,
  stream: NodeJS.ReadableStream,
  maxBytes: number,
): Promise<number> {
  const file = safeJoin(localRoot(slug), key);
  mkdirSync(dirname(file), { recursive: true });
  let total = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      total += chunk.length;
      if (total > maxBytes) cb(new Error("TOO_LARGE"));
      else cb(null, chunk);
    },
  });
  await pipeline(stream as any, limiter, createWriteStream(file));
  return total;
}

export function streamLocalFile(slug: string, key: string): { path: string; size: number } {
  const root = localRoot(slug);
  const file = safeJoin(root, key);
  const st = statSync(file);
  return { path: file, size: st.size };
}

export { createReadStream };
