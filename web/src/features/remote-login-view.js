/**
 * Standalone remote-login interactive browser view (M13 Frontend-Admin).
 * - Hosts the #remote-login/<slotId> view and strictly requires role === "admin".
 * - Connects to read-only GET /api/admin/slots/:id/login/stream to render the live CDP view with a subtle auto-reconnect notice on brief drops.
 * - Forwards clicks, double-clicks, drags (mousedown/mousemove/mouseup), wheel, keyboard, and clipboard paste at true viewport scale to POST /api/admin/slots/:id/login/input.
 * - After successful sign-in verification, broadcasts a sync refresh of slot status.
 * - Registers pagehide to call POST /api/admin/slots/:id/login/stop via navigator.sendBeacon, reclaiming Xvfb/Chromium/Profile locks.
 * - Never blocks page close with a dialog, never uses native dialogs, and never registers global keyboard listeners.
 */

import { UI_COPY } from "../core/ui-copy.js";
import { appStore } from "../core/app-store.js";
import { overlayManager } from "../core/overlay-manager.js";
import { apiClient, translateError } from "../core/api-client.js";
import { Icons } from "../icons.js";

export const REMOTE_LOGIN_VIEWPORT = Object.freeze({ width: 1024, height: 680 });
export const REMOTE_LOGIN_HASH_PREFIX = "#remote-login/";
export const REMOTE_LOGIN_BROADCAST_CHANNEL = "gemini_slot_login";
export const LOGIN_DRAG_THRESHOLD_PX = 6;
export const LOGIN_DOUBLE_CLICK_MS = 350;
export const LOGIN_MOUSEMOVE_THROTTLE_MS = 45;
export const LOGIN_WHEEL_THROTTLE_MS = 50;
export const LOGIN_INPUT_MAX_QUEUE = 64;

export const LOGIN_MODIFIER_ONLY_KEYS = Object.freeze([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Dead",
]);

export const REMOTE_LOGIN_COPY = Object.freeze({
  inProgress: "Remote login in progress; please complete account verification in the new window",
  verifiedSynced: "Sign-in verified; slot status synced",
  forbiddenDesc: "You need to sign in as an admin to use the remote login browser.",
  connecting: "Starting the isolated login browser through the local 10808 channel...",
  saving: "Google sign-in detected; saving the session and restoring the slot...",
  navBack: "Back",
  navReload: "Reload",
  navHome: "Sign-in page",
  quickPlaceholder: "Click the view to type, or securely paste your account/password here (masking supported)...",
  sendAndEnter: "Fill and press Enter",
  sendOnly: "Fill only",
  backspace: "Backspace",
  checkStatus: "Verify sign-in",
  closeWindow: "Close window",
  stillOnGoogleAuthHint: "The page is still on Google sign-in; please finish choosing an account and reach the Gemini home page",
});

const VALID_SLOT_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const HASH_ROUTE_RE = /^#\/?remote-login\/([^/?#]+)(?:\?(.*))?$/;
const MODIFIER_ONLY_SET = new Set(LOGIN_MODIFIER_ONLY_KEYS);

function isStrictAdmin(user) {
  return Boolean(user && typeof user === "object" && user.role === "admin");
}

function clampCoord(val, maxExclusive) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(Math.max(0, maxExclusive - 1), Math.round(n)));
}

function resolveMouseButton(buttonNum) {
  if (buttonNum === 2) return "right";
  if (buttonNum === 1) return "middle";
  return "left";
}

const GOOGLE_AUTH_PATH_RE = /\b(?:ServiceLogin|accountchooser|signin\/v[23]|Logout|challenge)\b/i;
const GEMINI_NON_APP_PATH_RE = /^\/(?:about|faq|privacy|terms)(?:\/|$)/i;

export function isGoogleAuthUrl(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  if (!s) return false;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === "accounts.google.com" ||
      host === "accounts.youtube.com" ||
      host === "myaccount.google.com" ||
      host === "consent.google.com"
    ) {
      return true;
    }
    return GOOGLE_AUTH_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

function isPlausibleGeminiDestination(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  if (!s) return true;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== "gemini.google.com") {
      return false;
    }
    if (GEMINI_NON_APP_PATH_RE.test(parsed.pathname || "/")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isPlausibleSignedInPayload(data) {
  if (!data || typeof data !== "object") return false;
  if (data?.health?.googleSignedIn === false) return false;
  if (data?.googleSignedIn === false || data?.signedIn === false) return false;
  const payloadUrl = String(data?.url || data?.pageUrl || "").trim();
  if (!payloadUrl) return true;
  if (isGoogleAuthUrl(payloadUrl)) {
    return false;
  }
  return isPlausibleGeminiDestination(payloadUrl);
}

export function parseRemoteLoginHash(hash = "") {
  const raw = String(hash ?? "").trim();
  const match = HASH_ROUTE_RE.exec(raw);
  if (!match) return null;
  let slotId = "";
  try {
    slotId = decodeURIComponent(match[1]).trim();
  } catch {
    return null;
  }
  if (!VALID_SLOT_ID_RE.test(slotId)) return null;

  let slotName = "";
  let nodeId = "";
  if (match[2]) {
    try {
      const params = new URLSearchParams(match[2]);
      slotName = String(params.get("name") || "").trim();
      nodeId = String(params.get("nodeId") || "").trim();
    } catch {
      slotName = "";
      nodeId = "";
    }
  }
  return nodeId ? { slotId, slotName, nodeId } : { slotId, slotName };
}

export function buildRemoteLoginHash(slotId, slotName = "", nodeId = "") {
  const id = String(slotId ?? "").trim();
  if (!VALID_SLOT_ID_RE.test(id)) {
    throw new RangeError("Invalid slot ID");
  }
  const base = `${REMOTE_LOGIN_HASH_PREFIX}${encodeURIComponent(id)}`;
  const cleanName = String(slotName ?? "").trim();
  const cleanNode = String(nodeId ?? "").trim();
  const parts = [];
  if (cleanName) parts.push(`name=${encodeURIComponent(cleanName)}`);
  if (cleanNode) parts.push(`nodeId=${encodeURIComponent(cleanNode)}`);
  return parts.length > 0 ? `${base}?${parts.join("&")}` : base;
}

export function computeLoginContainedRect(rect, viewport = REMOTE_LOGIN_VIEWPORT) {
  const boxLeft = Number(rect?.left) || 0;
  const boxTop = Number(rect?.top) || 0;
  const boxW = Math.max(0, Number(rect?.width) || 0);
  const boxH = Math.max(0, Number(rect?.height) || 0);
  const vpW = Math.max(1, Number(viewport?.width) || REMOTE_LOGIN_VIEWPORT.width);
  const vpH = Math.max(1, Number(viewport?.height) || REMOTE_LOGIN_VIEWPORT.height);

  if (boxW <= 0 || boxH <= 0) {
    return { left: boxLeft, top: boxTop, width: 0, height: 0 };
  }

  const boxAspect = boxW / boxH;
  const vpAspect = vpW / vpH;
  let drawW = boxW;
  let drawH = boxH;
  let offsetX = 0;
  let offsetY = 0;

  if (boxAspect > vpAspect) {
    drawH = boxH;
    drawW = boxH * vpAspect;
    offsetX = (boxW - drawW) / 2;
  } else {
    drawW = boxW;
    drawH = boxW / vpAspect;
    offsetY = (boxH - drawH) / 2;
  }

  return {
    left: boxLeft + offsetX,
    top: boxTop + offsetY,
    width: drawW,
    height: drawH,
  };
}

export function mapLoginClientPoint(
  clientX,
  clientY,
  rect,
  viewport = REMOTE_LOGIN_VIEWPORT,
) {
  const vpW = Math.max(1, Number(viewport?.width) || REMOTE_LOGIN_VIEWPORT.width);
  const vpH = Math.max(1, Number(viewport?.height) || REMOTE_LOGIN_VIEWPORT.height);
  const contained = computeLoginContainedRect(rect, { width: vpW, height: vpH });

  const cx = Number(clientX);
  const cy = Number(clientY);
  if (contained.width <= 0 || contained.height <= 0 || !Number.isFinite(cx) || !Number.isFinite(cy)) {
    return { x: 0, y: 0, localX: 0, localY: 0, inside: false };
  }

  const relX = cx - contained.left;
  const relY = cy - contained.top;
  const inside =
    relX >= 0 && relX <= contained.width && relY >= 0 && relY <= contained.height;

  const normX = Math.max(0, Math.min(1, relX / contained.width));
  const normY = Math.max(0, Math.min(1, relY / contained.height));

  return {
    x: clampCoord(normX * (vpW - 1), vpW),
    y: clampCoord(normY * (vpH - 1), vpH),
    localX: cx - (Number(rect?.left) || 0),
    localY: cy - (Number(rect?.top) || 0),
    inside,
  };
}

export function buildLoginKeyInputPayload(keyEvent) {
  if (!keyEvent || typeof keyEvent !== "object") return null;
  if (keyEvent.isComposing || Number(keyEvent.keyCode) === 229) return null;

  const key = String(keyEvent.key ?? "");
  if (!key) return null;
  if (key === "Escape") return null;
  if (MODIFIER_ONLY_SET.has(key)) return null;

  const ctrlKey = Boolean(keyEvent.ctrlKey);
  const metaKey = Boolean(keyEvent.metaKey);
  const altKey = Boolean(keyEvent.altKey);
  const shiftKey = Boolean(keyEvent.shiftKey);

  // Ctrl/Cmd+V is forwarded uniformly by the paste event, avoiding duplicate input or empty keystrokes
  if ((ctrlKey || metaKey) && key.toLowerCase() === "v") {
    return null;
  }

  if (key.length === 1 && !ctrlKey && !metaKey && !altKey) {
    return { type: "type", text: key };
  }

  return {
    type: "key",
    key,
    ctrlKey,
    metaKey,
    shiftKey,
    altKey,
  };
}

export function parseLoginFramePayload(frameData = {}) {
  if (!frameData || typeof frameData !== "object") return null;
  const rawImage = String(
    frameData.data ?? frameData.imageUrl ?? frameData.frame ?? frameData.screenshot ?? "",
  ).trim();
  if (!rawImage) return null;

  const imageUrl = /^data:image\//i.test(rawImage)
    ? rawImage
    : `data:image/jpeg;base64,${rawImage}`;

  const rawW = Number(frameData.width ?? frameData.viewport?.width);
  const rawH = Number(frameData.height ?? frameData.viewport?.height);
  const width = Number.isFinite(rawW) && rawW > 0 ? Math.round(rawW) : REMOTE_LOGIN_VIEWPORT.width;
  const height = Number.isFinite(rawH) && rawH > 0 ? Math.round(rawH) : REMOTE_LOGIN_VIEWPORT.height;

  return {
    imageUrl,
    viewport: { width, height },
    url: String(frameData.url ?? ""),
  };
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function createRemoteLoginView({
  container = null,
  slotId = "",
  slotName = "",
  nodeId = "",
  baseUrl = "",
  store = appStore,
  overlays = overlayManager,
  api = apiClient,
  doc = globalThis.document ?? null,
  win = globalThis.window ?? null,
  sendBeaconImpl = null,
  broadcastChannelFactory = null,
  autoStart = true,
  autoCloseOnSuccessMs = 0,
  maxReconnectAttempts = 8,
  reconnectBaseDelayMs = 1000,
  reconnectMaxDelayMs = 15000,
  idleTimeoutMs = 120000,
  onLoginSuccess = null,
  onStop = null,
  onUnauthorized = null,
  onStateChange = null,
} = {}) {
  let mountContainer = container;
  let activeSlotId = String(slotId ?? "").trim();
  let activeSlotName = String(slotName ?? "").trim();
  let activeNodeId = String(nodeId ?? "").trim();
  let mounted = false;
  let destroyed = false;
  let authorized = false;

  let loginState = "idle"; // idle | starting | remote_browser | saving | signed_in | closed | error
  let connectionState = "idle"; // idle | connecting | connected | reconnecting | closed | error
  let sessionId = null;
  let engine = "";
  let viewport = { ...REMOTE_LOGIN_VIEWPORT };
  let frameUrl = "";
  let pageUrl = "";
  let heading = REMOTE_LOGIN_COPY.inProgress;
  let hint = REMOTE_LOGIN_COPY.connecting;
  let reconnectNotice = "";
  let warningNotice = "";
  let errorMessage = "";
  let signedIn = false;
  let stopDispatched = false;
  let sessionEverStarted = false;
  let startInFlight = false;
  let reconnectNotifiedThisDrop = false;
  let maskQuickInput = true;

  let streamHandle = null;
  let streamGeneration = 0;
  let pageHideBound = false;
  let unsubscribeStore = null;
  let autoCloseTimer = null;

  const inputQueue = [];
  let drainingInputs = false;

  let pointerState = {
    active: false,
    button: "left",
    startClientX: 0,
    startClientY: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    lastSentMoveX: -1,
    lastSentMoveY: -1,
    dragging: false,
    lastMoveSentAt: 0,
  };
  let moveThrottleTimer = null;
  let pendingMovePoint = null;
  let lastClickAt = 0;
  let lastClickX = -1;
  let lastClickY = -1;

  let wheelThrottleTimer = null;
  let pendingWheel = null;

  let viewportEl = null;
  let frameImgEl = null;
  let rippleEl = null;
  let quickInputEl = null;
  let renderedMode = null; // null | "forbidden" | "shell"
  let shellRefs = null;
  let lastBannerSig = "";

  function notifyStateChange() {
    if (typeof onStateChange !== "function") return;
    try {
      onStateChange(getState());
    } catch {
      // Status-callback errors must not interrupt the remote login view
    }
  }

  function clearTimers() {
    if (moveThrottleTimer) {
      clearTimeout(moveThrottleTimer);
      moveThrottleTimer = null;
    }
    pendingMovePoint = null;
    if (wheelThrottleTimer) {
      clearTimeout(wheelThrottleTimer);
      wheelThrottleTimer = null;
    }
    pendingWheel = null;
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
  }

  function clearInputQueue(reason = "cleared") {
    clearTimers();
    pointerState.active = false;
    pointerState.dragging = false;
    while (inputQueue.length > 0) {
      const item = inputQueue.shift();
      item.resolve({ sent: false, reason });
    }
  }

  function abortStream() {
    streamGeneration += 1;
    if (streamHandle && typeof streamHandle.abort === "function") {
      try {
        streamHandle.abort();
      } catch {
        // Ignore abort errors
      }
    }
    streamHandle = null;
  }

  function resolveStopUrl() {
    const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
    if (activeNodeId) {
      return `${cleanBase}/api/admin/cluster/nodes/${encodeURIComponent(activeNodeId)}/slots/${encodeURIComponent(activeSlotId)}/login/stop`;
    }
    return `${cleanBase}/api/admin/slots/${encodeURIComponent(activeSlotId)}/login/stop`;
  }

  function resolveSendBeaconFn() {
    if (typeof sendBeaconImpl === "function") return sendBeaconImpl;
    if (win?.navigator && typeof win.navigator.sendBeacon === "function") {
      return win.navigator.sendBeacon.bind(win.navigator);
    }
    if (globalThis.navigator && typeof globalThis.navigator.sendBeacon === "function") {
      return globalThis.navigator.sendBeacon.bind(globalThis.navigator);
    }
    return null;
  }

  function sendStopBeacon(reason = "pagehide") {
    if (!activeSlotId) return false;
    const beaconFn = resolveSendBeaconFn();
    const stopUrl = resolveStopUrl();
    const jsonText = JSON.stringify({
      cancel: true,
      reason: String(reason || "pagehide"),
      sessionId: sessionId || null,
    });
    if (beaconFn) {
      const payload =
        typeof Blob === "function"
          ? new Blob([jsonText], { type: "application/json" })
          : jsonText;
      try {
        return Boolean(beaconFn(stopUrl, payload));
      } catch {
        return false;
      }
    }
    if (typeof api?.stopSlotLogin === "function") {
      void Promise.resolve(
        api.stopSlotLogin(activeSlotId, {
          useBeacon: true,
          ...(activeNodeId ? { nodeId: activeNodeId } : {}),
        }),
      ).catch(() => {});
      return true;
    }
    return false;
  }

  function broadcastLoginSuccess(payload = {}) {
    const health =
      payload?.health && typeof payload.health === "object"
        ? { ...payload.health }
        : {
            googleSignedIn: true,
            ...(payload?.googleAccount ? { googleAccount: String(payload.googleAccount) } : {}),
            ...(payload?.online !== undefined ? { online: Boolean(payload.online) } : {}),
          };
    const googleAccount = String(payload?.googleAccount ?? health?.googleAccount ?? "").trim();
    if (googleAccount && !health.googleAccount) {
      health.googleAccount = googleAccount;
    }
    if (health.googleSignedIn === undefined) {
      health.googleSignedIn = true;
    }

    const message = {
      type: "slot_login_complete",
      slotId: activeSlotId,
      slotName: activeSlotName,
      ...(activeNodeId ? { nodeId: activeNodeId } : {}),
      state: "signed_in",
      googleAccount,
      sessionId: payload?.sessionId ?? sessionId,
      health,
    };

    const ChannelCtor =
      typeof broadcastChannelFactory === "function"
        ? broadcastChannelFactory
        : win?.BroadcastChannel ?? globalThis.BroadcastChannel ?? null;

    if (ChannelCtor) {
      try {
        const ch =
          typeof broadcastChannelFactory === "function"
            ? broadcastChannelFactory(REMOTE_LOGIN_BROADCAST_CHANNEL)
            : new ChannelCtor(REMOTE_LOGIN_BROADCAST_CHANNEL);
        ch?.postMessage?.(message);
        ch?.close?.();
      } catch {
        // Ignore broadcast errors
      }
    }

    try {
      const origin = win?.location?.origin;
      if (win?.opener && typeof win.opener.postMessage === "function" && origin && origin !== "null") {
        win.opener.postMessage(message, origin);
      }
    } catch {
      // Ignore cross-window notification errors
    }
  }

  function handleSignedIn(payload = {}) {
    if (signedIn) return;
    const data = payload && typeof payload === "object" ? payload : {};
    if (!isPlausibleSignedInPayload(data)) {
      if (data.url || data.pageUrl) {
        pageUrl = String(data.url || data.pageUrl);
      }
      signedIn = false;
      loginState = "waiting";
      heading = REMOTE_LOGIN_COPY.stillOnGoogleAuthHint;
      hint = REMOTE_LOGIN_COPY.stillOnGoogleAuthHint;
      warningNotice = REMOTE_LOGIN_COPY.stillOnGoogleAuthHint;
      overlays?.toast?.(REMOTE_LOGIN_COPY.stillOnGoogleAuthHint, {
        type: "warning",
        durationMs: 4000,
      });
      render();
      notifyStateChange();
      return;
    }

    if (data.url || data.pageUrl) {
      pageUrl = String(data.url || data.pageUrl);
    }

    const resolvedHealth =
      data?.health && typeof data.health === "object"
        ? { ...data.health }
        : {
            googleSignedIn: true,
            ...(data?.googleAccount ? { googleAccount: String(data.googleAccount) } : {}),
            ...(data?.online !== undefined ? { online: Boolean(data.online) } : {}),
          };
    const resolvedGoogleAccount = String(
      data?.googleAccount ?? resolvedHealth?.googleAccount ?? "",
    ).trim();
    if (resolvedGoogleAccount && !resolvedHealth.googleAccount) {
      resolvedHealth.googleAccount = resolvedGoogleAccount;
    }
    if (resolvedHealth.googleSignedIn === undefined) {
      resolvedHealth.googleSignedIn = true;
    }

    signedIn = true;
    stopDispatched = true;
    loginState = "signed_in";
    connectionState = "closed";
    reconnectNotice = "";
    warningNotice = "";
    errorMessage = "";
    heading = String(data?.heading || REMOTE_LOGIN_COPY.verifiedSynced);
    hint = String(data?.hint || REMOTE_LOGIN_COPY.verifiedSynced);

    abortStream();
    clearInputQueue("signed_in");
    broadcastLoginSuccess({
      ...data,
      googleAccount: resolvedGoogleAccount,
      health: resolvedHealth,
    });

    overlays?.toast?.(REMOTE_LOGIN_COPY.verifiedSynced, {
      type: "info",
      durationMs: 4000,
    });

    if (typeof onLoginSuccess === "function") {
      try {
        onLoginSuccess({
          slotId: activeSlotId,
          slotName: activeSlotName,
          ...(activeNodeId ? { nodeId: activeNodeId } : {}),
          state: "signed_in",
          googleAccount: resolvedGoogleAccount,
          health: resolvedHealth,
          payload: data,
        });
      } catch {
        // Callback errors are not rethrown
      }
    }

    render();
    notifyStateChange();

    const delayMs = Number(autoCloseOnSuccessMs);
    if (Number.isFinite(delayMs) && delayMs > 0 && typeof win?.close === "function") {
      autoCloseTimer = setTimeout(() => {
        autoCloseTimer = null;
        if (!destroyed) {
          win.close();
        }
      }, delayMs);
      autoCloseTimer.unref?.();
    }
  }

  function handleStreamEvent(frame, gen) {
    if (destroyed || gen !== streamGeneration || signedIn) return;
    const data = frame?.data && typeof frame.data === "object" ? frame.data : {};
    const eventName = String(frame?.event || data.type || "message").trim().toLowerCase();

    if (eventName === "meta") {
      if (data.sessionId) sessionId = String(data.sessionId);
      if (data.engine) engine = String(data.engine);
      if (data.url) pageUrl = String(data.url);
      if (data.heading) heading = String(data.heading);
      if (data.hint) hint = String(data.hint);
      if (data.viewport && Number(data.viewport.width) > 0 && Number(data.viewport.height) > 0) {
        viewport = {
          width: Math.round(Number(data.viewport.width)),
          height: Math.round(Number(data.viewport.height)),
        };
      }
      if (data.state === "signed_in") {
        handleSignedIn(data);
        return;
      }
      if (data.state) {
        warningNotice = "";
        loginState = String(data.state);
      }
      render();
      notifyStateChange();
      return;
    }

    if (eventName === "frame") {
      const parsed = parseLoginFramePayload(data);
      if (parsed) {
        frameUrl = parsed.imageUrl;
        viewport = { ...parsed.viewport };
        if (parsed.url) pageUrl = parsed.url;
        loginState = "remote_browser";
        connectionState = "connected";
        reconnectNotice = "";
        errorMessage = "";
        reconnectNotifiedThisDrop = false;
        updateViewportImageFast();
        notifyStateChange();
      }
      return;
    }

    if (eventName === "signed_in_saving") {
      if (!isPlausibleSignedInPayload(data)) {
        handleSignedIn(data);
        return;
      }
      warningNotice = "";
      loginState = "saving";
      heading = String(data.heading || REMOTE_LOGIN_COPY.saving);
      hint = REMOTE_LOGIN_COPY.saving;
      render();
      notifyStateChange();
      return;
    }

    if (eventName === "signed_in") {
      handleSignedIn(data);
      return;
    }

    if (eventName === "closed") {
      if (!signedIn) {
        loginState = "closed";
        connectionState = "closed";
        reconnectNotice = "";
        abortStream();
        clearInputQueue("server_closed");
        render();
        notifyStateChange();
      }
      return;
    }

    if (eventName === "done") {
      if (!signedIn && loginState !== "closed") {
        connectionState = "closed";
        render();
        notifyStateChange();
      }
    }
  }

  function connectStream() {
    if (destroyed || !authorized || !activeSlotId || signedIn) return;
    abortStream();
    const gen = streamGeneration;
    connectionState = "connecting";
    reconnectNotice = "";
    errorMessage = "";
    render();
    notifyStateChange();

    streamHandle = api.openSlotLoginStream(activeSlotId, {
      ...(activeNodeId ? { nodeId: activeNodeId } : {}),
      allowReconnect: true,
      maxReconnectAttempts,
      reconnectBaseDelayMs,
      reconnectMaxDelayMs,
      idleTimeoutMs,
      role: "admin",
      onStatus: (status, meta = {}) => {
        if (destroyed || gen !== streamGeneration || signedIn) return;
        if (status === "connecting") {
          connectionState = meta.reconnectCount > 0 ? "reconnecting" : "connecting";
        } else if (status === "open") {
          connectionState = "connected";
          reconnectNotice = "";
          errorMessage = "";
          reconnectNotifiedThisDrop = false;
        } else if (status === "reconnecting") {
          connectionState = "reconnecting";
          reconnectNotice = UI_COPY.feedback.reconnecting;
        } else if (status === "closed") {
          if (connectionState !== "error") {
            connectionState = "closed";
          }
        }
        render();
        notifyStateChange();
      },
      onReconnectNotice: (_attempt, message) => {
        if (destroyed || gen !== streamGeneration || signedIn) return;
        const noticeText = String(message || UI_COPY.feedback.reconnecting);
        reconnectNotice = noticeText;
        connectionState = "reconnecting";
        if (!reconnectNotifiedThisDrop) {
          reconnectNotifiedThisDrop = true;
          overlays?.toast?.(noticeText, { type: "info", durationMs: 3200 });
        }
        render();
        notifyStateChange();
      },
      onEvent: (frame) => {
        handleStreamEvent(frame, gen);
      },
      onError: (err, translated) => {
        if (destroyed || gen !== streamGeneration || signedIn) return;
        const resolved = translated || translateError(err, { role: "admin" });
        connectionState = "error";
        loginState = "error";
        errorMessage = resolved.detail || resolved.message;
        render();
        notifyStateChange();
      },
      onDone: () => {
        if (destroyed || gen !== streamGeneration) return;
        if (!signedIn) {
          connectionState = "closed";
          render();
          notifyStateChange();
        }
      },
    });
  }

  async function start() {
    if (destroyed || !authorized || !activeSlotId) {
      return { ok: false, error: { code: "FORBIDDEN", message: REMOTE_LOGIN_COPY.forbiddenDesc } };
    }
    if (startInFlight) {
      return { ok: true, sessionId };
    }

    startInFlight = true;
    stopDispatched = false;
    signedIn = false;
    loginState = "starting";
    errorMessage = "";
    reconnectNotice = "";
    warningNotice = "";
    heading = REMOTE_LOGIN_COPY.inProgress;
    hint = REMOTE_LOGIN_COPY.connecting;
    render();
    notifyStateChange();

    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const res = activeNodeId
          ? await api.startSlotLogin(activeSlotId, { openRemoteBrowser: true }, { nodeId: activeNodeId })
          : await api.startSlotLogin(activeSlotId, { openRemoteBrowser: true });
        if (destroyed || !authorized) {
          startInFlight = false;
          return { ok: false };
        }
        sessionEverStarted = true;
        sessionId = res?.sessionId ? String(res.sessionId) : sessionId;
        engine = String(res?.engine ?? engine);
        if (res?.viewport && Number(res.viewport.width) > 0 && Number(res.viewport.height) > 0) {
          viewport = {
            width: Math.round(Number(res.viewport.width)),
            height: Math.round(Number(res.viewport.height)),
          };
        }
        if (res?.url) pageUrl = String(res.url);
        if (res?.heading) heading = String(res.heading);
        if (res?.hint) hint = String(res.hint);

        if (res?.state === "signed_in") {
          startInFlight = false;
          handleSignedIn(res);
          if (!signedIn) {
            connectStream();
          }
          return { ok: true, sessionId };
        }

        loginState = "remote_browser";
        startInFlight = false;
        connectStream();
        return { ok: true, sessionId };
      } catch (err) {
        lastErr = err;
        const is409 = Number(err?.status) === 409;
        if (is409 && attempt < 2 && !destroyed) {
          await sleepMs(450 * (attempt + 1));
          continue;
        }
        break;
      }
    }

    startInFlight = false;
    const translated = translateError(lastErr, { role: "admin" });
    loginState = "error";
    connectionState = "error";
    errorMessage = translated.detail || translated.message;
    render();
    notifyStateChange();
    return { ok: false, error: translated };
  }

  async function stopLogin({ reason = "manual_stop", useBeacon = false } = {}) {
    abortStream();
    clearInputQueue(reason);

    if (!authorized || !activeSlotId || signedIn || stopDispatched) {
      return { ok: true, stopped: false, viaBeacon: false };
    }

    stopDispatched = true;
    loginState = "closed";
    connectionState = "closed";
    reconnectNotice = "";

    if (useBeacon) {
      const ok = sendStopBeacon(reason);
      render();
      notifyStateChange();
      if (typeof onStop === "function") {
        try {
          onStop({ slotId: activeSlotId, reason, viaBeacon: true });
        } catch {
          // Ignore callback errors
        }
      }
      return { ok, stopped: true, viaBeacon: true };
    }

    try {
      const res = activeNodeId
        ? await api.stopSlotLogin(activeSlotId, { useBeacon: false, nodeId: activeNodeId })
        : await api.stopSlotLogin(activeSlotId, { useBeacon: false });
      render();
      notifyStateChange();
      if (typeof onStop === "function") {
        try {
          onStop({ slotId: activeSlotId, reason, viaBeacon: false });
        } catch {
          // Ignore callback errors
        }
      }
      return { ok: Boolean(res?.ok !== false), stopped: true, viaBeacon: false };
    } catch (err) {
      const translated = translateError(err, { role: "admin" });
      errorMessage = translated.detail || translated.message;
      render();
      notifyStateChange();
      return { ok: false, stopped: true, viaBeacon: false, error: translated };
    }
  }

  async function checkLoginStatus() {
    if (destroyed || !authorized || !activeSlotId) {
      return { ok: false };
    }
    try {
      const statusUrl = activeNodeId
        ? `/api/admin/cluster/nodes/${encodeURIComponent(activeNodeId)}/slots/${encodeURIComponent(activeSlotId)}/login/status`
        : `/api/admin/slots/${encodeURIComponent(activeSlotId)}/login/status`;
      const res =
        typeof api.getSlotLoginStatus === "function"
          ? activeNodeId
            ? await api.getSlotLoginStatus(activeSlotId, { nodeId: activeNodeId })
            : await api.getSlotLoginStatus(activeSlotId)
          : await api.requestJson(statusUrl);
      if (destroyed || !authorized) return { ok: false };
      if (res?.url || res?.pageUrl) {
        pageUrl = String(res.url || res.pageUrl);
      }
      if (res?.state === "signed_in") {
        handleSignedIn(res);
        return { ok: true, state: signedIn ? "signed_in" : loginState };
      }
      if (res?.heading || res?.hint) {
        if (res.heading) heading = String(res.heading);
        if (res.hint) hint = String(res.hint);
        render();
        notifyStateChange();
      }
      return { ok: true, state: String(res?.state ?? loginState) };
    } catch (err) {
      const translated = translateError(err, { role: "admin" });
      overlays?.toast?.(translated.message, { type: "error" });
      return { ok: false, error: translated };
    }
  }

  async function drainInputQueue() {
    if (drainingInputs) return;
    drainingInputs = true;
    try {
      while (inputQueue.length > 0) {
        if (destroyed || !authorized || signedIn || stopDispatched || loginState === "closed") {
          clearInputQueue("inactive");
          break;
        }
        const entry = inputQueue.shift();
        try {
          if (activeNodeId) {
            await api.sendSlotLoginInput(activeSlotId, entry.payload, { nodeId: activeNodeId });
          } else {
            await api.sendSlotLoginInput(activeSlotId, entry.payload);
          }
          entry.resolve({ sent: true });
        } catch (err) {
          const isNotFound =
            Number(err?.status) === 404 || String(err?.code || "").toUpperCase() === "NOT_FOUND";
          if (isNotFound) {
            loginState = "closed";
            connectionState = "closed";
            abortStream();
            entry.resolve({ sent: false, reason: "session_ended", error: err });
            clearInputQueue("session_ended");
            render();
            notifyStateChange();
            break;
          }
          entry.resolve({ sent: false, reason: "send_failed", error: err });
        }
      }
    } finally {
      drainingInputs = false;
    }
  }

  function forwardInput(payload) {
    if (
      destroyed ||
      !authorized ||
      !activeSlotId ||
      signedIn ||
      stopDispatched ||
      loginState === "closed"
    ) {
      return Promise.resolve({ sent: false, reason: "inactive" });
    }
    if (!payload || typeof payload !== "object") {
      return Promise.resolve({ sent: false, reason: "invalid_payload" });
    }
    if (inputQueue.length >= LOGIN_INPUT_MAX_QUEUE) {
      // Drop the oldest non-final mousemove to keep the queue bounded
      const dropIdx = inputQueue.findIndex((i) => i.payload?.type === "mousemove");
      if (dropIdx >= 0) {
        const [dropped] = inputQueue.splice(dropIdx, 1);
        dropped.resolve({ sent: false, reason: "queue_coalesced" });
      } else {
        return Promise.resolve({ sent: false, reason: "queue_full" });
      }
    }

    return new Promise((resolve) => {
      inputQueue.push({ payload, resolve });
      void drainInputQueue();
    });
  }

  function sendNavigation(cmd) {
    const normalized = String(cmd ?? "").trim().toLowerCase();
    if (!["back", "reload", "login_home"].includes(normalized)) {
      return Promise.resolve({ sent: false, reason: "invalid_nav" });
    }
    return forwardInput({ type: "nav", cmd: normalized });
  }

  function sendQuickText(text, { pressEnter = false } = {}) {
    const str = String(text ?? "");
    if (!str && !pressEnter) {
      return Promise.resolve({ sent: false, reason: "empty" });
    }
    if (quickInputEl) {
      quickInputEl.value = "";
    }
    if (!str && pressEnter) {
      return forwardInput({ type: "key", key: "Enter" });
    }
    return forwardInput({
      type: "type",
      text: str,
      pressEnter: Boolean(pressEnter),
    });
  }

  function getViewportRect(ev) {
    if (ev?.rect && typeof ev.rect === "object") return ev.rect;
    if (viewportEl && typeof viewportEl.getBoundingClientRect === "function") {
      return viewportEl.getBoundingClientRect();
    }
    return { left: 0, top: 0, width: viewport.width, height: viewport.height };
  }

  function showClickRipple(localX, localY) {
    if (!rippleEl) return;
    rippleEl.style.left = `${Math.round(localX)}px`;
    rippleEl.style.top = `${Math.round(localY)}px`;
    rippleEl.classList?.remove?.("is-active");
    rippleEl.classList?.add?.("is-active");
  }

  function flushPendingMove() {
    if (moveThrottleTimer) {
      clearTimeout(moveThrottleTimer);
      moveThrottleTimer = null;
    }
    if (!pendingMovePoint || !pointerState.dragging) {
      pendingMovePoint = null;
      return;
    }
    const pt = pendingMovePoint;
    pendingMovePoint = null;
    if (pt.x === pointerState.lastSentMoveX && pt.y === pointerState.lastSentMoveY) return;
    pointerState.lastSentMoveX = pt.x;
    pointerState.lastSentMoveY = pt.y;
    pointerState.lastMoveSentAt = Date.now();
    void forwardInput({ type: "mousemove", x: pt.x, y: pt.y });
  }

  function handlePointerDown(ev) {
    if (destroyed || !authorized || signedIn || stopDispatched) return false;
    const rect = getViewportRect(ev);
    const mapped = mapLoginClientPoint(ev?.clientX, ev?.clientY, rect, viewport);
    if (!mapped.inside) return false;

    ev?.preventDefault?.();
    viewportEl?.focus?.();

    pointerState = {
      active: true,
      button: resolveMouseButton(ev?.button ?? 0),
      startClientX: Number(ev?.clientX) || 0,
      startClientY: Number(ev?.clientY) || 0,
      startX: mapped.x,
      startY: mapped.y,
      lastX: mapped.x,
      lastY: mapped.y,
      lastSentMoveX: -1,
      lastSentMoveY: -1,
      dragging: false,
      lastMoveSentAt: 0,
    };
    return true;
  }

  function handlePointerMove(ev) {
    if (!pointerState.active || destroyed || !authorized || signedIn || stopDispatched) {
      return false;
    }
    const rect = getViewportRect(ev);
    const mapped = mapLoginClientPoint(ev?.clientX, ev?.clientY, rect, viewport);
    pointerState.lastX = mapped.x;
    pointerState.lastY = mapped.y;

    const dx = (Number(ev?.clientX) || 0) - pointerState.startClientX;
    const dy = (Number(ev?.clientY) || 0) - pointerState.startClientY;
    const dist = Math.hypot(dx, dy);

    if (!pointerState.dragging) {
      if (dist < LOGIN_DRAG_THRESHOLD_PX) return false;
      pointerState.dragging = true;
      void forwardInput({
        type: "mousedown",
        x: pointerState.startX,
        y: pointerState.startY,
        button: pointerState.button,
      });
      pointerState.lastSentMoveX = mapped.x;
      pointerState.lastSentMoveY = mapped.y;
      pointerState.lastMoveSentAt = Date.now();
      void forwardInput({ type: "mousemove", x: mapped.x, y: mapped.y });
      return true;
    }

    const now = Date.now();
    if (now - pointerState.lastMoveSentAt >= LOGIN_MOUSEMOVE_THROTTLE_MS) {
      pendingMovePoint = null;
      if (moveThrottleTimer) {
        clearTimeout(moveThrottleTimer);
        moveThrottleTimer = null;
      }
      if (mapped.x !== pointerState.lastSentMoveX || mapped.y !== pointerState.lastSentMoveY) {
        pointerState.lastSentMoveX = mapped.x;
        pointerState.lastSentMoveY = mapped.y;
        pointerState.lastMoveSentAt = now;
        void forwardInput({ type: "mousemove", x: mapped.x, y: mapped.y });
      }
    } else {
      pendingMovePoint = { x: mapped.x, y: mapped.y };
      if (!moveThrottleTimer) {
        const wait = Math.max(1, LOGIN_MOUSEMOVE_THROTTLE_MS - (now - pointerState.lastMoveSentAt));
        moveThrottleTimer = setTimeout(() => {
          flushPendingMove();
        }, wait);
        moveThrottleTimer.unref?.();
      }
    }
    return true;
  }

  function handlePointerUp(ev) {
    if (!pointerState.active) return false;
    const rect = getViewportRect(ev);
    const mapped = mapLoginClientPoint(
      ev?.clientX ?? pointerState.startClientX,
      ev?.clientY ?? pointerState.startClientY,
      rect,
      viewport,
    );
    const button = pointerState.button;
    const wasDragging = pointerState.dragging;
    const finalX = mapped.inside ? mapped.x : pointerState.lastX;
    const finalY = mapped.inside ? mapped.y : pointerState.lastY;

    if (wasDragging) {
      pendingMovePoint = { x: finalX, y: finalY };
      flushPendingMove();
      pointerState.active = false;
      pointerState.dragging = false;
      void forwardInput({ type: "mouseup", x: finalX, y: finalY, button });
      return true;
    }

    pointerState.active = false;
    pointerState.dragging = false;

    const now = Date.now();
    const isDouble =
      now - lastClickAt <= LOGIN_DOUBLE_CLICK_MS &&
      Math.hypot(finalX - lastClickX, finalY - lastClickY) <= 10;
    const clickCount = isDouble ? 2 : 1;
    lastClickAt = isDouble ? 0 : now;
    lastClickX = finalX;
    lastClickY = finalY;

    showClickRipple(mapped.localX, mapped.localY);
    void forwardInput({ type: "click", x: finalX, y: finalY, clickCount, button });
    return true;
  }

  function handleWheel(ev) {
    if (destroyed || !authorized || signedIn || stopDispatched) return false;
    ev?.preventDefault?.();
    const rect = getViewportRect(ev);
    const mapped = mapLoginClientPoint(ev?.clientX, ev?.clientY, rect, viewport);
    const x = mapped.inside ? mapped.x : Math.round(viewport.width / 2);
    const y = mapped.inside ? mapped.y : Math.round(viewport.height / 2);
    const deltaX = Number(ev?.deltaX) || 0;
    const deltaY = Number(ev?.deltaY) || 0;

    if (!pendingWheel) {
      pendingWheel = { x, y, deltaX, deltaY };
    } else {
      pendingWheel.x = x;
      pendingWheel.y = y;
      pendingWheel.deltaX += deltaX;
      pendingWheel.deltaY += deltaY;
    }

    if (!wheelThrottleTimer) {
      const flush = () => {
        wheelThrottleTimer = null;
        if (!pendingWheel) return;
        const item = pendingWheel;
        pendingWheel = null;
        void forwardInput({
          type: "wheel",
          x: item.x,
          y: item.y,
          deltaX: Math.round(item.deltaX),
          deltaY: Math.round(item.deltaY),
        });
      };
      wheelThrottleTimer = setTimeout(flush, LOGIN_WHEEL_THROTTLE_MS);
      wheelThrottleTimer.unref?.();
    }
    return true;
  }

  function handleKeyDown(ev) {
    if (destroyed || !authorized || signedIn || stopDispatched) return false;
    const payload = buildLoginKeyInputPayload(ev);
    if (!payload) return false;
    ev?.preventDefault?.();
    void forwardInput(payload);
    return true;
  }

  function handlePaste(ev) {
    if (destroyed || !authorized || signedIn || stopDispatched) return false;
    const text = String(
      ev?.clipboardData?.getData?.("text/plain") ??
        ev?.clipboardData?.getData?.("text") ??
        "",
    );
    if (!text) return false;
    ev?.preventDefault?.();
    void forwardInput({ type: "paste", text });
    return true;
  }

  function handlePageHide() {
    if (destroyed || !authorized || signedIn || stopDispatched) return false;
    if (!sessionEverStarted && loginState === "idle") return false;
    void stopLogin({ reason: "pagehide", useBeacon: true });
    return true;
  }

  function bindPageHide() {
    if (pageHideBound || !win || typeof win.addEventListener !== "function") return;
    win.addEventListener("pagehide", handlePageHide);
    pageHideBound = true;
  }

  function unbindPageHide() {
    if (!pageHideBound || !win || typeof win.removeEventListener !== "function") return;
    win.removeEventListener("pagehide", handlePageHide);
    pageHideBound = false;
  }

  // ==================== DOM rendering ====================

  function clearNode(el) {
    if (!el) return;
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function createEl(tag, { className = "", text = "", attrs = null } = {}) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null && text !== "") {
      el.textContent = String(text);
    }
    if (attrs && typeof attrs === "object") {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    return el;
  }

  function createIconSpan(iconKey) {
    const span = createEl("span", {
      className: "gem-admin-icon",
      attrs: { "aria-hidden": "true" },
    });
    if (Icons[iconKey]) span.innerHTML = Icons[iconKey];
    return span;
  }

  function setElDisabled(el, disabled) {
    if (!el) return;
    if (disabled) {
      el.setAttribute("disabled", "");
      if ("disabled" in el) el.disabled = true;
    } else {
      el.removeAttribute?.("disabled");
      if ("disabled" in el) el.disabled = false;
    }
  }

  function patchBannersInPlace() {
    if (!shellRefs?.bannersEl) return;
    const nextSig = `${reconnectNotice || ""}|${warningNotice || ""}|${signedIn ? 1 : 0}|${errorMessage || ""}`;
    if (nextSig === lastBannerSig) return;
    lastBannerSig = nextSig;
    clearNode(shellRefs.bannersEl);

    if (reconnectNotice) {
      const reconnBar = createEl("div", {
        className: "gem-rlogin-reconnect-bar",
        attrs: { "data-rlogin-reconnect-bar": "true", role: "status" },
      });
      reconnBar.appendChild(createIconSpan("spinnerRing"));
      reconnBar.appendChild(createEl("span", { text: reconnectNotice }));
      shellRefs.bannersEl.appendChild(reconnBar);
    }

    if (warningNotice && !signedIn) {
      const warnStrip = createEl("div", {
        className: "gem-admin-alert-strip",
        attrs: { "data-rlogin-warning": "true", role: "status" },
      });
      warnStrip.appendChild(createEl("span", { text: warningNotice }));
      shellRefs.bannersEl.appendChild(warnStrip);
    }

    if (signedIn) {
      const okBox = createEl("div", {
        className: "gem-rlogin-success-box",
        attrs: { "data-rlogin-success": "true", role: "status" },
      });
      okBox.appendChild(createIconSpan("checkCircleFilled"));
      okBox.appendChild(createEl("strong", { text: REMOTE_LOGIN_COPY.verifiedSynced }));
      shellRefs.bannersEl.appendChild(okBox);
    }

    if (errorMessage) {
      const errStrip = createEl("div", {
        className: "gem-admin-error-strip",
        attrs: { role: "alert", "data-rlogin-error": "true" },
      });
      errStrip.appendChild(createEl("span", { text: errorMessage }));
      const retryBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        text: UI_COPY.feedback.clickToRetry,
        attrs: { type: "button", "data-rlogin-action": "retry" },
      });
      retryBtn.addEventListener("click", () => {
        void start();
      });
      errStrip.appendChild(retryBtn);
      shellRefs.bannersEl.appendChild(errStrip);
    }
  }

  function patchShellInPlace() {
    if (!shellRefs) return;
    const isInactive = signedIn || loginState === "closed";

    const nextTitle = `${activeSlotName || activeSlotId} · Remote login verification`;
    if (shellRefs.titleEl.textContent !== nextTitle) {
      shellRefs.titleEl.textContent = nextTitle;
    }
    if (shellRefs.subtitleEl.textContent !== heading) {
      shellRefs.subtitleEl.textContent = heading;
    }

    const badgeSpec = getStatusBadgeSpec();
    const nextBadgeClass = `gem-admin-badge ${badgeSpec.cls}`;
    if (shellRefs.statusBadgeEl.className !== nextBadgeClass) {
      shellRefs.statusBadgeEl.className = nextBadgeClass;
    }
    if (shellRefs.statusLabelEl.textContent !== badgeSpec.label) {
      shellRefs.statusLabelEl.textContent = badgeSpec.label;
    }

    shellRefs.checkBtnEl.style.display = signedIn ? "none" : "";
    shellRefs.stopBtnEl.style.display = signedIn ? "none" : "";

    patchBannersInPlace();

    for (const btn of shellRefs.navBtns) {
      setElDisabled(btn, isInactive);
    }
    const displayUrl = pageUrl || "https://accounts.google.com/";
    if (shellRefs.urlEl.textContent !== displayUrl) {
      shellRefs.urlEl.textContent = displayUrl;
    }

    if (frameUrl) {
      if (frameImgEl.getAttribute("src") !== frameUrl) {
        frameImgEl.setAttribute("src", frameUrl);
      }
      frameImgEl.style.display = "block";
      shellRefs.placeholderEl.style.display = "none";
    } else {
      frameImgEl.style.display = "none";
      shellRefs.placeholderEl.style.display = "";
      const nextHint = hint || REMOTE_LOGIN_COPY.connecting;
      if (shellRefs.placeholderEl.textContent !== nextHint) {
        shellRefs.placeholderEl.textContent = nextHint;
      }
    }

    // Preserve user input and focus: never rebuild or clear quickInputEl; only sync disabled and the mask toggle
    setElDisabled(quickInputEl, isInactive);
    setElDisabled(shellRefs.maskBtnEl, isInactive);
    setElDisabled(shellRefs.sendEnterBtnEl, isInactive);
    setElDisabled(shellRefs.sendOnlyBtnEl, isInactive);
    setElDisabled(shellRefs.bsBtnEl, isInactive);
  }

  function updateViewportImageFast() {
    if (renderedMode === "shell" && shellRefs && frameImgEl && frameUrl) {
      patchShellInPlace();
      return;
    }
    render();
  }

  function getStatusBadgeSpec() {
    if (signedIn || loginState === "signed_in") {
      return { cls: "is-green", label: UI_COPY.admin.loggedIn };
    }
    if (connectionState === "reconnecting") {
      return { cls: "is-amber", label: "Reconnecting" };
    }
    if (connectionState === "connected" || loginState === "remote_browser") {
      return { cls: "is-green", label: "View connected" };
    }
    if (loginState === "error" || connectionState === "error") {
      return { cls: "is-red", label: UI_COPY.admin.statusAbnormal };
    }
    if (loginState === "closed") {
      return { cls: "is-neutral", label: "Stopped" };
    }
    return { cls: "is-amber", label: "Connecting" };
  }

  function render() {
    if (!mountContainer || !doc || typeof doc.createElement !== "function") return;

    if (!authorized) {
      if (renderedMode === "forbidden") return;
      clearNode(mountContainer);
      viewportEl = null;
      frameImgEl = null;
      rippleEl = null;
      quickInputEl = null;
      shellRefs = null;
      lastBannerSig = "";
      renderedMode = "forbidden";

      const wrap = createEl("section", {
        className: "gem-admin-forbidden-wrap",
        attrs: { "data-rlogin-forbidden": "true", role: "alert" },
      });
      const card = createEl("div", { className: "gem-admin-forbidden-card" });
      card.appendChild(createEl("h2", { className: "gem-admin-forbidden-title", text: "No permission to access the remote login browser" }));
      card.appendChild(createEl("p", { className: "gem-admin-forbidden-desc", text: REMOTE_LOGIN_COPY.forbiddenDesc }));
      wrap.appendChild(card);
      mountContainer.appendChild(wrap);
      return;
    }

    // Key performance / anti-scroll-reset fix: an already-mounted interactive shell is only updated in place, never destroying the DOM or interrupting input focus/scroll!
    if (renderedMode === "shell" && shellRefs && mountContainer.firstChild) {
      patchShellInPlace();
      return;
    }

    clearNode(mountContainer);
    viewportEl = null;
    frameImgEl = null;
    rippleEl = null;
    quickInputEl = null;
    shellRefs = null;
    lastBannerSig = "";
    renderedMode = "shell";

    const shell = createEl("div", {
      className: "gem-rlogin-shell",
      attrs: { "data-remote-login-view": activeSlotId },
    });
    const card = createEl("div", { className: "gem-rlogin-card" });

    // Header bar
    const header = createEl("header", { className: "gem-rlogin-header" });
    const titleBox = createEl("div", { className: "gem-rlogin-title-box" });
    titleBox.appendChild(createIconSpan("monitor"));
    const headingWrap = createEl("div");
    const titleEl = createEl("h1", {
      className: "gem-rlogin-title",
      text: `${activeSlotName || activeSlotId} · Remote login verification`,
    });
    const subtitleEl = createEl("p", { className: "gem-rlogin-subtitle", text: heading });
    headingWrap.appendChild(titleEl);
    headingWrap.appendChild(subtitleEl);
    titleBox.appendChild(headingWrap);
    header.appendChild(titleBox);

    const headRight = createEl("div", { className: "gem-rlogin-header-actions" });
    const badgeSpec = getStatusBadgeSpec();
    const statusBadgeEl = createEl("span", {
      className: `gem-admin-badge ${badgeSpec.cls}`,
      attrs: { "data-rlogin-badge": "true" },
    });
    statusBadgeEl.appendChild(createEl("span", { className: "gem-admin-dot" }));
    const statusLabelEl = createEl("span", { text: badgeSpec.label });
    statusBadgeEl.appendChild(statusLabelEl);
    headRight.appendChild(statusBadgeEl);

    const checkBtnEl = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      text: REMOTE_LOGIN_COPY.checkStatus,
      attrs: { type: "button", "data-rlogin-action": "check-status" },
    });
    checkBtnEl.addEventListener("click", () => {
      void checkLoginStatus();
    });
    headRight.appendChild(checkBtnEl);

    const stopBtnEl = createEl("button", {
      className: "gem-admin-btn is-danger is-sm",
      text: UI_COPY.admin.stopRemoteLogin,
      attrs: { type: "button", "data-rlogin-action": "stop-login" },
    });
    stopBtnEl.addEventListener("click", () => {
      void stopLogin({ reason: "manual_stop", useBeacon: false });
    });
    headRight.appendChild(stopBtnEl);

    const closeBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      text: REMOTE_LOGIN_COPY.closeWindow,
      attrs: { type: "button", "data-rlogin-action": "close-window" },
    });
    closeBtn.addEventListener("click", () => {
      void stopLogin({ reason: "close_button", useBeacon: false }).finally(() => {
        if (typeof win?.close === "function") {
          win.close();
        } else if (typeof store?.setView === "function") {
          store.setView("admin");
        }
      });
    });
    headRight.appendChild(closeBtn);
    header.appendChild(headRight);
    card.appendChild(header);

    // Separate banner container (refreshed locally only on reconnect/success/error changes; does not affect canvas or input)
    const bannersEl = createEl("div", {
      className: "gem-rlogin-banners",
      attrs: { "data-rlogin-banners": "true" },
    });
    card.appendChild(bannersEl);

    // Browser navigation bar
    const toolbar = createEl("div", { className: "gem-rlogin-toolbar" });
    const navGroup = createEl("div", { className: "gem-rlogin-nav-group" });
    const navBtns = [];
    for (const [cmd, label] of [
      ["back", REMOTE_LOGIN_COPY.navBack],
      ["reload", REMOTE_LOGIN_COPY.navReload],
      ["login_home", REMOTE_LOGIN_COPY.navHome],
    ]) {
      const btn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        text: label,
        attrs: { type: "button", "data-rlogin-nav": cmd },
      });
      btn.addEventListener("click", () => {
        void sendNavigation(cmd);
      });
      navBtns.push(btn);
      navGroup.appendChild(btn);
    }
    toolbar.appendChild(navGroup);
    const urlEl = createEl("div", {
      className: "gem-rlogin-url",
      text: pageUrl || "https://accounts.google.com/",
      attrs: { "data-rlogin-url": "true" },
    });
    toolbar.appendChild(urlEl);
    card.appendChild(toolbar);

    // Live CDP interactive viewport (keyboard and paste bind only to this local element, never to global window/document)
    const vp = createEl("div", {
      className: "gem-rlogin-viewport",
      attrs: {
        tabindex: "0",
        role: "application",
        "aria-label": `${activeSlotName || activeSlotId} remote browser view`,
        "data-rlogin-viewport": "true",
      },
    });
    viewportEl = vp;

    const img = createEl("img", {
      className: "gem-rlogin-frame",
      attrs: {
        alt: "Remote login live view",
        draggable: "false",
        "data-rlogin-frame": "true",
      },
    });
    frameImgEl = img;
    vp.appendChild(img);

    const placeholderEl = createEl("div", {
      className: "gem-rlogin-placeholder",
      text: hint || REMOTE_LOGIN_COPY.connecting,
      attrs: { "data-rlogin-placeholder": "true" },
    });
    vp.appendChild(placeholderEl);

    const ripple = createEl("span", { className: "gem-rlogin-ripple" });
    rippleEl = ripple;
    vp.appendChild(ripple);

    vp.addEventListener("mousedown", handlePointerDown);
    vp.addEventListener("mousemove", handlePointerMove);
    vp.addEventListener("mouseup", handlePointerUp);
    vp.addEventListener("mouseleave", (ev) => {
      if (pointerState.active && pointerState.dragging) {
        handlePointerUp(ev);
      } else {
        pointerState.active = false;
      }
    });
    vp.addEventListener("wheel", handleWheel);
    vp.addEventListener("keydown", handleKeyDown);
    vp.addEventListener("paste", handlePaste);
    vp.addEventListener("contextmenu", (ev) => ev?.preventDefault?.());

    card.appendChild(vp);

    // Bottom masked quick-input bar (burned after sending, zero retention; Enter fills and submits)
    const quickBar = createEl("div", { className: "gem-rlogin-quick-bar" });
    const qInput = createEl("input", {
      className: "gem-admin-input gem-rlogin-quick-input",
      attrs: {
        type: maskQuickInput ? "password" : "text",
        autocomplete: "off",
        placeholder: REMOTE_LOGIN_COPY.quickPlaceholder,
        "data-rlogin-quick-input": "true",
      },
    });
    qInput.addEventListener("keydown", (ev) => {
      if (ev?.isComposing || Number(ev?.keyCode) === 229) return;
      if (ev?.key === "Enter") {
        ev.preventDefault?.();
        const val = qInput.value;
        qInput.value = "";
        void sendQuickText(val, { pressEnter: !ev.shiftKey });
      }
    });
    quickInputEl = qInput;
    quickBar.appendChild(qInput);

    const maskBtnEl = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      text: maskQuickInput ? "Show characters" : "Mask input",
      attrs: { type: "button" },
    });
    maskBtnEl.addEventListener("click", () => {
      maskQuickInput = !maskQuickInput;
      qInput.setAttribute("type", maskQuickInput ? "password" : "text");
      maskBtnEl.textContent = maskQuickInput ? "Show characters" : "Mask input";
    });
    quickBar.appendChild(maskBtnEl);

    const sendEnterBtnEl = createEl("button", {
      className: "gem-admin-btn is-primary is-sm",
      text: REMOTE_LOGIN_COPY.sendAndEnter,
      attrs: { type: "button" },
    });
    sendEnterBtnEl.addEventListener("click", () => {
      const val = qInput.value;
      qInput.value = "";
      void sendQuickText(val, { pressEnter: true });
    });
    quickBar.appendChild(sendEnterBtnEl);

    const sendOnlyBtnEl = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      text: REMOTE_LOGIN_COPY.sendOnly,
      attrs: { type: "button" },
    });
    sendOnlyBtnEl.addEventListener("click", () => {
      const val = qInput.value;
      qInput.value = "";
      void sendQuickText(val, { pressEnter: false });
    });
    quickBar.appendChild(sendOnlyBtnEl);

    const bsBtnEl = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      text: REMOTE_LOGIN_COPY.backspace,
      attrs: { type: "button" },
    });
    bsBtnEl.addEventListener("click", () => {
      void forwardInput({ type: "key", key: "Backspace" });
    });
    quickBar.appendChild(bsBtnEl);

    card.appendChild(quickBar);
    shell.appendChild(card);
    mountContainer.appendChild(shell);

    shellRefs = {
      titleEl,
      subtitleEl,
      statusBadgeEl,
      statusLabelEl,
      checkBtnEl,
      stopBtnEl,
      bannersEl,
      navBtns,
      urlEl,
      placeholderEl,
      maskBtnEl,
      sendEnterBtnEl,
      sendOnlyBtnEl,
      bsBtnEl,
    };

    patchShellInPlace();
  }

  async function mount(containerEl = null, opts = {}) {
    if (destroyed) return { authorized: false, started: false };
    if (containerEl) mountContainer = containerEl;
    const parsedHash = win?.location?.hash ? parseRemoteLoginHash(win.location.hash) : null;
    if (opts?.slotId) activeSlotId = String(opts.slotId).trim();
    if (opts?.slotName) activeSlotName = String(opts.slotName).trim();
    if (opts?.nodeId !== undefined) activeNodeId = String(opts.nodeId ?? "").trim();

    if (parsedHash) {
      if (!activeSlotId) activeSlotId = parsedHash.slotId;
      if (!activeSlotName && parsedHash.slotName) activeSlotName = parsedHash.slotName;
      if (!activeNodeId && parsedHash.nodeId) activeNodeId = String(parsedHash.nodeId).trim();
    }

    mounted = true;

    let currentUser = store?.getState?.()?.user ?? null;
    if (!currentUser && typeof api?.getMe === "function") {
      try {
        const me = await api.getMe();
        if (me?.user) {
          currentUser = me.user;
          store?.setUser?.(me.user);
        }
      } catch {
        currentUser = null;
      }
    }

    if (destroyed) return { authorized: false, started: false };

    if (!isStrictAdmin(currentUser)) {
      authorized = false;
      render();
      notifyStateChange();
      if (typeof onUnauthorized === "function") {
        try {
          onUnauthorized({ role: currentUser?.role ?? "guest", reason: "forbidden" });
        } catch {
          // Ignore callback errors
        }
      }
      return { authorized: false, started: false };
    }

    if (!VALID_SLOT_ID_RE.test(activeSlotId)) {
      authorized = true;
      loginState = "error";
      errorMessage = "Invalid slot ID; cannot establish a remote login connection";
      render();
      notifyStateChange();
      return { authorized: true, started: false };
    }

    authorized = true;
    bindPageHide();

    if (!unsubscribeStore && typeof store?.subscribe === "function") {
      unsubscribeStore = store.subscribe((nextState) => {
        if (destroyed || !mounted) return;
        if (authorized && !isStrictAdmin(nextState?.user)) {
          authorized = false;
          abortStream();
          clearInputQueue("role_revoked");
          unbindPageHide();
          render();
          notifyStateChange();
          onUnauthorized?.({ role: nextState?.role ?? "guest", reason: "role_revoked" });
        }
      });
    }

    render();
    notifyStateChange();

    if (autoStart) {
      const started = await start();
      return { authorized: true, started: Boolean(started?.ok) };
    }
    return { authorized: true, started: false };
  }

  function getState() {
    return Object.freeze({
      mounted,
      destroyed,
      authorized,
      slotId: activeSlotId,
      slotName: activeSlotName,
      nodeId: activeNodeId,
      sessionId,
      engine,
      loginState,
      connectionState,
      viewport: { ...viewport },
      frameUrl,
      pageUrl,
      heading,
      hint,
      reconnectNotice,
      errorMessage,
      signedIn,
      stopDispatched,
      pendingInputCount: inputQueue.length,
    });
  }

  function destroy({ stopRemote = false } = {}) {
    if (destroyed) return;
    if (stopRemote && authorized && !signedIn && !stopDispatched && sessionEverStarted) {
      void stopLogin({ reason: "destroy", useBeacon: true });
    }
    destroyed = true;
    mounted = false;
    unbindPageHide();
    abortStream();
    clearInputQueue("destroy");
    if (typeof unsubscribeStore === "function") {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    if (mountContainer) {
      clearNode(mountContainer);
    }
    viewportEl = null;
    frameImgEl = null;
    rippleEl = null;
    quickInputEl = null;
    renderedMode = null;
    shellRefs = null;
    lastBannerSig = "";
    notifyStateChange();
  }

  return {
    mount,
    start,
    connectStream,
    stopLogin,
    checkLoginStatus,
    forwardInput,
    sendNavigation,
    sendQuickText,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleWheel,
    handleKeyDown,
    handlePaste,
    handlePageHide,
    getState,
    destroy,
  };
}
