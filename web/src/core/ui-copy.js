/**
 * 全站中文词库常量表与模板格式化器（M07 Frontend-Core）。
 * 严格遵循 workflow_plan/ui_copy_lexicon.md 全部 9 大分类词条，杜绝中英混杂与占位词。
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
    newChat: "发起新对话",
    tempChat: "临时对话",
    searchChats: "搜索对话",
    expandSidebar: "展开侧边栏",
    collapseSidebar: "收起侧边栏",
    images: "图像创作",
    gems: "Gems 助手",
    dailyBrief: "每日简报",
    extensions: "扩展应用",
    personalization: "个性化定制",
    savedInfo: "已保存的信息",
    adminConsole: "管理控制台",
    pinnedSection: "已置顶",
    recentSection: "近期对话",
    loadMoreChats: "加载更多对话",
    rename: "重命名",
    pin: "置顶",
    unpin: "取消置顶",
    deleteChat: "删除对话",
    themeLight: "浅色模式",
    themeDark: "深色模式",
    themeSystem: "跟随系统",
    logout: "退出登录",
  },

  composer: {
    askGemini: "问问 Gemini",
    inputPlaceholder: "输入你的问题，或拖入图片与文件…",
    selectModel: "选择模型",
    thinkingDepthSummary: "思考深度：快速 / 均衡 / 深度思考",
    thinkingDepthLabel: "思考深度",
    thinkingLevels: {
      fast: "快速",
      balanced: "均衡",
      deep: "深度思考",
    },
    addFilesAndTools: "添加文件与工具",
    uploadLocalFile: "上传本地文件",
    uploadImage: "上传图片",
    importCodeFolder: "导入代码文件夹",
    deepResearch: "深度研究",
    canvasCollab: "画布协作",
    generateImage: "生成图像",
    generateVideo: "生成视频",
    generateMusic: "生成音乐",
    guidedLearning: "引导式学习",
    send: "发送",
    stopGeneration: "停止生成",
    streamingUploadTemplate: "正在流式上传（{progress}%）",
    cancelUpload: "取消上传",
    retryUpload: "重新上传",
    removeAttachment: "移除附件",
  },

  streaming: {
    thinking: "正在思考…",
    thoughtDurationTemplate: "已思考 {seconds} 秒",
    expandThinking: "展开思考过程",
    collapseThinking: "收起思考过程",
    generatingReply: "正在生成回复…",
    searchingSources: "正在检索相关来源…",
    generatingImage: "正在生成图像，请稍候…",
    generatingVideo: "正在生成视频，请稍候…",
    generatingAudio: "正在创作音频，请稍候…",
    stoppedRetained: "已停止生成，已为你保留当前内容",
    copy: "复制",
    copiedToClipboard: "已复制到剪贴板",
    readAloud: "朗读回复",
    stopReading: "停止朗读",
    editPrompt: "编辑提问",
    regenerate: "重新生成",
    otherDraftsTemplate: "查看其他草稿（{current}/{total}）",
    modifySummary: "调整回复：更简短 / 更详细 / 更简洁 / 更通俗 / 更专业",
    modifyLabel: "调整回复",
    modifyStyles: {
      shorter: "更简短",
      longer: "更详细",
      simpler: "更简洁",
      casual: "更通俗",
      professional: "更专业",
    },
    helpful: "有帮助",
    notHelpful: "没帮助",
    thanksFeedback: "感谢反馈",
    feedbackReverted: "已撤销反馈",
    shareChat: "分享对话",
    linkCopied: "链接已复制",
    citationsTemplate: "引用来源（{count}）",
    copyCode: "复制代码",
    enableWordWrap: "开启自动换行",
    disableWordWrap: "关闭自动换行",
    startResearch: "开始研究",
    editResearchPlan: "调整研究计划",
    cancelResearch: "取消研究",
  },

  canvasMedia: {
    openCanvas: "打开画布",
    closeCanvas: "收起画布",
    livePreview: "实时预览",
    sourceCode: "源代码",
    fullscreenView: "全屏查看",
    downloadOriginalImage: "下载原图",
    copyImage: "复制图片",
    imageCopied: "图片已复制",
    downloadVideo: "下载视频",
    downloadAudio: "下载音频",
    exportFile: "导出文件",
    syncToChat: "同步修改到对话",
    discardUnsyncedEdits: "放弃未同步修改",
    unsyncedEditsStashed: "已暂存未提交修改",
    remixFromImage: "以此图为参考继续创作",
    jumpToOriginalChat: "跳转原对话",
    sandboxRestricted: "当前预览在安全沙箱中受限，可切换至源代码查看",
  },

  workspace: {
    refreshNow: "立即刷新",
    createGem: "创建 Gem 助手",
    addSavedInfo: "新增偏好信息",
    enabled: "已启用",
    disabled: "已停用",
    edit: "编辑",
    save: "保存",
    back: "返回",
    close: "关闭",
  },

  emptyStates: {
    greeting: "你好，今天想聊点什么？",
    noHistory: "暂无历史对话，发送第一条消息开始交流吧",
    noSearchMatch: "未找到匹配的对话记录",
    tempChatBanner: "当前为临时对话：记录不会保存至历史列表，离开后自动清除",
    noImages: "还没有生成的图像，试试描述你想看到的画面",
    noCanvas: "暂无可展示的画布内容",
    noDailyBrief: "今日简报暂未生成，点击立即刷新获取摘要",
    noGems: "暂无自定义 Gems，点击创建你的专属助手",
    noSavedInfo: "暂无已保存的偏好信息",
  },

  feedback: {
    queueWaitingTemplate: "当前使用人数较多，正在排队处理（前方还有 {count} 位），可随时取消",
    cancelQueue: "取消排队",
    reconnecting: "网络连接短暂波动，正在自动重连…",
    responseTimeout: "本次响应超时，点击即可原地重试",
    upstreamBusy: "上游服务暂时繁忙，请稍后再试",
    slotAuthExpired: "当前绑定账号登录已失效，请联系管理员重新验证",
    serviceUnavailable: "服务通道暂时不可用，请稍后重试",
    mediaRefreshing: "媒体链接已过期，正在为你重新拉取…",
    mediaLoadFailed: "资源加载失败，点击重试",
    unsupportedFile: "文件格式不支持或超出当前限制，请更换后重试",
    actionRollback: "操作未完成，已恢复先前状态，请重试",
    clickToRetry: "点击重试",
  },

  confirmToast: {
    confirmDeleteConversation: "确认删除该对话？删除后将无法恢复",
    confirmDeleteGem: "确认删除该 Gem 助手？",
    confirmDeleteUser: "确认删除该用户？删除后将立即断开其会话",
    confirmResetSlotLogin: "确认重置该槽位登录状态？",
    confirmRotateRelaySecret: "确认重新生成中转密钥？旧密钥将立即失效",
    confirm: "确认",
    cancel: "取消",
    conversationDeleted: "对话已删除",
    actionCancelled: "操作已取消",
    saved: "已保存",
    synced: "已同步",
  },

  admin: {
    overview: "系统概览",
    slots: "账号槽位",
    users: "用户管理",
    proxyRelay: "代理与中转",
    statusHealthy: "运行正常",
    statusAbnormal: "通道异常",
    loggedIn: "已登录",
    notLoggedIn: "未登录",
    startRemoteLogin: "启动远程登录",
    reloginVerify: "重新登录验证",
    stopRemoteLogin: "停止远程登录",
    testProxy10808: "检测 10808 代理连通性",
    proxyLatencyTemplate: "连通正常（延迟 {ms} 毫秒）",
    proxy10808Abnormal: "本机 10808 中转通道连接异常，请管理员检查代理服务",
    saveConfig: "保存配置",
    configUpdated: "配置已更新生效",
    secretMaskedNotice: "安全提示：中转密钥已脱敏保护，如需变更请点击重新生成",
    rotateSecret: "重新生成密钥",
    secretRotated: "密钥已轮换生效",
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
    throw new RangeError(`未知的高危确认操作标识: ${key}`);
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
