/**
 * 测试公共设施：独立数据目录 + 启动服务 + 带 Cookie 的客户端。
 * 注意：必须在 import 服务端之前设置环境变量（配置在模块加载时读取）。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "um-test-"));
process.env.MASTER_KEY = "test-master-key-please-change";
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "admin-pass-123";
process.env.LOG_LEVEL = "error";
process.env.PUBLIC_URL = "";
process.env.RATE_LIMIT_DISABLED = "1";
// 其他测试不关心授权限额，默认放宽；license.test.ts 会自己改回 3/2
process.env.FREE_SOFTWARE_LIMIT ??= "999";
process.env.FREE_VERSION_LIMIT ??= "999";

const { startServer } = await import("../src/server.ts");

export type App = { base: string; close: () => Promise<void> };

export async function startApp(): Promise<App> {
  const started = await startServer(0);
  return {
    base: `http://127.0.0.1:${started.port}`,
    close: started.close,
  };
}

export class Client {
  base: string;
  cookie = "";
  constructor(base: string) {
    this.base = base;
  }

  async request(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.cookie) headers.cookie = this.cookie;
    const res = await fetch(this.base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookies = res.headers.getSetCookie?.() ?? [];
    const raw = res.headers.get("set-cookie");
    const list = setCookies.length ? setCookies : raw ? [raw] : [];
    for (const c of list) {
      const [pair] = c.split(";");
      if (pair.includes("um_session=")) this.cookie = pair.trim();
    }
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  }

  get(path: string) {
    return this.request("GET", path);
  }
  post(path: string, body: unknown = {}) {
    return this.request("POST", path, body);
  }
  patch(path: string, body: unknown = {}) {
    return this.request("PATCH", path, body);
  }
  del(path: string) {
    return this.request("DELETE", path);
  }
}

export async function registerUser(base: string, name: string, password = "password-123") {
  const client = new Client(base);
  const res = await client.post("/api/auth/register", { username: name, password });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.json)}`);
  return { client, user: res.json.user };
}

export async function login(base: string, name: string, password: string) {
  const client = new Client(base);
  const res = await client.post("/api/auth/login", { username: name, password });
  return { client, res };
}
