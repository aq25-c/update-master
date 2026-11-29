/**
 * HTTP 基础设施：路由表、JSON 响应、错误、Cookie、限流、请求体解析。
 * 对齐授权系统的风格（{ok:false,error:{code,message}}）。
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export type AuthLevel = "public" | "user" | "owner";

export type Ctx = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  ip: string;
  body: Record<string, unknown>;
  cookies: Record<string, string>;
  /** 由 server 在鉴权后填充 */
  user?: { id: number; username: string; role: string; status: string };
  sessionId?: string;
};

export type Reply =
  | { kind: "json"; status: number; body: unknown }
  | { kind: "raw"; status: number; body: string | Buffer; contentType: string; headers?: Record<string, string> }
  | { kind: "empty"; status: number }
  | { kind: "stream"; status: number };

export type Handler = (ctx: Ctx) => Reply | Promise<Reply>;

export type Route = {
  method: string;
  pattern: string;
  auth: AuthLevel;
  handler: Handler;
  /** 每分钟最大请求数（同一 IP + 路由） */
  limit?: number;
  /** 原始请求体（本地库直传），跳过 JSON 解析 */
  rawBody?: boolean;
};

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (m: string, c = "BAD_REQUEST") => new HttpError(400, c, m);
export const unauthorized = (m = "请先登录", c = "UNAUTHORIZED") => new HttpError(401, c, m);
export const forbidden = (m = "没有权限", c = "FORBIDDEN") => new HttpError(403, c, m);
export const notFound = (m = "不存在", c = "NOT_FOUND") => new HttpError(404, c, m);
export const conflict = (m: string, c = "CONFLICT") => new HttpError(409, c, m);
export const tooMany = (m = "操作太频繁，请稍后再试", c = "RATE_LIMITED") =>
  new HttpError(429, c, m);

export function ok(body: unknown): Reply {
  return { kind: "json", status: 200, body: { ok: true, ...(body as object) } };
}
export function created(body: unknown): Reply {
  return { kind: "json", status: 201, body: { ok: true, ...(body as object) } };
}
export function raw(body: string | Buffer, contentType: string, status = 200, headers?: Record<string, string>): Reply {
  return { kind: "raw", status, body, contentType, headers };
}

export function matchRoute(routes: Route[], method: string, pathname: string): { route: Route; params: Record<string, string> } | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const rp = route.pattern.split("/").filter(Boolean);
    const up = pathname.split("/").filter(Boolean);
    if (rp.length !== up.length) continue;
    const params: Record<string, string> = {};
    let okMatch = true;
    for (let i = 0; i < rp.length; i++) {
      const seg = rp[i];
      if (seg.startsWith(":")) params[seg.slice(1)] = decodeURIComponent(up[i]);
      else if (seg !== up[i]) {
        okMatch = false;
        break;
      }
    }
    if (okMatch) return { route, params };
  }
  return null;
}

const BODY_LIMIT = 1024 * 1024;

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type && type !== "application/json") throw badRequest("请求格式必须是 JSON");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > BODY_LIMIT) throw new HttpError(413, "BODY_TOO_LARGE", "请求体过大");
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw badRequest("请求体必须是对象");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw badRequest("JSON 解析失败");
  }
}

export function bodyStr(body: Record<string, unknown>, key: string, opts: { min?: number; max?: number; required?: boolean } = {}): string {
  const raw = body[key];
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    if (opts.required === false) return "";
    throw badRequest(`缺少 ${key}`);
  }
  if (opts.min !== undefined && value.length < opts.min) throw badRequest(`${key} 至少 ${opts.min} 个字符`);
  if (opts.max !== undefined && value.length > opts.max) throw badRequest(`${key} 最多 ${opts.max} 个字符`);
  return value;
}

export function bodyInt(body: Record<string, unknown>, key: string, opts: { required?: boolean; min?: number } = {}): number {
  const raw = body[key];
  if (raw === undefined || raw === null || raw === "") {
    if (opts.required === false) return 0;
    throw badRequest(`缺少 ${key}`);
  }
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n)) throw badRequest(`${key} 必须是整数`);
  if (opts.min !== undefined && n < opts.min) throw badRequest(`${key} 不能小于 ${opts.min}`);
  return n;
}

export function bodyBool(body: Record<string, unknown>, key: string, fallback = false): boolean {
  const raw = body[key];
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "boolean") return raw;
  if (raw === "true" || raw === 1 || raw === "1") return true;
  if (raw === "false" || raw === 0 || raw === "0") return false;
  return fallback;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function serializeCookie(
  name: string,
  value: string,
  opts: { maxAgeSec?: number; secure?: boolean; path?: string; httpOnly?: boolean; sameSite?: "Lax" | "Strict" | "None" } = {},
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${opts.path ?? "/"}`];
  if (opts.maxAgeSec !== undefined) parts.push(`Max-Age=${opts.maxAgeSec}`);
  if (opts.httpOnly !== false) parts.push("HttpOnly");
  parts.push(`SameSite=${opts.sameSite ?? "Lax"}`);
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

export function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) return fwd.split(",")[0].trim();
  return req.socket.remoteAddress ?? "0.0.0.0";
}

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

export function rateLimit(key: string, max: number, windowMs: number): boolean {
  if (process.env.RATE_LIMIT_DISABLED === "1") return true;
  const now = Date.now();
  const cur = buckets.get(key);
  if (!cur || cur.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (cur.count >= max) return false;
  cur.count++;
  return true;
}

/** 定期清理过期限流桶，避免长期运行内存增长 */
export function startRateLimitSweeper(): NodeJS.Timeout {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
  }, 60_000);
  timer.unref?.();
  return timer;
}
