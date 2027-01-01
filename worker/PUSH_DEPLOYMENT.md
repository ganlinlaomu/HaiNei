# HaiNei 后台推送部署

后台推送复用现有 `hainei-media` Worker 和 `blossom-imgbed-db` D1。不要创建第二个 Worker 或数据库。

## 1. 配置现有 VAPID 密钥

保持现有 `VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_KEY` 和 `VAPID_SUBJECT` 不变。公钥可以提交；不要提交、打印或记录私钥。如需重新录入现有私钥，使用交互式命令：

```bash
npm exec wrangler -- secret put VAPID_PRIVATE_KEY --config worker/wrangler.toml
```

## 2. 应用生产 D1 迁移并部署现有 Worker

`0002_push_subscriptions.sql` 创建订阅表；`0004_security_controls.sql` 新增原子限流、收件人授权和推送去重表；`0009_deferred_push.sql` 新增设备状态令牌和前台消息的持久化延迟表。**必须先完成 D1 迁移并创建 Queue，再部署 Worker 和前端**。以下命令明确作用于 `worker/wrangler.toml` 中绑定的现有生产数据库和队列：

```bash
npm exec wrangler -- d1 migrations apply DB --remote --config worker/wrangler.toml
npm exec wrangler -- queues create hainei-push-deferred --config worker/wrangler.toml
npm exec wrangler -- deploy --config worker/wrangler.toml
```

`queues create` 只需首次执行；若提示队列已存在，可直接继续部署。Queue 只保存 endpoint 的 SHA-256 标识并负责唤醒，待发消息仍以 D1 为准，因此重试不会丢失或重复展示。

部署前确认 `VAPID_PUBLIC_KEY` 不为空；`VAPID_PRIVATE_KEY` 只应存在于 Cloudflare Worker secret。

## 3. 让 Pages 前端请求该 Worker

`not_found` 通常表示 Pages 构建没有设置 Worker 地址，请把下面地址替换为实际的 `hainei-media` Worker URL 后重新构建 Pages：

```bash
VITE_HAINEI_WORKER_URL="https://hainei-media.<workers-subdomain>.workers.dev" \
CF_PAGES_PROJECT_NAME="hainei" \
npm run deploy:cf:pages
```

若使用 Git 集成自动构建，请在 Cloudflare Pages 的生产环境变量中设置同名 `VITE_HAINEI_WORKER_URL`，然后触发一次新的生产部署。

## 4. 生产冒烟检查

先验证公开路由存在且返回非空公钥：

```bash
export HAINEI_WORKER_URL="https://hainei-media.<workers-subdomain>.workers.dev"
curl -fsS -X POST "$HAINEI_WORKER_URL/api/push/public-key"
```

预期为 `{ "publicKey": "..." }`，而不是 `not_found` 或 `push_not_configured`。

然后在 HaiNei 设置中点击“开启推送”。该操作用当前 Nostr 账号对**完整 URL、POST 方法和业务 payload 哈希**签名，通过一次 `/api/push/sync` 同时登记订阅和当前 accepted 好友列表，并取得只属于该 endpoint 的设备状态令牌。10 分钟内相同配置不会重复要求远程签名器确认。用只返回计数的查询确认订阅和授权已写入：

```bash
npm exec wrangler -- d1 execute DB --remote --config worker/wrangler.toml \
  --command "SELECT COUNT(*) AS subscription_count FROM hainei_push_subscriptions; SELECT COUNT(*) AS authorization_count FROM hainei_push_authorizations; SELECT COUNT(*) AS pending_count FROM hainei_pending_pushes"
```

从另一已接受好友账号发送一条私信，确认 `/api/push/trigger` 正常时返回通用 `202 { "accepted": true }`，发送失败时返回 `503 { "error": "push_delivery_failed" }` 供发送端重试，不返回收件人订阅数或设备信息；后台实际投递必须要求该 sender 仍在收件人的授权表中，并按 canonical message id 去重。系统通知严格只有：

```text
HaiNei
你有新的私信消息
```

点赞、评论和好友活动不得触发推送；私信推送载荷不得包含发送者、pubkey、消息、动态、评论、资料或任何解密内容。最后关闭推送，再次查询计数，确认对应订阅已删除。

前台设备的普通私信不会立即交给 Apple/FCM，避免 iOS 顶部横幅。Worker 先把它写入 D1 并延迟约 42 秒复查：页面仍在前台则删除待发项；页面已隐藏则补发。页面隐藏时会用设备状态令牌和 `keepalive` 立即清除前台状态，并让 Queue 提前补发，不需要 Nostr 或 NIP-46 再签名。语音来电继续使用第 7 节的独立 1.5 秒页面接管流程，不进入 40 秒延迟。


## 5. 安全回滚注意

本批次是“数据库迁移先行”的兼容升级。若 Worker 部署后需要回滚前端，可保留 `0004` 新表；旧前端不会读取这些表。不要在回滚时删除 `hainei_push_authorizations` / `hainei_push_deliveries` / `hainei_rate_limits`，以免正在运行的新 Worker 实例出现表缺失。

若只回滚 Worker，则应同时暂停新前端部署，因为新前端的请求签名包含 `u` / `method` / `payload` 绑定标签，并会调用 `/api/push/policy`。

## 6. 本机推送测试与故障恢复

Pages 自动发布不会部署 `worker/`。本次修复增加 `/api/push/test`，必须另外运行第 2 节的 Worker 部署命令；已有迁移无需新增表，保持现有 VAPID 密钥不变。

在已安装的 PWA 中打开“系统设置 → 后台推送 → 测试本机推送”。测试请求使用当前账号签名，只能向该账号已登记的本机 endpoint 发送，不需要自己成为自己的好友。结果区分订阅不存在、订阅已过期、发送失败和系统推送服务已接受。最后一种结果仍需以本机实际显示通知为准。

- 若显示 Worker 尚未部署：部署最新 Worker，不能只更新 Pages。
- 若订阅不存在或过期：关闭再开启推送，重新登记本机订阅。
- 若发送失败：使用 `npm exec wrangler -- tail --config worker/wrangler.toml` 查看推送供应商状态码；日志不会包含完整 endpoint、订阅密钥或 VAPID 私钥。
- 若测试可显示而好友私信没有提醒：让发送端也更新前端，然后检查接收账号 `/api/push/policy` 是否已同步该 accepted 好友。

发送端现在将推送请求单独持久化。请求失败、网络断开或 PWA 被挂起后，在解锁恢复或联网时重试，退避最长 15 分钟、有效期 24 小时；不会重新发布已经发送的私信，也不会补发修复前历史消息的提醒。Worker 已接受的请求不再重试；供应商接受也不等同于设备已显示通知。

## 7. 语音来电的页面／系统通知交接

本次修复必须同时发布 Worker 和 Pages，先部署 Worker。没有新增 D1 迁移，保留现有 VAPID 密钥：

```bash
npm exec wrangler -- deploy --config worker/wrangler.toml
```

普通消息继续使用 `foreground_until`；语音邀请绕过该过滤，避免 PWA 刚退出、离开状态上报被挂起时，在 40 秒内漏掉来电。Worker 在创建来电 Web Push **之前**等待 1.5 秒。页面只有在来电组件已挂载且仍可见、账号和通话仍匹配时，才能签名调用 `/api/push/call-handled`，提交 canonical invite message ID、sender pubkey 和本机 subscription endpoint。确认只抑制该设备的同一邀请，不影响同账号其他设备。

确认记录复用现有 `hainei_push_deliveries`，以 `SHA-256("call-handled:" + endpoint)` 隔离于供应商投递记录；仅接受最近 5 秒的记录，由既有定时清理删除。接口认证绑定 URL、方法和 payload，且只允许确认本账号已经登记的 endpoint。不保存明文通话 room、secret 或来电者姓名。发送端仍只收到通用 accepted 响应；设备计数和 `handled` 仅记录在 Worker 日志，不能向发送者泄露收件人的设备信息。

未及时确认时优先保证提醒：照常创建系统通知，不因窗口可见而静音／关闭来电通知。已收到的 Web Push 仍展示可见通知，不能通过 Service Worker 静默吞掉推送来避免双横幅。页面铃声自动播放失败只保留页面接听／铃声重试按钮，不再另建系统通知。已接管的来电仍在响铃时若页面切到后台，页面同步发消息给 Service Worker，尽力交还系统提醒；回到前台再撤下，接听／取消优先于异步通知创建，重复后台事件不再创建第二条。点击来电通知优先 focus 已有窗口并读取加密邀请缓存，不 navigate／重载当前通话。

来电请求快速失败时最多重试一次，使用同一 canonical ID，且只在最初 5 秒内、呼叫仍在进行时启动重试。普通消息原有持久化重试不变；来电不会进入 24 小时补发队列。`call_push_requested` 表示服务器接受请求，不代表手机已显示。页面确认结果见 `call_notification_handoff`，失败见 `call_notification_handoff_failed`。

发布后用两台真实设备验证：前台来电只显示页面提醒；关闭 PWA 后立即拨打以及等一分钟后拨打均有系统通知；铃声 autoplay 被拒绝不再额外弹系统横幅；同账号另一台后台设备仍收到通知；点通知唤回当前页面；快速接听／拒绝与 Relay 乱序回执不产生幽灵来电。网络严重延迟、系统通知权限／专注模式和 iOS 后台调度仍可能影响送达，不能以单元测试代替 iPhone 实测，也不能宣称具备 CallKit 系统电话能力。


## 8. 已读私信取消延迟推送

此修复需要先发布 Worker，再发布 Pages，无新增 D1 迁移。新增 `/api/push/read` 使用现有 endpoint 专属 presence token，按本机、发送人和 canonical message ID 确认已读；复用 `hainei_push_deliveries` 去重记录，并删除对应 `hainei_pending_pushes`，防止先已读、后触发推送的乱序情况。每次最多确认 20 条，不改变前台租约和其他设备的提醒。

客户端先保存待确认消息，立即用 keepalive 上报；失败会在下次前台状态心跳重试，切后台前先完成待确认消息。该过程独立于发给好友的已读回执设置。Service Worker 同时记录对应的通知 ID，处理已在途的旧推送并撤下该消息的现有通知，其他未读消息仍可提醒。

发布后验证：前台读完私信立即退出不再补发；保留一条未读后退出仍提醒；先读后到达推送触发请求不会再提醒；断网阅读、恢复连接后确认重试；同账号其他设备仍正常提醒。已经交给系统的推送无法撤回，WebKit 对已处理推送沿用现有的短暂静音通知并关闭逻辑，仍需 iPhone 实测。

## Android 正式版原生推送

默认构建不需要 Google Play 服务。正式版 APK 在用户主动开启推送后，通过 Android 前台服务与现有 Worker 的 `/api/push/android` 保持加密连接。常驻通知显示连接状态。系统限制后台活动、强行停止或重启设备后可能需要重新打开应用。关闭推送会停止服务。

先部署包含 AndroidChannel Durable Object 绑定和首次 SQLite 类迁移的 Worker，再发布 APK。无需配置 Firebase 或新增 D1 表。服务器校验现有设备状态令牌，每个账号和设备独享连接。断线期间每类只保留一个待提醒标记，私信有效期 24 小时，来电 30 秒。只传送提醒类型，应用从中继同步消息。安装后在「系统设置 → 后台推送」开启并测试，再退到后台检查好友私信和来电。

### 可选的 FCM 构建

设置以下两项凭据后重新构建可改用 Firebase Cloud Messaging HTTP v1，此模式需要设备有可用的 Google Play 服务。独立的 Android 6 GeckoView 兼容包不使用 Capacitor。浏览器继续使用 VAPID。

1. 在 Firebase 项目注册 Android 应用 `cafe.aso.hainei`，下载客户端 `google-services.json`。将该文件的单行 Base64 放进 GitHub Actions 仓库 Secret `HAINEI_GOOGLE_SERVICES_BASE64`。工作流校验包名，构建前端时设置 `VITE_ANDROID_FCM=true`，并把文件放到生成的 `android/app/`。缺少配置时，APK 使用上述常驻连接。
2. 在同一项目启用 Firebase Cloud Messaging API，给专用服务账号授予发送消息的权限。将服务账号 JSON 作为下列命令的标准输入。它包含私钥，只交给 Worker，不能放进客户端、Git 或日志。

   ```sh
   npm exec wrangler -- secret put FCM_SERVICE_ACCOUNT --config worker/wrangler.toml < /secure/path/service-account.json
   npm exec wrangler -- deploy --config worker/wrangler.toml
   ```

3. 在 GitHub Actions 运行 Android APK 工作流，安装构建结果。进入「系统设置 → 后台推送」，开启并授权，点击「测试本机推送」。在系统通知设置中检查「私信消息」和「语音来电」渠道。
4. 将应用退到后台，让已接受的好友分别发送私信和发起来电。确认锁屏只显示通用提醒，点按进入会话列表。再测试静音、关闭推送和切换账号。强行停止应用或禁用系统通知可能阻止投递。

Android 与 Web 共用现有订阅表、授权、限流、前台延迟和去重逻辑，无需新增迁移。`fcm:` 开头的设备标识只用作 FCM 目标，不能当作 URL 请求。不要记录完整设备令牌。FCM 只收到通用提醒，打开应用后由应用同步消息。设备令牌变更时重新登记，进程关闭期间的令牌变更在下次账号解锁时同步。

参考 [Firebase 服务端授权](https://firebase.google.com/docs/cloud-messaging/auth-server) 和 [FCM 错误代码](https://firebase.google.com/docs/cloud-messaging/error-codes)。
