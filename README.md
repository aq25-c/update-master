# 程序更新大师

多用户软件发布平台：软件 → 版本 → 文件，自己的 S3 库、公共库配额、客户端一个接口拿最新版。

- Node 24 + TypeScript，**零第三方依赖**（`node:sqlite`、`node:crypto`、原生 `fetch`）
- 前端原生 JS 单页，无构建步骤
- 镜像：`ghcr.io/aq25-c/update-master:<版本>`
- 镜像用 esbuild 打包成单个 `dist/server.js`（devDependency，运行时仍零依赖），**镜像里不含 `src/` 源码**

## 授权与免费额度

不激活也能用，但有限额：**最多 3 个软件，每个软件最多 2 个版本**。激活后不限。

激活方式（管理员，侧栏「授权」页）：

1. 填授权服务器地址（授权系统，如 `https://license.example.com`）
2. 填授权系统的客户账号、密码
3. 产品编码默认 `2`，模块编码默认 `1`（和授权系统里的产品/模块对应）
4. 点「激活」：服务端调授权系统登录接口，自动绑定这台设备并占一个席位，随后每 24 小时心跳

说明：

- 设备 ID 在 `DATA_DIR/device-id`，容器重建/升级只要数据卷在就不变；换机器或删卷要重新激活
- 授权到期、被吊销、或连续 7 天联系不上授权服务器 → 自动回到上面的限额
- 只拦「新建软件 / 新建版本」；已发布内容和客户端下载不受影响

## 本地库（服务器磁盘）

「新建库」里可以选类型：

- **网络库（S3 兼容）**：原来的方式，浏览器直传对象存储
- **本地库**：文件存在服务器 `DATA_DIR/local/<库标识>/` 下，目录名就是库编码（如 `lib-2x2vf8`）

本地库的限制：

- 只有管理员能创建；普通用户只能建网络库（开放注册 + 服务器磁盘风险太大）
- 创建/编辑时可以设**最大容量**（GB），超过就拒绝上传，提示剩余空间
- 上传走服务端直传接口 `/api/v1/local-upload/<token>`，下载走 `/api/v1/download/<token>`（会记一次下载）
- 删除本地库会连同目录一起删掉

## 存储授权与换库

- 侧栏分「软件管理」「存储管理」两个入口
- 公共库：所有人可用，按配额（管理员可在「配额管理」里按人调）
- 管理员的私有库：在「存储管理 → 授权用户」里勾选给指定用户，**授权时可设配额**（GB，留空不限），超额上传会被拦
- 库名称随时可改；公共库由管理员改，私有库由库主改
- 取消授权后：
  - 该软件标记「当前库已不可用」，**不能直接新建版本**
  - 新建版本时选一个新的库，重新上传；换库的版本不能复制旧文件
  - **已经上传的文件仍可下载**，客户端用 `?version=旧版本` 也能取到

## 数据模型：软件 → 版本 → 文件

- 软件归属用户，创建时选一个库，之后不能换库
- 每个软件有多个版本，**新版本必须大于当前最高版本**（1.0.0 → 1.1.0），不能降级
- 新版本可以复制上一版本的**全部文件**（共享存储对象，不重复占空间），也可以从空版本开始
- 删除版本或单个文件时，只有**没有其它版本引用**的对象才真正从存储删除；删除软件会清掉全部版本、配置和对象
- S3 布局：`configs/{软件ID}/{版本}.json`、`UPdate/{软件ID}/{版本}/...`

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

- `appKey` 在软件页顶部点一下就能复制，形如 `lib-4f1971-S1001`
- 默认返回**最高版本**；要指定版本加 `?version=1.1.0`
- 只返回 `active` 的文件
- `url`：走服务端 `/api/v1/download/<token>`，先记一次下载再 302 到文件（本地库则直接流式返回）
- `directUrl`：存储的预签名直链，不计下载次数，默认 2 小时有效（`PRESIGN_TTL_SEC` 可调）
- 桶不需要开公共读，只要这把 AccessKey 有 `GetObject` 权限
- 老客户端兼容：`GET /api/v1/config/{appKey}` 返回原配置结构，`downloadUrl` 同样换成预签名
- 无需登录，按 IP 限流 120 次/分钟
- **完整字段表、错误码、调用示例在后台左侧「接口说明」页**（只讲更新接口，可直接发给客户端开发）
- 「接口说明」分三页签：更新接口 / S3 配置 / 服务域名 Region（七牛云 + 阿里云各地域 Endpoint 对照，新建库直接照抄）

## 上传（浏览器直传，桶保持私有）

上传都发生在**某个版本**下面：

1. 前端算 MD5（纯 JS，不依赖 https）→ `POST /api/software/:id/versions/:version/files/init` 申请预签名 PUT
2. 服务端校验配额并**预占**，返回一次性上传地址
3. 浏览器 `PUT` 直传到存储（最多 5 个文件并发，带进度）
4. `POST .../files/complete`，服务端 `HEAD` 校验大小后记账、写版本配置

存储名规则：`时间戳_5位随机_MD5`，**不带后缀**；原始文件名单独保存。

桶必须配置 CORS，否则浏览器直传会被拦。阿里云 OSS 示例：

```xml
<CORSConfiguration>
  <CORSRule>
    <AllowedOrigin>https://update.example.com</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>POST</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedMethod>DELETE</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedHeader>*</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <ExposeHeader>x-oss-request-id</ExposeHeader>
    <MaxAgeSeconds>1</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>
```

MinIO / 自建 S3 同理，允许来源填后台域名即可。缓存时间填 1 秒（改完规则立刻生效，不被旧预检缓存挡住）。

### 新建 S3 库前，存储侧要有这些

| 项目 | 要求 |
|---|---|
| 桶 | 保持**私有**，不要公共读/公共写，不需要绑静态网站域名 |
| AccessKey 权限 | `s3:GetObject`、`s3:PutObject`、`s3:DeleteObject`、`s3:ListBucket`（限定该桶） |
| CORS | 允许后台域名，方法 `GET/PUT/HEAD`，Header `*`，暴露 `ETag`；后台「存储管理 → CORS」可一键写入 |
| AK 额外权限 | 一键写 CORS 需要 `PutBucketCors`（阿里云 `oss:PutBucketCors`）；写失败会提示“自动设置失败，需要手动设置”，按接口说明页的 XML 手工配一次即可 |
| Endpoint | OSS 用 `https://oss-cn-xxx.aliyuncs.com`；MinIO 用 `http(s)://host:port` |
| Region | 与 Endpoint 地域一致；MinIO 随便填 `us-east-1` |
| Path-Style | MinIO / 自建一般要开；云厂商一般关 |

常见报错：`AccessDenied` 查 AK 权限和桶策略；`SignatureDoesNotMatch` 查 SecretKey 和 Region；上传报跨域查 CORS；`NoSuchBucket` 查桶名和 Endpoint 是否内网。

## 现在能做什么（P1 + P2）

- 开放注册、登录、Cookie 会话、管理员引导
- 库管理：新建 / 编辑 / 删除自己的 S3 库，测试连接，设为默认
- 公共库：管理员创建，所有人可用，按人分配配额（默认 1GB）
- 密钥加密：SecretKey 用 AES-256-GCM 存储，接口只回掩码
- 三个一级入口：首页（统计）、软件管理（软件列表/版本/文件）、存储管理（库、授权、配额）；侧栏不再放软件列表
- 软件：新建时选库；一个软件多个版本，版本只能向上，必要时可换库重发
- 版本：复制旧版本一键继承文件，或从空版本开始；可单独删除某个版本
- 文件：拖拽 / 多选 / 文件夹上传、启停、自解压标记、删除（无引用才删对象）
- 配额：上传预占 → 完成记账 → 删除回退 → 一键对账；私有库不限
- 管理员：用户封禁/恢复、公共库按人分配配额（默认 + 单独）、审计日志
- 审计：注册、登录、建库、改库、删库、发布、上传、删除、配额调整、封禁

后续阶段：大文件分片与断点续传、客户端 SDK 示例、操作日志导出。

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
| `LOCAL_MAX_BYTES` | 5GB | 本地库默认容量（建库时也会填） |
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
| GET/POST | `/api/software` | 我的软件列表 / 新建软件（选库） |
| GET/DELETE | `/api/software/:softId` | 软件详情（含版本）/ 删除软件 |
| POST | `/api/software/:softId/versions` | 新建版本（可 copyFrom） |
| DELETE | `/api/software/:softId/versions/:version` | 删除版本 |
| GET/PATCH | `/api/software/:softId/versions/:version/config` | 版本配置 / 改日志 |
| POST | `.../versions/:version/files/init` | 申请预签名上传（配额预占） |
| POST | `.../versions/:version/files/complete` | 上传完成，记账并写配置 |
| PATCH/DELETE | `.../versions/:version/files/:index` | 启停 / 自解压 / 删文件 |
| POST | `/api/storages/:id/reconcile` | 对账 |
| GET | `/api/admin/users` | 用户列表（管理员） |
| PATCH | `/api/admin/users/:id` | 停用 / 恢复（管理员） |
| GET/PATCH | `/api/admin/quotas` | 配额查看与调整（管理员） |
| GET/POST | `/api/admin/storages/:id/grants` | 查看 / 修改库授权（管理员） |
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
