/** 首页统计接口 */
import { ok } from "../http.ts";
import type { Route } from "../http.ts";
import { requireUser } from "../auth.ts";
import { dashboard } from "../store/stats.ts";

export function registerStatsRoutes(routes: Route[]): void {
  routes.push({
    method: "GET",
    pattern: "/api/stats",
    auth: "user",
    limit: 120,
    handler: async (ctx) => {
      const user = requireUser(ctx);
      return ok(await dashboard(user.id));
    },
  });
}
