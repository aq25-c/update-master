/**
 * 会话：数据库存 token 哈希，Cookie 只放随机令牌。
 */
import { db, nowIso } from "./db.ts";
import { randomToken, sha256hex } from "./crypto.ts";
import { config } from "./config.ts";
import { forbidden, unauthorized } from "./http.ts";
import { findById } from "./store/users.ts";
import type { UserRow } from "./store/users.ts";

export type SessionUser = { id: number; username: string; role: string; status: string };

export function createSession(
  user: UserRow,
  ip: string,
  ua: string,
): { token: string; expiresAt: string } {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + config.sessionTtlMs).toISOString();
  db.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, ip, ua, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomToken(12), user.id, sha256hex(token), expiresAt, ip, ua.slice(0, 255), nowIso());
  return { token, expiresAt };
}

export function sessionUser(token: string | undefined): SessionUser | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.expires_at, u.id, u.username, u.role, u.status
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(sha256hex(token)) as
    | { expires_at: string; id: number; username: string; role: string; status: string }
    | undefined;
  if (!row) return null;
  if (row.expires_at <= nowIso()) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256hex(token));
    return null;
  }
  return { id: row.id, username: row.username, role: row.role, status: row.status };
}

export function revokeSession(token: string | undefined): void {
  if (!token) return;
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256hex(token));
}

export function revokeAllSessions(userId: number): void {
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

export function requireUser(ctx: { user?: SessionUser }): SessionUser {
  if (!ctx.user) throw unauthorized();
  const fresh = findById(ctx.user.id);
  if (!fresh || fresh.status !== "active") throw unauthorized("登录状态已失效", "SESSION_EXPIRED");
  return { id: fresh.id, username: fresh.username, role: fresh.role, status: fresh.status };
}

export function requireOwner(ctx: { user?: SessionUser }): SessionUser {
  const user = requireUser(ctx);
  if (user.role !== "owner") throw forbidden("只有管理员能操作", "OWNER_ONLY");
  return user;
}

export function cleanupSessions(): void {
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(nowIso());
}
