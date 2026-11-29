/** 授权接口：状态、激活（登录授权系统）、立即心跳、退出激活 */
import { bodyStr, clientIp, forbidden, ok } from "../http.ts";
import type { Route } from "../http.ts";
import { requireUser } from "../auth.ts";
import { audit } from "../store/audit.ts";
import { activate, deactivate, heartbeat, licenseStatus } from "../store/license.ts";

function onlyOwner(ctx: Parameters<Route["handler"]>[0]) {
  const user = requireUser(ctx);
  if (user.role !== "owner") throw forbidden("只有管理员能管理授权", "OWNER_ONLY");
  return user;
}

export function registerLicenseRoutes(routes: Route[]): void {
  routes.push({
    method: "GET",
    pattern: "/api/license",
    auth: "user",
    handler: () => ok({ license: licenseStatus() }),
  });

  routes.push({
    method: "POST",
    pattern: "/api/license/activate",
    auth: "user",
    limit: 10,
    handler: async (ctx) => {
      const user = onlyOwner(ctx);
      const status = await activate({
        serverUrl: bodyStr(ctx.body, "serverUrl", { max: 300 }) ?? "",
        username: bodyStr(ctx.body, "username", { max: 190 }) ?? "",
        password: bodyStr(ctx.body, "password", { max: 200 }) ?? "",
        productCode: bodyStr(ctx.body, "productCode", { max: 64 }) ?? undefined,
        moduleCode: bodyStr(ctx.body, "moduleCode", { max: 64 }) ?? undefined,
      });
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "license.activate",
        targetType: "license",
        ip: clientIp(ctx.req),
        detail: {
          server: status.serverUrl,
          account: status.username,
          product: status.productCode,
          module: status.moduleCode,
          reason: status.reason,
          expires_at: status.expiresAt,
        },
      });
      return ok({ license: status });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/license/heartbeat",
    auth: "user",
    limit: 20,
    handler: async (ctx) => {
      onlyOwner(ctx);
      return ok({ license: await heartbeat() });
    },
  });

  routes.push({
    method: "DELETE",
    pattern: "/api/license",
    auth: "user",
    handler: (ctx) => {
      const user = onlyOwner(ctx);
      deactivate();
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "license.deactivate",
        targetType: "license",
        ip: clientIp(ctx.req),
      });
      return ok({ license: licenseStatus() });
    },
  });
}
