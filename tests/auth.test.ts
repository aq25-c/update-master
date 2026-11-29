import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client, login, registerUser, startApp } from "./helpers.ts";
import type { App } from "./helpers.ts";

let app: App;
before(async () => {
  app = await startApp();
});
after(async () => {
  await app.close();
});

describe("账号与登录", () => {
  it("注册成功即登录，并能拿到当前用户", async () => {
    const { client, user } = await registerUser(app.base, "alice");
    assert.equal(user.username, "alice");
    assert.equal(user.role, "user");
    assert.match(client.cookie, /um_session=/);

    const me = await client.get("/api/me");
    assert.equal(me.status, 200);
    assert.equal(me.json.user.username, "alice");
    assert.ok(Array.isArray(me.json.storages));
  });

  it("用户名重复返回 409", async () => {
    const res = await new Client(app.base).post("/api/auth/register", {
      username: "Alice",
      password: "password-123",
    });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, "USERNAME_TAKEN");
  });

  it("密码太短或用户名不合法返回 400", async () => {
    const short = await new Client(app.base).post("/api/auth/register", { username: "bobby", password: "123" });
    assert.equal(short.status, 400);
    const bad = await new Client(app.base).post("/api/auth/register", { username: "a", password: "password-123" });
    assert.equal(bad.status, 400);
  });

  it("密码错误返回 401，登录成功后可访问 /api/me", async () => {
    const wrong = await new Client(app.base).post("/api/auth/login", {
      username: "alice",
      password: "wrong-password",
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.error.code, "INVALID_CREDENTIALS");

    const { client, res } = await login(app.base, "alice", "password-123");
    assert.equal(res.status, 200);
    const me = await client.get("/api/me");
    assert.equal(me.status, 200);
  });

  it("未登录访问 /api/me 返回 401；登出后会话失效", async () => {
    const anon = await new Client(app.base).get("/api/me");
    assert.equal(anon.status, 401);

    const { client } = await login(app.base, "alice", "password-123");
    await client.post("/api/auth/logout", {});
    const after = await client.get("/api/me");
    assert.equal(after.status, 401);
  });

  it("启动时按环境变量创建管理员", async () => {
    const { client, res } = await login(app.base, "admin", "admin-pass-123");
    assert.equal(res.status, 200);
    assert.equal(res.json.user.role, "owner");
    const users = await client.get("/api/admin/users");
    assert.equal(users.status, 200);
    assert.ok(users.json.users.some((u: { username: string }) => u.username === "alice"));
  });

  it("普通用户不能访问管理接口", async () => {
    const { client } = await login(app.base, "alice", "password-123");
    const res = await client.get("/api/admin/users");
    assert.equal(res.status, 403);
  });
});
