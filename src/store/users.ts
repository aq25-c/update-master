/**
 * 账号：注册、查找、状态、角色、密码。
 */
import { db, nowIso } from "../db.ts";
import { hashPassword, verifyPassword } from "../crypto.ts";
import { badRequest, conflict, forbidden, unauthorized } from "../http.ts";

export type UserRow = {
  id: number;
  username: string;
  username_lower: string;
  password_hash: string;
  role: "owner" | "user";
  status: "active" | "suspended";
  created_at: string;
  last_login_at: string | null;
};

const USERNAME_RE = /^[a-zA-Z0-9_\u4e00-\u9fa5-]{3,20}$/;
const RESERVED = new Set([
  "admin", "root", "system", "administrator", "support", "owner", "api",
  "login", "register", "update", "static", "healthz", "null", "undefined",
]);

export function assertUsername(raw: string): string {
  const name = raw.trim();
  if (!USERNAME_RE.test(name)) {
    throw badRequest("用户名 3–20 位，可用字母、数字、下划线、中文和短横线");
  }
  if (RESERVED.has(name.toLowerCase())) throw badRequest("这个用户名不能使用");
  return name;
}

export function assertPassword(raw: string): string {
  if (typeof raw !== "string" || raw.length < 8) throw badRequest("密码至少 8 位");
  if (raw.length > 128) throw badRequest("密码太长");
  return raw;
}

export function findByUsername(username: string): UserRow | null {
  const row = db
    .prepare("SELECT * FROM users WHERE username_lower = ?")
    .get(username.trim().toLowerCase()) as UserRow | undefined;
  return row ?? null;
}

export function findById(id: number): UserRow | null {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
  return row ?? null;
}

export function countOwners(): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'").get() as { n: number };
  return Number(row.n);
}

export function createUser(
  username: string,
  password: string,
  opts: { role?: "owner" | "user"; allowReserved?: boolean } = {},
): UserRow {
  const name = username.trim();
  if (opts.allowReserved) {
    if (name.length < 1 || name.length > 20) throw badRequest("用户名 1–20 位");
  } else {
    assertUsername(name);
  }
  assertPassword(password);
  if (findByUsername(name)) throw conflict("用户名已被占用", "USERNAME_TAKEN");
  const now = nowIso();
  const info = db
    .prepare(
      `INSERT INTO users (username, username_lower, password_hash, role, status, created_at)
       VALUES (?, ?, ?, ?, 'active', ?)`,
    )
    .run(name, name.toLowerCase(), hashPassword(password), opts.role ?? "user", now);
  return findById(Number(info.lastInsertRowid))!;
}

export function authenticate(username: string, password: string): UserRow {
  const user = findByUsername(username);
  if (!user || !verifyPassword(password, user.password_hash)) {
    throw unauthorized("用户名或密码错误", "INVALID_CREDENTIALS");
  }
  if (user.status !== "active") throw forbidden("账号已被停用", "ACCOUNT_SUSPENDED");
  db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(nowIso(), user.id);
  return user;
}

export function changePassword(userId: number, oldPassword: string, newPassword: string): void {
  const user = findById(userId);
  if (!user) throw unauthorized();
  if (!verifyPassword(oldPassword, user.password_hash)) {
    throw unauthorized("原密码不正确", "INVALID_CREDENTIALS");
  }
  assertPassword(newPassword);
  if (oldPassword === newPassword) throw badRequest("新密码不能和原密码相同");
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(newPassword), userId);
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

export function setStatus(userId: number, status: "active" | "suspended"): void {
  db.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, userId);
  if (status === "suspended") db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

export function listUsers(): Array<Omit<UserRow, "password_hash">> {
  return db
    .prepare(
      `SELECT id, username, username_lower, role, status, created_at, last_login_at
       FROM users ORDER BY id ASC`,
    )
    .all() as Array<Omit<UserRow, "password_hash">>;
}

export function publicUser(user: UserRow) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    status: user.status,
    createdAt: user.created_at,
    lastLoginAt: user.last_login_at,
  };
}
