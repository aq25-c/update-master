/**
 * HTTP 入口：路由分发、会话鉴权、静态资源、错误处理。
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve as resolvePath, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "./config.ts";
import { SCHEMA_VERSION, migrate, nowIso } from "./db.ts";
import {
  HttpError,
  badRequest,
  bodyStr,
  clientIp,
  forbidden,
  notFound,
  parseCookies,
  rateLimit,
  readJsonBody,
  startRateLimitSweeper,
  tooMany,
  unauthorized,
} from "./http.ts";
import type { Ctx, Reply, Route } from "./http.ts";
import { cleanupSessions, sessionUser } from "./auth.ts";
import { countOwners, createUser } from "./store/users.ts";
import { ensureLegacyStorage } from "./store/storages.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerStorageRoutes } from "./routes/storages.ts";
import { registerAdminRoutes } from "./routes/admin.ts";
import { registerPublicRoutes } from "./routes/public.ts";
import { registerSoftwareRoutes } from "./routes/software.ts";
import { registerStatsRoutes } from "./routes/stats.ts";
import { registerLicenseRoutes } from "./routes/license.ts";
import { heartbeat, licenseStatus } from "./store/license.ts";

export const SERVER_VERSION = "0.15.0";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function buildRoutes(): Route[] {
  const routes: Route[] = [];
  registerAuthRoutes(routes);
  registerStorageRoutes(routes);
  registerAdminRoutes(routes);
  registerPublicRoutes(routes);
  registerSoftwareRoutes(routes);
  registerStatsRoutes(routes);
  registerLicenseRoutes(routes);
  routes.push({
    method: "GET",
    pattern: "/healthz",
    auth: "public",
    handler: () => ({
      kind: "json",
      status: 200,
      body: { ok: true, version: SERVER_VERSION, time: nowIso() },
    }),
  });
  return routes;
}

export const routes = buildRoutes();

function securityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
}

function writeReply(res: ServerResponse, reply: Reply): void {
  if (reply.kind === "stream") {
    res.statusCode = reply.status;
    return;
  }
  if (reply.kind === "json") {
    res.statusCode = reply.status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(reply.body));
    return;
  }
  if (reply.kind === "raw") {
    res.statusCode = reply.status;
    res.setHeader("Content-Type", reply.contentType);
    for (const [k, v] of Object.entries(reply.headers ?? {})) res.setHeader(k, v);
    res.end(reply.body);
    return;
  }
  res.statusCode = reply.status;
  res.end();
}

function errorReply(err: unknown): Reply {
  if (err instanceof HttpError) {
    return {
      kind: "json",
      status: err.status,
      body: { ok: false, error: { code: err.code, message: err.message } },
    };
  }
  if (err instanceof Error && err.name === "S3Error") {
    return {
      kind: "json",
      status: 502,
      body: { ok: false, error: { code: "STORAGE_ERROR", message: `存储不可用：${err.message}` } },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  console.error("[error]", err);
  return {
    kind: "json",
    status: 500,
    body: { ok: false, error: { code: "INTERNAL", message: config.logLevel === "debug" ? message : "服务器内部错误" } },
  };
}

/** 静态资源：public 目录 + SPA 兜底 */
function serveStatic(pathname: string): Reply | null {
  if (pathname === "/" || pathname === "") return readPage("index.html");
  const decoded = decodeURIComponent(pathname);
  const target = normalize(join(config.publicDir, decoded));
  const root = normalize(config.publicDir + sep);
  if (!target.startsWith(root)) return null;
  try {
    const st = statSync(target);
    if (!st.isFile()) return null;
    const body = readFileSync(target);
    return {
      kind: "raw",
      status: 200,
      body,
      contentType: MIME[extname(target).toLowerCase()] ?? "application/octet-stream",
      headers: { "Cache-Control": "no-cache" },
    };
  } catch {
    return null;
  }
}

function readPage(name: string): Reply {
  try {
    return {
      kind: "raw",
      status: 200,
      body: readFileSync(join(config.publicDir, name)),
      contentType: MIME[".html"],
      headers: { "Cache-Control": "no-cache" },
    };
  } catch {
    return { kind: "raw", status: 404, body: "404", contentType: "text/plain; charset=utf-8" };
  }
}

function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // 非浏览器客户端
  try {
    const o = new URL(origin);
    const host = req.headers.host ?? "";
    return o.host === host;
  } catch {
    return false;
  }
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  securityHeaders(res);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const pathname = url.pathname;

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  // 路由匹配
  let matched: { route: Route; params: Record<string, string> } | null = null;
  for (const route of routes) {
    if (route.method !== req.method) continue;
    if (route.pattern === pathname) {
      matched = { route, params: {} };
      break;
    }
    if (route.pattern.includes(":")) {
      const rp = route.pattern.split("/").filter(Boolean);
      const up = pathname.split("/").filter(Boolean);
      if (rp.length === up.length) {
        const params: Record<string, string> = {};
        let okMatch = true;
        for (let i = 0; i < rp.length; i++) {
          if (rp[i].startsWith(":")) params[rp[i].slice(1)] = decodeURIComponent(up[i]);
          else if (rp[i] !== up[i]) {
            okMatch = false;
            break;
          }
        }
        if (okMatch) {
          matched = { route, params };
          break;
        }
      }
    }
  }

  if (!matched) {
    if (pathname.startsWith("/api/")) {
      writeReply(res, { kind: "json", status: 404, body: { ok: false, error: { code: "NOT_FOUND", message: "接口不存在" } } });
      return;
    }
    const file = serveStatic(pathname);
    writeReply(res, file ?? readPage("index.html"));
    return;
  }

  const { route, params } = matched;
  const ip = clientIp(req);
  const cookies = parseCookies(req.headers.cookie);

  try {
    if (route.limit && !rateLimit(`route:${route.pattern}:${ip}`, route.limit, 60_000)) {
      throw tooMany();
    }
    if (req.method !== "GET" && !sameOrigin(req)) throw forbidden("跨站请求被拒绝", "CSRF");

    const ctx: Ctx = {
      req,
      res,
      url,
      params,
      query: url.searchParams,
      ip,
      body: req.method === "GET" || req.method === "HEAD" || route.rawBody ? {} : await readJsonBody(req),
      cookies,
    };

    if (route.auth !== "public") {
      const user = sessionUser(cookies[config.cookieName]);
      if (!user) throw unauthorized();
      if (user.status !== "active") throw unauthorized("账号已被停用", "ACCOUNT_SUSPENDED");
      if (route.auth === "owner" && user.role !== "owner") throw forbidden("只有管理员能操作", "OWNER_ONLY");
      ctx.user = user;
    }

    const reply = await route.handler(ctx);
    writeReply(res, reply);
  } catch (err) {
    writeReply(res, errorReply(err));
  }
}

export type StartedServer = { server: Server; port: number; close: () => Promise<void> };

export function startServer(port = config.port): Promise<StartedServer> {
  const from = migrate();
  ensureLegacyStorage();
  bootstrapOwner();
  cleanupSessions();

  const sweeper = startRateLimitSweeper();
  const sessionTimer = setInterval(() => cleanupSessions(), 3600_000);
  sessionTimer.unref?.();

  // 授权心跳：每 24 小时一次；启动后 30 秒先补一次（激活过的才发）
  const licenseTimer = setInterval(() => {
    heartbeat({ quiet: true }).catch(() => {});
  }, 24 * 3600_000);
  licenseTimer.unref?.();
  const licenseBoot = setTimeout(() => {
    if (licenseStatus().reason !== "inactive") heartbeat({ quiet: true }).catch(() => {});
  }, 30_000);
  licenseBoot.unref?.();

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      try {
        writeReply(res, errorReply(err));
      } catch {
        res.destroy();
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      console.log(`[update-master] v${SERVER_VERSION} 已启动 http://127.0.0.1:${actualPort}（数据库结构 v${from} → v${SCHEMA_VERSION}）`);
      resolve({
        server,
        port: actualPort,
        close: () =>
          new Promise<void>((done) => {
            clearInterval(sweeper);
            clearInterval(sessionTimer);
            clearInterval(licenseTimer);
            clearTimeout(licenseBoot);
            server.close(() => done());
          }),
      });
    });
  });
}

function bootstrapOwner(): void {
  if (countOwners() > 0) return;
  const username = config.adminUsername;
  const password = config.adminPassword || randomPassword();
  createUser(username, password, { role: "owner", allowReserved: true });
  if (config.adminPassword) {
    console.log(`[update-master] 已创建管理员账号：${username}`);
  } else {
    console.log(`[update-master] 已创建管理员账号：${username} / 临时密码：${password}`);
    console.log("[update-master] 请登录后立即修改密码（或设置 ADMIN_PASSWORD 环境变量）");
  }
}

function randomPassword(): string {
  const chars = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 12; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

const isMain =
  !!process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href;
if (isMain) {
  startServer().catch((err) => {
    console.error("启动失败：", err);
    process.exit(1);
  });
}

