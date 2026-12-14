# Gemini-to-Gemini

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

> [!WARNING]
> **Disclaimer**: This project is provided strictly for personal learning, technical research, and self-hosted experimentation. **There is no guarantee that the software will operate without issues, nor that any signed-in Google account will be free from AI feature restrictions or suspension under Google's Terms of Service.** Any risk or consequence from using this project is solely the user's responsibility.

> [!CAUTION]
> $$\color{#d93025}\LARGE\text{CRITICAL SECURITY WARNING: Default admin is user / password!}$$
>
> On first launch without custom environment overrides, the platform initializes the administrator account as **`user` / `password`**. **Sign in and immediately change both username and password under Admin Console → Users** (or override via `-e ADMIN_INIT_USER=... -e ADMIN_INIT_PASSWORD=...`). Never expose default credentials on a public network!

> **Self-hosted 1:1 Google Gemini Web platform with multi-slot account pooling, strict user isolation, distributed Master/Slave clustering, native Windows Desktop Local Bridge (`.exe`), and Android client.**

<p align="center">
  <img src="./docs/assets/preview-home.jpg" alt="Gemini-to-Gemini Interface Preview" width="100%" />
</p>

## Table of Contents

1. [Key Features](#1-key-features)
2. [Quick Start (Docker — Recommended)](#2-quick-start-docker--recommended)
3. [GTG Windows Desktop Client & Quick Tutorial (⚠️ Remote/Local Bridge currently has many bugs — under repair, may be trimmed or removed)](#3-gtg-windows-desktop-client--quick-tutorial)
4. [GTG Android Mobile Client](#4-gtg-android-mobile-client)
5. [Source Deployment (Windows / Linux)](#5-source-deployment-windows--linux)
6. [Configuration & Reverse Proxy](#6-configuration--reverse-proxy)
7. [Development & FAQ](#7-development--faq)
8. [Security & Community Links](#8-security--community-links)

---

## 1. Key Features

- **1:1 Gemini Web UI**: Real-time SSE streaming, Markdown / code highlighting / KaTeX, Thinking toggle, Image Creation (Nano Banana), Canvas split-screen, Library, Scheduled Tasks, Gems, and Notebooks — responsive on desktop and mobile.
- **Multi-Slot Pooling & Strict User Isolation**: Manage multiple Google accounts in isolated browser profiles (`data/slots/<slotId>/profile/`). Assign shared or dedicated slots to platform users with database-enforced conversation ownership (`403` cross-user guard).
- **Visual Remote Google Sign-In**: Complete Google login and 2FA directly inside the Web Admin Console without manual cookie scraping.
- **Seamless Multi-Slot Lazy Migration**: Reassign a user from Slot A to Slot B anytime; existing conversations continue transparently with automatic `<=20KB` context packing and a top-bar route badge.
- **Direct Cloud Browser Takeover (Task / Computer Use)**: Streams Gemini's sandboxed cloud Chrome per conversation with independent tabs.
- **Windows Desktop EXE & Local Bridge (`desktop/`)**: Native Tauri 2 Windows x64 client with Windows DPAPI-encrypted `HOST_SECRET`, CDN-safe HTTP long-polling (`POST /api/bridge/poll`), workspace sandbox, and temporary/permanent access tokens.
- **Docker Multi-Arch & Master/Slave Clustering**: Pre-built `linux/amd64` and `linux/arm64` images (with native Chrome + X11 readiness probe) plus optional Master/Slave multi-node scaling.
- **Zero-Disk Media Relay & Direct Network**: Images, audio, video, and files stream through short-lived server tokens without hitting disk; direct networking by default with hot-swappable HTTP/HTTPS/SOCKS5h proxy in the Admin Console.

---

## 2. Quick Start (Docker — Recommended)

| Architecture | Docker Hub Image | Bundled Browser |
| :--- | :--- | :--- |
| **x86_64 / amd64** | `mumuemhaha/gemini-to-gemini:latest` | Official `google-chrome-stable` + Playwright |
| **ARM64 / aarch64** | `mumuemhaha/gemini-to-gemini:latest-arm64` | Debian `chromium` + Playwright (64KB-page safe) |

### Run a Single Node

Replace `mumuemhaha/gemini-to-gemini:latest` with `:latest-arm64` on ARM64 hosts, and **set strong `ADMIN_INIT_USER` / `ADMIN_INIT_PASSWORD`**:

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

Or with Docker Compose (`git clone https://github.com/mumuhaha487/gemini-to-gemini.git && cd gemini-to-gemini && docker compose up -d`).

> **Tips**: `--shm-size=1g` prevents Chrome tab crashes. Need a host proxy (e.g. port `7890`)? Add `--add-host=host.docker.internal:host-gateway -e DEFAULT_PROXY=http://host.docker.internal:7890` or configure it later in the Admin Console.

### First-Time Setup (3 Steps)

1. Open `http://<SERVER_IP>:18848` and sign in (if you kept defaults `user` / `password`, change them immediately under **Admin Console → Users**).
2. *(Optional)* Configure and test an egress proxy under **Admin Console → Proxy & Relay** (hot-reloads without restart).
3. Open **Admin Console → Slots → Remote Login** to sign into your Google account, then create platform users and bind slots under **Users**.

<details>
<summary><strong>Optional: Multi-Node Master / Slave Cluster Deployment</strong></summary>

1. **Start a Slave node on Host B** (admin-only worker running Chrome slots):
   ```bash
   docker run -d --name gemini-slave --restart unless-stopped --shm-size=1g \
     -p 18849:18848 -v $(pwd)/data-slave:/app/data \
     -e NODE_TYPE=slave -e ADMIN_INIT_USER=admin -e ADMIN_INIT_PASSWORD=strong_pass \
     mumuemhaha/gemini-to-gemini:latest
   ```
2. Open `http://<SLAVE_IP>:18849` → **Cluster Keys → Generate New Key** and copy `g2g_sk_...` (or pre-seed via `-e SLAVE_INIT_KEY=...`).
3. On your **Master** node (`NODE_TYPE=master`), go to **Admin Console → Cluster → + Add Slave Node**, enter the Slave host/port/key, test & save, then assign users to remote Slave slots under **Users**.
4. For a quick single-host cluster demo, run `docker compose -f docker-compose.cluster.yml up -d`. For cross-Internet clusters, put Slaves behind WireGuard/Tailscale or an IP-allowlisted HTTPS reverse proxy.

</details>

---

## 3. GTG Windows Desktop Client & Quick Tutorial

> [!WARNING]
> **Experimental Feature Notice**: The Windows client's **Remote Connection / Local Bridge** feature currently has numerous known bugs and is still under active repair (**it may be heavily trimmed or removed in future releases**). Regular web-wrapper usage is unaffected.

Download the **GTG** Windows x64 client from [**GitHub Releases**](https://github.com/mumuhaha487/gemini-to-gemini/releases) (automatically built & tested on GitHub Actions `windows-latest`; server is **not** packaged separately—use Docker or source):

| Format | File | Notes |
| :--- | :--- | :--- |
| **Standalone EXE** | `GTG-1.5.6-win-x64-client.exe` | Single file (static WebView2 Loader) — double-click and run, no install or extra DLLs. |
| **Installer** | `GTG-1.5.6-win-x64-setup-client.exe` | Per-user NSIS wizard (`%LOCALAPPDATA%\GTG`), zero UAC, shortcuts & uninstaller. |
| **Portable ZIP** | `GTG-1.5.6-win-x64-portable-client.zip` | Extract anywhere and run `GTG-client.exe`. |

### Basic Usage Walkthrough (5 Steps)

> All screenshots use placeholder address `https://gemini.example.com` — replace it with your own server URL or LAN IP.

**Step 1 — Enter your server URL & sign in**: Launch the app, type your server address, click **Save (`保存并加密应用`)**, then click **Enter Workspace (`进入工作台`)** and log in.

<p align="center">
  <img src="./docs/assets/desktop-tutorial-en-1-first-launch.png" alt="Step 1: Enter server URL and save" width="88%" />
</p>

**Step 2 — Open Token Manager**: Click **Token Manager (`令牌管理`)** on the top bar (or bottom-left **Settings → Local Bridge & Tokens**; shown exclusively in the Desktop App).

<p align="center">
  <img src="./docs/assets/desktop-tutorial-en-2-open-bridge.png" alt="Step 2: Open Token Manager in Desktop App" width="88%" />
</p>

**Step 3 — Bind your PC in one click**: Click **+ Bind Local PC (`+ 绑定本机`)**, enter a PC name and allowed workspace folder (e.g. `D:\workspace`), and click **Create (`创建主机并生成根密钥`)**. Credentials sync automatically over `127.0.0.1` and encrypt via Windows DPAPI — no manual copy-paste.

<p align="center">
  <img src="./docs/assets/desktop-tutorial-en-3-bind-modal.png" alt="Step 3: Auto-bind your Windows PC" width="88%" />
</p>

**Step 4 — Confirm green online badge & copy prompt**: Once the top bar turns green, choose a token duration (e.g. `24h` or `Permanent`) and click **Generate & Copy Prompt (`生成密钥并复制提示词`)**.

<p align="center">
  <img src="./docs/assets/desktop-tutorial-en-4-host-online-token.png" alt="Step 4: Verify online status and copy connection prompt" width="88%" />
</p>

**Step 5 — Paste in chat & run tasks**: Return to Chat, paste (`Ctrl+V`) the `[LOCAL_BRIDGE_INIT]` prompt plus your request, and click **Send (`↑`)** (pick **Task Mode** for multi-step coding/building).

<p align="center">
  <img src="./docs/assets/desktop-tutorial-en-5-send-prompt.png" alt="Step 5: Paste prompt with your task and send" width="88%" />
</p>

> **Daily Controls**: Closing the window minimizes Gemini Desktop to the **Windows system tray** so Local Bridge stays online. Click top-bar **Pause (`暂停接入`)** or right-click the tray icon to pause/resume anytime; click **Bridge Settings (`本机桥接设置`)** to switch servers (credentials stay isolated per server origin), adjust permissions (`read_only` / `workspace_standard` / `full_unrestricted`), or manually import binding JSON.

---

## 4. GTG Android Mobile Client

[`android/`](./android) provides **GTG** (`GTG-1.5.6-android-client.apk`), a lightweight native Android WebView shell (Android 7.0 – 15) wrapping your self-hosted Gemini UI with direct system sharing (`ACTION_SEND` / `ACTION_VIEW` from WeChat, Gallery, or File Managers) and custom server URL switching (long-press the **GTG** icon). Due to non-root mobile OS sandboxing, Android intentionally omits local workspace/shell execution.

- **Direct Download**: Grab `GTG-1.5.6-android-client.apk` from [**GitHub Releases**](https://github.com/mumuhaha487/gemini-to-gemini/releases) (or click **Get app** at the top-right of the Web UI).
- **Build locally**:
  ```bash
  cd android && gradle assembleRelease
  # Output: android/app/build/outputs/apk/release/app-release.apk
  ```

See [`android/README.md`](./android/README.md) for signing instructions.

---

## 5. Source Deployment (Windows / Linux)

**Prerequisites**: **Node.js >= 22.12.0** (uses built-in `node:sqlite`), Git, 2+ vCPU / 2+ GB RAM (`SHARED_BROWSER=1` recommended on 2 GB hosts).

<details>
<summary><strong>Windows (PowerShell)</strong></summary>

```powershell
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini
npm --prefix web install; npm --prefix web run build
npm --prefix server install; npx --prefix server playwright install chromium

$env:ADMIN_INIT_USER = "your_admin"
$env:ADMIN_INIT_PASSWORD = "your_strong_password"
npm run start:server
```

Build Windows Desktop EXE locally (requires Rust + NSIS):
```powershell
powershell -ExecutionPolicy Bypass -File desktop/scripts/build-windows-exe.ps1 -OutDir .\desktop\release
```

</details>

<details>
<summary><strong>Linux (Ubuntu / Debian + Native Chrome X11 + systemd)</strong></summary>

```bash
# Install Node.js 22 LTS + Chrome + Xvfb/X11 tools
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git xvfb xdotool xclip fonts-noto-cjk
wget -qO /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt-get install -y /tmp/chrome.deb && rm -f /tmp/chrome.deb

# Build & start
git clone https://github.com/mumuhaha487/gemini-to-gemini.git && cd gemini-to-gemini
npm --prefix web install && npm --prefix web run build
npm --prefix server install && npx --prefix server playwright install chromium

Xvfb :77 -screen 0 1280x900x24 -ac +extension RANDR >/tmp/xvfb-77.log 2>&1 &
DISPLAY=:77 CHROME_NATIVE_X11=1 ADMIN_INIT_USER=your_admin ADMIN_INIT_PASSWORD=your_strong_password npm run start:server
```

For production `systemd`, see [`deploy/gemini-platform.service`](./deploy/gemini-platform.service).

</details>

---

## 6. Configuration & Reverse Proxy

All environment variables are optional (see [`.env.example`](./.env.example) for the complete list):

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` / `HOST` | `18848` / `::` | HTTP listening port and bind address. |
| `DATA_DIR` | `./data` (`/app/data`) | Persistent SQLite DB (`control.db`) & Chrome slot profiles. |
| `NODE_TYPE` | `master` | `master` (full UI + admin) or `slave` (admin-only worker). |
| `ADMIN_INIT_USER` / `ADMIN_INIT_PASSWORD` | `user` / `password` | Initial admin credentials (first startup only — **change immediately**). |
| `DEFAULT_PROXY` | `""` (direct) | Initial proxy URL (`http://...`, `socks5h://...`). |
| `CHROME_NATIVE_X11` | `0` (`1` in Docker) | Use real desktop Chrome + X11 native input/clipboard on Linux. |
| `SHARED_BROWSER` | `0` | Set `1` to share one browser across slots on 2 GB RAM servers. |
| `LOCAL_TEXT_CACHE` | `0` (`1` in Docker) | Optional plain-text conversation cache (zero media on disk). |

<details>
<summary><strong>Minimal Nginx Reverse Proxy Config (SSE + Uploads)</strong></summary>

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

## 7. Development & FAQ

```bash
npm run test:web                                        # Frontend tests
DATA_DIR=$(mktemp -d) npm run test:server               # Backend tests (Linux/macOS)
cargo test --manifest-path desktop/src-tauri/Cargo.toml # Windows Desktop Rust tests
```

- **`Cannot find package 'node:sqlite'`**: Upgrade to **Node.js >= 22.12.0**.
- **Blank page / missing `web/dist`**: Run `npm --prefix web install && npm --prefix web run build` and restart.
- **Google login says browser not secure**: Use Docker or Linux Native Chrome X11 (`CHROME_NATIVE_X11=1`, `DISPLAY=:77`) with a clean egress IP.
- **Forgot admin password**: Stop the server, delete `data/control.db`, restart to reset to `user` / `password`, and change immediately.

---

## 8. Security & Community Links

- Never commit `data/` or `.env` to public repositories, and always serve behind HTTPS on public networks.
- **[LINUX DO](https://linux.do/)** — A sincere, friendly, and professional developer & tech community.
