/**
 * 管理员接口：用户列表、封禁/解封、查看审计。
 */
import { bodyInt, bodyStr, clientIp, ok, badRequest } from "../http.ts";
import type { Route } from "../http.ts";
import { requireOwner } from "../auth.ts";
import { findById, listUsers, publicUser, setStatus } from "../store/users.ts";
import { listAudit, audit } from "../store/audit.ts";

export function registerAdminRoutes(routes: Route[]): void {
  routes.push({
    method: "GET",
    pattern: "/api/admin/users",
    auth: "owner",
    handler: (ctx) => {
      const rows = listUsers();
      return ok({
        users: rows.map((u) => ({
          id: u.id,
          username: u.username,
          role: u.role,
          status: u.status,
          createdAt: u.created_at,
          lastLoginAt: u.last_login_at,
        })),
      });
    },
  });

  routes.push({
    method: "PATCH",
    pattern: "/api/admin/users/:id",
    auth: "owner",
    handler: (ctx) => {
      const owner = requireOwner(ctx);
      const id = Number(ctx.params.id);
      if (id === owner.id) throw badRequest("不能修改自己的账号状态");
      const target = findById(id);
      if (!target) throw badRequest("用户不存在");
      const status = ctx.body.status === undefined ? undefined : bodyStr(ctx.body, "status", { max: 16 });
      if (status !== undefined && status !== "active" && status !== "suspended") {
        throw badRequest("status 只能是 active 或 suspended");
      }
      if (status) {
        setStatus(id, status);
        audit({
          actorId: owner.id,
          actorName: owner.username,
          action: "admin.user_status",
          targetType: "user",
          targetId: id,
          ip: clientIp(ctx.req),
          detail: { from: target.status, to: status },
        });
      }
      const fresh = findById(id)!;
      return ok({ user: publicUser(fresh) });
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/admin/audit",
    auth: "owner",
    handler: (ctx) => {
      const before = ctx.query.get("before");
      const rows = listAudit({
        limit: Number(ctx.query.get("limit") ?? 50),
        before: before ? Number(before) : undefined,
      });
      return ok({ items: rows });
    },
  });
}

