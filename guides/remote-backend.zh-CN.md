# 自建远程后端

`--remote-server` 运行一份 VRCX-0 Rust 业务后端。VRChat 登录、Pipeline、好友状态机、数据库和通知规则驻留在服务端。Windows、浏览器以及手机浏览器使用同一套 React 页面。退出客户端后，服务进程继续采集。网页里的 VRChat「退出登录」会结束共享会话。

## 使用 Docker Compose

在仓库根目录生成访问令牌并启动容器。令牌保存在权限为 `0600` 的 `deploy/remote/.env.local` 中。

```bash
if [ ! -f deploy/remote/.env.local ]; then
    (umask 077; printf 'VRCX_REMOTE_TOKEN=%s\nVRCX_REMOTE_PORT=8789\n' "$(openssl rand -hex 32)" > deploy/remote/.env.local)
fi
docker compose -f deploy/remote/compose.yaml up -d --build --wait
```

首次启动后，打开 `http://127.0.0.1:8789`，输入访问令牌，再登录 VRChat。网页默认在当前浏览器配置中按站点保存已验证的令牌，重新打开时自动连接。临时使用时可取消「记住访问令牌」，让令牌只保留在当前标签页会话里。`profile` 卷保存账户会话和数据库。Compose 在 Linux 上使用 host 网络，所以站点仍只监听 loopback。网页、Windows 或手机要从其他设备访问时，使用下文的 HTTPS 反向代理。

只使用 Windows 客户端时，可在 `deploy/remote/.env.local` 设置 `VRCX_REMOTE_WEB_UI=0`，然后运行 `docker compose -f deploy/remote/compose.yaml up -d`。此时网页入口返回 404，客户端仍能通过 API 连接和登录，健康检查使用 `/healthz`。也可以构建 `deploy/remote/Dockerfile` 的 `api-runtime` 阶段，镜像只包含 API 运行所需的文件。服务器内部通过隐藏的 Tauri WebView 调用上游命令注册表。

停止和查看容器日志时使用同一个 Compose 文件。

```bash
docker compose -f deploy/remote/compose.yaml stop
docker compose -f deploy/remote/compose.yaml logs -f --tail 50
```

## 直接运行服务器

推荐在专用账户下运行 Linux 服务。需要 Node 24、Rust、Linux Tauri 构建依赖和 Xvfb。服务器的隐藏 WebView 只用于复用上游 Tauri 命令注册。服务启动后不需要保持浏览器连接。

```bash
npm ci
npm run build:remote-web
cargo build --release --locked -p vrcx-0 --bin vrcx-0
mkdir -p /srv/vrcx-0/profile
export VRCX_REMOTE_TOKEN="$(openssl rand -hex 32)"
export VRCX_REMOTE_DIST="$PWD/dist-web"
xvfb-run -a ./target/release/vrcx-0 --remote-server --data-dir /srv/vrcx-0/profile
```

把令牌和 `VRCX_REMOTE_DIST` 放进进程管理器的环境文件，重启沿用同一份数据目录。`VRCX_REMOTE_PORT` 默认为 `8789`，只监听 IPv4 loopback。对其他设备提供服务时，用 HTTPS 反向代理转发整个站点，例如 Caddy 配置如下。

```caddyfile
vrcx.example.net {
    reverse_proxy 127.0.0.1:8789
}
```

令牌赋予共享 VRChat 会话的操作权限。浏览器打开 HTTPS 站点后输入令牌，再在 VRCX-0 界面登录 VRChat。如果 VRChat 要求重新验证，在同一个页面完成验证。其他已经连接的客户端会接收到会话投影。服务端、网页静态资源和 Windows 客户端使用同一次构建对应的源码。

## Windows 游戏电脑

安装 Windows x64 包后，从开始菜单打开 `VRCX-0 Remote`。在应用窗口填写服务器地址和访问令牌。同一台电脑上的 Docker 服务器可用默认地址。初次连接成功后，应用默认将令牌保存到当前 Windows 用户的凭据管理器，重启时自动连接。服务器暂时离线时可重试已保存的连接。服务器拒绝旧令牌时会返回连接表单。在应用菜单可选择「忘记服务器连接」来清除客户端的凭据。也可以用环境变量设置地址和令牌，环境变量优先用于自动连接。

```powershell
$env:VRCX_REMOTE_URL = 'https://vrcx.example.net'
$env:VRCX_REMOTE_TOKEN = '<服务器令牌>'
.\vrcx-0.exe
```

Windows 安装包和网页分别构建，各自使用本机 Tauri 或 HTTP 的连接入口，共用上游 React 页面和组件。Windows 远程版沿用 VRCX-0 的自绘标题栏，有独立的本机数据目录和单实例锁。安装包使用 `deploy/remote/tauri.windows.json` 构建，排除了远程 HTTP 服务和服务端日志写入。客户端不会启动本地业务后台。

Windows 保留本机启动游戏、进程检测、VRChat 日志读取、配置文件编辑、缓存管理、注册表备份、本机截图和 SteamVR 渲染。只应配置一台负责上传的游戏电脑。日志能关联到服务器当前 VRChat 账号时才上传。补传依赖 VRChat 仍保留源文件。超过两分钟或早于服务器已经发布的日志水位的记录走历史写入，避免覆盖当前房间。请将服务器和游戏电脑的系统时钟同步。浏览器和手机浏览器的分享、收藏、邀请和好友页面继续使用原有命令，依赖桌面文件对话框、系统托盘、安装更新等的操作依平台提供。

## 数据导入和本机设置

在网页的「设置 → 高级 → 导入与恢复」点击选择文件。可上传 VRChat 的 `.txt` 日志和 VRCX-0 生成的 `.vrcx0backup` 备份。如选择 `VRCX-0.sqlite3`，请先退出原版 VRCX-0，让数据库完成写入。Windows 使用系统对话框选择数据库时会自动生成包含已提交写入的 SQLite 快照。确认恢复会替换服务器数据库并重启服务。日志导入会补录历史。

网页会显示上传百分比、服务端处理状态和导入结果。每份日志最多 256 MiB，每次最多暂存 32 份且共计 512 MiB。数据库上传上限为 512 MiB。导入经过反向代理时，也要允许相应的请求体大小和上传时间。

VRChat 文本日志使用生成它的电脑的本地时间。手动导入前，在 `deploy/remote/.env.local` 将 `TZ` 设为那台电脑的时区，例如 `TZ=Asia/Shanghai`，然后重新启动容器。直接运行服务时也可设置同一个环境变量。Windows 自动采集会在游戏电脑上解读日志时间。

Windows 的「从旧版 VRCX 导入」会自动查找旧版 VRCX 的数据库，以 SQLite 快照上传。网页也可以选取已退出旧版 VRCX 后复制的 `VRCX.sqlite3`。服务器先升级临时副本，再通过同一个确认窗口恢复数据库。原版 VRCX-0 的浏览记录和近期好友动态应从原版 VRCX-0 的备份或数据库恢复。

网页隐藏系统、VR、本机媒体和其他依赖游戏电脑的设置。Windows 将托盘、窗口、VR 显示等设置写入本机配置。外观等浏览器可用的本机偏好保存在各自客户端。好友、历史、通知规则和 Webhook 继续由服务器统一管理。

## QQ 通知

QQ 转发进程使用现有 `vrcnotifier/src/qq.js`，独立于 VRChat 登录。需要当前 QQ Bot AppID 对应的已绑定用户 OpenID 和主动消息权限。安装 vrcnotifier 依赖后，**只启动下面的转发脚本**。

```bash
export VRCNOTIFIER_DIR=/srv/vrcnotifier
export QQ_APP_ID='<AppID>'
export QQ_APP_SECRET='<AppSecret>'
export QQ_OPENID='<已绑定用户的 OpenID>'
export VRCX_QQ_WEBHOOK_TOKEN="$(openssl rand -hex 32)"
export VRCX_QQ_DATABASE=/srv/vrcx-0/profile/qq-deliveries.db
node scripts/remote/qq-webhook.mjs
```

从远程界面打开原有通知设置，选择通用 Webhook，地址填写 `http://127.0.0.1:8790/<VRCX_QQ_WEBHOOK_TOKEN>`。如自定义了负载字段，保留 `eventId`、`event`、`title`、`message`。在 Webhook 的筛选设置勾选上线、下线、位置、状态、邀请、戳一戳和群组公告，按收藏好友分组选定联系人，按群组规则设置公告。转发器使用 `eventId` 持久去重。QQ 发送失败时，Webhook 投递面板会记录故障。主动消息接口缺少幂等键，为避免结果不明时重复投递，转发器每个 `eventId` 最多发起一次 QQ 发送尝试。

点击「发送测试 Webhook」可验证绑定的 QQ 是否收到消息。使用自定义负载时也要保留 `timestamp`，测试消息用它去重。

## 测试与跟进上游

```bash
npm test -- src/platform/remote
node --test scripts/remote/qq-webhook.node-check.mjs
cargo test -p vrcx-0-composition --test headless_notification_webhook
cargo test --no-default-features -p vrcx-0 --lib remote::logs
VRCX_REMOTE_URL=http://127.0.0.1:8789 node scripts/remote/smoke.mjs
```

烟雾测试检查认证、命令注册和共享存储。合入上游时，检查 [远程命令清单](../src-tauri/src/remote/commands.txt) 中名称仍在 `bindings_export.rs`。新增纯业务命令经过检查后加入清单，客户端继续使用原有生成的参数和返回类型。兼容入口位于 `src/platform/tauri` 和 `src-tauri/src/remote`。

用 [好友状态样例](../scripts/remote/fixtures/friend-presence.jsonl) 比较上游原版和合入远程功能后的版本。先在原版工作树执行第一条命令生成基准，在试合入的工作树执行第二条命令比较结果。变量 `VRCX0_WS_TRACE` 指向同一份 JSONL 的绝对路径。也可将它指向按同一格式捕获的 Pipeline 记录。

```bash
VRCX0_REPLAY_DUMP=/tmp/vrcx-presence-golden.jsonl cargo test --locked \
  -p vrcx-0-application-realtime ws_trace_replay_matches_golden -- --ignored
VRCX0_REPLAY_EXPECT=/tmp/vrcx-presence-golden.jsonl cargo test --locked \
  -p vrcx-0-application-realtime ws_trace_replay_matches_golden -- --ignored
```

在 `codex/remote-upstream-dec07` 试合入 `243bde63b` 后，样例中的上线、换房、可加入状态、离线和迟到事件得到了与上游一致的状态变化及动态记录。游戏日志测试让原版按文件顺序处理，远程版按网络到达顺序接收并重复补传旧文件。两端最终显示相同房间，旧房间历史都只计一次。

用真实 VRChat 和 QQ 账号检查客户端退出后好友上下线和邀请仍能写入并投递。再次打开 Windows 与网页查看同一好友，再让游戏电脑离线、换房、恢复连接。使用游戏日志历史及当前房间来分别确认补传和实时状态。SteamVR 手腕和头显通知需使用真实 SteamVR 环境验收。
