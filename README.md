# VMMon · 多云 Linux 服务器与服务实时监控桌面软件

基于 **Electron + Vue 3 + ECharts + xterm.js + ssh2** 的三层下钻式多云 Linux 服务器与服务实时监控桌面软件（支持 GCP、AWS、VPS 及任意支持 SSH 的 Linux 主机），配合部署在服务器上的零依赖单文件 **Python Agent (`vmmon_agent.py`)**：

- **第 1 层：服务器总览**：每台主机的实时 CPU 曲线、内存/磁盘进度条、上下行网速、系统负载，以及该主机上运行服务的图标与健康汇总（🟢 正常 / 🟡 缓慢 / 🔴 宕机 / ⚪ 已停止）。
- **第 2 层：主机详情 + 服务图标墙**：点击任意主机进入，上方展示 CPU/内存、网络上下行、磁盘 IO 的秒级 ECharts 实时曲线；下方展示自动发现的 **Docker 容器、systemd 服务、监听端口进程** 图标墙（内置 60+ 常见服务指纹识别与品牌图标：Nginx、宝塔面板、1Panel、Portainer、Grafana、MySQL、Redis、3X-UI、Alist、Uptime Kuma、n8n 等），右侧抽屉可查看服务详情、实时日志，以及一键启动/重启/停止容器或 systemd 服务。
- **第 3 层：内置多标签浏览器直达服务后台**：点击任意带有 Web 后台的服务图标，软件会自动通过 SSH 建立 `本地端口 -> 远端 127.0.0.1:服务端口` 隧道，并在顶部新建标签页、用内置 Chromium 浏览器打开该服务后台：
  - **无需在云防火墙对外开放后台端口**（只监听 `127.0.0.1` 的后台也能直接打开）。
  - **无 iframe 限制**：绕过 `X-Frame-Options` / CSP 限制，每个服务拥有独立的持久化 Cookie Session（`persist:svc-...`），登录状态长期保留，且自动信任本地隧道转发的自签名 HTTPS 证书（如 Portainer 9443、宝塔/1Panel SSL）。
- **内置交互式 SSH 终端 & Docker 容器直连控制台**：
  - 基于 `xterm.js` + `ssh2` 实现，采用与监控通道隔离的**独立交互 SSH 连接**（监控抖动或修改刷新频率不会断开终端，关闭全部终端后空闲 30 秒自动释放连接）。
  - 支持多标签页并发、中文 UTF-8 二进制流无乱码传输、100 KB 确认式背压流控（防大日志刷屏卡死）、多行粘贴二次确认防误执行，以及从 Docker 服务侧栏一键 **`>_ 进入容器`** 交互 Shell。
- **多云账单与预算告警中心（GCP / AWS / Azure / 阿里云 / 腾讯云 / 华为云）**：
  - 统一原生支持 **GCP (BigQuery 导出 + 服务账号)**、**AWS (Cost Explorer SigV4)**、**Azure (Cost Management OAuth2)**、**阿里云 (BSSOpenApi ACS3)**、**腾讯云 (Billing v3 TC3)** 与 **华为云 (BSS v2 SDK-HMAC-SHA256，含中国站/国际站)**，零第三方 SDK，全部密钥使用系统加密存储。
  - 提供**按币种精确分列的多云总览**、单云近 30 天趋势图、按服务/产品拆分、赠金/代金券/现金余额明细，以及**月度预算超支/预警、余量偏低与临期赠金**的桌面系统通知与应用内告警横幅。
- **原生支持 V2RayN 代理与系统托盘常驻**：默认通过 `http://127.0.0.1:10808`（可在设置中切换 HTTP / SOCKS5 / 直连）建立 SSH 及 API 连接；本地 SSH 隧道流量（`127.0.0.1` / `localhost`）始终直连不走代理；关闭窗口自动收进系统托盘并实时显示在线状态。

---

## 目录结构

```text
vmmon/
├── app/                     # Electron + Vue 3 + TypeScript 桌面客户端
│   ├── src/main/            # 主进程：SSH/代理连接、端口转发隧道、独立交互终端、Agent 轮询、一键安装、配置加密存储
│   ├── src/preload/         # Preload IPC 桥接
│   ├── src/renderer/        # Vue 3 + ECharts + xterm.js 前端界面（三层视图 + 多标签浏览器与 SSH 终端）
│   └── src/shared/          # 共享类型定义
├── agent/                   # 部署在 Linux 服务器上的轻量级监控与服务发现 Agent
│   ├── vmmon_agent.py       # 单文件 Python 3.7+ 标准库实现（零第三方依赖）
│   ├── vmmon-agent.service  # systemd 守护进程配置
│   ├── install.sh           # 一键安装脚本（桌面端通过 SSH 自动调用）
│   ├── uninstall.sh         # 卸载脚本
│   └── tests/               # 解析器与指纹识别单元测试
├── docs/
│   └── agent-api.md         # Agent HTTP API 规范
└── start.bat                # Windows 一键启动脚本
```

---

## 快速启动

### 方式 1：双击 `start.bat`（或命令行启动）

```powershell
cd app
npm install
npm run preview
# 或开发热重载模式：
npm run dev
```

### 方式 2：体验演示模式
打开软件后，点击右上角 **「＋ 演示 VM」**，即可在不连接真实服务器的情况下体验完整的三层下钻交互、实时曲线、服务图标墙、日志抽屉以及在内置浏览器中打开模拟服务后台。

### 方式 3：连接你的真实 Linux 服务器（GCP / AWS / VPS 等）
1. 点击右上角 **「＋ 添加虚拟机」**。
2. 填写服务器外网 IP、SSH 端口（默认 22）、登录用户名。
3. 选择 **私钥** 认证（也支持密码或 `ssh-agent`）：
   - 如果已有 SSH 私钥，点击「浏览…」选择私钥文件；
   - 如果还没有密钥，点击 **「生成密钥」**，软件会自动生成 `ed25519` 密钥对并给出公钥内容，复制公钥添加到目标服务器的 `~/.ssh/authorized_keys`（或云厂商控制台 SSH 密钥设置）即可。
4. 点击「保存并连接」。SSH 连上后，点击详情页提示条中的 **「⚡ 一键安装 Agent」**，几秒钟内即可开始实时监控主机指标与云服务。

---

## 安全与信任边界说明

- **凭据存储与主进程隔离**：所有 SSH 密码、私钥口令、Agent Token 与 GCP 服务账号密钥均通过系统级安全后端（Windows DPAPI / macOS Keychain / Linux `libsecret`）加密存储于主进程本地，IPC 层仅向渲染进程传递脱敏状态位（不传递原始密钥）。
- **SSH 主机密钥校验（TOFU）**：首次连接服务器时自动固定 SHA-256 主机指纹，指纹变更时默认拒绝连接以防范中间人劫持。
- **本地端口转发边界**：内置浏览器访问服务后台时，主进程会在本机回环网卡建立 `127.0.0.1:<本地端口> -> 远端服务端口` 的 SSH 隧道（与标准 `ssh -L` 一致）。隧道打开期间，当前操作系统的其他本机进程也可访问该回环端口，请勿在不受信任的多用户共享主机上运行。

## 许可证

[MIT License](./LICENSE)
