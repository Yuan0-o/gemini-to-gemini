/**
 * Site-wide English copy constants and template formatters (M07 Frontend-Core).
 * Covers all 9 copy categories; no placeholder text.
 */

function deepFreeze(obj) {
  if (!obj || typeof obj !== "object") return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      deepFreeze(value);
    }
  }
  return obj;
}

export const ERROR_CODES = Object.freeze([
  "PROXY_10808_ERROR",
  "SLOT_AUTH_EXPIRED",
  "MEDIA_TOKEN_EXPIRED",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_BUSY",
  "UNSUPPORTED_FILE",
  "FORBIDDEN",
  "NOT_FOUND",
  "TOOL_ACTIVATION_FAILED",
  "ATTACHMENT_EXPIRED",
  "CAPTCHA_REQUIRED",
  "QUOTA_EXHAUSTED",
  "NODE_COOLING",
  "SLOT_SELECTION_REQUIRED",
  "TASK_TOGGLE_UNVERIFIED",
  "SLOT_QUOTA_EXHAUSTED",
]);

export const HIGH_RISK_ACTION_KEYS = Object.freeze([
  "deleteConversation",
  "deleteGem",
  "deleteUser",
  "resetSlotLogin",
  "rotateRelaySecret",
]);

export const UI_COPY = deepFreeze({
  nav: {
    newChat: "New chat",
    tempChat: "Temporary chat",
    searchChats: "Search chats",
    expandSidebar: "Expand sidebar",
    collapseSidebar: "Collapse sidebar",
    images: "Create images",
    gems: "Gems",
    dailyBrief: "Daily brief",
    extensions: "Extensions",
    personalization: "Personalization",
    savedInfo: "Saved info",
    adminConsole: "Admin console",
    pinnedSection: "Pinned",
    recentSection: "Recent",
    earlierSection: "Earlier",
    loadingChats: "Loading chats",
    loadMoreChats: "Load more chats",
    rename: "Rename",
    pin: "Pin",
    unpin: "Unpin",
    deleteChat: "Delete chat",
    themeLight: "Light",
    themeDark: "Dark",
    themeSystem: "System",
    themeRose: "Rose Blush",
    themeJade: "Jade Ink",
    logout: "Log out",
  },

  composer: {
    askGemini: "Ask Gemini",
    assignTask: "Assign a task to Gemini",
    askFollowUp: "Ask a follow-up",
    addTaskInstructions: "Add task instructions",
    describeImage: "Describe an image",
    describeVideo: "Describe a video",
    describeMusic: "Describe music",
    inputPlaceholder: "Ask a question, or drop in images and files...",
    selectModel: "Select model",
    thinkingDepthSummary: "Thinking level: Low / Medium / High",
    thinkingDepthLabel: "Thinking depth",
    thinkingLevels: {
      fast: "Low",
      balanced: "Medium",
      deep: "High",
    },
    addFilesAndTools: "Add files and tools",
    uploadLocalFile: "Upload a file",
    uploadImage: "Upload an image",
    takePhoto: "Take a photo",
    importCodeFolder: "Import a code folder",
    deepResearch: "Deep Research",
    canvasCollab: "Canvas",
    generateImage: "Create image",
    generateVideo: "Create video",
    generateMusic: "Create music",
    guidedLearning: "Guided Learning",
    send: "Send",
    stopGeneration: "Stop generating",
    streamingUploadTemplate: "Uploading ({progress}%)",
    cancelUpload: "Cancel",
    retryUpload: "Retry",
    removeAttachment: "Remove attachment",
    maxAttachmentsReached: "You can attach up to 10 files per message.",
  },

  streaming: {
    thinking: "Thinking...",
    thoughtDurationTemplate: "Thought for {seconds} seconds",
    expandThinking: "Show thinking",
    collapseThinking: "Hide thinking",
    generatingReply: "Generating reply...",
    searchingSources: "Searching sources...",
    generatingImage: "Creating your image, please wait...",
    generatingVideo: "Creating your video, please wait...",
    generatingAudio: "Creating your audio, please wait...",
    stoppedRetained: "Generation stopped. What was generated so far has been kept.",
    copy: "Copy",
    copiedToClipboard: "Copied to clipboard",
    readAloud: "Read aloud",
    stopReading: "Stop reading",
    editPrompt: "Edit prompt",
    regenerate: "Regenerate",
    otherDraftsTemplate: "View other drafts ({current}/{total})",
    modifySummary: "Modify response: Shorter / Longer / Simpler / More casual / More professional",
    modifyLabel: "Modify response",
    modifyStyles: {
      shorter: "Shorter",
      longer: "Longer",
      simpler: "Simpler",
      casual: "More casual",
      professional: "More professional",
    },
    helpful: "Helpful",
    notHelpful: "Not helpful",
    thanksFeedback: "Thanks for your feedback",
    feedbackReverted: "Feedback removed",
    shareChat: "Share chat",
    linkCopied: "Link copied",
    citationsTemplate: "Sources ({count})",
    copyCode: "Copy code",
    enableWordWrap: "Turn on word wrap",
    disableWordWrap: "Turn off word wrap",
    startResearch: "Start research",
    editResearchPlan: "Edit research plan",
    cancelResearch: "Cancel research",
  },

  canvasMedia: {
    openCanvas: "Open canvas",
    closeCanvas: "Close canvas",
    livePreview: "Live preview",
    sourceCode: "Source code",
    fullscreenView: "View fullscreen",
    downloadOriginalImage: "Download original image",
    copyImage: "Copy image",
    imageCopied: "Image copied",
    downloadVideo: "Download video",
    downloadAudio: "Download audio",
    exportFile: "Export file",
    syncToChat: "Sync changes to chat",
    discardUnsyncedEdits: "Discard unsynced changes",
    unsyncedEditsStashed: "Unsynced changes stashed",
    remixFromImage: "Remix from this image",
    jumpToOriginalChat: "Go to original chat",
    sandboxRestricted: "This preview is restricted in the security sandbox. Switch to source code to view it.",
  },

  workspace: {
    refreshNow: "Refresh now",
    createGem: "Create a Gem",
    addSavedInfo: "Add saved info",
    enabled: "Enabled",
    disabled: "Disabled",
    edit: "Edit",
    save: "Save",
    back: "Back",
    close: "Close",
  },

  emptyStates: {
    greeting: "Hi, what would you like to chat about today?",
    noHistory: "No chats yet. Send your first message to get started.",
    noSearchMatch: "No matching chats found",
    tempChatBanner: "Temporary chat: this conversation will not be saved to your history and will be cleared when you leave.",
    noImages: "No images yet. Try describing the picture you want to see.",
    noCanvas: "No canvas content to show yet",
    noDailyBrief: "Today's brief has not been generated yet. Refresh now to get your summary.",
    noGems: "No custom Gems yet. Create your own assistant.",
    noSavedInfo: "No saved info yet",
  },

  feedback: {
    queueWaitingTemplate: "Lots of people are using this right now. You are in the queue ({count} ahead of you). You can cancel anytime.",
    cancelQueue: "Cancel queue",
    reconnecting: "Connection interrupted. Reconnecting...",
    responseTimeout: "This response timed out. Click to retry.",
    upstreamBusy: "The upstream service is busy right now. Please try again later.",
    slotAuthExpired: "The linked account sign-in has expired. Please ask an administrator to verify it again.",
    slotSelectionRequired: "Please choose a workspace to continue.",
    slotSelectionRevoked: "Your administrator changed your workspace access. Choose a workspace to continue.",
    serviceUnavailable: "The service is temporarily unavailable. Please try again later.",
    mediaRefreshing: "This media link has expired. Fetching it again...",
    mediaLoadFailed: "Failed to load. Click to retry.",
    mediaExpired: "This media could not be loaded and its link may have expired. Click to try again, or reopen the chat to refresh it.",
    attachmentExpired: "This uploaded document's 30-day server cache expired and official Gemini does not retain downloadable document copies.",
    mediaNotGeneratedTemplate: "No {kind} was generated for that request. The tool may not have run upstream — please try again.",
    referenceExpired: "A reference image link has expired and could not be refreshed. Please remove it and add it again.",
    referenceNotSent: "Reference failed · Retry",
    unsupportedFile: "This file type is not supported or exceeds the current limit. Please try a different file.",
    actionRollback: "That did not finish, so the previous state was restored. Please try again.",
    clickToRetry: "Click to retry",
  },

  confirmToast: {
    logoutTitle: "Log out?",
    confirmLogout: "Are you sure you want to log out? You'll need to sign in again to continue.",
    confirmLogoutTempChat: "Are you sure you want to log out? Your current temporary chat will be cleared, and you'll need to sign in again.",
    switchWorkspaceTitle: "Switch workspace?",
    switchWorkspaceMessageTemplate: "The reply in progress keeps generating in {current}. You'll find it there when you switch back.",
    switchWorkspaceConfirm: "Switch",
    confirmDeleteConversation: "Delete this chat? This cannot be undone.",
    confirmDeleteGem: "Delete this Gem?",
    confirmDeleteUser: "Delete this user? Their session will be disconnected immediately.",
    confirmResetSlotLogin: "Reset the sign-in state for this slot?",
    confirmRotateRelaySecret: "Regenerate the relay secret? The old secret will stop working immediately.",
    confirm: "Confirm",
    cancel: "Cancel",
    conversationDeleted: "Chat deleted",
    actionCancelled: "Action cancelled",
    saved: "Saved",
    synced: "Synced",
  },

  admin: {
    overview: "Overview",
    slots: "Account slots",
    users: "Users",
    proxyRelay: "Proxy and relay",
    statusHealthy: "Healthy",
    statusAbnormal: "Channel error",
    loggedIn: "Signed in",
    notLoggedIn: "Not signed in",
    startRemoteLogin: "Start remote sign-in",
    reloginVerify: "Sign in again to verify",
    stopRemoteLogin: "Stop remote sign-in",
    testProxy10808: "Test 10808 proxy connectivity",
    proxyLatencyTemplate: "Connected (latency {ms} ms)",
    proxy10808Abnormal: "The local 10808 relay channel is not connecting. An administrator should check the proxy service.",
    saveConfig: "Save settings",
    configUpdated: "Settings updated",
    secretMaskedNotice: "Security note: the relay secret is masked. To change it, regenerate it.",
    rotateSecret: "Regenerate secret",
    secretRotated: "Secret rotated",
  },
});

const HIGH_RISK_CONFIRM_MAP = deepFreeze({
  deleteConversation: {
    actionKey: "deleteConversation",
    message: UI_COPY.confirmToast.confirmDeleteConversation,
    confirmText: UI_COPY.confirmToast.confirm,
    cancelText: UI_COPY.confirmToast.cancel,
    danger: true,
  },
  deleteGem: {
    actionKey: "deleteGem",
    message: UI_COPY.confirmToast.confirmDeleteGem,
    confirmText: UI_COPY.confirmToast.confirm,
    cancelText: UI_COPY.confirmToast.cancel,
    danger: true,
  },
  deleteUser: {
    actionKey: "deleteUser",
    message: UI_COPY.confirmToast.confirmDeleteUser,
    confirmText: UI_COPY.confirmToast.confirm,
    cancelText: UI_COPY.confirmToast.cancel,
    danger: true,
  },
  resetSlotLogin: {
    actionKey: "resetSlotLogin",
    message: UI_COPY.confirmToast.confirmResetSlotLogin,
    confirmText: UI_COPY.confirmToast.confirm,
    cancelText: UI_COPY.confirmToast.cancel,
    danger: true,
  },
  rotateRelaySecret: {
    actionKey: "rotateRelaySecret",
    message: UI_COPY.confirmToast.confirmRotateRelaySecret,
    confirmText: UI_COPY.confirmToast.confirm,
    cancelText: UI_COPY.confirmToast.cancel,
    danger: true,
  },
});

export function formatCopy(template, params = {}) {
  const source = typeof template === "string" ? template : "";
  if (!source) return "";
  const safeParams = params && typeof params === "object" ? params : {};
  return source.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
    const val = safeParams[key];
    if (val === undefined || val === null) return "";
    if (typeof val === "number" && !Number.isFinite(val)) return "0";
    return String(val);
  });
}

export function formatUploadProgress(progress) {
  const num = Number(progress);
  const clamped = Number.isFinite(num) ? Math.min(100, Math.max(0, Math.round(num))) : 0;
  return formatCopy(UI_COPY.composer.streamingUploadTemplate, { progress: clamped });
}

export function formatThinkingDuration(seconds) {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num <= 0) {
    return formatCopy(UI_COPY.streaming.thoughtDurationTemplate, { seconds: 0 });
  }
  const rounded = Math.round(num * 10) / 10;
  const formatted = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, "");
  return formatCopy(UI_COPY.streaming.thoughtDurationTemplate, { seconds: formatted });
}

export function formatDraftCounter(current, total) {
  const rawTotal = Number(total);
  const safeTotal = Number.isFinite(rawTotal) && rawTotal >= 1 ? Math.floor(rawTotal) : 1;
  const rawCurrent = Number(current);
  const safeCurrent = Number.isFinite(rawCurrent)
    ? Math.min(safeTotal, Math.max(1, Math.floor(rawCurrent)))
    : 1;
  return formatCopy(UI_COPY.streaming.otherDraftsTemplate, {
    current: safeCurrent,
    total: safeTotal,
  });
}

export function formatCitationsCount(count) {
  const num = Number(count);
  const safeCount = Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
  return formatCopy(UI_COPY.streaming.citationsTemplate, { count: safeCount });
}

export function formatQueueWaiting(count) {
  const num = Number(count);
  const safeCount = Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
  return formatCopy(UI_COPY.feedback.queueWaitingTemplate, { count: safeCount });
}

export function formatProxyLatency(ms) {
  const num = Number(ms);
  const safeMs = Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
  return formatCopy(UI_COPY.admin.proxyLatencyTemplate, { ms: safeMs });
}

export function getHighRiskConfirmSpec(actionKey) {
  const key = String(actionKey ?? "").trim();
  const spec = HIGH_RISK_CONFIRM_MAP[key];
  if (!spec) {
    throw new RangeError(`Unknown high-risk confirmation action: ${key}`);
  }
  return spec;
}

export function collectAllUiCopyStrings(node = UI_COPY) {
  const out = [];
  function walk(current) {
    if (typeof current === "string") {
      out.push(current);
      return;
    }
    if (!current || typeof current !== "object") return;
    if (Array.isArray(current)) {
      for (const item of current) walk(item);
      return;
    }
    for (const key of Object.keys(current)) {
      walk(current[key]);
    }
  }
  walk(node);
  return out;
}
