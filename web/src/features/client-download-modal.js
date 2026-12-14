import { Icons } from "../icons.js";
import { overlayManager as defaultOverlayManager, OVERLAY_TYPES } from "../core/overlay-manager.js";

export const CLIENT_DOWNLOAD_MODAL_ID = "gem-client-download-modal";
export const DEFAULT_CLIENT_REPO = "mumuhaha487/gemini-to-gemini";
export const DEFAULT_CLIENT_VERSION =
  typeof __GTG_APP_VERSION__ === "string" && __GTG_APP_VERSION__ ? __GTG_APP_VERSION__ : "1.5.5";

/**
 * Returns true when running inside either the GTG Windows Desktop client
 * or the GTG Android mobile client (where "Get app" should stay hidden).
 */
export function isRunningInsideNativeClient(win = globalThis.window) {
  if (!win || typeof win !== "object") return false;
  if (win.__GEMINI_DESKTOP_BRIDGE__ && typeof win.__GEMINI_DESKTOP_BRIDGE__ === "object") {
    return true;
  }
  if (win.GeminiAndroidBridge && typeof win.GeminiAndroidBridge === "object") {
    return true;
  }
  return false;
}

/**
 * Builds direct GitHub Release download URLs for GTG client binaries (Windows + Android).
 * Server packages are intentionally excluded because server deployment uses Docker / source.
 */
export function buildClientReleaseLinks({
  repo = DEFAULT_CLIENT_REPO,
  version = DEFAULT_CLIENT_VERSION,
} = {}) {
  const cleanRepo = String(repo || DEFAULT_CLIENT_REPO).trim() || DEFAULT_CLIENT_REPO;
  const cleanVer = String(version || DEFAULT_CLIENT_VERSION)
    .trim()
    .replace(/^v/i, "") || DEFAULT_CLIENT_VERSION;
  const base = `https://github.com/${cleanRepo}/releases`;
  const dl = `${base}/download/v${cleanVer}`;
  return {
    version: cleanVer,
    releasesPage: `${base}/latest`,
    windowsStandalone: `${dl}/GTG-${cleanVer}-win-x64-client.exe`,
    windowsSetup: `${dl}/GTG-${cleanVer}-win-x64-setup-client.exe`,
    windowsPortable: `${dl}/GTG-${cleanVer}-win-x64-portable-client.zip`,
    androidApk: `${dl}/GTG-${cleanVer}-android-client.apk`,
  };
}

let activeModalRefs = null;

export function closeClientDownloadModal(overlays = defaultOverlayManager) {
  if (activeModalRefs) {
    activeModalRefs.backdrop?.remove?.();
    activeModalRefs.modal?.remove?.();
    activeModalRefs = null;
  }
  overlays?.unregister?.(CLIENT_DOWNLOAD_MODAL_ID);
}

/**
 * Opens a clean Gemini Luminous download dialog for GTG Windows & Android clients.
 */
export function openClientDownloadModal({
  overlays = defaultOverlayManager,
  doc = globalThis.document,
  version = DEFAULT_CLIENT_VERSION,
  repo = DEFAULT_CLIENT_REPO,
} = {}) {
  if (!doc || typeof doc.createElement !== "function") return false;
  closeClientDownloadModal(overlays);

  const links = buildClientReleaseLinks({ repo, version });

  const backdrop = doc.createElement("div");
  backdrop.className = "gem-client-dl-backdrop";
  backdrop.setAttribute("data-overlay-backdrop", CLIENT_DOWNLOAD_MODAL_ID);
  backdrop.addEventListener("click", () => closeClientDownloadModal(overlays));

  const modal = doc.createElement("div");
  modal.className = "gem-client-dl-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", "下载 GTG 客户端");
  modal.setAttribute("data-client-download-modal", "true");

  const hdr = doc.createElement("div");
  hdr.className = "gem-client-dl-hdr";
  const titleWrap = doc.createElement("div");
  const title = doc.createElement("h2");
  title.className = "gem-client-dl-title";
  title.textContent = `下载 GTG 客户端 (v${links.version})`;
  const sub = doc.createElement("p");
  sub.className = "gem-client-dl-sub";
  sub.textContent = "连接你自己的自托管服务地址 · 仅打包客户端程序（服务端请使用 Docker 或源码部署）";
  titleWrap.appendChild(title);
  titleWrap.appendChild(sub);

  const closeBtn = doc.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "gem-client-dl-close";
  closeBtn.setAttribute("aria-label", "关闭");
  closeBtn.innerHTML = Icons.close || "×";
  closeBtn.addEventListener("click", () => closeClientDownloadModal(overlays));

  hdr.appendChild(titleWrap);
  hdr.appendChild(closeBtn);
  modal.appendChild(hdr);

  const grid = doc.createElement("div");
  grid.className = "gem-client-dl-grid";

  const makeLinkBtn = (label, href, primary = false) => {
    const a = doc.createElement("a");
    a.className = primary ? "gem-client-dl-btn gem-client-dl-btn--primary" : "gem-client-dl-btn";
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    const ico = doc.createElement("span");
    ico.className = "gem-inline-ico";
    ico.innerHTML = Icons.download || "";
    const txt = doc.createElement("span");
    txt.textContent = label;
    a.appendChild(ico);
    a.appendChild(txt);
    return a;
  };

  // Windows Client Card
  const winCard = doc.createElement("section");
  winCard.className = "gem-client-dl-card";
  const winTitle = doc.createElement("h3");
  winTitle.className = "gem-client-dl-card-title";
  winTitle.textContent = "Windows 客户端（x64）";
  const winDesc = doc.createElement("p");
  winDesc.className = "gem-client-dl-card-desc";
  winDesc.textContent = "原生桌面端，支持 DPAPI 加密本机桥接、授权工作目录安全读写与系统托盘常驻守护。";
  const winActions = doc.createElement("div");
  winActions.className = "gem-client-dl-actions";
  winActions.appendChild(makeLinkBtn("单文件版 (GTG-client.exe)", links.windowsStandalone, true));
  winActions.appendChild(makeLinkBtn("安装包版 (setup-client.exe)", links.windowsSetup, false));
  winActions.appendChild(makeLinkBtn("免安装压缩包 (portable-client.zip)", links.windowsPortable, false));
  winCard.appendChild(winTitle);
  winCard.appendChild(winDesc);
  winCard.appendChild(winActions);

  // Android Client Card
  const andCard = doc.createElement("section");
  andCard.className = "gem-client-dl-card";
  const andTitle = doc.createElement("h3");
  andTitle.className = "gem-client-dl-card-title";
  andTitle.textContent = "Android 手机客户端（APK）";
  const andDesc = doc.createElement("p");
  andDesc.className = "gem-client-dl-card-desc";
  andDesc.textContent = "纯净套壳网页端（受限于移动系统无 root 权限，不含本机工作目录），支持自定义服务器地址与微信/相册直接分享。";
  const andActions = doc.createElement("div");
  andActions.className = "gem-client-dl-actions";
  andActions.appendChild(makeLinkBtn("下载 Android 客户端 (.apk)", links.androidApk, true));
  andCard.appendChild(andTitle);
  andCard.appendChild(andDesc);
  andCard.appendChild(andActions);

  grid.appendChild(winCard);
  grid.appendChild(andCard);
  modal.appendChild(grid);

  const footer = doc.createElement("div");
  footer.className = "gem-client-dl-footer";
  const allLink = doc.createElement("a");
  allLink.className = "gem-client-dl-all-link";
  allLink.href = links.releasesPage;
  allLink.target = "_blank";
  allLink.rel = "noopener noreferrer";
  allLink.textContent = "前往 GitHub Releases 查看全部版本与 SHA-256 校验和 →";
  footer.appendChild(allLink);
  modal.appendChild(footer);

  (doc.body || doc.documentElement)?.appendChild?.(backdrop);
  (doc.body || doc.documentElement)?.appendChild?.(modal);

  activeModalRefs = { backdrop, modal };
  overlays?.register?.({
    id: CLIENT_DOWNLOAD_MODAL_ID,
    type: OVERLAY_TYPES.MODAL,
    closeOnEsc: true,
    closeOnBackdrop: true,
    backdropEl: backdrop,
    onClose: () => closeClientDownloadModal(overlays),
  });
  return true;
}
