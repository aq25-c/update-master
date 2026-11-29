/** 假授权系统：登录 + 心跳，够测激活/到期/吊销 */
import { createServer } from "node:http";
import type { Server } from "node:http";

export type FakeLicense = {
  server: Server;
  url: string;
  calls: Array<{ path: string; body: any }>;
  mode: { value: "active" | "expired" | "revoked" };
  close: () => Promise<void>;
};

export function startFakeLicense(port = 0): Promise<FakeLicense> {
  const calls: Array<{ path: string; body: any }> = [];
  const mode: { value: "active" | "expired" | "revoked" } = { value: "active" };
  const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let body: any = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      /* ignore */
    }
    calls.push({ path: req.url ?? "", body });
    res.setHeader("content-type", "application/json");

    if (req.url === "/api/v1/auth/login" && req.method === "POST") {
      if (body.username !== "test" || body.password !== "12345678") {
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false, error: { code: "INVALID_CREDENTIALS", message: "用户名或密码不正确" } }));
        return;
      }
      if (body.product_code !== "2") {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: { code: "PRODUCT_NOT_FOUND", message: "产品不存在" } }));
        return;
      }
      const lic = {
        license_id: "LIC1",
        license_no: "LIC-2026-00002",
        product_code: "2",
        status: "active",
        expires_at: expiresAt,
        license_key: "KEY-TEST-0001",
        modules: [{ module_code: "1", active: true }],
      };
      res.end(JSON.stringify({ ok: true, customer: { username: "test" }, licenses: [lic], active_license: lic }));
      return;
    }

    if (req.url === "/api/v1/licenses/heartbeat" && req.method === "POST") {
      if (body.license_key !== "KEY-TEST-0001") {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: { code: "INVALID_LICENSE_KEY", message: "许可证密钥无效" } }));
        return;
      }
      if (mode.value === "revoked") {
        res.statusCode = 403;
        res.end(JSON.stringify({ ok: false, error: { code: "LICENSE_REVOKED", message: "授权已被吊销" } }));
        return;
      }
      const expired = mode.value === "expired";
      res.end(
        JSON.stringify({
          ok: true,
          status: expired ? "expired" : "active",
          expired,
          expires_at: expired ? "2026-01-01T00:00:00.000Z" : expiresAt,
          days_left: expired ? 0 : 30,
          modules: [{ module_code: "1", active: !expired }],
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "no route" } }));
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        server,
        url: `http://127.0.0.1:${p}`,
        calls,
        mode,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
