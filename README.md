# DeviceDock 设备坞

**Android 真机池管控与低延迟远程操控平台（MVP）**。将通过 USB 或无线调试连接的 Android 手机集中管理起来，在浏览器中**同时查看多台真机实时画面、申请独占占用、低延迟远程点击/滑动/输入、抓包调试并全程审计留痕**。

- **零第三方 npm 依赖**：后端仅使用 Node.js 内置模块（无需 `npm install`），前端采用原生 ES Module（无需构建）。
- **低延迟看屏与操控**：优先通过 `scrcpy-server` + 原生 WebSocket + 浏览器 WebCodecs 硬件直解（最高 **60 FPS**、**<15ms** 触控注入），不可用时自动降级为 `screenrecord + ffmpeg`（MJPEG）或截图轮询。

## 系统操作界面

![DeviceDock 控制台](./doc/imgs/console.png)

---

## 环境要求与快速启动

### 环境要求

| 项 | 要求 |
|---|---|
| **Node.js** | ≥ 20 |
| **操作系统** | macOS（主验证环境）/ Linux |
| **adb** | 必需（如 `brew install --cask android-platform-tools`） |
| **scrcpy** | 推荐（`brew install scrcpy`，提供 `scrcpy-server` 60fps 低延迟通道） |
| **ffmpeg / mitmproxy** | 可选（分别用于 MJPEG 兜底实时流、按 App 专用 CA 网络抓包） |

### 启动命令

```bash
# 1. 环境自检（Node / adb / scrcpy / ffmpeg / 已连接设备 / 权限探测）
npm run check

# 2. 启动真机控制台（默认 http://127.0.0.1:8787/）
npm start

# 3. 演示模式（无真机也可挂载模拟设备 DEMO-0001 体验全链路）
npm run demo

# 4. 运行测试套件
npm test
```

> 端口被占用时可指定端口启动：`DOCK_PORT=8788 npm start`。详细环境变量见 [`.env.example`](./.env.example)。

---

## 核心闭环与主要能力

**核心闭环**：**设备接入（`adb`）→ 注册心跳 → 独占租约 → 实时看屏 → 远程操控 → 重置流水线 → 操作审计**。

- **多设备同屏不断流**：每台在线设备独立面板、独立租约与共享视频会话，切换聚焦不会断开其他设备画面。
- **连接自愈**：离线抗抖动判定（过滤 USB 瞬时闪断）、`adb` 看门狗异常自愈、页面内置实时「运行日志」。
- **手机网络抓包**：占用设备后一键开启 `adb reverse` + 全局代理抓包，支持查看请求详情、前台 App 归属、导出标准 HAR 1.2，以及按 App 专用 CA（`mitmproxy`）解密。

---

## 文档导航

更多配置说明、真机接入注意事项、抓包指南、API 示例及排查手册已整理至 `doc/`：

| 文档 | 说明 |
|---|---|
| [doc/项目手册.md](./doc/项目手册.md) | **完整使用手册**：环境变量表、真机接入、工作台详表、抓包说明、目录结构与常见问题速查 |
| [doc/API.md](./doc/API.md) | HTTP / WebSocket 接口清单与 `curl` 示例 |
| [doc/架构设计.md](./doc/架构设计.md) | 分层架构、设备状态机、租约与审计持久化设计 |
| [doc/实时流设计.md](./doc/实时流设计.md) | 实时流管道、抽帧节拍与断线续接机制 |
| [doc/网络抓包设计.md](./doc/网络抓包设计.md) | 手机网络抓包、HTTPS 解密、自动直通与按 App 专用 CA 设计 |
| [doc/部署运维与故障排查.md](./doc/部署运维与故障排查.md) | USB 供电/链路排查、MIUI 权限与运维手册 |
| [doc/测试与验收.md](./doc/测试与验收.md) | 测试套件说明与实测指标 |
| [doc/开发指南.md](./doc/开发指南.md) | 工程约定与扩展开发说明 |
