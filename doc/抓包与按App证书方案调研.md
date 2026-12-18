# 抓包与「按 App 管理 CA」方案调研

- 日期：2026-12-18
- 目标：调研「在 `data/certs` 按 App 管理 CA，为小红书生成专用 CA（如 `www.xiaohongshu.com`），用户占用设备后点开始抓包、下拉选中小红书 CA 并注入、开始抓包」是否有现成技术方案，以及 DeviceDock 的落地路径。
- 结论一句话：**整条链路没有开箱即用的现成产品，但每一段都有成熟做法，且已有针对小红书 Android 端的完整参考实现（`0x23AFD6F0D/xhs-reverse`）验证过全流程；最大的认知纠偏是——Android 原生没有「按 App 安装/信任 CA」机制，证书一旦进系统信任库就是全局生效。**

---

## 1. 设想拆解：五个动作分别对应什么

| 设想动作 | 技术环节 | 现成方案 | 可行性 |
|---|---|---|---|
| `data/certs` 按 App 管理 CA | 控制面数据组织 + 每 App 独立 CA/代理实例 | 自己实现（openssl 生成 CA；每 App 一个 mitmproxy confdir/端口） | ✅ 完全可行 |
| 为小红书生成专用 CA（CN=www.xiaohongshu.com） | 生成 CA 证书 | openssl；但 CN 写域名**没有技术意义**（见 §3.2） | ✅ 可行，建议改 CN |
| 占用设备后下拉选「小红书 CA」 | 租约校验 + 证书列表 API + 前端下拉 | 基于现有租约/API 扩展 | ✅ 完全可行 |
| 「注入」到设备并只对小红书生效 | 系统信任库注入 + 进程/流量隔离 | root + tmpfs overlay + zygote 重启；Frida attach / LSPosed 作用域 / iptables uid / 域名白名单 | ⚠️ 需 root；**系统级按 App 隔离做不到**，只能近似 |
| 开始抓包、看到小红书 HTTPS 明文 | MITM 代理 + 绕过 QUIC/pinning/反注入 | mitmproxy / Reqable / xhs-reverse 工具链 | ⚠️ 小红书有专项坑（见 §3.5） |

---

## 2. 全网检索到的现成方案

### 2.1 最贴近的完整参考：`0x23AFD6F0D/xhs-reverse`（GitHub，2026-12-17 更新）

「用 Reqable 抓小红书（Android）HTTPS 明文流量的完整工具链」，一键脚本 `scripts/xhs-start.sh` 做的事几乎就是本项目设想的原型：

1. 取 CA（默认从手机 Reqable 目录拉 `reqable-root.crt`，也可换成任意 PEM），用 `openssl x509 -subject_hash_old` 生成 `<hash>.0`；
2. 把 CA 挂进 **系统信任库**（同时处理 `/apex/com.android.conscrypt/cacerts` 和 `/system/etc/security/cacerts`，tmpfs overlay，不改系统分区）；
3. `setprop ctl.restart zygote` 重启 zygote（约 45 秒；无线 adb 需重连），并用标记文件记录 zygote pid，证书没变就跳过；
4. 按小红书 uid 加 iptables 规则 **REJECT UDP 443**，逼 Cronet 从 QUIC 回落到 TCP/TLS（否则主 API 全走 HTTP/3，代理里只剩 CONNECT）；
5. 起 frida-server（改名 `.sys_cache` 躲扫描）→ 拉起小红书 → 按 `/proc` cmdline + 线程数找真主进程 → **attach** 注入 `unpin-min`（只 hook `okhttp3.CertificatePinner`，脚本注释称默认甚至不用挂 frida）；
6. Python 保活，app 自重启后自动重新 attach。

仓库 README 明确列出的坑：Android 14+ 真正信任库在 APEX、挂完必须重启 zygote、小红书主进程 `prctl` 改名为 `rednote` 导致 frida spawn 死循环、存在 1 线程的哨兵进程、通杀型 TrustManager/SSLContext hook 会在 3 秒内 SIGSEGV、注入后 app 会较频繁自重启。

### 2.2 系统 CA 注入（Android 14+ APEX）

| 项目 | 说明 |
|---|---|
| `Eikeitsu/CertBridge`（90★，2026-12 活跃） | Magisk/KernelSU 模块，把 Reqable/ProxyPin/自定义 PEM 合并进系统信任库；Android 14+ 自动 APEX Conscrypt 注入；支持 Android 7–18 |
| `ys1231/MoveCertificate`（2057★） | 把用户证书移到系统证书区，支持 Android 7–17，Magisk/KernelSU/APatch |
| `NVISOsecurity/AlwaysTrustUserCerts`（2634★） | 自动把用户证书加入系统根 CA 存储的 Magisk/KernelSU 模块 |
| `wanghongenpin/Magisk-ProxyPinCA`（208★） | ProxyPin CA 的系统证书 Magisk 模块 |

这些模块都是**系统级、全局生效**，没有「只给某个 App」的选项。

### 2.3 抓包代理与按应用能力

| 工具 | 与本题相关的能力 |
|---|---|
| Reqable（`reqable/reqable-app`，7068★） | Android 端 VPN/代理双模式；有应用列表，可只给某个 App 开 SSL 解密（xhs-reverse 流程里默认搭配）；CA 可导出 |
| ProxyPin（`wanghongenpin/proxypin`，14663★） | 开源跨平台抓包，Android 端 VPN 抓包，配套 Magisk CA 模块 |
| HttpCanary（`MegatronKing/HttpCanary`，521★） | 老牌 Android 端抓包，VPN 模式、按应用 |
| HTTP Toolkit（`httptoolkit/httptoolkit`，3688★；`httptoolkit-android` 640★） | 桌面端 + adb 自动注入证书（主要面向 debuggable App / root 场景） |
| Caido（`evi1s/Caido_xhs` 示例） | 应用层 MITM 代理 + 插件，社区有小红书抓包提取脚本 |
| mitmproxy | 单实例单 CA（`--set confdir=...` 可隔离）；`allow_hosts` / `ignore_hosts` 可限制只对指定域名做 TLS 解密；多 App 独立 CA 需起多个实例/端口 |

### 2.4 只对目标 App 进程注入（绕过 pinning）

| 方案 | 说明 |
|---|---|
| Frida attach（xhs-reverse 做法） | 按 pid/包名 attach 目标进程，hook `okhttp3.CertificatePinner` 等；只影响被 attach 的进程 |
| LSPosed 模块：`ViRb3/TrustMeAlready`（1501★）、`ac-pm/SSLUnpinning_Xposed`（906★） | 在 LSPosed 里把作用域只勾选小红书，即「只对该 App 生效」；但需装 LSPosed 框架且可能被反注入检测 |
| 沙箱：`asLody/VirtualApp`（11171★）、`FBlackBox/BlackBox`（2647★）、VirtualXposed | 把目标 App 装进沙箱，沙箱内可注入信任逻辑；但小红书有反注入/反虚拟化机制，风险高、不推荐 |

---

## 3. 关键技术事实（决定方案边界）

### 3.1 Android 没有 per-app CA

- Android 7+ 默认只信任**系统 CA**，不信任用户安装的 CA（除非 App 自己在 `network_security_config` 里声明信任用户 CA）。
- 用户 CA 与系统 CA 都是**全局信任库**：一旦把「小红书 CA」挂进系统信任库（root 后挂 `/apex/com.android.conscrypt/cacerts` 或 Magisk 模块），**设备上所有 App 都会信任它**；没有系统 API 能让某个 CA 只对单个包名生效。
- 因此「按 App 管理 CA」只能落在三个层面：
  1. **数据/控制面**：`data/certs/<appId>/` 独立 CA、独立域名白名单、独立代理实例/端口（可审计、可吊销、互不串扰）；
  2. **流量面**：`iptables -m owner --uid-owner <uid>` 只重定向/只拒绝目标 App 的流量（xhs-reverse 已用这招按 uid 拒绝 UDP 443）；或 VPN per-app（`VpnService.addAllowedApplication`，手机端抓包 App 的模式）；
  3. **进程面**：Frida 按 pid attach / LSPosed 作用域只勾目标 App，只在该进程内绕过校验。
- 代理侧再用 `allow_hosts`（mitmproxy）或 Reqable 的应用列表/域名过滤，只解密小红书相关域名，其余流量透传——这是实际能做到的「近似按 App 抓包」。

### 3.2 专用 CA 与 `CN=www.xiaohongshu.com`

- CA 的 Subject CN/SAN **不参与信任判断**，只用于展示与标识；把 CA 的 CN 写成 `www.xiaohongshu.com` 不规范，也不会让 App 更信任它。建议 CA 用 `CN=DeviceDock-XHS-CA`（`basicConstraints=critical,CA:TRUE`，`keyUsage=critical,keyCertSign,cRLSign`）。
- 真正需要覆盖域名的是**叶子证书**（由 MITM 代理按 SNI 动态签发，CN/SAN 为 `www.xiaohongshu.com` 等）；`CN=www.xiaohongshu.com` 的诉求应在叶子证书层实现，mitmproxy 默认就会做。
- 如果 App 做了证书固定（pinning，比对叶子证书公钥/指纹或指定 CA 公钥），**换任何自签 CA 都过不了**，只能靠 Frida/Xposed 绕过或改包；专用 CA 解决不了 pinning。
- 专用 CA 的真实价值：与主 CA 密钥隔离、按 App 审计/吊销、每个 App 独立代理实例（独立 confdir 与端口）方便并发与排障。

### 3.3 证书注入的真实成本

- 需要 **root**（Magisk / KernelSU / APatch）；普通用户证书装法对小红书无效（默认不信任用户 CA）。
- Android 14+ 系统信任库在 `/apex/com.android.conscrypt/cacerts`（只读 APEX），`/system/etc/security/cacerts` 只改这里无效。
- 免重启热挂载（tmpfs overlay）后**必须重启 zygote**（`setprop ctl.restart zygote`，约 45 秒），会掐断设备上所有 App 与无线 adb（需重连）；手机重启后挂载失效，需要模块化（Magisk 模块）或重跑。
- 多设备/多租户下这是重操作，必须在独占租约内执行，并给足超时与恢复逻辑。

### 3.4 小红书专项实测（来自 xhs-reverse，注意版本差异）

- 网络栈：Cronet（`libcronet` + `libhttpengine`）+ okhttp3；带反注入库 `libSystemHealer.so`（shadowhook 钩 ART `setStopped`）和 `libcapahook.so`（bytehook）。
- **QUIC 是主 API 抓不到明文的首要原因**：服务端回 `alt-svc: h3` 后主 API 走 UDP 443，VPN 类抓包工具只看到 CONNECT；需按 uid `iptables ... -p udp --dport 443 -j REJECT` 逼它回落 TCP/TLS（用 REJECT 不用 DROP，DROP 会等超时）。
- pinning 现状存在版本差异：README 称有 okhttp3 `CertificatePinner`；但 `xhs-start.sh` 注释称最新实测主进程未加载 pinning 类、拦路的只有 QUIC，所以 frida 默认不挂（挂了反而拖垮内存、触发 ANR）。**结论：pinning 兜底要保留，但先以实测为准，不能默认必挂。**
- 进程坑：主进程 comm 改名 `rednote` → 不能用 frida spawn / pidof，要按 `/proc/<pid>/cmdline` 匹配并取线程数最多的（存在 1 线程哨兵）；`am start` 后要等线程数 20+ 再 attach。
- 注入稳定性：只 hook `okhttp3.CertificatePinner`（+ okhttp2 兜底），不要无脑上 TrustManager/SSLContext，否则 3 秒内 SIGSEGV；注入后 App 会较频繁自重启，需要保活重新 attach。
- 反检测：frida-server 改名 `.sys_cache`、需要打补丁躲扫描；线上风控/合规风险需自行评估。

---

## 4. DeviceDock 落地建议

### 4.1 数据目录（按 App 管理 CA）

```
data/certs/
  xiaohongshu/
    ca.crt              # 专用 CA 证书（PEM）
    ca.key              # 私钥（0600，不落日志）
    meta.json           # appId、显示名、包名、域名白名单、pinning 策略、代理端口、状态
  <appId>/...
```

`meta.json` 建议字段：`appId`、`name`（下拉显示名，如「小红书 CA」）、`packageName`（`com.xingin.xhs`）、`domains`（如 `*.xiaohongshu.com`、`*.xhscdn.com`、`*.xingin.com`、`*.xhslink.com`，以实测为准）、`caFingerprint`、`injectMode`（`system-tmpfs` / `magisk-module`）、`pinning`（`auto` / `none` / `okhttp3`）、`proxyPort`、`createdAt`。

证书生成：项目零依赖，建议用系统 `openssl` 子进程（CA 一次生成，叶子由代理按 SNI 动态签），不要把私钥写进 `state.json` 或审计日志。

### 4.2 API 与前端交互

- `GET /api/certs`：返回按 App 的 CA 列表（前端「开始抓包」下拉数据源）。
- `POST /api/devices/:id/capture`：`{ leaseId, appId }` → 校验租约持有者 → 启动抓包会话，返回 `{ sessionId, appId, proxyPort, status }`。
- `POST /api/devices/:id/capture/:sessionId/stop`：停止并清理。
- `GET /api/devices/:id/capture/:sessionId`：状态/统计/最近流量（或复用现有 SSE/流机制）。
- 前端：租约面板「开始抓包」按钮改为下拉（显示各 App 的 CA，如「小红书 CA」），选中即调用 start；未占用设备时禁用。

### 4.3 抓包会话执行流水线（服务端）

1. **租约校验**：只有 lease holder 可启动；同一设备同一时刻只允许一个抓包会话。
2. **设备能力探测**：root（`su -c id`）、Android 版本、cacerts 路径（APEX 优先）、目标 App 是否安装及 uid、当前代理/iptables 残留。
3. **证书注入（幂等）**：把 `ca.crt` 转 `<subject_hash_old>.0` → push → tmpfs overlay 挂 `cacerts` → 重启 zygote → 等设备回连（无线 adb 重连）→ 用标记文件（hash + zygote pid）判断已生效则跳过。
4. **按 App 分流**：`iptables` 仅对目标 uid 加规则（拒绝 UDP 443 逼回 TCP；或把目标 uid 的 443 重定向到本机代理端口，视代理部署方式）；记录规则以便停止时删除。
5. **代理实例**：为 `appId` 起独立代理实例（独立 confdir/端口/专用 CA），`allow_hosts` 只匹配该 App 域名白名单，其他流量透传不解密。mitmproxy 需额外 Python 依赖；若坚持零依赖，需要自研最小 MITM 或调用外部 `mitmdump`（建议作为可选依赖）。
6. **pinning 兜底（可选）**：按 profile 配置决定是否部署 frida-server 并 attach（`pinning=auto` 时先探测进程是否加载 `CertificatePinner`，没有就不挂，避免拖垮 App）。
7. **开始抓包**：拉起/切到目标 App，等待主进程就绪，返回会话；记录审计（谁、哪台设备、哪个 App、何时开始/结束）。
8. **停止清理**：删 iptables 规则、停代理、停 frida attach、可选卸载证书（或保留以便下次快速启动）；zygote 重启会中断设备其他 App，停止时不需要再重启。

### 4.4 分期

- **P0（单机验证）**：单台 root 设备 + 小红书 profile；`GET /api/certs` + 下拉；系统 CA tmpfs 注入 + zygote 重启 + 标记跳过；mitmproxy 独立实例 + `allow_hosts`；按 uid 拒绝 UDP 443；先不挂 frida，验证能否拿到主 API 明文。
- **P1（补强）**：pinning 探测与 Frida attach 保活；流量列表/详情展示；多 App profile（每个 App 独立 CA/端口/域名白名单）；证书轮换与吊销；审计与失败恢复（zygote 重启后设备重连、规则清理）。
- **P2（多设备）**：抓包会话与租约/队列联动；设备重启后证书自动恢复（Magisk 模块方案）；并发抓包隔离与配额。

### 4.5 风险与限制

- 必须 root；无 root 设备只能走沙箱/改包等更重且易被检测的路。
- 证书进系统信任库后是**全局信任**，不是系统级 per-App 隔离；隔离靠 uid 分流 + 域名白名单 + 进程级注入近似实现。
- 重启 zygote 会打断设备上所有 App 和无线 adb；多设备并发时每台都要经历，需在租约内串行/超时控制。
- 小红书版本升级会改变网络栈/反注入/进程行为（QUIC、pinning、改名、哨兵），profile 需可配置并保留降级路径。
- 合规：仅用于自有账号/获得授权的测试环境，遵守平台服务条款与当地法律；抓到的 Cookie/Token 等敏感数据不落日志。

---

## 5. 参考来源

- `0x23AFD6F0D/xhs-reverse`：https://github.com/0x23AFD6F0D/xhs-reverse （README、`scripts/xhs-start.sh`、`scripts/xhs_attach_keepalive.py`、`agent/unpin-min/index.ts`）
- `Eikeitsu/CertBridge`：https://github.com/Eikeitsu/CertBridge
- `ys1231/MoveCertificate`：https://github.com/ys1231/MoveCertificate
- `NVISOsecurity/AlwaysTrustUserCerts`：https://github.com/NVISOsecurity/AlwaysTrustUserCerts
- `wanghongenpin/proxypin` / `wanghongenpin/Magisk-ProxyPinCA`：https://github.com/wanghongenpin/proxypin
- `reqable/reqable-app`：https://github.com/reqable/reqable-app
- `httptoolkit/httptoolkit` / `httptoolkit/httptoolkit-android`：https://github.com/httptoolkit/httptoolkit
- `ViRb3/TrustMeAlready` / `ac-pm/SSLUnpinning_Xposed`：https://github.com/ViRb3/TrustMeAlready
- `MegatronKing/HttpCanary`：https://github.com/MegatronKing/HttpCanary
- `evi1s/Caido_xhs`：https://github.com/evi1s/Caido_xhs
- mitmproxy options（`allow_hosts`、`ignore_hosts`、`confdir`）：https://docs.mitmproxy.org/stable/concepts/options/
- Android Network Security Configuration（用户 CA / 系统 CA 信任模型）：https://developer.android.com/privacy-and-security/security-config
