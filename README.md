# Gemini-to-Gemini — Deployment & Operations

Technical deployment and operations guide for this fork. It covers running,
configuring, upgrading, and troubleshooting the server. Product/feature
documentation is intentionally out of scope.

> [!WARNING]
> **Disclaimer**: This project is provided strictly for personal learning,
> technical research, and self-hosted experimentation. There is no guarantee
> that the software will operate without issues, nor that any signed-in Google
> account will be free from AI feature restrictions or suspension under
> Google's Terms of Service. Any risk or consequence from using this project
> is solely the user's responsibility.

> [!CAUTION]
> **Default admin credentials are `user` / `password`.** On first launch
> without environment overrides, the administrator account is initialized as
> `user` / `password`. Set `ADMIN_INIT_USER` / `ADMIN_INIT_PASSWORD` to strong
> values before first start, or sign in and immediately change both under
> **Admin Console → Users**. Never expose default credentials on a public
> network.

## Contents

1. [Requirements](#1-requirements)
2. [Docker deployment (recommended)](#2-docker-deployment-recommended)
3. [First-time setup](#3-first-time-setup)
4. [Configuration](#4-configuration)
5. [Reverse proxy](#5-reverse-proxy)
6. [Multi-node master/slave cluster](#6-multi-node-masterslave-cluster)
7. [Source deployment](#7-source-deployment)
8. [Data, backup, upgrade, rollback](#8-data-backup-upgrade-rollback)
9. [CI and image publishing](#9-ci-and-image-publishing)
10. [Development and tests](#10-development-and-tests)
11. [Troubleshooting](#11-troubleshooting)
12. [Security checklist](#12-security-checklist)

---

## 1. Requirements

- **Docker deployment**: Docker Engine with Compose v2 (recommended path).
  The published image for this fork is `linux/amd64` only.
- **Host sizing**: 2+ vCPU / 2+ GB RAM minimum. On 2 GB hosts set
  `SHARED_BROWSER=1` so all slots share one browser process. More concurrent
  slots/users need proportionally more RAM; each slot runs a real Chrome
  profile.
- **Source deployment**: Node.js **>= 22.12.0** (uses the built-in
  `node:sqlite`), Git, and — for the recommended native-Chrome mode on
  Linux — Google Chrome, Xvfb, `xdotool`, and `xclip`.
- **Network**: outbound access to Google services from the host (directly or
  via `DEFAULT_PROXY`). Serve the UI behind HTTPS on any public network.

The Docker image bundles everything else: Node 22, official
`google-chrome-stable` (amd64), Playwright Chromium, Xvfb/X11 tooling
(`xdotool`, `xclip`), and CJK fonts. No desktop environment or VNC is
needed; Google sign-in happens through the web Admin Console's remote-login
view.

## 2. Docker deployment (recommended)

Image: `ghcr.io/yuan0-o/gemini-to-gemini` (private package — `docker login
ghcr.io` with a token that has `read:packages` before pulling). Tags:
`latest`, `main`, and immutable per-commit `sha-<short-sha>` (see
[CI and image publishing](#9-ci-and-image-publishing)). Pin a `sha-` tag in
production so upgrades and rollbacks are exact.

### Docker Compose

The repo's `docker-compose.yml` is the reference single-node setup. Before
first start, edit it to set strong admin credentials (the checked-in values
are the insecure defaults) and pin the image tag:

```yaml
services:
  gemini-to-gemini:
    image: ghcr.io/yuan0-o/gemini-to-gemini:sha-<short-sha>
    stop_grace_period: 30s
    container_name: gemini-to-gemini
    restart: unless-stopped
    shm_size: "1gb"
    ports:
      - "18848:18848"
    volumes:
      - ./data:/app/data
    environment:
      NODE_TYPE: "master"
      PORT: "18848"
      DEFAULT_PROXY: ""
      ADMIN_INIT_USER: "your_admin"
      ADMIN_INIT_PASSWORD: "your_strong_password"
      CHROME_NATIVE_X11: "1"
      LOCAL_TEXT_CACHE: "1"
      SLOT_MAX_CONCURRENT_TABS: "6"
```

```bash
docker compose up -d
docker compose ps          # wait for (healthy)
curl -fsS http://127.0.0.1:18848/api/ready
```

### Plain `docker run`

```bash
docker run -d \
  --name gemini-to-gemini \
  --restart unless-stopped \
  --shm-size=1g \
  -p 18848:18848 \
  -v "$(pwd)/gemini-data:/app/data" \
  -e NODE_TYPE=master \
  -e ADMIN_INIT_USER=your_admin \
  -e ADMIN_INIT_PASSWORD=your_strong_password \
  ghcr.io/yuan0-o/gemini-to-gemini:sha-<short-sha>
```

Notes:

- `--shm-size=1g` prevents Chrome tab crashes under load; do not omit it.
- The container listens on `18848` (`PORT`) and stores all persistent state
  in `/app/data` (`DATA_DIR`). Always mount a volume there — without it,
  accounts, history, and Google slot sessions are lost on container removal.
- `stop_grace_period: 30s` (Compose) / `docker stop -t 30` gives in-flight
  streams and Chrome profiles time to shut down cleanly.
- Host proxy (e.g. on port `7890`): add
  `--add-host=host.docker.internal:host-gateway -e DEFAULT_PROXY=http://host.docker.internal:7890`,
  or configure the proxy later in **Admin Console → Proxy & Relay** (hot
  reload, no restart).
- Health: the image defines a Docker `HEALTHCHECK` against
  `GET /api/ready` (30s interval). `GET /api/health` is the liveness
  counterpart. Both return JSON; use them for orchestrator probes and
  post-deploy verification.

## 3. First-time setup

1. Open `http://<SERVER_IP>:18848` and sign in with the admin credentials.
   If you kept the defaults (`user` / `password`), change username and
   password immediately under **Admin Console → Users**.
   `ADMIN_INIT_*` only seeds the admin on first startup (empty database);
   changing them later has no effect on an existing `data/` volume.
2. *(Optional)* Configure and test an egress proxy under
   **Admin Console → Proxy & Relay**.
3. Open **Admin Console → Slots → Remote Login** and sign into the Google
   account for the slot (including 2FA) in the embedded remote browser.
   Repeat per slot. Slot browser profiles persist under
   `data/slots/<slotId>/profile/` — treat them as live Google sessions.
4. Create platform users under **Admin Console → Users** and assign each
   user their allowed slot(s). Users only ever see their own conversations;
   they cannot reach the underlying Google account.

## 4. Configuration

All variables are optional; see [`.env.example`](./.env.example) for the
annotated reference. The most relevant ones:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` / `HOST` | `18848` / `::` | HTTP listening port and bind address (`::` = IPv4 + IPv6). |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | Persistent state: SQLite `control.db`, Chrome slot profiles, caches. |
| `NODE_TYPE` | `master` | `master` (full UI + admin) or `slave` (admin-only worker node). |
| `ADMIN_INIT_USER` / `ADMIN_INIT_PASSWORD` | `user` / `password` | Initial admin, first startup only — **change immediately**. |
| `DEFAULT_PROXY` | `""` (direct) | Initial egress proxy: `http://…`, `http://user:pass@…`, or `socks5h://…`. Also hot-configurable in the Admin Console. |
| `CHROME_NATIVE_X11` | `0` (`1` in Docker) | Real desktop Chrome + X11 native input/clipboard on Linux (recommended in production). Requires Xvfb on `DISPLAY`. |
| `DISPLAY` | `:77` | X11 display for native-Chrome mode. Docker starts Xvfb automatically. |
| `CHROME_EXECUTABLE_PATH` | auto-detected | Override Chrome/Chromium binary path. |
| `SHARED_BROWSER` | `0` | `1` shares one browser process across slots (2 GB hosts). |
| `SLOT_MAX_CONCURRENT_TABS` | `6` | Max concurrent tabs per Google slot. Lower it (e.g. `2`) on small hosts. |
| `SLOT_IDLE_HIBERNATE_MS` | `0` (off) | Idle-slot browser hibernation delay in low-memory mode. |
| `LOCAL_TEXT_CACHE` | `0` (`1` in Docker) | Server-side plain-text conversation cache + background sync for fast history loads. |
| `LOCAL_TEXT_SYNC_INTERVAL_MS` | `90000` | Background cache sync interval. |
| `USER_ASSET_TTL_MS` | `2592000000` (30d) | Disk retention TTL for per-user cached uploads and Gemini-returned media. Expired/LRU-evicted `.bin` payloads are deleted from disk while keeping byte-less metadata stubs for transparent upstream re-fetch on access (Gemini media and uploaded images re-cache for another 30d; non-image uploaded docs return `410 ATTACHMENT_EXPIRED` after 30d while preserving timeline chips). |
| `USER_UPLOAD_FILE_TTL_MS` | `USER_ASSET_TTL_MS` (30d) | Optional TTL override for non-image uploaded documents (`source=upload, kind=file`). Defaults to `USER_ASSET_TTL_MS` (30 days). |
| `USER_ASSET_MAX_FILE_BYTES` / `USER_ASSET_MAX_BYTES_PER_USER` | `52428800` / `2147483648` | Per-file (50 MiB) and per-user LRU quota (2 GiB) caps for `UserAssetStore`. |
| `GENERATED_FILE_CACHE_TTL_MS` | `2592000000` (30d) | Disk retention TTL for generated/Canvas files (`GeneratedFileCache`). Expired files are deleted from disk and transparently re-fetched upstream for another 30 days on next access. |
| `SKIP_SLOT_WARMUP` | `0` | `1` skips pre-warming slot browsers at startup. |
| `PROXY_WAIT_MAX_MS` | `90000` | Max startup wait for network/proxy readiness. |
| `SLAVE_INIT_KEY` | unset | Slave nodes only: pre-seed a cluster connection key (>= 8 chars) on first init. |
| `SITE_DOMAIN` | unset | Display-only public domain label in the console. |
| `UPDATE_CHECK_DISABLED` | `1` in Docker | Disables the upstream version check against GitHub. |

Keep real passwords, proxy credentials, and cluster keys out of Git: pass
them via the deployment environment or a secrets store, never in committed
Compose files.

## 5. Reverse proxy

Terminate TLS at your reverse proxy and forward to `127.0.0.1:18848`.
Streaming responses (SSE) and large uploads need buffering off and long
timeouts. Minimal Nginx example:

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

Equivalent settings on other proxies/CDNs: disable response buffering and
caching for API/streaming paths, allow request bodies up to at least
200 MB, and set read/send timeouts to 600s or more so long generations and
Task runs are not cut off. Static assets under `/assets/` are
content-hashed and safe to edge-cache aggressively.

## 6. Multi-node master/slave cluster

Optional scale-out: one `master` serves the UI and schedules work; `slave`
nodes run Chrome slots on other hosts. `docker-compose.cluster.yml` shows
both roles on one host for evaluation; in production, run only the relevant
service per machine and adapt the image reference to this fork's GHCR image.

1. **Start a slave on Host B** (admin-only worker):
   ```bash
   docker run -d --name gemini-slave --restart unless-stopped --shm-size=1g \
     -p 18849:18848 -v "$(pwd)/data-slave:/app/data" \
     -e NODE_TYPE=slave -e ADMIN_INIT_USER=your_admin \
     -e ADMIN_INIT_PASSWORD=your_strong_password \
     ghcr.io/yuan0-o/gemini-to-gemini:sha-<short-sha>
   ```
2. Open `http://<SLAVE_IP>:18849` → **Cluster Keys → Generate New Key** and
   copy the `g2g_sk_...` key (or pre-seed it with `-e SLAVE_INIT_KEY=...`).
   Sign into Google slots on the slave via its Admin Console as usual.
3. On the **master**, go to **Admin Console → Cluster → + Add Slave Node**,
   enter the slave host/port/key, test, and save. Then assign users to the
   remote slave slots under **Users**.
4. For cross-Internet clusters, put slaves behind WireGuard/Tailscale or an
   IP-allowlisted HTTPS reverse proxy — never expose a slave's admin port to
   the open Internet. Each node keeps its own `data/` volume; back them up
   independently.

## 7. Source deployment

Use this only when you cannot run Docker. Prerequisites: Node.js
>= 22.12.0, Git, 2+ vCPU / 2+ GB RAM (`SHARED_BROWSER=1` on 2 GB hosts).

### Linux (Ubuntu / Debian, native Chrome + X11, recommended)

```bash
# Node.js 22 LTS + Chrome + Xvfb/X11 tools
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git xvfb xdotool xclip fonts-noto-cjk
wget -qO /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt-get install -y /tmp/chrome.deb && rm -f /tmp/chrome.deb

# Build & start
git clone <this-repo-url> && cd gemini-to-gemini
npm --prefix web install && npm --prefix web run build
npm --prefix server install && npx --prefix server playwright install chromium

Xvfb :77 -screen 0 1280x800x24 -ac +extension RANDR >/tmp/xvfb-77.log 2>&1 &
DISPLAY=:77 CHROME_NATIVE_X11=1 \
  ADMIN_INIT_USER=your_admin ADMIN_INIT_PASSWORD=your_strong_password \
  npm run start:server
```

For production, run under systemd using the examples in
[`deploy/systemd/`](./deploy/systemd/): `gemini-xvfb.service.example`
(Xvfb on `:77`) and `gemini-platform.service.example` (the server, as a
non-root user, `Restart=always`). Adjust `User`, `WorkingDirectory`, and
paths, copy both to `/etc/systemd/system/`, then
`systemctl enable --now gemini-xvfb gemini-platform`.

### Windows (PowerShell)

```powershell
git clone <this-repo-url>
cd gemini-to-gemini
npm --prefix web install; npm --prefix web run build
npm --prefix server install; npx --prefix server playwright install chromium

$env:ADMIN_INIT_USER = "your_admin"
$env:ADMIN_INIT_PASSWORD = "your_strong_password"
npm run start:server
```

Windows runs the Playwright Chromium path (`CHROME_NATIVE_X11=0`); Linux
with native Chrome + X11 is the better-supported production setup.

## 8. Data, backup, upgrade, rollback

**Data layout** (everything under `DATA_DIR` / the `/app/data` volume):

- `control.db` — SQLite database: platform users, slot assignments,
  conversation ownership/isolation, settings.
- `slots/<slotId>/profile/` — per-slot Chrome profile. **This is a live
  Google login session**; protect and back it up like a credential.
- Caches and generated/user asset stores — regenerable or time-limited,
  but include them in backups if you want byte-identical restores.

**Backup**: stop the container (or use a filesystem snapshot), then copy
the whole data directory:

```bash
docker compose stop
cp -a ./data "./data-backup-$(date +%Y%m%d-%H%M%S)"
docker compose start
```

Never commit `data/` or `.env` to Git, and never copy slot profiles to
untrusted storage.

**Upgrade**: pull the new pinned tag, recreate the container with the same
volume and environment, verify health:

```bash
docker pull ghcr.io/yuan0-o/gemini-to-gemini:sha-<new-sha>
# update the image tag in docker-compose.yml, then:
docker compose up -d
curl -fsS http://127.0.0.1:18848/api/ready
```

Existing data (users, slots, Google sessions) carries over; no re-login is
needed. Keep the previous container/image available until the new version
is verified.

**Rollback**: point the image tag back to the previous `sha-` tag and
`docker compose up -d` again. If a release migrated the database
incompatibly, restore the pre-upgrade `data/` backup as well. Never roll
back by deleting `data/` — that destroys accounts and slot sessions.

## 9. CI and image publishing

GitHub Actions workflow `.github/workflows/docker-publish.yml` runs on pushes
to `main`, `v*` tags, and manual dispatch:

1. **Test job** (matrix: three web shards + server): installs server and web
   dependencies, installs Playwright Chromium, runs the test suites, and
   builds the web frontend.
2. **Build-push job** (only if tests pass): builds `linux/amd64` and pushes
   to `ghcr.io/<owner>/<repo>` with tags `latest` (default branch), `main`,
   `sha-<short-sha>`, and semver for `v*` tags.

Operational consequences:

- A `sha-<short-sha>` image exists **only if CI passed for that commit**.
  If a pull returns "not found", check the Actions run for the commit
  before retrying — a failed test job means no image was published.
- Deploy by immutable `sha-` tag, not `latest`, so the running version is
  always identifiable and rollback is a tag change.
- The repository and GHCR package are private; build machines and
  deployment hosts need authenticated pulls (`read:packages`).

## 10. Development and tests

```bash
npm run test:web      # frontend tests
npm run test:server   # backend tests
npm test              # both
npm run build         # build the web frontend into web/dist
npm run start         # start the server (needs web/dist built)
```

- Server tests need Playwright Chromium installed
  (`npx --prefix server playwright install chromium`) and a writable
  `DATA_DIR`; use a throwaway directory, never production data.
- The frontend is vanilla JS + Vite (`web/`); the backend is Node 22 /
  Express (`server/`). The Docker image builds the frontend from `web/src`
  at image-build time, so source changes ship by rebuilding the image.
- Verify changes in CI before deploying; a green local run is not a
  substitute when browser versions differ between hosts.

## 11. Troubleshooting

- **`Cannot find package 'node:sqlite'`** — upgrade to Node.js >= 22.12.0.
- **Blank page / missing `web/dist`** (source deployment) — run
  `npm --prefix web install && npm --prefix web run build`, then restart.
- **Google login says the browser is not secure** — use Docker or Linux
  native Chrome + X11 (`CHROME_NATIVE_X11=1`, `DISPLAY=:77`) with a clean
  egress IP; avoid datacenter IPs Google distrusts, or route via
  `DEFAULT_PROXY`.
- **Image pull "not found"** — confirm the commit's CI run succeeded and
  the exact `sha-` tag was published (see section 9); also confirm
  `docker login ghcr.io` on the host, since the package is private.
- **Chrome tabs crashing / slots timing out** — check `--shm-size=1g` is
  set, host RAM headroom, and lower `SLOT_MAX_CONCURRENT_TABS` or enable
  `SHARED_BROWSER=1` on small hosts.
- **Streams cut off behind a proxy** — disable proxy buffering/caching for
  the app and raise read/send timeouts to 600s+ (see section 5).
- **Forgot admin password** — there is no password-reset flow. With shell
  access you can reset the admin credential in `data/control.db` while the
  server is stopped; deleting `control.db` also works but destroys all
  platform users, assignments, and isolation records (slot Google sessions
  survive, platform data does not) — back up first and prefer a targeted
  reset.
- **Slot shows signed-out** — re-run **Admin Console → Slots → Remote
  Login** for that slot; check egress proxy/IP reputation if Google keeps
  challenging the session.

## 12. Security checklist

- Change the default admin credentials before exposing the service; use a
  strong, unique password.
- Serve only over HTTPS on public networks; keep the origin port
  firewalled or reachable only through your reverse proxy/CDN.
- Treat `data/` — especially slot Chrome profiles — as credential
  material: restricted permissions, encrypted backups, never in Git.
- Keep the repository and container image private; deployment hosts pull
  with a least-privilege `read:packages` token.
- Do not expose slave-node admin ports to the Internet; use a private
  network or IP-allowlisted HTTPS.
- Rotate any credential that has appeared in chat, logs, or screenshots
  (admin password, GHCR token, cluster keys, proxy passwords).
- Pin image tags (`sha-…`), verify `/api/ready` after every deploy, and
  keep the previous version available for rollback until verified.

## License

MIT — see [`LICENSE`](./LICENSE). Based on the upstream
[mumuhaha487/gemini-to-gemini](https://github.com/mumuhaha487/gemini-to-gemini)
project.
