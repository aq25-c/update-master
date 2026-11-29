/**
 * 账号接口：注册（全开放）、登录、登出、当前用户。
 */
import { config } from "../config.ts";
import {
  badRequest,
  bodyStr,
  clientIp,
  created,
  ok,
  rateLimit,
  serializeCookie,
  tooMany,
} from "../http.ts";
import type { Ctx, Route } from "../http.ts";
import { createSession, revokeSession, requireUser } from "../auth.ts";
import { authenticate, createUser, findById, publicUser } from "../store/users.ts";
import { audit } from "../store/audit.ts";
import { getDefaultStorageId, listStorages, storageView } from "../store/storages.ts";

function setSessionCookie(ctx: Ctx, token: string): void {
  ctx.res.setHeader(
    "Set-Cookie",
    serializeCookie(config.cookieName, token, {
      maxAgeSec: Math.floor(config.sessionTtlMs / 1000),
      secure: config.secureCookie,
      httpOnly: true,
      sameSite: "Lax",
    }),
  );
}

function mePayload(userId: number) {
  return {
    storages: listStorages(userId).map((row) => storageView(row, userId)),
    defaultStorageId: getDefaultStorageId(userId),
    defaultQuotaBytes: config.defaultQuotaBytes,
    maxFileBytes: config.maxFileBytes,
  };
}

export function registerAuthRoutes(routes: Route[]): void {
  routes.push({
    method: "POST",
    pattern: "/api/auth/register",
    auth: "public",
    limit: 20,
    handler: (ctx) => {
      const ip = clientIp(ctx.req);
      if (!rateLimit(`register:${ip}`, 5, 3600_000)) throw tooMany("注册太频繁，请一小时后再试");
      const username = bodyStr(ctx.body, "username", { min: 3, max: 20 });
      const password = bodyStr(ctx.body, "password", { min: 8, max: 128 });
      const user = createUser(username, password);
      const { token } = createSession(user, ip, String(ctx.req.headers["user-agent"] ?? ""));
      setSessionCookie(ctx, token);
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "user.register",
        targetType: "user",
        targetId: user.id,
        ip,
      });
      return created({ user: publicUser(user), ...mePayload(user.id) });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/auth/login",
    auth: "public",
    limit: 30,
    handler: (ctx) => {
      const ip = clientIp(ctx.req);
      const username = bodyStr(ctx.body, "username", { max: 64 });
      if (!rateLimit(`login:${ip}:${username.toLowerCase()}`, 10, 300_000)) {
        throw tooMany("登录失败次数太多，请 5 分钟后再试");
      }
      const user = authenticate(username, bodyStr(ctx.body, "password", { max: 128 }));
      const { token } = createSession(user, ip, String(ctx.req.headers["user-agent"] ?? ""));
      setSessionCookie(ctx, token);
      audit({
        actorId: user.id,
        actorName: user.username,
        action: "user.login",
        targetType: "user",
        targetId: user.id,
        ip,
      });
      return ok({ user: publicUser(user), ...mePayload(user.id) });
    },
  });

  routes.push({
    method: "POST",
    pattern: "/api/auth/logout",
    auth: "public",
    handler: (ctx) => {
      revokeSession(ctx.cookies[config.cookieName]);
      ctx.res.setHeader(
        "Set-Cookie",
        serializeCookie(config.cookieName, "", { maxAgeSec: 0, secure: config.secureCookie }),
      );
      return ok({});
    },
  });

  routes.push({
    method: "GET",
    pattern: "/api/me",
    auth: "user",
    handler: (ctx) => {
      const session = requireUser(ctx);
      const user = findById(session.id);
      if (!user) throw badRequest("账号不存在");
      return ok({ user: publicUser(user), ...mePayload(user.id) });
    },
  });
}
