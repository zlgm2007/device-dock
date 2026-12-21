# DeviceDock 设备坞

**Android 真机池管控与低延迟远程操控平台**。把 USB / 无线连接的 Android 手机集中到浏览器里：同时看多台真机画面、申请独占占用、低延迟点击滑动输入、抓包调试，全程审计留痕。后端零第三方依赖（Node.js 内置模块），前端零构建。

## 工作台实拍

![DeviceDock 工作台：包工头公钥接入 19 台真机在线](doc/imgs/workbench-baogongtou-19.png)

> 用厂家公钥「包工头」免弹窗接入 19 台 SM-G9500，全部在线并在画面墙显示实时画面。

## 核心能力

- **多设备同屏**：每台设备独立面板，支持 19+ 台同时在线；申请占用后在右侧「单机控制」tab 实时操控。
- **低延迟画面**：`scrcpy-server` H.264 → WebSocket → WebCodecs 直解，最高 60 FPS；异常自动降级 MJPEG / 截图并自动恢复。
- **adb 授权身份**：支持系统默认 adb 与厂家预置公钥（免弹窗授权），一键切换。
- **网络抓包**：`adb reverse` + 全局代理，HAR 导出，支持按 App 专用 CA（mitmproxy）解密 HTTPS。
- **运维省心**：启动门控、adb 看门狗自愈、断线重连、操作与审计实时可见。

## adb 授权身份：默认 adb 与「包工头」

| 身份 | 密钥位置 | 适用场景 | 连接体验 |
|---|---|---|---|
| **系统默认** | `~/.android/adbkey` | 普通调试设备 | 首次连接需在手机上点「允许 USB 调试」 |
| **包工头**（厂家公钥） | `~/.android-bgt/.android/adbkey`（`root@XiakeAdbServer`，指纹 `15a00fd16a15`） | 手机已预置该公钥的批量机（本项目 19 台 SM-G9500） | 免弹窗，直接 `device` 授权 |

**使用方法**

1. `npm start` 后打开 `http://127.0.0.1:8787/`。
2. 在启动向导（或顶栏 `adb · …` 胶囊）选择 **包工头** → 点「应用身份并扫描设备」。
3. 身份持久化到 `data/settings.json`，下次启动自动沿用；同一时刻只启用一个厂家公钥。其他厂家公钥在 `data/adb-vendors.json` 登记。

> 若服务重启后回到「等待扫描」状态，重新点一次「扫描系统设备」即可恢复；详细说明见 [doc/项目手册.md](./doc/项目手册.md)。

## 快速开始

需要 Node.js ≥ 20 与 `adb`（`brew install --cask android-platform-tools`）；`scrcpy`（低延迟通道）、`ffmpeg`（MJPEG 兜底）、`mitmproxy`（HTTPS 抓包）按需安装。

```bash
npm run check   # 环境自检（Node / adb / scrcpy / ffmpeg / 设备）
npm start       # 前台启动工作台 http://127.0.0.1:8787/
npm run demo    # 无真机演示模式
npm test        # 运行测试套件

# 后台运行（推荐日常使用）
./start.sh      # 后台启动，日志写入 logs/device-dock.log
./stop.sh       # 停止服务
```

## 文档

| 文档 | 说明 |
|---|---|
| [doc/项目手册.md](./doc/项目手册.md) | 使用手册：adb 身份、环境变量、接入真机、工作台、抓包、常见问题 |
| [doc/API.md](./doc/API.md) | HTTP / WebSocket 接口清单与 `curl` 示例 |
| [doc/架构设计.md](./doc/架构设计.md) | 分层架构、设备状态机、租约与审计数据模型 |
| [doc/实时流设计.md](./doc/实时流设计.md) | 实时流通道、机池低频预览、硬件自适应优化 |
| [doc/网络抓包设计.md](./doc/网络抓包设计.md) | 抓包链路、HTTPS 解密与按 App 专用 CA |
| [doc/部署运维与故障排查.md](./doc/部署运维与故障排查.md) | USB 供电/链路排查与运维故障手册 |
| [doc/测试与验收.md](./doc/测试与验收.md) | 测试套件与实测指标 |
| [doc/开发指南.md](./doc/开发指南.md) | 工程约定与扩展开发 |
