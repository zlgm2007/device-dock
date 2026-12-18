# DeviceDock 设备坞

**Android 真机池管控 MVP**：把通过 USB / 无线调试连接的 Android 手机集中管理起来，在浏览器里**同时看到多台手机画面、申请独占占用、远程点击滑动输入、重置设备，并全程留痕**。

核心闭环：**设备接入（adb）→ 注册心跳 → 独占租约 → 实时看屏 → 远程操控 → 重置流水线 → 操作审计**。

- 零第三方依赖：只用 Node.js 内置模块，无需 `npm install`；前端原生 ES Module，无需构建。
- 实时画面默认走 `adb screenrecord`（设备硬件编码 H.264）→ 本机 `ffmpeg` 转 MJPEG → 浏览器 `<img>` 直显，默认目标 **30 FPS**（实测 27~30 FPS）；没有 ffmpeg 或流连续失败时自动退回截图轮询。
- 多设备同屏：每台在线设备一个常驻面板、各自独立画面流与独立租约，**切换聚焦不会断开或重启画面流**。
- 连接稳定性：离线抗抖动判定、流会话离线暂停与自动续接、前端退避重连、adb 看门狗自愈、页面内置「运行日志」。
- 手机网络请求：占用设备后可一键开启抓包（系统全局代理 + `adb reverse` 经 USB 反连本机代理），在右侧「手机网络」标签（顶部独立 tab）查看 HTTP/HTTPS 请求、所属前台 App，支持筛选、展开详情与导出标准 HAR；HTTPS 可解密（需在手机安装 CA 证书），App 拒绝证书时自动直通不阻断网络；停止/释放/离线/退出自动恢复手机代理。
- 按 App 专用 CA（小红书）：`data/certs/<appId>/` 按 App 管理独立 CA（内置「小红书 CA」），抓包下拉选择「小红书 CA」→ 启动独立 mitmproxy 实例（专用 CA + 域名白名单）并按 App 隔离；root 设备自动注入系统信任库、重启 zygote、按 uid 阻断 QUIC(UDP 443)；无 root 降级为代理链路并推送用户证书 + 明确告警。
- 方案来源：[`2026-12-17-调研与方案记录.md`](./2026-12-17-调研与方案记录.md)；当前阶段 P1 MVP（单租户、单宿主）。

---

## 1. 环境要求

| 项 | 要求 |
|---|---|
| Node.js | ≥ 20（`node -v` 检查） |
| 操作系统 | macOS（主验证环境）/ Linux；看门狗「启动即卡死」判定依赖 macOS `ioreg` |
| adb | Android SDK Platform-Tools（如 `brew install --cask android-platform-tools`，或在 `.env` 指定 `DOCK_ADB`） |
| ffmpeg | 可选但强烈推荐（如 `brew install ffmpeg`）；缺失时实时画面退回约 2 FPS 的截图轮询 |
| 数据线 / 扩展坞 | 必须是能传数据的线和带独立电源（PD）的扩展坞；多台手机勿用无源 Hub |

## 2. 快速开始

```bash
cd ~/Desktop/work/git2/device-dock

# 环境自检：Node / adb / ffmpeg / 设备列表 / 输入注入权限 / 是否亮屏
npm run check

# 仅真机模式
npm start
# 浏览器打开 http://127.0.0.1:8787/

# 演示模式：额外挂载模拟设备 DEMO-0001，无真机也能验证全链路
npm run demo

# 全部测试（17 项冒烟 + 4 项实时流 + 2 个看门狗场景 + 15 项通用抓包 + 15 项专用 CA 抓包）
npm test
```

端口被占用时会给出提示，可换端口启动：`DOCK_PORT=8788 npm start`。

### 配置

复制 `.env.example` 为 `.env` 按需修改，或直接传环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `DOCK_HOST` / `DOCK_PORT` | `127.0.0.1` / `8787` | 控制面监听地址与端口 |
| `DOCK_ADB` | 自动查找 | adb 可执行文件路径；未设置时按 `ANDROID_HOME`、PATH、常见 SDK 路径查找 |
| `DOCK_FFMPEG` | 自动查找 | ffmpeg 路径（实时流转码用） |
| `DOCK_DEMO` | `0` | `1` = 启用模拟演示设备 `DEMO-0001` |
| `DOCK_POLL_MS` | `2000` | 设备发现 / 心跳轮询间隔（毫秒） |
| `DOCK_LEASE_TTL_SEC` | `600` | 默认租约时长（秒），到期自动回收 |
| `DOCK_STREAM` | `1` | `0` = 关闭实时流，全部走截图轮询 |
| `DOCK_STREAM_FPS` | `30` | 实时流目标帧率（5~60） |
| `DOCK_STREAM_WIDTH` | `540` | 推送画面宽度（高度按设备比例，取偶数） |
| `DOCK_STREAM_BITRATE` | `3000000` | 设备端 H.264 码率（bps） |
| `DOCK_STREAM_Q` | `5` | MJPEG 质量（2~31，越小越清晰、帧越大） |
| `DOCK_STREAM_MAX_SESSIONS` | `3` | 单设备同时观看实时流的会话上限 |
| `DOCK_STREAM_GRACE_MS` | `4000` | 设备短暂离线后保留流的宽限期（毫秒） |
| `DOCK_STREAM_MAX_WAIT_MS` | `300000` | 离线等待恢复的最长时间（毫秒），超时关闭会话 |
| `DOCK_ADB_WATCHDOG` | 开启 | `0` = 关闭 adb 看门狗 |
| `DOCK_DATA_DIR` | `data` | 运行时数据目录（`state.json`、`audit.jsonl`、`certs/`） |
| `DOCK_NET` | `1` | `0` = 关闭手机网络抓包功能 |
| `DOCK_NET_DEVICE_PORT` | `8790` | 手机端代理端口（写入 `http_proxy=127.0.0.1:<port>`，由 adb reverse 反连本机随机端口） |
| `DOCK_NET_MAX_ENTRIES` | `500` | 每台设备内存保留的请求条数 |
| `DOCK_NET_PREVIEW_BYTES` | `4096` | 请求/响应正文预览截断字节数（`0` = 不保留正文） |
| `DOCK_NET_APP_POLL_MS` | `1500` | 抓包期间采集前台 App 的间隔（毫秒） |
| `DOCK_OPENSSL` | 自动查找 | openssl 路径（生成 HTTPS 解密用 CA / 叶子证书） |
| `DOCK_CAPTURE` | `1` | `0` = 关闭按 App 专用 CA 抓包（mitmproxy） |
| `DOCK_MITMDUMP` | 自动查找 | mitmdump 路径（`~/.device-dock/mitm/bin/mitmdump`、Homebrew、PATH） |
| `DOCK_CAPTURE_PORT` | `18080` | mitmdump 监听起始端口（占用自动 +1） |
| `DOCK_CAPTURE_ZYGOTE_WAIT_MS` | `90000` | root 注入系统 CA 后等待 zygote 重启超时（毫秒） |
| `DOCK_CAPTURE_POLL_MS` | `500` | 读取 mitmproxy 流量记录的轮询间隔（毫秒） |

> 本机 adb 由 Homebrew 提供（`/opt/homebrew/bin/adb`，v37.0.3），无需在 `.env` 中指定；ffmpeg 使用 `/opt/homebrew/bin/ffmpeg`（7.1.1）。

---

## 3. 使用方法

### 3.1 接入真机

1. 手机连点「版本号」开启开发者选项 → 打开「USB 调试」。
2. 用**能传数据**的数据线连接 Mac；多台手机接带电源的扩展坞，优先直插机身 USB-C 口。
3. 手机弹出「允许 USB 调试吗？」→ 勾选「始终允许」并确定。
4. 运行 `npm run check` 或直接刷新控制台：设备会在 2 秒内自动上线，左侧列表与画面墙出现新面板，自动采集型号 / Android 版本 / 分辨率 / 电量。
   - `unauthorized`：到手机上确认授权；
   - `offline`：重新插拔或重新授权。
5. **小米 / Redmi（MIUI / HyperOS）**：还需打开 开发者选项 →「USB 调试（安全设置）」（需登录小米账号），否则点击/滑动会报 `INJECT_EVENTS`。`npm run check` 会自动探测并提示。
6. **保持亮屏解锁**：执行 `adb shell svc power stayon usb`，或在开发者选项中开启「充电时屏幕不熄灭」；息屏/锁屏时实时画面不会出帧。
7. **无线调试**（可选）：手机与 Mac 同一局域网，手机开启「无线调试」→ 先在终端 `adb pair IP:端口` 配对 → 控制台左侧「无线连接」输入 `IP:端口` 点「连接」。

### 3.2 控制台工作台

打开 `http://127.0.0.1:8787/`，界面分三栏：左侧设备列表 / 无线连接 / adb 状态；中间多画面墙；右侧远程控制、设备信息、操作审计、运行日志。

| 操作 | 说明 |
|---|---|
| 多画面墙 | 每台设备一个面板，各自一条实时流并行显示；顶部显示名称、占用标签、FPS、电量，底部显示画面模式与状态 |
| 聚焦设备 | 点击面板或左侧列表即聚焦（高亮边框 +「当前聚焦」角标），右侧控制/信息作用于聚焦设备；**不会中断任何画面流** |
| 申请 / 释放占用 | 点面板底部「申请占用」或顶部按钮：获取该设备独占租约（默认 600s，可续租）；可同时占用多台；被他人占用时显示占用者 |
| 点击 / 滑动 | 在聚焦且已占用的画面上**单击** = 点击，**按住拖动** = 滑动（自动换算到设备分辨率，带滑动时长） |
| 物理按键 | 主页 / 返回 / 多任务 / 电源 / 音量 ± |
| 文字输入 | 右侧输入框发送文本（`input text`），回车发送 |
| 重置流水线 | 回到桌面 / 重启设备 / 清除指定包应用数据（`pm clear`） |
| 操作审计 | 右下角实时显示最近操作（时间、动作、操作者、详情、耗时、成功/失败），并落盘 `data/audit.jsonl` |
| 运行日志 | 右侧「运行日志」实时滚动服务端日志（启动、设备上下线、流暂停/续接、看门狗自愈、错误），按级别着色，无需查看后台终端 |
| 手机网络 | 右侧顶部「手机网络」独立标签（与「设备控制」切换，不占用底部日志区）：占用设备后点「开始抓包」，查看手机 HTTP/HTTPS 请求、前台 App、耗时/流量，可筛选、点开看请求/响应头与正文预览、清空、导出 HAR |

### 3.3 多设备与连接稳定性

- 每台设备独立租约、独立画面流、独立重连计数，一台设备异常不影响其他设备。
- 设备列表**连续 2 轮（约 4 秒）缺失**才判定离线，过滤 USB 重枚举的瞬时闪断。
- 实时流在设备短暂离线后先给 4 秒宽限；超过后**保留浏览器连接、暂停管道**，设备恢复后在同一连接上自动续接出帧（最长等待 5 分钟）。
- 前端流连接失败按 0.7 / 1.4 / 2.8 / 5.6 秒退避重连，连续 4 次失败降级为截图轮询并提示。
- **adb 看门狗**：已登记设备全部消失超过 10 秒，或启动时 USB 树里有 Android 但 `adb devices` 始终为空，自动 `adb kill-server && adb start-server`（前 3 次间隔 30 秒，之后 5 分钟一次；`DOCK_ADB_WATCHDOG=0` 关闭）。

### 3.4 演示模式

`npm run demo` 会在真机之外挂载 `DEMO-0001`（面板带 `DEMO` 标签），可完整走一遍：

> 申请占用 → 点「备忘录」→ 发送文字 → 点「返回」→ 点「计算器」→ 点 `7 + 8 =`（显示 15）→ 重置流水线：清应用数据 → 释放设备。

### 3.6 手机网络请求抓包

1. 占用目标设备（必须先持有租约，且设备在线）。
2. 切到右侧顶部「手机网络」标签，选择模式：
   - **小红书 CA（默认）**：按 App 专用 CA + 独立 mitmproxy 实例（仅解密小红书白名单域名 `xiaohongshu.com / xhscdn.com / xingin.com / xhslink.com`，其余域名只透传不记录）。root 设备自动把专用 CA 注入系统信任库（会重启 zygote，约 30~45 秒）并按 uid 阻断 QUIC(UDP 443)；**无 root 设备会降级为仅代理链路**（推送用户证书到 `/sdcard/Download/devicedock-xiaohongshu-ca.crt` 并在提示条明确告警，小红书大概率无法解密 HTTPS）。首次使用需安装 mitmproxy：`python3 -m venv ~/.device-dock/mitm && ~/.device-dock/mitm/bin/pip install mitmproxy`（或 `brew install mitmproxy`）。
   - **通用 CA（HTTPS 解密）**：用本机 CA 解密 HTTPS，能看到完整 URL / 状态码 / 响应正文；首次开启会自动把 CA 证书推到手机 `/sdcard/Download/DeviceDock-CA.crt`，需在手机「设置 → 安全/加密与凭据 → 安装证书 → CA 证书」手动安装一次（点面板里「下载 CA 证书」也可获取；MIUI 一般在「密码与安全 → 系统安全 → 加密与凭据 → 安装证书」）。
   - **仅记录域名**：不解密 HTTPS，只记录域名/端口/流量与耗时，不需要装证书，最稳、不碰 App 证书校验。
3. 点「开始抓包」：服务端启动本机代理、`adb reverse` 反连手机 `127.0.0.1:8790` 并写入手机全局 `http_proxy`；手机端 App 流量即出现在列表（按时间倒序，最新在上），每条显示方法、状态、域名/路径、耗时/流量、前台 App。
4. 点任意一条展开请求头 / 响应头 / 正文预览；顶部可按关键字或状态码筛选；「导出 HAR」下载标准 HAR 1.2 文件（可导入 Chrome DevTools / Charles）；「清空」清空当前设备记录（仅内存，不落盘）。
5. 停止方式：点「停止抓包」、释放设备、租约到期、设备离线或服务退出，都会自动恢复手机原代理并移除 adb reverse；若停止时设备恰好离线导致代理未恢复，重新上线或重启服务时会自动清理残留代理。
6. 不信任用户 CA 或做了证书固定的 App（如小红书等）首次握手会记录一条「TLS 握手失败」，并**自动把该域名加入直通列表**（后续只记录域名与流量），保证 App 网络可用；直通域名显示在 CA 提示条里。

> 抓包原理、限制与排障见 [doc/网络抓包设计.md](./doc/网络抓包设计.md)。手动兜底恢复手机代理：`adb shell settings put global http_proxy :0`。

### 3.5 用 curl 调 API

完整接口与示例见 [doc/API.md](./doc/API.md)。最小流程：

```bash
BASE=http://127.0.0.1:8787
curl -s $BASE/api/devices                                     # 查看设备
LEASE=$(curl -s -X POST $BASE/api/devices/DEMO-0001/lease \
  -H 'content-type: application/json' -d '{"holder":"cli"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["lease"]["id"])')
curl -s -X POST $BASE/api/devices/DEMO-0001/action \
  -H 'content-type: application/json' \
  -d "{\"leaseId\":\"$LEASE\",\"type\":\"tap\",\"x\":300,\"y\":1000}"
curl -s -X POST $BASE/api/devices/DEMO-0001/release \
  -H 'content-type: application/json' -d "{\"leaseId\":\"$LEASE\"}"
```

---

## 4. 常见问题速查

| 现象 | 处理 |
|---|---|
| 页面「等待设备接入」 | 先 `adb devices -l`；为空则查数据线/扩展坞供电/授权；看页面「运行日志」是否有看门狗重启 adb 的记录 |
| 在充电但电脑看不到手机 | 多为充电线（无数据芯）或半枚举；换能传数据的线直插 Mac，解锁后把通知栏「USB 用途」切到「传输文件」，重开 USB 调试 |
| `unauthorized` | 在手机上点「允许 USB 调试」并勾选始终允许；没弹窗就关开一次 USB 调试或重插 |
| MIUI 点不动 / 报 `INJECT_EVENTS` | 开发者选项 →「USB 调试（安全设置）」（需登录小米账号） |
| 画面全黑 / 一直连接中 | 解锁并保持亮屏；运行日志看 ffmpeg 是否可用、`[stream]` 是否报错 |
| FPS 显示 0 | 静态画面下 `screenrecord` 不出帧属正常，滑动/动画时恢复 |
| 画面卡顿、慢于操作 | 先查 USB 链路速率（`system_profiler SPUSBHostDataType`）：若为 `12 Mb/s` 说明降到了 USB 1.1，多路会拥塞，直插 Mac 或换扩展坞；临时可降 `DOCK_STREAM_BITRATE=1500000`、`DOCK_STREAM_WIDTH=480` |
| 两台后频繁离线 | 扩展坞必须接 PD 电源；看运行日志中 `[pool]` / `[dock]` 记录 |
| 端口 8787 被占用 | `lsof -nP -iTCP:8787 -sTCP:LISTEN` 停掉旧进程，或 `DOCK_PORT=8788 npm start` |

更完整的排查步骤见 [doc/部署运维与故障排查.md](./doc/部署运维与故障排查.md)。

---

## 5. 项目目录

```
dock-control/                 控制面（Node.js，零依赖）
  server.js                   HTTP 入口 + 静态资源托管
  api.js                      路由、JSON 解析、参数校验、错误映射
  pool.js                     设备注册表 + 心跳轮询 + 独占租约 + 审计 + 指标
  stream.js                   实时流会话：screenrecord → ffmpeg → MJPEG（抽帧/背压/离线等待续接）
  stream-codec.js             JpegFramer 拆帧、ffmpeg 定位、PNG→JPEG 种子帧
  logbook.js                  内存环形日志 + console 包装
  actions.js                  动作校验 / keycode 映射 / shell 转义
  adb-provider.js             adb 通道：发现、属性、截屏、输入、重启、无线连接、adb server 恢复、抓包辅助
  adb-watchdog.js             adb 自愈看门狗
  net-capture.js              抓包会话管理：adb reverse/全局代理下发与恢复、前台 App 采集、租约/离线自动停止
  app-certs.js                按 App 专用 CA 仓库（data/certs/<appId>/：证书/私钥/元数据/Android 证书/mitm CA）
  mitm.js / mitm_addon.py     mitmproxy 进程管理（每 App 独立 confdir/端口/域名白名单）与流量记录 addon
  app-capture.js / app-runner.js / app-flows.js   专用 CA 抓包会话：设备探测、系统 CA 注入/zygote、QUIC 阻断、代理与流量入库
  net-proxy.js                HTTP/HTTPS 抓包代理核心：明文转发、CONNECT 分发、MITM 解密与自动直通
  net-proxy-tunnel.js         HTTPS 隧道与 WebSocket 透传
  net-proxy-util.js           Host 解析、正文预览缓冲、压缩解码
  net-store.js                每设备网络请求内存环形缓冲 + HAR 1.2 / JSON 导出
  cert-authority.js           本机 CA 与按域名签发叶子证书（openssl）
  demo-provider.js / demo-device.js / demo-render.js / demo-shared.js   演示设备通道
  config.js                   .env 加载与配置
dock-web/                     Web 控制台（原生 ESM，无构建）
  index.html / style.css      页面与样式
  app.js                      状态、轮询、租约/动作、事件绑定
  wall.js                     多设备画面墙：常驻面板 + 流/轮询/重连
  render.js                   侧栏、顶部、设备信息、审计、日志渲染
  network.js / network.css    手机网络请求面板：工具栏、CA 提示、筛选、列表与详情
  net-client.js               手机网络面板客户端逻辑：抓包下拉（按 App CA）、增量轮询、开关/清空/导出
scripts/check-env.js          环境自检
tests/                        smoke.mjs / stream.mjs / watchdog.mjs / network.mjs / capture.mjs
doc/                          技术文档（见下）
data/                         运行时数据（state.json、audit.jsonl）
```

---

## 6. 测试

`npm test` 全部通过：`smoke.mjs` 17 项 + `stream.mjs` 4 项 + `watchdog.mjs` 2 个场景 + `network.mjs` 15 项 + `capture.mjs` 15 项（无 mitmdump 时自动跳过 mitmproxy 链路断言）。测试不依赖真机（使用演示设备、假 adb 脚本与 mock），使用随机端口与临时数据目录，不影响正在运行的服务。

覆盖点：健康检查、设备注册与属性、空闲看屏、租约互斥与释放、点击/滑动/按键/文字/计算器、重置清数据、非法参数、审计落盘、日志增量、JPEG 拆帧、MJPEG 管道与抽帧、流离线暂停与恢复续接、看门狗触发与退避；网络抓包覆盖 CA/叶子证书生成、HTTP 转发、HTTPS MITM 解密、证书拒绝自动直通、隧道模式、环形缓冲与增量游标、HAR 1.2/JSON 导出、假 adb 端到端（下发 reverse/代理、前台 App 归属、释放自动恢复）；专用 CA 抓包覆盖按 App CA 生成/幂等/Android 证书/mitm CA/域名白名单、JSONL 增量解析与记录转换、假 adb + 真实 mitmdump（未 root 降级、root 注入+zygote+QUIC 阻断、停止清理）与演示设备模拟流量。详见 [doc/测试与验收.md](./doc/测试与验收.md) 与 [doc/网络抓包设计.md](./doc/网络抓包设计.md)。

---

## 7. 技术文档

| 文档 | 内容 |
|---|---|
| [doc/架构设计.md](./doc/架构设计.md) | 分层架构、模块职责、设备状态机、租约、审计与持久化、日志、配置 |
| [doc/实时流设计.md](./doc/实时流设计.md) | screenrecord → ffmpeg → MJPEG 全链路、绝对时间表抽帧、离线自愈、前端状态机、性能实测与瓶颈排查 |
| [doc/API.md](./doc/API.md) | HTTP API 清单、请求/响应示例、错误码、curl 示例 |
| [doc/部署运维与故障排查.md](./doc/部署运维与故障排查.md) | 环境要求、启动与配置、真机接入、USB 供电/速率、故障排查手册 |
| [doc/测试与验收.md](./doc/测试与验收.md) | 测试套件、真机实测数据、验收指标对照、已知限制 |
| [doc/开发指南.md](./doc/开发指南.md) | 工程约定、如何扩展 Provider / 动作 / API / 前端、调试方法、演进建议 |
| [doc/网络抓包设计.md](./doc/网络抓包设计.md) | 手机网络抓包链路、MITM/隧道策略、CA 安装、自动恢复与限制、排障、按 App 专用 CA（mitmproxy）设计 |
| [doc/抓包与按App证书方案调研.md](./doc/抓包与按App证书方案调研.md) | 全网现成方案调研、Android 信任库/QUIC/证书固定事实、方案对比与选型 |

---

## 8. 已知限制与后续方向

- 仅监听 `127.0.0.1` 且**无鉴权、无 TLS**，对外暴露前必须补充认证与网络隔离。
- 单进程单宿主、单租户；无队列调度、配额计量、多主机管理；数据落本地 JSON/JSONL。
- 输入走 `adb shell input`（每次约 100~200ms），非 minitouch；锁屏/息屏无法远程点亮。
- MJPEG 每帧独立 JPEG，延迟约 200~400ms，未满足「操作延迟 <150ms」的严格指标；后续可换 scrcpy server + WebRTC / WebCodecs。
- 未实现 APK 安装、设备别名 UI 编辑、Appium/自动化与流式模型接入。
- **手机网络抓包依赖系统全局代理**：不走系统代理的流量（部分 SDK 直连、VPN 内流量、原始 TCP/UDP、HTTP/3 QUIC）抓不到；HTTPS 解密依赖手机安装并信任用户 CA，证书固定或忽略用户 CA 的 App 只能看到域名与流量（会自动直通，不阻断网络）；请求归属 App 为「请求发生时前台 App」启发式，后台并发请求可能归错；记录仅存内存（默认 500 条/设备），重启或清空即丢失，需留存请导出 HAR。
- **按 App 专用 CA 的边界**：Android 没有 per-app CA，专用 CA 解决的是密钥隔离、按 App 审计与独立代理实例，不能绕过证书固定（pinning）；系统 CA 注入与 QUIC 阻断需要 root，无 root 时仅代理链路生效并会明确告警；mitmproxy addon 只记录白名单域名请求摘要（不落正文），正文预览仅在「通用 CA（HTTPS 解密）」模式可用。
- **画面质量高度依赖 USB 链路**：扩展坞/线材若协商到 USB 1.1（12 Mb/s），多路必卡；请确认 `Link Speed` 为 480 Mb/s 或 5 Gb/s 以上。

后续路线：scrcpy/minitouch 降延迟 → 单设备共享编码广播 → 鉴权/多租户/配额 → SQLite 持久化与调度 → 自动化/模型接入。
