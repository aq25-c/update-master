/**
 * 审计日志：不可恢复操作、权限变更、登录事件都落一份。
 */
import { db, nowIso } from "../db.ts";

export type AuditInput = {
  actorId?: number | null;
  actorName?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | number | null;
  ip?: string | null;
  detail?: unknown;
};

export function audit(input: AuditInput): void {
  db.prepare(
    `INSERT INTO audit_logs (at, actor_id, actor_name, action, target_type, target_id, ip, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    nowIso(),
    input.actorId ?? null,
    input.actorName ?? null,
    input.action,
    input.targetType ?? null,
    input.targetId === undefined || input.targetId === null ? null : String(input.targetId),
    input.ip ?? null,
    input.detail === undefined ? null : JSON.stringify(input.detail),
  );
}

export function listAudit(opts: { actorId?: number; limit?: number; before?: number } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (opts.actorId !== undefined) {
    where.push("actor_id = ?");
    args.push(opts.actorId);
  }
  if (opts.before !== undefined) {
    where.push("id < ?");
    args.push(opts.before);
  }
  const sql = `SELECT * FROM audit_logs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...args, limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    actorId: r.actor_id,
    actorName: r.actor_name,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    ip: r.ip,
    detail: r.detail ? safeJson(r.detail as string) : null,
  }));
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
