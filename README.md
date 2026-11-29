# 程序更新大师

多用户软件发布平台：自己的 S3 库、公共库配额、客户端一个接口拿全部更新信息。

- Node 24 + TypeScript，**零第三方依赖**（`node:sqlite`、`node:crypto`、原生 `fetch`）
- 前端原生 JS 单页，无构建步骤
- 镜像：`ghcr.io/aq25-c/update-master:<版本>`

## 客户端怎么拿更新（不需要公共读）

桶保持**私有**，客户端不直连存储，只调一个接口：

```
GET /api/v1/update/lib-4f1971-S1001
```

```json
{
  "ok": true,
  "software": { "id": "S1001", "name": "H8海报大师", "version": "3.2.1", "log": "修复打印偏移", "styleType": 0 },
  "files": [
    { "path": "bin/setup", "name": "setup.exe", "size": 248, "md5": "",
      "selfExtracting": false, "active": true,
      "url": "https://oss.../UPdate/S1001/bin/setup?X-Amz-Signature=..." }
  ],
  "serverTime": "2026-11-29T02:37:40.882Z",
  "expiresIn": 7200
}
```

- `appKey = 库标识-软件ID`（库标识在后台「程序标识」列，形如 `lib-4f1971`）
- 只返回 `active` 的文件；`url` 是**预签名地址**，默认 2 小时有效（`PRESIGN_TTL_SEC` 可调）
- 桶不需要开公共读，只要这把 AccessKey 有 `GetObject` 权限
- 老客户端兼容：`GET /api/v1/config/{appKey}` 返回原配置结构，`downloadUrl` 同样换成预签名
- 无需登录，按 IP 限流 120 次/分钟

## 现在能做什么（P1）

- 开放注册、登录、Cookie 会话、管理员引导
- 库管理：新建 / 编辑 / 删除自己的 S3 库，测试连接，设为默认
- 公共库：管理员创建，所有人可用，按人分配配额（默认 1GB）
- 密钥加密：SecretKey 用 AES-256-GCM 存储，接口只回掩码
- 读取库里的 `software-list.json`，展示软件列表
- 审计：注册、登录、建库、改库、删库、封禁

后续阶段：上传（分片 + 配额预占）、发布管理、客户端单接口、界面全量重构。

## 快速开始

```bash
DATA_DIR=./data PORT=8877 \
ADMIN_PASSWORD='换成你的密码' \
node src/server.ts
```

打开 `http://127.0.0.1:8877`。没设 `ADMIN_PASSWORD` 时，首次启动会生成临时密码打印在控制台。

测试：

```bash
npm test
```

## Docker

```bash
export ADMIN_PASSWORD='换成你的密码'
export MASTER_KEY="$(openssl rand -hex 32)"
docker compose up -d
```

飞牛 NAS：把 compose 里镜像 tag 改成具体版本（`:latest` 不会自动重拉），再 `docker compose pull && docker compose up -d`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 8877 | 监听端口 |
| `DATA_DIR` | ./data | SQLite、主密钥、备份目录 |
| `PUBLIC_URL` | 空 | 对外地址；https 时 Cookie 自动加 Secure |
| `MASTER_KEY` | 自动生成 | 加密 SecretKey 的主密钥，**换掉会导致已存密钥无法解密** |
| `ADMIN_USERNAME` | admin | 首次启动创建的管理员用户名 |
| `ADMIN_PASSWORD` | 随机 | 首次启动创建的管理员密码 |
| `DEFAULT_QUOTA_BYTES` | 1GB | 公共库默认配额 |
| `MAX_FILE_BYTES` | 2GB | 单文件上限 |
| `S3_ENDPOINT` / `S3_BUCKET` / `S3_ACCESS_KEY` / `S3_SECRET_KEY` | 空 | 老系统兼容：首次启动导入为公共库 |
| `RATE_LIMIT_DISABLED` | 0 | 仅测试用，1 关闭限流 |

## 接口（P1）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/auth/register` | 注册并自动登录 |
| POST | `/api/auth/login` | 登录 |
| POST | `/api/auth/logout` | 登出 |
| GET | `/api/me` | 当前用户 + 可用的库 + 配额 |
| GET/POST | `/api/storages` | 库列表 / 新建 |
| PATCH/DELETE | `/api/storages/:id` | 修改 / 删除 |
| POST | `/api/storages/:id/test` | 测试连接 |
| POST | `/api/storages/:id/default` | 设为默认库 |
| GET | `/api/storages/:id/software` | 读软件列表 |
| GET | `/api/admin/users` | 用户列表（管理员） |
| PATCH | `/api/admin/users/:id` | 停用 / 恢复（管理员） |
| GET | `/api/admin/audit` | 审计日志（管理员） |
| GET | `/api/v1/update/:appKey` | 客户端更新信息（公开） |
| GET | `/api/v1/config/:appKey` | 老客户端兼容（公开） |
| GET | `/healthz` | 健康检查 |

## 数据

- SQLite：账号、会话、库、配额、软件索引、审计
- 软件内容仍以 S3 里的 `software-list.json`、`configs/*.json` 为准
- 备份：直接备份 `DATA_DIR/update-master.db` 和 `master.key`

## 已知边界

- 配额目前只有账目字段，上传预占与记账在 P2
- 软件列表只读展示，发布/上传在 P3
- 全开放注册：公网部署建议后续加邀请码开关（配置项已预留思路，未实现）
