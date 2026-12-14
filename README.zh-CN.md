# Gemini-to-Gemini

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

> [!WARNING]
> **免责声明**：本项目仅供个人学习、技术研究与自托管折腾交流使用。**不能保证项目在实际使用中不出问题，也不能保证所登录的 Google 账号不会因为违反 Google 使用条例而导致 AI 功能受限或被封禁。** 请谨慎评估风险后再使用，相关后果均由使用者自行承担。

> [!CAUTION]
> $$\color{#d93025}\LARGE\text{严重安全提醒：默认管理员账号为 user，默认密码为 password！}$$
>
> 首次启动未自定义环境变量时，系统默认初始化管理员为 **`user` / `password`**。**请务必在首次登录后立即进入「管理控制台 → 用户管理」修改管理员用户名与强密码**（或在启动前通过 `-e ADMIN_INIT_USER=... -e ADMIN_INIT_PASSWORD=...` 覆盖），严禁在公网保留默认账密！

> **1:1 复刻 Google Gemini 官方网页版体验的自托管平台** — 支持多槽位账号池、严格跨用户隔离、Docker 多架构一键部署与主从集群、原生 Windows 电脑端（`.exe` 本地桥接）及 Android 客户端。

<p align="center">
  <img src="./docs/assets/preview-home.jpg" alt="Gemini-to-Gemini 界面预览" width="100%" />
</p>

## 目录

1. [核心特性](#1-核心特性)
2. [Docker 快速部署（推荐）](#2-docker-快速部署推荐)
3. [GTG Windows 电脑端下载与快速连接教程（⚠️ 远程连接/本机桥接功能目前 Bug 较多，修复中且后续可能阉割）](#3-gtg-windows-电脑端下载与快速连接教程)
4. [GTG Android 手机客户端](#4-gtg-android-手机客户端)
5. [源码部署（Windows / Linux）](#5-源码部署windows--linux)
6. [常用环境变量与反向代理](#6-常用环境变量与反向代理)
7. [本地开发与常见问题](#7-本地开发与常见问题)
8. [安全声明与友情链接](#8-安全声明与友情链接)

---

## 1. 核心特性

- **1:1 官方对话与工作区体验**：流式输出、Markdown / 代码高亮 / KaTeX、思考过程、图像创作（Nano Banana）、Canvas 分屏、我的内容、定时任务、Gems 与笔记本，完整适配桌面端与手机端。
- **多槽位账号池与跨用户强隔离**：集中托管多个 Google 账号（独立浏览器持久化目录 `data/slots/<slotId>/profile/`），支持多人共享或 1:1 专属绑定，数据库级隔离杜绝聊天串台。
- **后台可视化远程登录**：在 Web 管理后台直接打开实时浏览器完成 Google 登录与 2FA，无需手动抓 Cookie。
- **多槽位对话无感懒迁移**：切换用户槽位后历史对话自动无缝续接（≤20KB 扁平上下文打包），顶栏徽标实时展示迁移链路。
- **原生云端浏览器接管（Task / Computer Use）**：独立标签页直连 Gemini 官方云端浏览器，可随时观看与接管。
- **Windows 电脑端与本机桥接（`desktop/`）**：Tauri 2 原生 Windows x64 客户端，DPAPI 加密主机密钥、CDN 友好 HTTP 长轮询、工作目录沙箱与临时/永久访问密钥，让 Gemini 安全读写本地项目并执行命令。
- **Docker 多架构与 Master / Slave 主从集群**：提供 `amd64` / `arm64` 镜像（内置原生 Chrome + X11 就绪检测），支持跨机分布式扩展。
- **零媒体落盘流式中转 & 默认直连**：图片与大文件经服务端流式代理不落盘；默认直连网络，后台可随时热配 HTTP / HTTPS / SOCKS5h 代理。

---

## 2. Docker 快速部署（推荐）

| CPU 架构 | Docker Hub 镜像标签 | 内置浏览器 |
| :--- | :--- | :--- |
| **x86_64 / amd64** | `mumuemhaha/gemini-to-gemini:latest` | 官方 `google-chrome-stable` + Playwright |
| **ARM64 / aarch64** | `mumuemhaha/gemini-to-gemini:latest-arm64` | Debian `chromium` + Playwright（兼容 64KB 页内核） |

### 单机一键启动

ARM64 设备将镜像标签替换为 `mumuemhaha/gemini-to-gemini:latest-arm64`，并**将初始账密替换为你自己的强密码**：

```bash
docker run -d \
  --name gemini-to-gemini \
  --restart unless-stopped \
  --shm-size=1g \
  -p 18848:18848 \
  -v $(pwd)/gemini-data:/app/data \
  -e NODE_TYPE=master \
  -e ADMIN_INIT_USER=your_admin \
  -e ADMIN_INIT_PASSWORD=your_strong_password \
  mumuemhaha/gemini-to-gemini:latest
```

也可使用 Docker Compose：`git clone https://github.com/mumuhaha487/gemini-to-gemini.git && cd gemini-to-gemini && docker compose up -d`。

> **提示**：`--shm-size=1g` 可避免 Chrome 多标签崩溃。如需连接宿主机代理（如 `7890` 端口），追加 `--add-host=host.docker.internal:host-gateway -e DEFAULT_PROXY=http://host.docker.internal:7890`，或在管理后台随时热配。

### 首次初始化（3 步完成）

1. 浏览器访问 `http://<服务器IP>:18848` 登录管理后台（若沿用了默认 `user` / `password`，请第一时间进入 **「管理控制台 → 用户管理」** 修改）。
2. *（可选）* 如服务器无法直连 Google，进入 **「代理与中转」** 填入代理地址并测试连通性保存（热生效）。
3. 进入 **「账号槽位 → 远程登录」** 完成 Google 账号登录，并在 **「用户管理」** 中分配用户与绑定槽位即可开始使用。

<details>
<summary><strong>进阶：多机 Master / Slave 主从集群部署</strong></summary>

1. **在从节点主机启动 Slave 容器**（仅管理员后台，承载浏览器槽位）：
   ```bash
   docker run -d --name gemini-slave --restart unless-stopped --shm-size=1g \
     -p 18849:18848 -v $(pwd)/data-slave:/app/data \
     -e NODE_TYPE=slave -e ADMIN_INIT_USER=admin -e ADMIN_INIT_PASSWORD=strong_pass \
     mumuemhaha/gemini-to-gemini:latest
   ```
2. 访问 `http://<从节点IP>:18849` → **「多机集群 → 生成新连接密钥」** 复制 `g2g_sk_...`（或启动时通过 `-e SLAVE_INIT_KEY=...` 预置）。
3. 在 **主节点**（`NODE_TYPE=master`）后台进入 **「多机集群 → + 添加从节点」** 填入地址与密钥并测试保存，即可在 **「用户管理」** 中将用户绑定到远程从节点槽位。
4. 同机体验可直接运行 `docker compose -f docker-compose.cluster.yml up -d`。跨公网通信建议通过 WireGuard / Tailscale 或带 IP 白名单的 HTTPS 反代保护从节点。

</details>

---

## 3. GTG Windows 电脑端下载与快速连接教程

> [!WARNING]
> **实验功能警告**：Windows 电脑端的 **远程连接 / 本机桥接（Local Bridge）** 功能目前仍存在较多 Bug，正在排查修复中，**后续不排除精简甚至移除（阉割）该功能**。如仅需日常使用，建议直接使用 Web 端或仅将桌面端作为普通网页套壳客户端使用。

前往 [**GitHub Releases 页面**](https://github.com/mumuhaha487/gemini-to-gemini/releases)（或点击网页端右上角 **「获取客户端」**）下载 **GTG** Windows x64 客户端（由 GitHub Actions 自动测试并构建，所有客户端产物均带 `client` 后缀；服务端因依赖较多不单独打包，请使用 Docker 或源码部署）：

| 发行形态 | 文件名 | 说明 |
| :--- | :--- | :--- |
| **单文件可执行程序** | `GTG-1.5.6-win-x64-client.exe` | 静态链接 WebView2 Loader，下载后直接双击运行，无需安装或额外 DLL。 |
| **Windows 安装包** | `GTG-1.5.6-win-x64-setup-client.exe` | 免管理员 UAC 向导式安装到 `%LOCALAPPDATA%\GTG`，带快捷方式与卸载入口。 |
| **免安装压缩包** | `GTG-1.5.6-win-x64-portable-client.zip` | 解压到任意目录后直接双击 `GTG-client.exe` 运行。 |

### 基础使用连接教程（5 步上手）

> 下方截图均使用示例地址 `https://gemini.example.com`，实际使用时请替换为你自己部署的公网域名或内网 IP。

**第 1 步 — 填写服务器地址并登录**：启动客户端，输入你的服务器地址，点击 **「保存并加密应用」**，再点击右上角 **「进入工作台」** 登录平台账号。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-1-first-launch.png" alt="第 1 步：填写服务器地址并保存" width="88%" />
</p>

**第 2 步 — 打开令牌管理**：点击顶栏右侧 **「令牌管理」**（或左下角 **「设置 → 本地桥接与令牌」**；该入口仅在 Windows 电脑端显示，普通浏览器隐藏）。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-2-open-bridge.png" alt="第 2 步：打开令牌管理入口" width="88%" />
</p>

**第 3 步 — 一键自动绑定本机**：点击 **「+ 绑定本机」**，填写设备名与授权工作目录（如 `D:\workspace`），点击 **「创建主机并生成根密钥」**。桌面端会自动通过本地安全回环接收密钥并调用 Windows DPAPI 加密保存，无需手动复制。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-3-bind-modal.png" alt="第 3 步：填写设备名与工作目录并自动绑定" width="88%" />
</p>

**第 4 步 — 确认上线并复制提示词**：待顶栏变为绿色 **「桥接在线」** 后，在下方选好有效期（如 `24 小时` 或 `永久有效`），点击 **「生成密钥并复制提示词」**。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-4-host-online-token.png" alt="第 4 步：确认绿色在线并复制接入提示词" width="88%" />
</p>

**第 5 步 — 粘贴提示词开始协作**：返回对话页，粘贴（`Ctrl+V`）刚才复制的 `[LOCAL_BRIDGE_INIT]` 提示词并附带你的任务需求，点击 **发送（↑）**（复杂多步编码建议选下方 **「任务模式」**）。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-5-send-prompt.png" alt="第 5 步：粘贴提示词与需求并发送" width="88%" />
</p>

> **日常管理提示**：关闭窗口会最小化到 **Windows 系统托盘** 保持后台在线；点击顶栏 **「暂停接入」** 或托盘右键可随时暂停/恢复；点击 **「本机桥接设置」** 可切换服务器（按源隔离密钥）、调整权限档位（`仅只读` / `工作区标准` / `全权限免审批`）或跨机粘贴 JSON 导入。

---

## 4. GTG Android 手机客户端

[`android/`](./android) 提供原生 Android 网页套壳客户端 **GTG**（`GTG-1.5.6-android-client.apk`，Android 7.0 – 15）。受限于手机系统无 root 与沙箱限制，移动端专注提供纯净 Gemini 风格套壳界面（不含本机工作目录），支持微信/相册直接「分享」或「用 GTG 打开」直传文件，长按桌面 **GTG** 图标可随时切换服务器地址。

- **直接下载**：前往 [**GitHub Releases**](https://github.com/mumuhaha487/gemini-to-gemini/releases) 或网页端右上角 **「获取客户端」** 下载 `GTG-1.5.6-android-client.apk`。
- **本地编译**：
  ```bash
  cd android && gradle assembleRelease
  # 输出：android/app/build/outputs/apk/release/app-release.apk
  ```

签名与构建详情见 [`android/README.md`](./android/README.md)。

---

## 5. 源码部署（Windows / Linux）

**前置要求**：**Node.js >= 22.12.0**（使用内置 `node:sqlite`）、Git、2 核 2 GB 以上内存（2 GB 建议开启 `SHARED_BROWSER=1`）。

<details>
<summary><strong>Windows（PowerShell）源码运行与桌面端自编译</strong></summary>

```powershell
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini
npm --prefix web install; npm --prefix web run build
npm --prefix server install; npx --prefix server playwright install chromium

$env:ADMIN_INIT_USER = "your_admin"
$env:ADMIN_INIT_PASSWORD = "your_strong_password"
npm run start:server
```

本地自编译 Windows 客户端（需 Rust + NSIS）：
```powershell
powershell -ExecutionPolicy Bypass -File desktop/scripts/build-windows-exe.ps1 -OutDir .\desktop\release
```

</details>

<details>
<summary><strong>Linux（Ubuntu / Debian 原生 Chrome X11 + systemd）</strong></summary>

```bash
# 安装 Node.js 22 LTS、Chrome 与 X11 工具
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git xvfb xdotool xclip fonts-noto-cjk
wget -qO /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt-get install -y /tmp/chrome.deb && rm -f /tmp/chrome.deb

# 编译并启动
git clone https://github.com/mumuhaha487/gemini-to-gemini.git && cd gemini-to-gemini
npm --prefix web install && npm --prefix web run build
npm --prefix server install && npx --prefix server playwright install chromium

Xvfb :77 -screen 0 1280x900x24 -ac +extension RANDR >/tmp/xvfb-77.log 2>&1 &
DISPLAY=:77 CHROME_NATIVE_X11=1 ADMIN_INIT_USER=your_admin ADMIN_INIT_PASSWORD=your_strong_password npm run start:server
```

生产环境 `systemd` 托管示例见 [`deploy/gemini-platform.service`](./deploy/gemini-platform.service)。

</details>

---

## 6. 常用环境变量与反向代理

全部环境变量均可选，完整说明见 [`.env.example`](./.env.example)：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` / `HOST` | `18848` / `::` | HTTP 监听端口与绑定地址。 |
| `DATA_DIR` | `./data`（Docker `/app/data`） | SQLite 数据库（`control.db`）与槽位浏览器持久化目录。 |
| `NODE_TYPE` | `master` | `master`（完整服务）或 `slave`（仅管理后台的从节点）。 |
| `ADMIN_INIT_USER` / `ADMIN_INIT_PASSWORD` | `user` / `password` | 首次初始化管理员账密（**请务必立即修改**）。 |
| `DEFAULT_PROXY` | `""`（直连） | 初始默认代理（如 `http://127.0.0.1:7890`、`socks5h://...`）。 |
| `CHROME_NATIVE_X11` | `0`（Docker `1`） | Linux 下启用原生桌面 Chrome + X11 真实输入与剪贴板上传。 |
| `SHARED_BROWSER` | `0` | 2 GB 低内存机器设为 `1` 让多槽位共享浏览器进程。 |
| `LOCAL_TEXT_CACHE` | `0`（Docker `1`） | 可选纯文本对话缓存（绝不落盘二进制媒体）。 |

<details>
<summary><strong>Nginx 反向代理参考配置（关闭缓冲以支持 SSE 流式输出）</strong></summary>

```nginx
server {
    listen 443 ssl http2;
    server_name gemini.example.com;
    client_max_body_size 200m;

    location / {
        proxy_pass http://127.0.0.1:18848;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}
```

</details>

---

## 7. 本地开发与常见问题

```bash
npm run test:web                                        # 前端测试
DATA_DIR=$(mktemp -d) npm run test:server               # 后端测试（Linux/macOS）
cargo test --manifest-path desktop/src-tauri/Cargo.toml # Windows 桌面端 Rust 测试
```

- **启动报错 `Cannot find package 'node:sqlite'`**：升级至 **Node.js >= 22.12.0**。
- **页面空白或提示缺少 `web/dist`**：执行 `npm --prefix web install && npm --prefix web run build` 后重启。
- **Google 登录提示浏览器不安全**：推荐使用 Docker 或 Linux 原生 Chrome X11 模式（`CHROME_NATIVE_X11=1`）并确认出口 IP 干净。
- **忘记管理员密码**：停止服务后删除 `data/control.db` 重启，即可恢复为 `user` / `password`（登录后请立即修改）。

---

## 8. 安全声明与友情链接

- 切勿将 `data/` 或 `.env` 提交至公开仓库；公网部署请务必启用 HTTPS 并修改默认账密。
- **[LINUX DO](https://linux.do/)** — 真诚、友善、团结、专业的开发者与技术交流社区。
