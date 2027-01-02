# 海内是什么

海内，是只给家人朋友的地方。

你看到的，只是你选择的人。
你说的话，也只会被他们听见。



# 基于nostr协议的封闭式朋友圈
- 文字加密
- 图片加密
- 只对已添加的朋友可见
- 只展示来自已添加的朋友的信息
- 点对点评论

## Android 应用 ID 迁移

正式版的应用 ID 为 `app.hainei`，后续更新使用 `hainei-android-latest` 发布通道。Android 会把不同应用 ID 视为两个应用。
如果手机已装旧包，请先并行安装新包，再用「系统设置 → 添加设备」迁移账号。确认新包能登录、需要的资料已导出或同步后，再从系统设置卸载旧包。旧包中的本机数据不会随应用安装自动迁移。


## 媒体上传架构

HaiNei Pages/PWA 只包含前端代码。受管默认媒体服务使用独立的 HaiNei Cloudflare Worker：

```text
设备 → HaiNei Worker（验证当前 Nostr 身份、用户状态、撤销状态、配额）
     → Blossom service binding（service API token + issue_upload_token）
     → 返回绑定当前 pubkey 的短期 upload token
设备 → Blossom /upload → 存储后端
```

图片和视频二进制不会经过 HaiNei Worker。Worker 的 `BLOSSOM_SERVICE_TOKEN` 仅存在于 Cloudflare Worker secret 中，不得放入 Vite 环境、Pages、localStorage、IndexedDB 或应用包。

前端只缓存短期用户 token，缓存键包含媒体服务器和当前 pubkey。过期或收到 `401` 后会清除并刷新，上传最多重试一次。用户添加的自定义 Blossom 服务不经过 HaiNei Worker，继续使用用户配置的 API token 或标准 Nostr BUD-11 授权与现有 failover/priority。

### Worker API

- `POST /api/auth/challenge` → `201 { challenge, expiresAt }`
- `POST /api/media/session`，JSON 为 `{ challenge, event, fileSize? }` → `201 { token, pubkey, scope: "upload", expiresAt }`

身份事件必须是有效 Nostr 签名，包含唯一 challenge、动作 `t`、未过期的 `expiration`，并绑定请求的完整 `u`（URL）、`method` 和稳定序列化业务 payload 的 SHA-256 `payload`。challenge 一次性消费；签名不得跨路由、跨方法或篡改 payload 重放。任何客户端标识、版本、请求头、Origin、Referer 或 User-Agent 都不授予权限。

### Cloudflare 配置

`worker/wrangler.toml` 定义：

- D1 binding `DB`：必须填写 Blossom 已有 `blossom-imgbed-db` 的同一个 `database_id`，禁止创建第二个数据库；
- Service Binding `BLOSSOM`：service 为 `blossom-imgbed`；
- secret `BLOSSOM_SERVICE_TOKEN`：对应 Blossom 中 `type=service` 且权限仅为 `issue_upload_token` 的 API Token；
- 配额变量：`MAX_FILE_SIZE_BYTES`、`DAILY_UPLOAD_COUNT`、`DAILY_UPLOAD_BYTES`；默认分别为 25 MiB、500 次/日、5 GiB/日。

Blossom 端对应变量为 `HAINEI_MAX_FILE_SIZE_BYTES`、`HAINEI_DAILY_UPLOAD_COUNT`、`HAINEI_DAILY_UPLOAD_BYTES`，部署时应保持相同值；Blossom 会基于实际上传字节进行最终的原子配额预留。

Pages 构建可设置 `VITE_HAINEI_WORKER_URL` 指向已部署 Worker；它只是公开 API 地址，不是凭据。

## 托管专用 Relay 架构

HaiNei 的专用 Relay 采用与受管 Blossom 相同的服务端凭据模式。长期 App Credential 不进入 PWA：

```text
设备 → HaiNei Worker（Nostr 签名 challenge）
     → 使用 Worker Secret RELAY_APP_TOKEN
     → 专用 Relay /api/app/session
     → 返回绑定当前 pubkey、约 10 分钟有效的 nrs_ 短效 session
设备 → WebSocket subprotocol relay-app.<nrs_...> → 专用 Relay
```

Cloudflare 的 `hainei-media` Worker 需要：

- `RELAY_APP_URL`：普通变量，可填 `wss://...` 或对应的 `https://...` Worker 地址；
- `RELAY_APP_TOKEN`：Secret，只保存 Relay Admin 创建的长期 `nra_...` App Credential。

Worker 对前端仅公开 `GET /api/relay/config` 中的 Relay URL；长期 credential 不会返回浏览器。当前 Nostr 用户通过现有一次性 challenge 签名后调用 `POST /api/relay/session`，Worker 再向 Relay 换取短效 token。短效 token 同时绑定当前 pubkey，过期前 HaiNei 会自动重连刷新。

托管 Relay 会自动加入 HaiNei 的 System Relay 列表并固定 Read / Write；不需要用户在设置页输入 App Token。

### Google 账号恢复（P0 + P1）

Web/PWA 登录页支持可选的「使用Google登录」。它不会把 Google 设为 Nostr 登录方式：Google 只负责取得稳定账号标识与 `drive.appdata` 授权，恢复出的私钥最终仍进入现有 `loginWithNsec()` / `private-key` signer 路径。

配置步骤：

1. 在 Google Cloud Console 启用 Google Drive API。
2. 创建 OAuth 2.0 **Web application** Client ID，并把 HaiNei 的 HTTPS Pages 域名加入 Authorized JavaScript origins。
3. 在 OAuth consent screen 声明 `openid` 与 `https://www.googleapis.com/auth/drive.appdata`。
4. 在 Cloudflare Pages 构建环境设置 `VITE_GOOGLE_WEB_CLIENT_ID`。Web Client ID 是公开客户端标识，不是 secret；不要把 client secret 放进 Vite 环境。
5. 重新构建 Pages。未配置该变量时 Google 按钮不会显示，现有 Nostr / 通行密钥登录行为保持不变。

Google Drive 只保存随机文件名 `hainei_bk_<uuid>.bin` 的加密 blob，不在文件名或明文元数据中保存 npub。恢复密钥由 Google `sub` + 6–8 位恢复 PIN 经 PBKDF2-SHA256（600,000 次）派生，再用于 NIP-44 v2 加密私钥；access token 仅保留在当前页面会话内。

当前这一路径只在正常浏览器 / PWA 中启用。Capacitor Android APK 是嵌入式 WebView，而 Google OAuth 不支持在嵌入式 user-agent 中直接完成网页登录，因此原生容器会隐藏该按钮；Android 原生 Google Sign-In bridge 后续单独接入。

后台推送的生产迁移、VAPID 配置、Worker/Pages 部署与冒烟检查见 [`worker/PUSH_DEPLOYMENT.md`](worker/PUSH_DEPLOYMENT.md)。

## 环境要求
- Node.js 20–22
- npm 或 yarn

## 安装与运行
1. 克隆 / 拷贝项目代码到本地
2. 安装依赖：
   ```bash
   npm install
   ```
   或
   ```bash
   yarn install
   ```

3. 运行开发服务器：
   ```bash
   npm run dev
   ```
   或
   ```bash
   yarn dev
   ```

4. 打开浏览器访问开发 URL（通常 http://localhost:5173）

## 构建
```bash
npm run typecheck
npm test
npm run build
npm run preview
```

## Cloudflare 部署

部署顺序：先对 Blossom 的现有 D1 执行新迁移并部署兼容的 Blossom；再创建 service API token、配置 Worker secret/D1/Service Binding、部署 HaiNei Worker；最后设置 Pages 的 Worker URL 并部署前端。完成后验证真实上传，并确认未列入白名单的外部 Nostr 客户端仍返回 `403`。

```bash
# 首次需要先登录并创建 Pages 项目
npm exec wrangler login

# macOS / Linux
export CF_PAGES_PROJECT_NAME=hainei

# Windows PowerShell
$env:CF_PAGES_PROJECT_NAME="hainei"

# Windows CMD
set CF_PAGES_PROJECT_NAME=hainei

# 创建 Pages 项目
npm exec wrangler pages project create "$CF_PAGES_PROJECT_NAME"     # macOS / Linux
npm exec wrangler pages project create $env:CF_PAGES_PROJECT_NAME   # Windows PowerShell
npm exec wrangler pages project create %CF_PAGES_PROJECT_NAME%      # Windows CMD

# Cloudflare Pages
npm run deploy:cf:pages
```
