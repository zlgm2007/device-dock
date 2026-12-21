# HTTP API 参考

> 基地址：`http://127.0.0.1:8787`（`DOCK_HOST` / `DOCK_PORT` 可改）。所有接口默认无鉴权，仅监听本机回环地址。
> 除截屏/实时流外，响应均为 `application/json; charset=utf-8`，带 `Cache-Control: no-store`。请求体上限 256KB。

## 1. 接口总览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 服务存活、adb/ffmpeg 探测、通道列表、版本 |
| GET | `/api/devices` | 设备列表（状态、属性、租约、指标） |
| POST | `/api/devices/connect` | 无线连接 `adb connect <address>` |
| GET | `/api/devices/:id/screen` | 单帧截图（真机 PNG / 演示设备 SVG） |
| GET | `/api/devices/:id/stream` | 真机实时画面 MJPEG 流 |
| POST | `/api/devices/:id/lease` | 申请/续租设备 |
| POST | `/api/devices/:id/release` | 释放设备 |
| POST | `/api/devices/:id/action` | 执行控制动作（需租约） |
| GET | `/api/audit` | 最近操作审计 |
| GET | `/api/logs` | 服务端运行日志（支持增量游标） |
| GET | `/api/network/ca.crt` | 下载本机通用抓包 CA 证书（HTTPS 解密用） |
| GET | `/api/certs` | 按 App 专用 CA 列表（如「小红书 CA」）与 mitmdump 可用性 |
| GET | `/api/certs/:appId/ca.crt` | 下载指定 App 的专用 CA 证书 |
| GET | `/api/devices/:id/network` | 手机网络请求列表（支持 `after` 增量游标）与抓包状态 |
| POST | `/api/devices/:id/network/start` | 开启抓包（需租约）：下发 adb reverse + 手机全局代理；带 `appId` 时走专用 CA + mitmproxy |
| POST | `/api/devices/:id/network/stop` | 停止抓包（需租约）：恢复手机原代理设置 |
| POST | `/api/devices/:id/network/clear` | 清空该设备网络请求记录（需租约） |
| GET | `/api/devices/:id/network/export?format=har\|json` | 导出抓包记录（HAR 1.2 / 原始 JSON） |

静态资源：`GET /`（`index.html`）、`/app.js`、`/wall.js`、`/render.js`、`/style.css` 等由 `dock-web/` 直接提供（`Cache-Control: no-store`）。

## 2. 状态码约定

| 状态码 | 含义 |
|---|---|
| `200` | 成功 |
| `400` | 参数非法 / 设备不支持实时流 / 地址格式错误 |
| `404` | 设备不存在 / 接口不存在 |
| `409` | 设备离线或未授权 / 未占用 / 被他人占用 / 租约凭据无效 / 输入注入被拒绝（MIUI） |
| `413` | 请求体过大（>256KB） |
| `429` | 该设备同时观看实时流的会话过多 |
| `502` | 上游执行失败（adb 截屏/动作执行失败、无线连接失败） |
| `500` | 未预期内部错误（错误信息为 `服务器内部错误` 或具体异常） |

错误响应格式：`{ "error": "中文错误信息" }`；冲突时可能附带 `{ "lease": {...} }`。

## 3. 健康检查

### GET /api/health

```jsonc
{
  "ok": true,
  "name": "DeviceDock",
  "version": "0.1.0",
  "demo": false,
  "uptimeSec": 123,
  "adb": {
    "available": true,
    "path": "/path/to/adb",
    "version": "37.0.3-16887417",
    "error": null
  },
  "stream": {
    "enabled": true,
    "ffmpeg": "/opt/homebrew/bin/ffmpeg",
    "fps": 30,
    "maxSessions": 3
  },
  "net": {
    "enabled": true,
    "devicePort": 8790,
    "caReady": true,
    "openssl": "/usr/bin/openssl",
    "error": null
  },
  "providers": [
    { "name": "adb", "available": true, "lastError": null },
    { "name": "demo", "available": true, "lastError": null }
  ],
  "lastRefreshAt": 1797497358000
}
```

- `stream.enabled` 表示 adb 通道已初始化且找到 ffmpeg（`DOCK_STREAM=1`）；为 `false` 时前端自动走截图轮询。

## 4. 设备

### GET /api/devices

```jsonc
{
  "devices": [
    {
      "id": "3a181451",
      "serial": "3a181451",
      "provider": "adb",
      "label": "24117RK2CC",
      "state": "online",            // online | unauthorized | offline
      "rawState": "device",         // adb 原始状态；连续缺失后为 "missing"
      "online": true,
      "streamSupported": true,
      "props": {
        "model": "SM-G9500",
        "brand": "samsung",
        "manufacturer": "samsung",
        "androidVersion": "9",
        "sdk": "28",
        "width": 1080,                 // 逻辑分辨率（wm size override 优先）
        "height": 1920,
        "physicalWidth": 1080,         // 物理屏分辨率
        "physicalHeight": 1920,
        "sizeOverridden": false,       // true 表示 wm size 覆盖与物理屏不一致
        "hardware": {
          "soc": "msm8998",
          "hardware": "qcom",
          "cpuCores": 8,
          "cpuMaxMhz": 2362,
          "memTotalMb": 3349,
          "density": 480
        },
        "battery": { "level": 75, "charging": true }
      },
      "lastError": null,
      "firstSeenAt": 1797496886729,
      "lastSeenAt": 1797497256839,
      "metrics": {
        "screenshotMs": null,
        "actionMs": 120,
        "screenshots": 0,
        "actions": 23,
        "streamFps": 30,
        "streamKb": 94,
        "streamActive": true
      },
      "lease": {
        "id": "ls_aabf48a8bb",
        "holder": "web-xeshy",
        "createdAt": 1797497092783,
        "expiresAt": 1797497692783
      }
    }
  ],
  "serverTime": 1797497257602
}
```

- `lease` 无占用时为 `null`。
- 设备未上线时 `props` 可能为 `null`（首次属性采集前或设备一直离线）。
- `metrics.streamFps` 是服务端每秒统计的已发送帧数，静态画面下为 0 属正常。

### POST /api/devices/connect

无线连接设备。请求体：

```json
{ "address": "192.168.1.20:5555" }
```

- 地址必须包含 `:`，且仅允许字母、数字、`.`、`-`、`:`、`[`、`]`。
- 服务端执行 `adb connect <address>` 后立即 `pool.refresh()`。

```jsonc
{
  "ok": true,
  "output": "connected to 192.168.1.20:5555",
  "devices": [ /* 同 GET /api/devices 的 devices */ ]
}
```

> 首次无线调试需要人工在手机端开启「无线调试」并执行 `adb pair IP:端口` 配对；`connect` 接口只负责连接已配对端口。

## 5. 画面

### GET /api/devices/:id/screen

单帧截图。

| 响应头 | 说明 |
|---|---|
| `Content-Type` | 真机 `image/png`；演示设备 `image/svg+xml; charset=utf-8` |
| `X-Dock-Width` / `X-Dock-Height` | 截图宽高（像素） |
| `X-Dock-Capture-Ms` | 服务端本次截屏耗时（毫秒） |

响应体为图片二进制。设备离线/未授权返回 `409`，截屏失败返回 `502`。演示设备返回的是当前界面渲染的 SVG 快照。

### GET /api/devices/:id/stream

真机实时画面（`DOCK_STREAM=1` 且 ffmpeg 可用时）。

- 响应：`200`，`Content-Type: multipart/x-mixed-replace; boundary=dockframe`，`Cache-Control: no-store`，`Connection: close`，附加响应头 `X-Dock-Stream: mjpeg`。
- 每个分片格式：

```
--dockframe\r\n
Content-Type: image/jpeg\r\n
Content-Length: <字节数>\r\n
\r\n
<JPEG 字节>\r\n
```

- 错误：`400` 设备不支持实时流（演示设备或无 ffmpeg）；`409` 设备离线/未授权；`429` 并发会话超上限（默认 3）。
- 设备短暂离线时连接**不会立即结束**：服务端暂停管道并等待设备恢复（最长 `DOCK_STREAM_MAX_WAIT_MS`），恢复后在同一连接上继续出帧。详见 [实时流设计](./实时流设计.md)。

## 6. 租约

### POST /api/devices/:id/lease

申请或续租设备。请求体（均可省略）：

```json
{ "holder": "web-xeshy", "ttlSec": 600 }
```

- `holder` 最长 40 字符，缺省 `anonymous`；`ttlSec` 夹紧在 30~7200，缺省取 `DOCK_LEASE_TTL_SEC`。
- 同一 `holder` 重复申请幂等续租（更新 `expiresAt`）；被其他 `holder` 占用返回 `409`（响应带当前 `lease`）；设备不在线/未授权返回 `409`；设备不存在 `404`。

响应：

```jsonc
{
  "lease": { "id": "ls_aabf48a8bb", "deviceId": "3a181451", "holder": "web-xeshy", "createdAt": 0, "expiresAt": 0 },
  "device": { /* 序列化后的设备对象 */ }
}
```

### POST /api/devices/:id/release

释放设备。请求体二选一：

```json
{ "leaseId": "ls_aabf48a8bb" }
{ "holder": "web-xeshy" }
```

- 凭据不匹配返回 `409`；设备空闲时返回 `{ "released": false, "device": {...} }`。
- 正常释放返回 `{ "released": true, "device": {...} }`。

## 7. 控制动作

### POST /api/devices/:id/action

请求需携带租约凭据：请求体字段 `leaseId` 或请求头 `x-dock-lease`。

公共字段：`type` 必填；`tap` / `swipe` / `key` / `text` / `launch` / `reset`。

| type | 字段 | 说明 |
|---|---|---|
| `tap` | `x`、`y`（整数，且不超出设备分辨率） | 点击 |
| `swipe` | `x1`、`y1`、`x2`、`y2`（整数 ≥0）、`duration`（80~3000ms，默认 300） | 滑动 |
| `key` | `key`：`home`/`back`/`recents`/`power`/`volume_up`/`volume_down`/`enter`/`delete`/`menu`/`search`/`tab`/`wakeup`/`sleep`，或 0~300 的键码 | 按键 |
| `text` | `text`（字符串，非空，≤300 字符；换行/制表符替换为空格） | 输入文本 |
| `launch` | `package`（合法包名） | 通过 `monkey` 启动 Launcher Activity |
| `reset` | `mode`：`home`（默认）/ `reboot` / `package`；`mode=package` 时必须带 `package` | 重置流水线：回桌面 / 重启 / `pm clear` |

示例：

```jsonc
{ "leaseId": "ls_xxx", "type": "tap", "x": 540, "y": 1170 }
{ "leaseId": "ls_xxx", "type": "swipe", "x1": 900, "y1": 1200, "x2": 200, "y2": 1200, "duration": 200 }
{ "leaseId": "ls_xxx", "type": "key", "key": "home" }
{ "leaseId": "ls_xxx", "type": "text", "text": "hello dock" }
{ "leaseId": "ls_xxx", "type": "launch", "package": "com.android.settings" }
{ "leaseId": "ls_xxx", "type": "reset", "mode": "home" }
{ "leaseId": "ls_xxx", "type": "reset", "mode": "package", "package": "com.example.app" }
```

响应：

```jsonc
{ "ok": true, "detail": "点击 (540, 1170)", "durationMs": 118, "action": { "type": "tap", "x": 540, "y": 1170 } }
```

错误：参数非法 `400`；设备不存在 `404`；离线/未授权/未占用/凭据无效/小米 `INJECT_EVENTS` 权限拒绝 `409`；adb 执行失败 `502`。每次成功或失败都会写入审计。

## 8. 审计与日志

### GET /api/audit?limit=50

返回最新在上的审计记录（`limit` 夹紧 1~200，默认 50；内存保留最近 400 条，落盘 `data/audit.jsonl`）。

```jsonc
{
  "entries": [
    {
      "id": "ev_12ab34cd56",
      "ts": 1797497257000,
      "action": "control.tap",
      "deviceId": "3a181451",
      "actor": "web-xeshy",
      "ok": true,
      "detail": "点击 (540, 1170)",
      "durationMs": 118
    }
  ]
}
```

### GET /api/logs?limit=200&after=<id>

服务端运行日志（内存环形缓冲 500 条，最新在下）。

- 不带 `after`：返回最近 `limit` 条（1~500，默认 200）。
- 带 `after`：只返回 `id > after` 的增量（仍受 `limit` 限制）。
- 服务重启后日志 `id` 从 1 重新计数，客户端需自行清空重来。

```jsonc
{
  "entries": [
    { "id": 1, "ts": 1797497300000, "level": "info", "scope": "dock", "message": "adb: 就绪 (37.0.3) · /path/to/adb" },
    { "id": 7, "ts": 1797497301200, "level": "warn", "scope": "pool", "message": "设备掉线 M2012K10C（vkhmeanvci85kbem）：adb 列表中连续缺失" }
  ],
  "now": 1797497302000
}
```

`level` 取值：`info` / `warn` / `error`；`scope` 常见值：`dock` / `pool` / `stream` / `api`。

## 9. 调用示例（curl）

```bash
BASE=http://127.0.0.1:8787

# 健康检查
curl -s $BASE/api/health

# 设备列表
curl -s $BASE/api/devices

# 申请占用（记下返回的 lease.id）
LEASE=$(curl -s -X POST $BASE/api/devices/DEMO-0001/lease \
  -H 'content-type: application/json' -d '{"holder":"cli"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["lease"]["id"])')

# 点击
curl -s -X POST $BASE/api/devices/DEMO-0001/action \
  -H 'content-type: application/json' \
  -d "{\"leaseId\":\"$LEASE\",\"type\":\"tap\",\"x\":300,\"y\":1000}"

# 实时流（另存并统计帧数，Ctrl-C 停止）
curl -N -s $BASE/api/devices/<serial>/stream | grep -a -c -- '--dockframe'

# 日志增量
curl -s "$BASE/api/logs?after=100&limit=50"

# 释放
curl -s -X POST $BASE/api/devices/DEMO-0001/release \
  -H 'content-type: application/json' -d "{\"leaseId\":\"$LEASE\"}"
```

## 10. 手机网络抓包

> 原理与证书安装见 [网络抓包设计](./网络抓包设计.md)。开启/停止/清空都需要**当前设备的有效租约凭据**；释放设备、租约到期、设备离线、服务退出时自动停止并恢复手机代理。

### POST /api/devices/:id/network/start

请求体：

```json
{ "leaseId": "ls_xxx", "mode": "mitm", "bypass": ["example.com", "*.pinned.app"] }
```

按 App 专用 CA（mitmproxy）抓包：

```json
{ "leaseId": "ls_xxx", "appId": "xiaohongshu" }
```

- `mode`：`mitm`（默认，HTTPS 用本机通用 CA 解密，App 拒绝证书时自动直通）或 `tunnel`（仅记录域名/端口/流量）；本机缺少 openssl 时自动降级为 `tunnel`。
- `bypass` 可省略：直通域名后缀列表（字符串数组或逗号分隔字符串），命中的域名不解密、直接隧道转发。
- `appId`（可选，或 `mode:"app"` 默认 `xiaohongshu`）：使用该 App 的专用 CA（`data/certs/<appId>/`）启动独立 mitmdump 实例；也可带 `launch: true` 抓包时拉起该 App。响应中 `mode` 为 `"app"`，并包含 `appId / appName / packageName / domains / root / injected / quicBlocked / warnings / simulated / caPushedTo / mitmPort / ca`。未知 `appId` 返回 `404`；mitmdump 未安装返回 `502`。

响应（与 `GET /network` 中的 `capture` 结构一致）：

```jsonc
{
  "active": true,
  "mode": "mitm",
  "requestedMode": "mitm",
  "devicePort": 8790,
  "hostPort": 49971,
  "proxy": "127.0.0.1:8790",          // 写入手机 settings global http_proxy 的值
  "startedAt": 1797500000000,
  "foreground": "com.xingin.xhs",      // 最近采集到的前台 App 包名
  "bypass": ["apm-native.xiaohongshu.com"], // 已直通域名（配置 + 运行期自动降级）
  "ca": { "ready": true, "fingerprint": "A9:2E:…", "path": "/…/data/certs/ca.crt", "pushed": true, "error": null },
  "note": null,
  "lastReason": null,
  "entryCount": 3
}
```

- 正常启动时会把 CA 证书推送至手机 `/sdcard/Download/DeviceDock-CA.crt`（仍需在系统设置中手动安装），`ca.pushed` 表示推送成功。
- 错误：`409` 未占用/凭据无效/设备离线；`502` adb reverse 或设置代理失败（已自动回滚）；`503` 功能被 `DOCK_NET=0` 关闭。

### POST /api/devices/:id/network/stop

请求体：`{ "leaseId": "ls_xxx" }`。停止代理并恢复手机原代理设置（原先无代理则写 `:0`）、移除 adb reverse。返回最新 `capture` 状态（`active:false`、`lastReason:"manual"`、`lastRestored:true`）。凭据与当前会话不符返回 `409`。

### GET /api/devices/:id/network?after=<id>&limit=200

```jsonc
{
  "entries": [
    {
      "id": 12, "ts": 1797500000123, "deviceId": "3a181451",
      "kind": "https",                 // http | https | tunnel | ws
      "method": "GET", "scheme": "https", "host": "api.example.com", "port": 443,
      "path": "/v1/feed?page=1", "url": "https://api.example.com/v1/feed?page=1",
      "status": 200, "statusText": "OK",
      "durationMs": 234, "reqBytes": 0, "resBytes": 18234,
      "contentType": "application/json; charset=utf-8",
      "app": { "package": "com.example.app", "at": 1797500000100 }, // 请求发生时的前台 App（启发式）
      "reqHeaders": {}, "resHeaders": { "content-type": "…" },
      "reqPreview": null, "resPreview": "{\"items\":[…]",
      "error": null, "note": null
    }
  ],
  "cursor": 12,        // 下次增量轮询的 after
  "epoch": 1,          // 清空后递增；变化表示列表被重置
  "total": 12,
  "capture": { /* 同上 */ },
  "serverTime": 1797500001000
}
```

- 不带 `after` 返回最近 `limit` 条（默认 200，上限受 `DOCK_NET_MAX_ENTRIES` 限制）；带 `after` 只返回 `id > after` 的增量。
- `kind=tunnel` 为未解密的 HTTPS 连接（仅域名/端口/上下行字节/耗时）；`error` 非空为 TLS 握手失败或转发失败记录，`note` 给出说明。
- 正文预览：`reqPreview` 对文本/JSON/XML/表单类请求体截断到 `DOCK_NET_PREVIEW_BYTES`；`resPreview` 对文本/JSON/XML 等响应体做 gzip/deflate/br 解压后截断（二进制内容不保留）。

### POST /api/devices/:id/network/clear

请求体：`{ "leaseId": "ls_xxx" }`。清空该设备记录并返回 `{ ok: true, epoch, capture }`；前端通过 `epoch` 变化重置列表。

### GET /api/devices/:id/network/export?format=har|json

- `format=har`（默认）：标准 **HAR 1.2** JSON，`Content-Disposition: attachment; filename="device-dock-network-<id>.har"`，可直接导入 Chrome DevTools / Charles / Proxyman；自定义字段 `_app`、`_kind`、`_error`、`_note` 保留 App 与降级说明。
- `format=json`：原始记录数组 + 导出时间。
- 响应头 `X-Dock-Export-Count` 为导出条数。

### GET /api/network/ca.crt

下载本机通用 CA 证书（PEM，`application/x-x509-ca-cert`）；CA 未就绪返回 `503`。证书存放在 `DOCK_DATA_DIR/certs/`。

### GET /api/certs

```jsonc
{
  "certs": [
    {
      "appId": "xiaohongshu",
      "name": "小红书 CA",
      "packageName": "com.xingin.xhs",
      "domains": ["xiaohongshu.com", "xhscdn.com", "xingin.com", "xhslink.com"],
      "pinning": "auto",
      "caCn": "DeviceDock-XHS-CA",
      "caFingerprint": "AE:FA:…",
      "caSubject": "CN=DeviceDock-XHS-CA, O=DeviceDock",
      "caNotAfter": "…",
      "createdAt": 1797500000000,
      "caPath": "/…/data/certs/xiaohongshu/ca.crt"
    }
  ],
  "captureEnabled": true,
  "mitm": { "available": true, "bin": "/…/mitmdump" }
}
```

### GET /api/certs/:appId/ca.crt

下载指定 App 的专用 CA 证书（PEM，`Content-Disposition: attachment; filename="DeviceDock-<appId>-CA.crt"`）；未知 `appId` 返回 `404`。
