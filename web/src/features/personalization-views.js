/**
 * The four upstream personalization workspace views and 12 reusable empty-state components (M12 Frontend-Workspace).
 * - Gems: built-in and custom assistants in separate sections, with custom create/edit modal, built-in read-only protection, high-risk delete confirmation, and 'Chat with this Gem'.
 * - Saved info (reached from 'Personalization'): preference entries with add/edit/delete, an 'Enabled/Disabled' toggle, and atomic rollback on failure.
 * - Extensions: live toggles for Workspace/YouTube/Maps etc., per-item single-flight, and atomic rollback on failure.
 * - All 12 empty states strictly reuse the M07 ui-copy.js guidance copy and direct action entry points.
 */

import { Icons } from "../icons.js";
import { UI_COPY } from "../core/ui-copy.js";
import { appStore as defaultAppStore } from "../core/app-store.js";
import {
  OVERLAY_TYPES,
  overlayManager as defaultOverlayManager,
} from "../core/overlay-manager.js";
import {
  ApiError,
  apiClient as defaultApiClient,
  translateError,
} from "../core/api-client.js";

export const PERSONALIZATION_VIEWS = Object.freeze([
  "gems",
  "saved-info",
  "extensions",
]);

export const GEM_MODAL_OVERLAY_ID = "gem-personalization-gem-modal";
export const SAVED_INFO_MODAL_OVERLAY_ID = "gem-personalization-saved-info-modal";

export const PERSONALIZATION_EXTENDED_COPY = Object.freeze({
  builtInSection: "Built-in Gems",
  customSection: "Custom Gems",
  useGemChat: "Chat with this Gem",
  editGem: "Edit Gem",
  editSavedInfo: "Edit saved info",
});

export const WORKSPACE_EMPTY_STATE_SPECS = Object.freeze({
  greeting: Object.freeze({
    key: "greeting",
    message: UI_COPY.emptyStates.greeting,
    icon: "sparkleOutline",
    actionLabel: UI_COPY.nav.newChat,
  }),
  noHistory: Object.freeze({
    key: "noHistory",
    message: UI_COPY.emptyStates.noHistory,
    icon: "newChat",
    actionLabel: UI_COPY.nav.newChat,
  }),
  noSearchMatch: Object.freeze({
    key: "noSearchMatch",
    message: UI_COPY.emptyStates.noSearchMatch,
    icon: "search",
    actionLabel: "",
  }),
  tempChatBanner: Object.freeze({
    key: "tempChatBanner",
    message: UI_COPY.emptyStates.tempChatBanner,
    icon: "tempChat",
    actionLabel: UI_COPY.workspace.close,
  }),
  noImages: Object.freeze({
    key: "noImages",
    message: UI_COPY.emptyStates.noImages,
    icon: "images",
    actionLabel: UI_COPY.composer.generateImage,
  }),
  noCanvas: Object.freeze({
    key: "noCanvas",
    message: UI_COPY.emptyStates.noCanvas,
    icon: "canvas",
    actionLabel: UI_COPY.composer.canvasCollab,
  }),
  noDailyBrief: Object.freeze({
    key: "noDailyBrief",
    message: UI_COPY.emptyStates.noDailyBrief,
    icon: "dailyBrief",
    actionLabel: UI_COPY.workspace.refreshNow,
  }),
  noGems: Object.freeze({
    key: "noGems",
    message: UI_COPY.emptyStates.noGems,
    icon: "sparkleOutline",
    actionLabel: UI_COPY.workspace.createGem,
  }),
  noSavedInfo: Object.freeze({
    key: "noSavedInfo",
    message: UI_COPY.emptyStates.noSavedInfo,
    icon: "customize",
    actionLabel: UI_COPY.workspace.addSavedInfo,
  }),
});

function normalizeText(value) {
  return String(value ?? "").trim();
}

function setIconHtml(el, svg) {
  if (el && "innerHTML" in el) {
    el.innerHTML = String(svg || "");
  }
}

function cloneList(list) {
  return Array.isArray(list) ? list.map((item) => ({ ...item })) : [];
}

function generateLocalId(prefix) {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function normalizePersonalizationView(view) {
  const key = normalizeText(view).toLowerCase();
  if (key === "personalization" || key === "saved-info") return "saved-info";
  if (PERSONALIZATION_VIEWS.includes(key)) return key;
  return "saved-info";
}

function normalizeGemItem(raw, builtInFallback = false) {
  if (!raw || typeof raw !== "object") return null;
  const isBuiltIn = Boolean(raw.isBuiltIn ?? raw.builtIn ?? raw.system ?? builtInFallback);
  const id = normalizeText(raw.id ?? raw.gemId);
  if (!id) return null;
  const gemId = normalizeText(raw.gemId ?? id) || id;
  return {
    ...raw,
    id,
    gemId,
    name: normalizeText(raw.name ?? raw.title) || "Untitled Gem",
    description: normalizeText(raw.description ?? raw.subtitle),
    instructions: normalizeText(raw.instructions ?? raw.systemPrompt),
    isBuiltIn,
    editable: !isBuiltIn,
    deletable: !isBuiltIn,
  };
}

export function partitionGems(payloadOrItems) {
  const builtIn = [];
  const custom = [];
  const seen = new Set();

  const pushGem = (raw, fallbackBuiltIn) => {
    const item = normalizeGemItem(raw, fallbackBuiltIn);
    if (!item) return;
    const dedupKey = `${item.id}|${item.gemId}`;
    if (seen.has(dedupKey) || seen.has(item.id)) return;
    seen.add(dedupKey);
    seen.add(item.id);
    if (item.isBuiltIn) builtIn.push(item);
    else custom.push(item);
  };

  if (Array.isArray(payloadOrItems)) {
    for (const item of payloadOrItems) pushGem(item, false);
  } else if (payloadOrItems && typeof payloadOrItems === "object") {
    if (Array.isArray(payloadOrItems.builtIn)) {
      for (const item of payloadOrItems.builtIn) pushGem(item, true);
    }
    if (Array.isArray(payloadOrItems.custom)) {
      for (const item of payloadOrItems.custom) pushGem(item, false);
    }
    if (Array.isArray(payloadOrItems.items)) {
      for (const item of payloadOrItems.items) pushGem(item, false);
    }
  }

  return { builtIn, custom };
}

function normalizeSavedInfoItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = normalizeText(raw.id);
  const content = normalizeText(raw.content ?? raw.text ?? raw.value);
  if (!id || !content) return null;
  return {
    ...raw,
    id,
    content,
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    category: normalizeText(raw.category) || "preference",
  };
}

function normalizeExtensionItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = normalizeText(raw.id ?? raw.key ?? raw.slug);
  if (!id) return null;
  return {
    ...raw,
    id,
    key: normalizeText(raw.key ?? raw.slug ?? id).toLowerCase(),
    name: normalizeText(raw.name ?? raw.title) || id,
    description: normalizeText(raw.description),
    provider: normalizeText(raw.provider) || "Google",
    category: normalizeText(raw.category) || "general",
    enabled: Boolean(raw.enabled),
  };
}


export function renderWorkspaceEmptyState(
  doc,
  {
    emptyKey = "noHistory",
    iconSvg = "",
    actionLabel = undefined,
    onAction = null,
    className = "",
  } = {},
) {
  if (!doc || typeof doc.createElement !== "function") return null;
  const spec = WORKSPACE_EMPTY_STATE_SPECS[emptyKey] || WORKSPACE_EMPTY_STATE_SPECS.noHistory;
  const message = UI_COPY.emptyStates[spec.key] || spec.message;
  const resolvedIcon = iconSvg || Icons[spec.icon] || Icons.sparkleOutline;
  const resolvedAction = actionLabel !== undefined ? actionLabel : spec.actionLabel;

  const card = doc.createElement("div");
  card.className = className ? `gem-ws-empty-card ${className}` : "gem-ws-empty-card";
  card.setAttribute("data-empty-state", spec.key);

  const iconBox = doc.createElement("div");
  iconBox.className = "gem-ws-empty-icon";
  setIconHtml(iconBox, resolvedIcon);

  const msgEl = doc.createElement("p");
  msgEl.className = "gem-ws-empty-message";
  msgEl.textContent = message;

  card.appendChild(iconBox);
  card.appendChild(msgEl);

  if (resolvedAction && typeof onAction === "function") {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "gem-ws-btn gem-ws-btn--primary gem-ws-empty-action";
    btn.setAttribute("data-empty-action", spec.key);
    btn.textContent = resolvedAction;
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      onAction();
    });
    card.appendChild(btn);
  }

  return card;
}

export function createPersonalizationViews(options = {}) {
  const {
    container: initialContainer = null,
    store = defaultAppStore,
    overlays = defaultOverlayManager,
    api = defaultApiClient,
    doc = globalThis.document ?? null,
    initialView = "saved-info",
    autoLoad = true,
    onStartGemChat = null,
    onBack = null,
    onStateChange = null,
  } = options || {};

  let containerEl = initialContainer || null;
  let activeView = normalizePersonalizationView(initialView);
  let destroyed = false;
  let mounted = false;

  const viewSeq = {
    gems: 0,
    "saved-info": 0,
    extensions: 0,
  };

  const gemsState = {
    builtIn: [],
    custom: [],
    loaded: false,
    loading: false,
    error: null,
  };

  const savedInfoState = {
    items: [],
    loaded: false,
    loading: false,
    error: null,
  };

  const extensionsState = {
    items: [],
    loaded: false,
    loading: false,
    error: null,
  };

  const pendingGemIds = new Set();
  const pendingSavedInfoIds = new Set();
  const pendingExtensionIds = new Set();

  let activeModalBackdropEl = null;
  let activeModalOverlayId = "";
  let unsubscribeStore = null;

  function getRole() {
    return store.getState().user?.role === "admin" ? "admin" : "user";
  }

  function translateLocalError(err, context = "") {
    return translateError(err, { role: getRole(), context });
  }

  function emitStateChange() {
    if (typeof onStateChange === "function" && !destroyed) {
      try {
        onStateChange(getState());
      } catch {
        // Ignore state-listener errors
      }
    }
  }

  function closeActiveModal(expectedId = "") {
    if (expectedId && activeModalOverlayId && activeModalOverlayId !== expectedId) {
      return;
    }
    const idToClose = activeModalOverlayId;
    activeModalOverlayId = "";
    if (activeModalBackdropEl) {
      activeModalBackdropEl.remove?.();
      activeModalBackdropEl = null;
    }
    if (idToClose && overlays?.has?.(idToClose)) {
      overlays.unregister(idToClose);
    }
  }

  function closeGemModal() {
    closeActiveModal(GEM_MODAL_OVERLAY_ID);
  }

  function closeSavedInfoModal() {
    closeActiveModal(SAVED_INFO_MODAL_OVERLAY_ID);
  }


  function insertItemAt(list, item, index) {
    const copy = cloneList(list);
    const pos = Number.isInteger(index) && index >= 0 ? Math.min(index, copy.length) : 0;
    copy.splice(pos, 0, { ...item });
    return copy;
  }

  // ===== 1. Gems =====
  async function loadGems({ force = false } = {}) {
    if (destroyed) return { ok: false, builtIn: [], custom: [] };
    if (gemsState.loaded && !force && !gemsState.error) {
      return {
        ok: true,
        builtIn: cloneList(gemsState.builtIn),
        custom: cloneList(gemsState.custom),
      };
    }

    const seq = ++viewSeq.gems;
    gemsState.loading = true;
    gemsState.error = null;
    render();

    try {
      const res = await api.listGems();
      if (destroyed || seq !== viewSeq.gems) {
        return { ok: false, stale: true, builtIn: [], custom: [] };
      }
      const partitioned = partitionGems(res);
      gemsState.builtIn = partitioned.builtIn;
      gemsState.custom = partitioned.custom;
      gemsState.loaded = true;
      gemsState.loading = false;
      gemsState.error = null;
      render();
      emitStateChange();
      return {
        ok: true,
        builtIn: cloneList(gemsState.builtIn),
        custom: cloneList(gemsState.custom),
      };
    } catch (err) {
      if (destroyed || seq !== viewSeq.gems) {
        return { ok: false, stale: true, builtIn: [], custom: [] };
      }
      const translated = translateLocalError(err, "gems");
      gemsState.loading = false;
      gemsState.error = translated;
      // Keep the existing Gems list
      render();
      emitStateChange();
      return {
        ok: false,
        builtIn: cloneList(gemsState.builtIn),
        custom: cloneList(gemsState.custom),
        error: translated,
      };
    }
  }

  function openGemModal(gemOrNull = null) {
    if (gemOrNull && gemOrNull.isBuiltIn) {
      return;
    }
    closeActiveModal();
    const editing = gemOrNull && typeof gemOrNull === "object" ? gemOrNull : null;
    activeModalOverlayId = GEM_MODAL_OVERLAY_ID;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      const backdrop = doc.createElement("div");
      backdrop.className = "gem-ws-modal-backdrop";
      backdrop.setAttribute("data-overlay-backdrop", GEM_MODAL_OVERLAY_ID);
      backdrop.setAttribute("data-gem-modal", editing ? "edit" : "create");

      const card = doc.createElement("div");
      card.className = "gem-ws-modal-card";
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");

      const header = doc.createElement("div");
      header.className = "gem-ws-modal-header";
      const titleEl = doc.createElement("h3");
      titleEl.className = "gem-ws-modal-title";
      titleEl.textContent = editing ? PERSONALIZATION_EXTENDED_COPY.editGem : UI_COPY.workspace.createGem;
      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "gem-ws-icon-btn";
      closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
      setIconHtml(closeBtn, Icons.close);
      closeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeGemModal();
      });
      header.appendChild(titleEl);
      header.appendChild(closeBtn);

      const form = doc.createElement("form");
      form.className = "gem-ws-modal-form";

      const nameInput = doc.createElement("input");
      nameInput.type = "text";
      nameInput.name = "name";
      nameInput.className = "gem-ws-input";
      nameInput.value = editing?.name || "";
      nameInput.setAttribute("placeholder", "Enter a name for this Gem");
      nameInput.setAttribute("data-gem-name-input", "true");

      const descInput = doc.createElement("input");
      descInput.type = "text";
      descInput.name = "description";
      descInput.className = "gem-ws-input";
      descInput.value = editing?.description || "";
      descInput.setAttribute("placeholder", "Describe what this Gem does in one line (optional)");

      const instrTextarea = doc.createElement("textarea");
      instrTextarea.name = "instructions";
      instrTextarea.className = "gem-ws-textarea";
      instrTextarea.value = editing?.instructions || "";
      instrTextarea.setAttribute("rows", "5");
      instrTextarea.setAttribute("placeholder", "Enter system instructions, persona, and reply requirements");
      instrTextarea.setAttribute("data-gem-instructions-input", "true");

      const footer = doc.createElement("div");
      footer.className = "gem-ws-modal-footer";

      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gem-ws-btn gem-ws-btn--ghost";
      cancelBtn.textContent = UI_COPY.confirmToast.cancel;
      cancelBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeGemModal();
      });

      const saveBtn = doc.createElement("button");
      saveBtn.type = "submit";
      saveBtn.className = "gem-ws-btn gem-ws-btn--primary";
      saveBtn.textContent = UI_COPY.workspace.save;

      footer.appendChild(cancelBtn);
      footer.appendChild(saveBtn);

      form.appendChild(nameInput);
      form.appendChild(descInput);
      form.appendChild(instrTextarea);
      form.appendChild(footer);

      form.addEventListener("submit", (ev) => {
        ev.preventDefault?.();
        void submitGemForm(
          {
            name: nameInput.value,
            description: descInput.value,
            instructions: instrTextarea.value,
          },
          { id: editing?.id || null },
        );
      });

      card.appendChild(header);
      card.appendChild(form);
      backdrop.appendChild(card);
      const host = doc.body || containerEl;
      host?.appendChild?.(backdrop);
      activeModalBackdropEl = backdrop;
      backdropEl = backdrop;
      nameInput.focus?.();
    }

    overlays?.register?.({
      id: GEM_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: false,
      backdropEl,
      onClose: () => {
        activeModalOverlayId = "";
        if (activeModalBackdropEl) {
          activeModalBackdropEl.remove?.();
          activeModalBackdropEl = null;
        }
      },
    });
  }

  async function submitGemForm(formData = {}, { id = null } = {}) {
    const name = normalizeText(formData.name);
    const description = normalizeText(formData.description);
    const instructions = normalizeText(formData.instructions);
    if (!name || !instructions) {
      return { ok: false, error: { message: "Please enter a Gem name and system instructions" } };
    }

    const targetId = normalizeText(id);
    let customTarget = null;
    if (targetId) {
      const builtInHit = gemsState.builtIn.find((g) => g.id === targetId || g.gemId === targetId);
      if (builtInHit) {
        return {
          ok: false,
          error: new ApiError(UI_COPY.feedback.actionRollback, {
            status: 403,
            code: "FORBIDDEN",
          }),
        };
      }
      customTarget = gemsState.custom.find((g) => g.id === targetId || g.gemId === targetId) || null;
    }

    const resolvedEditId = customTarget?.id || targetId;
    const lockKey = resolvedEditId || "__create_gem__";
    if (pendingGemIds.has(lockKey)) {
      return { ok: false, busy: true };
    }

    const prevIndex = resolvedEditId
      ? gemsState.custom.findIndex((g) => g.id === resolvedEditId || g.gemId === resolvedEditId)
      : -1;
    const prevItem = prevIndex >= 0 ? { ...gemsState.custom[prevIndex] } : null;
    const tempId = resolvedEditId ? "" : generateLocalId("gem_tmp");
    pendingGemIds.add(lockKey);

    const payload = { name, description, instructions };
    if (resolvedEditId) {
      gemsState.custom = gemsState.custom.map((g) =>
        g.id === resolvedEditId || g.gemId === resolvedEditId ? { ...g, ...payload } : g,
      );
    } else {
      gemsState.custom = [
        {
          id: tempId,
          gemId: tempId,
          ...payload,
          isBuiltIn: false,
          editable: true,
          deletable: true,
        },
        ...gemsState.custom,
      ];
    }
    render();

    try {
      const res = resolvedEditId
        ? await api.updateGem(resolvedEditId, payload)
        : await api.createGem(payload);
      const savedRaw = res?.gem || res?.item || res;
      const saved = normalizeGemItem(
        {
          id: savedRaw?.id || resolvedEditId || generateLocalId("gem"),
          gemId: savedRaw?.gemId || savedRaw?.id || resolvedEditId,
          ...payload,
          ...(savedRaw && typeof savedRaw === "object" ? savedRaw : {}),
          isBuiltIn: false,
        },
        false,
      );

      if (resolvedEditId) {
        const existsNow = gemsState.custom.some(
          (g) => g.id === resolvedEditId || g.gemId === resolvedEditId,
        );
        gemsState.custom = existsNow
          ? gemsState.custom.map((g) =>
              g.id === resolvedEditId || g.gemId === resolvedEditId ? saved : g,
            )
          : insertItemAt(gemsState.custom, saved, prevIndex);
      } else {
        const hasTemp = gemsState.custom.some((g) => g.id === tempId);
        gemsState.custom = hasTemp
          ? gemsState.custom.map((g) => (g.id === tempId ? saved : g))
          : [saved, ...gemsState.custom];
      }

      closeGemModal();
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      render();
      emitStateChange();
      return { ok: true, gem: saved };
    } catch (err) {
      // Per-item atomic rollback: restore only this Gem, keep concurrent successful writes
      if (resolvedEditId) {
        if (prevItem) {
          const existsNow = gemsState.custom.some(
            (g) => g.id === resolvedEditId || g.gemId === resolvedEditId,
          );
          gemsState.custom = existsNow
            ? gemsState.custom.map((g) =>
                g.id === resolvedEditId || g.gemId === resolvedEditId ? prevItem : g,
              )
            : insertItemAt(gemsState.custom, prevItem, prevIndex);
        }
      } else {
        gemsState.custom = gemsState.custom.filter((g) => g.id !== tempId);
      }
      const translated = translateLocalError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { ok: false, rolledBack: true, error: translated };
    } finally {
      pendingGemIds.delete(lockKey);
    }
  }

  async function deleteGem(id) {
    const targetId = normalizeText(id);
    if (!targetId) return { confirmed: false, ok: false };

    const builtInHit = gemsState.builtIn.find((g) => g.id === targetId || g.gemId === targetId);
    if (builtInHit) {
      return {
        confirmed: false,
        ok: false,
        error: new ApiError(UI_COPY.feedback.actionRollback, {
          status: 403,
          code: "FORBIDDEN",
        }),
      };
    }

    const customTarget = gemsState.custom.find((g) => g.id === targetId || g.gemId === targetId);
    if (!customTarget) {
      return { confirmed: false, ok: false };
    }
    const lockKey = customTarget.id;
    if (pendingGemIds.has(lockKey)) {
      return { confirmed: false, ok: false, busy: true };
    }

    pendingGemIds.add(lockKey);

    let confirmed = false;
    try {
      confirmed = Boolean(await overlays.confirmHighRiskAction("deleteGem"));
    } catch {
      confirmed = false;
    }

    if (!confirmed) {
      pendingGemIds.delete(lockKey);
      return { confirmed: false, ok: false };
    }

    const prevIndex = gemsState.custom.findIndex((g) => g.id === customTarget.id);
    const prevItem = prevIndex >= 0 ? { ...gemsState.custom[prevIndex] } : { ...customTarget };
    gemsState.custom = gemsState.custom.filter(
      (g) => g.id !== customTarget.id && g.gemId !== customTarget.gemId,
    );
    render();

    try {
      await api.deleteGem(customTarget.id);
      const currentActiveGem = store.getState().activeGemId;
      if (currentActiveGem === customTarget.id || currentActiveGem === customTarget.gemId) {
        store.setActiveGem(null);
      }
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      render();
      emitStateChange();
      return { confirmed: true, ok: true };
    } catch (err) {
      if (!gemsState.custom.some((g) => g.id === customTarget.id)) {
        gemsState.custom = insertItemAt(gemsState.custom, prevItem, prevIndex);
      }
      const translated = translateLocalError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { confirmed: true, ok: false, rolledBack: true, error: translated };
    } finally {
      pendingGemIds.delete(lockKey);
    }
  }

  function startChatWithGem(gemId) {
    const targetId = normalizeText(gemId);
    if (!targetId) return { ok: false, gemId: "" };
    const gem =
      gemsState.custom.find((g) => g.gemId === targetId || g.id === targetId) ||
      gemsState.builtIn.find((g) => g.gemId === targetId || g.id === targetId) ||
      null;
    const resolvedGemId = gem?.gemId || targetId;

    store.startNewConversation({ temporary: false });
    store.setActiveGem(resolvedGemId);
    store.setView("chat", { gemId: resolvedGemId });

    try {
      onStartGemChat?.({ gemId: resolvedGemId, gem });
    } catch {
      // Ignore external callback errors
    }
    emitStateChange();
    return { ok: true, gemId: resolvedGemId };
  }

  // ===== 2. Saved info =====
  async function loadSavedInfo({ force = false } = {}) {
    if (destroyed) return { ok: false, items: [] };
    if (savedInfoState.loaded && !force && !savedInfoState.error) {
      return { ok: true, items: cloneList(savedInfoState.items) };
    }

    const seq = ++viewSeq["saved-info"];
    savedInfoState.loading = true;
    savedInfoState.error = null;
    render();

    try {
      const res = await api.listSavedInfo();
      if (destroyed || seq !== viewSeq["saved-info"]) {
        return { ok: false, stale: true, items: [] };
      }
      const rawItems = Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
      savedInfoState.items = rawItems.map(normalizeSavedInfoItem).filter(Boolean);
      savedInfoState.loaded = true;
      savedInfoState.loading = false;
      savedInfoState.error = null;
      render();
      emitStateChange();
      return { ok: true, items: cloneList(savedInfoState.items) };
    } catch (err) {
      if (destroyed || seq !== viewSeq["saved-info"]) {
        return { ok: false, stale: true, items: [] };
      }
      const translated = translateLocalError(err, "saved-info");
      savedInfoState.loading = false;
      savedInfoState.error = translated;
      render();
      emitStateChange();
      return { ok: false, items: cloneList(savedInfoState.items), error: translated };
    }
  }

  function openSavedInfoModal(itemOrNull = null) {
    closeActiveModal();
    const editing = itemOrNull && typeof itemOrNull === "object" ? itemOrNull : null;
    activeModalOverlayId = SAVED_INFO_MODAL_OVERLAY_ID;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      const backdrop = doc.createElement("div");
      backdrop.className = "gem-ws-modal-backdrop";
      backdrop.setAttribute("data-overlay-backdrop", SAVED_INFO_MODAL_OVERLAY_ID);
      backdrop.setAttribute("data-saved-info-modal", editing ? "edit" : "create");

      const card = doc.createElement("div");
      card.className = "gem-ws-modal-card";
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");

      const header = doc.createElement("div");
      header.className = "gem-ws-modal-header";
      const titleEl = doc.createElement("h3");
      titleEl.className = "gem-ws-modal-title";
      titleEl.textContent = editing
        ? PERSONALIZATION_EXTENDED_COPY.editSavedInfo
        : UI_COPY.workspace.addSavedInfo;
      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "gem-ws-icon-btn";
      closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
      setIconHtml(closeBtn, Icons.close);
      closeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeSavedInfoModal();
      });
      header.appendChild(titleEl);
      header.appendChild(closeBtn);

      const form = doc.createElement("form");
      form.className = "gem-ws-modal-form";

      const textarea = doc.createElement("textarea");
      textarea.name = "content";
      textarea.className = "gem-ws-textarea";
      textarea.value = editing?.content || "";
      textarea.setAttribute("rows", "4");
      textarea.setAttribute("placeholder", "e.g. Reply in English by default; prefer TypeScript in code examples");
      textarea.setAttribute("data-saved-info-input", "true");

      const footer = doc.createElement("div");
      footer.className = "gem-ws-modal-footer";

      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gem-ws-btn gem-ws-btn--ghost";
      cancelBtn.textContent = UI_COPY.confirmToast.cancel;
      cancelBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeSavedInfoModal();
      });

      const saveBtn = doc.createElement("button");
      saveBtn.type = "submit";
      saveBtn.className = "gem-ws-btn gem-ws-btn--primary";
      saveBtn.textContent = UI_COPY.workspace.save;

      footer.appendChild(cancelBtn);
      footer.appendChild(saveBtn);
      form.appendChild(textarea);
      form.appendChild(footer);

      form.addEventListener("submit", (ev) => {
        ev.preventDefault?.();
        void submitSavedInfo(
          { content: textarea.value, enabled: editing ? editing.enabled : true },
          { id: editing?.id || null },
        );
      });

      card.appendChild(header);
      card.appendChild(form);
      backdrop.appendChild(card);
      const host = doc.body || containerEl;
      host?.appendChild?.(backdrop);
      activeModalBackdropEl = backdrop;
      backdropEl = backdrop;
      textarea.focus?.();
    }

    overlays?.register?.({
      id: SAVED_INFO_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: false,
      backdropEl,
      onClose: () => {
        activeModalOverlayId = "";
        if (activeModalBackdropEl) {
          activeModalBackdropEl.remove?.();
          activeModalBackdropEl = null;
        }
      },
    });
  }

  async function submitSavedInfo(formData = {}, { id = null } = {}) {
    const content = normalizeText(formData.content);
    if (!content) {
      return { ok: false, error: { message: "Please enter the saved info" } };
    }
    const targetId = normalizeText(id);
    const lockKey = targetId || "__create_saved_info__";
    if (pendingSavedInfoIds.has(lockKey)) return { ok: false, busy: true };

    const prevIndex = targetId
      ? savedInfoState.items.findIndex((it) => it.id === targetId)
      : -1;
    const prevItem = prevIndex >= 0 ? { ...savedInfoState.items[prevIndex] } : null;
    const tempId = targetId ? "" : generateLocalId("info_tmp");
    const enabled = formData.enabled === undefined ? true : Boolean(formData.enabled);
    const payload = { content, enabled, category: normalizeText(formData.category) || "preference" };

    pendingSavedInfoIds.add(lockKey);
    if (targetId) {
      savedInfoState.items = savedInfoState.items.map((it) =>
        it.id === targetId ? { ...it, ...payload } : it,
      );
    } else {
      savedInfoState.items = [{ id: tempId, ...payload }, ...savedInfoState.items];
    }
    render();

    try {
      const res = targetId
        ? await api.updateSavedInfo(targetId, payload)
        : await api.createSavedInfo(payload);
      const raw = res?.item || res?.savedInfo || res;
      const saved = normalizeSavedInfoItem({
        id: raw?.id || targetId || generateLocalId("info"),
        ...payload,
        ...(raw && typeof raw === "object" ? raw : {}),
      });

      if (targetId) {
        const existsNow = savedInfoState.items.some((it) => it.id === targetId);
        savedInfoState.items = existsNow
          ? savedInfoState.items.map((it) => (it.id === targetId ? saved : it))
          : insertItemAt(savedInfoState.items, saved, prevIndex);
      } else {
        const hasTemp = savedInfoState.items.some((it) => it.id === tempId);
        savedInfoState.items = hasTemp
          ? savedInfoState.items.map((it) => (it.id === tempId ? saved : it))
          : [saved, ...savedInfoState.items];
      }
      closeSavedInfoModal();
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      render();
      emitStateChange();
      return { ok: true, item: saved };
    } catch (err) {
      if (targetId) {
        if (prevItem) {
          const existsNow = savedInfoState.items.some((it) => it.id === targetId);
          savedInfoState.items = existsNow
            ? savedInfoState.items.map((it) => (it.id === targetId ? prevItem : it))
            : insertItemAt(savedInfoState.items, prevItem, prevIndex);
        }
      } else {
        savedInfoState.items = savedInfoState.items.filter((it) => it.id !== tempId);
      }
      const translated = translateLocalError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { ok: false, rolledBack: true, error: translated };
    } finally {
      pendingSavedInfoIds.delete(lockKey);
    }
  }

  async function toggleSavedInfo(id) {
    const targetId = normalizeText(id);
    if (!targetId || pendingSavedInfoIds.has(targetId)) {
      return { ok: false, busy: pendingSavedInfoIds.has(targetId) };
    }
    const existing = savedInfoState.items.find((it) => it.id === targetId);
    if (!existing) return { ok: false };

    const prevEnabled = existing.enabled;
    const nextEnabled = !prevEnabled;
    pendingSavedInfoIds.add(targetId);

    savedInfoState.items = savedInfoState.items.map((it) =>
      it.id === targetId ? { ...it, enabled: nextEnabled } : it,
    );
    render();

    try {
      const res = await api.updateSavedInfo(targetId, { enabled: nextEnabled });
      const raw = res?.item || res?.savedInfo || res;
      const resolvedEnabled = raw && typeof raw.enabled === "boolean" ? raw.enabled : nextEnabled;
      savedInfoState.items = savedInfoState.items.map((it) =>
        it.id === targetId ? { ...it, enabled: resolvedEnabled } : it,
      );
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      render();
      emitStateChange();
      return { ok: true, enabled: resolvedEnabled };
    } catch (err) {
      savedInfoState.items = savedInfoState.items.map((it) =>
        it.id === targetId ? { ...it, enabled: prevEnabled } : it,
      );
      const translated = translateLocalError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { ok: false, enabled: prevEnabled, rolledBack: true, error: translated };
    } finally {
      pendingSavedInfoIds.delete(targetId);
    }
  }

  async function deleteSavedInfo(id) {
    const targetId = normalizeText(id);
    if (!targetId || pendingSavedInfoIds.has(targetId)) {
      return { ok: false, busy: pendingSavedInfoIds.has(targetId) };
    }
    const prevIndex = savedInfoState.items.findIndex((it) => it.id === targetId);
    if (prevIndex < 0) return { ok: false };
    const prevItem = { ...savedInfoState.items[prevIndex] };

    // Follow the site-wide high-risk list: deleting a preference entry shows no high-risk confirmation; write failures roll back atomically
    pendingSavedInfoIds.add(targetId);
    savedInfoState.items = savedInfoState.items.filter((it) => it.id !== targetId);
    render();

    try {
      await api.deleteSavedInfo(targetId);
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      render();
      emitStateChange();
      return { ok: true };
    } catch (err) {
      if (!savedInfoState.items.some((it) => it.id === targetId)) {
        savedInfoState.items = insertItemAt(savedInfoState.items, prevItem, prevIndex);
      }
      const translated = translateLocalError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { ok: false, rolledBack: true, error: translated };
    } finally {
      pendingSavedInfoIds.delete(targetId);
    }
  }

  // ===== 3. Extensions =====
  async function loadExtensions({ force = false } = {}) {
    if (destroyed) return { ok: false, items: [] };
    if (extensionsState.loaded && !force && !extensionsState.error) {
      return { ok: true, items: cloneList(extensionsState.items) };
    }

    const seq = ++viewSeq.extensions;
    extensionsState.loading = true;
    extensionsState.error = null;
    render();

    try {
      const res = await api.listExtensions();
      if (destroyed || seq !== viewSeq.extensions) {
        return { ok: false, stale: true, items: [] };
      }
      const rawItems = Array.isArray(res?.items)
        ? res.items
        : Array.isArray(res?.extensions)
          ? res.extensions
          : Array.isArray(res)
            ? res
            : [];
      extensionsState.items = rawItems.map(normalizeExtensionItem).filter(Boolean);
      extensionsState.loaded = true;
      extensionsState.loading = false;
      extensionsState.error = null;
      render();
      emitStateChange();
      return { ok: true, items: cloneList(extensionsState.items) };
    } catch (err) {
      if (destroyed || seq !== viewSeq.extensions) {
        return { ok: false, stale: true, items: [] };
      }
      const translated = translateLocalError(err, "extensions");
      extensionsState.loading = false;
      extensionsState.error = translated;
      render();
      emitStateChange();
      return { ok: false, items: cloneList(extensionsState.items), error: translated };
    }
  }

  async function toggleExtension(id, nextEnabled) {
    const targetId = normalizeText(id);
    if (!targetId) {
      return { ok: false, busy: false };
    }
    const existing = extensionsState.items.find(
      (it) => it.id === targetId || it.key === targetId.toLowerCase(),
    );
    if (!existing) return { ok: false };

    const lockKey = existing.id;
    if (pendingExtensionIds.has(lockKey)) {
      return { ok: false, busy: true };
    }

    const prevEnabled = existing.enabled;
    const targetEnabled = nextEnabled !== undefined ? Boolean(nextEnabled) : !prevEnabled;

    pendingExtensionIds.add(lockKey);
    extensionsState.items = extensionsState.items.map((it) =>
      it.id === lockKey ? { ...it, enabled: targetEnabled } : it,
    );
    render();

    try {
      const res = await api.toggleExtension(lockKey, targetEnabled);
      const raw = res?.extension || res?.item || res;
      const resolvedEnabled = raw && typeof raw.enabled === "boolean" ? raw.enabled : targetEnabled;
      extensionsState.items = extensionsState.items.map((it) =>
        it.id === lockKey ? { ...it, enabled: resolvedEnabled } : it,
      );
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      render();
      emitStateChange();
      return { ok: true, enabled: resolvedEnabled };
    } catch (err) {
      extensionsState.items = extensionsState.items.map((it) =>
        it.id === lockKey ? { ...it, enabled: prevEnabled } : it,
      );
      const translated = translateLocalError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { ok: false, enabled: prevEnabled, rolledBack: true, error: translated };
    } finally {
      pendingExtensionIds.delete(lockKey);
    }
  }

  function resolveGemAccent(gem, idx = 0) {
    const rawColor = normalizeText(gem?.color || "").toLowerCase();
    const id = normalizeText(gem?.gemId || gem?.id || "").toLowerCase();
    if (rawColor === "blue" || id.includes("chess") || id.includes("code")) {
      return { tone: "blue", svg: Icons.code || Icons.sparkleOutline };
    }
    if (rawColor === "amber" || id.includes("story") || id.includes("book")) {
      return { tone: "amber", svg: Icons.sparkleOutline };
    }
    if (rawColor === "pink" || id.includes("brain") || id.includes("idea")) {
      return { tone: "pink", svg: Icons.bolt || Icons.sparkleOutline };
    }
    if (rawColor === "rose" || id.includes("career") || id.includes("coach")) {
      return { tone: "rose", svg: Icons.learning || Icons.sparkleOutline };
    }
    const palette = ["blue", "amber", "pink", "rose"];
    return { tone: palette[idx % palette.length], svg: Icons.sparkleOutline };
  }

  function resolveExtensionBadgeSvg(ext) {
    const k = `${ext?.key || ""} ${ext?.name || ""}`.toLowerCase();
    if (k.includes("gmail") || k.includes("mail")) return Icons.gmailMini;
    if (k.includes("calendar")) return Icons.calendarMini;
    if (k.includes("map") || k.includes("flight") || k.includes("hotel")) return Icons.mapsMini;
    if (k.includes("youtube") || k.includes("video")) return Icons.video;
    if (k.includes("music")) return Icons.music;
    if (k.includes("workspace") || k.includes("drive") || k.includes("google")) return Icons.googleG;
    if (k.includes("github") || k.includes("code")) return Icons.code;
    return Icons.hubNodes;
  }

  // ===== View rendering =====
  function createHeader(titleText, actionBtnSpec = null, subtitleText = "") {
    const header = doc.createElement("header");
    header.className = "gem-ws-view-header";

    const left = doc.createElement("div");
    left.className = "gem-ws-view-header-left";

    const backBtn = doc.createElement("button");
    backBtn.type = "button";
    backBtn.className = "gem-ws-btn gem-ws-btn--ghost gem-ws-back-btn";
    backBtn.setAttribute("data-view-back", "true");
    backBtn.textContent = UI_COPY.workspace.back;
    backBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      if (typeof onBack === "function") onBack();
      else store.setView("chat");
    });

    const titleStack = doc.createElement("div");
    titleStack.className = "gem-ws-view-title-stack";

    const heading = doc.createElement("h2");
    heading.className = "gem-ws-view-title";
    heading.textContent = titleText;
    titleStack.appendChild(heading);

    if (subtitleText) {
      const sub = doc.createElement("p");
      sub.className = "gem-ws-view-subtitle";
      sub.textContent = subtitleText;
      titleStack.appendChild(sub);
    }

    left.appendChild(backBtn);
    left.appendChild(titleStack);
    header.appendChild(left);

    if (actionBtnSpec && actionBtnSpec.label) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = actionBtnSpec.variant === "tonal"
        ? "gem-ws-btn gem-ws-btn--tonal"
        : "gem-ws-btn gem-ws-btn--primary";
      if (actionBtnSpec.attr) btn.setAttribute(actionBtnSpec.attr, "true");
      btn.textContent = actionBtnSpec.label;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        actionBtnSpec.onClick?.();
      });
      header.appendChild(btn);
    }

    return header;
  }

  function createErrorStrip(errObj, onRetry) {
    if (!errObj) return null;
    const strip = doc.createElement("div");
    strip.className = "gem-ws-error-strip";
    strip.setAttribute("role", "alert");
    strip.setAttribute("data-view-error", "true");

    const msg = doc.createElement("span");
    msg.className = "gem-ws-error-text";
    msg.textContent = errObj.message || UI_COPY.feedback.serviceUnavailable;

    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "gem-ws-retry-btn";
    btn.setAttribute("data-view-retry", "true");
    btn.textContent = UI_COPY.feedback.clickToRetry;
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      onRetry?.();
    });

    strip.appendChild(msg);
    strip.appendChild(btn);
    return strip;
  }

  function renderGemsView(shell) {
    shell.appendChild(
      createHeader(
        UI_COPY.nav.gems,
        {
          label: UI_COPY.workspace.createGem,
          attr: "data-gems-create",
          onClick: () => openGemModal(null),
        },
        "Create custom AI expert instructions and background knowledge so repetitive tasks start in character with one click.",
      ),
    );

    const errStrip = createErrorStrip(gemsState.error, () => void loadGems({ force: true }));
    if (errStrip) shell.appendChild(errStrip);

    // Built-in Gems section (rendered only when built-in Gems exist, avoiding an empty grid; pure SVG, zero img)
    if (gemsState.builtIn.length > 0) {
      const builtInSec = doc.createElement("section");
      builtInSec.className = "gem-ws-section";
      builtInSec.setAttribute("data-gems-section", "built-in");
      const builtInTitle = doc.createElement("h3");
      builtInTitle.className = "gem-ws-section-heading";
      builtInTitle.textContent = PERSONALIZATION_EXTENDED_COPY.builtInSection;
      builtInSec.appendChild(builtInTitle);

      const builtInGrid = doc.createElement("div");
      builtInGrid.className = "gem-ws-gem-grid gem-ws-gem-grid--builtin";
      gemsState.builtIn.forEach((gem, idx) => {
        const accent = resolveGemAccent(gem, idx);
        const card = doc.createElement("article");
        card.className = `gem-ws-card gem-ws-gem-card gem-ws-gem-card--${accent.tone}`;
        card.setAttribute("data-gem-id", gem.gemId);
        card.setAttribute("data-gem-builtin", "true");

        const iconBadge = doc.createElement("span");
        iconBadge.className = `gem-ws-gem-badge gem-ws-gem-badge--${accent.tone}`;
        setIconHtml(iconBadge, accent.svg);

        const h4 = doc.createElement("h4");
        h4.className = "gem-ws-card-title";
        h4.textContent = gem.name;
        const desc = doc.createElement("p");
        desc.className = "gem-ws-card-desc";
        desc.textContent = gem.description || gem.instructions;

        const actions = doc.createElement("div");
        actions.className = "gem-ws-card-actions";
        const chatBtn = doc.createElement("button");
        chatBtn.type = "button";
        chatBtn.className = "gem-ws-btn gem-ws-btn--tonal";
        chatBtn.setAttribute("data-gem-start-chat", gem.gemId);
        chatBtn.textContent = PERSONALIZATION_EXTENDED_COPY.useGemChat;
        chatBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          startChatWithGem(gem.gemId);
        });
        actions.appendChild(chatBtn);

        card.appendChild(iconBadge);
        card.appendChild(h4);
        card.appendChild(desc);
        card.appendChild(actions);
        builtInGrid.appendChild(card);
      });
      builtInSec.appendChild(builtInGrid);
      shell.appendChild(builtInSec);
    }

    // Custom Gems section
    const customSec = doc.createElement("section");
    customSec.className = "gem-ws-section";
    customSec.setAttribute("data-gems-section", "custom");
    const customTitle = doc.createElement("h3");
    customTitle.className = "gem-ws-section-heading";
    customTitle.textContent = PERSONALIZATION_EXTENDED_COPY.customSection;
    customSec.appendChild(customTitle);

    if (gemsState.custom.length === 0 && !gemsState.loading) {
      const empty = renderWorkspaceEmptyState(doc, {
        emptyKey: "noGems",
        actionLabel: UI_COPY.workspace.createGem,
        onAction: () => openGemModal(null),
      });
      if (empty) customSec.appendChild(empty);
    } else {
      const customGrid = doc.createElement("div");
      customGrid.className = "gem-ws-gem-grid";
      gemsState.custom.forEach((gem, idx) => {
        const accent = resolveGemAccent(gem, idx);
        const card = doc.createElement("article");
        card.className = "gem-ws-card gem-ws-gem-card";
        card.setAttribute("data-gem-id", gem.gemId);
        card.setAttribute("data-gem-builtin", "false");

        const iconBadge = doc.createElement("span");
        iconBadge.className = `gem-ws-gem-badge gem-ws-gem-badge--${accent.tone}`;
        setIconHtml(iconBadge, accent.svg);

        const h4 = doc.createElement("h4");
        h4.className = "gem-ws-card-title";
        h4.textContent = gem.name;
        const desc = doc.createElement("p");
        desc.className = "gem-ws-card-desc";
        desc.textContent = gem.description || gem.instructions;

        const actions = doc.createElement("div");
        actions.className = "gem-ws-card-actions";

        const chatBtn = doc.createElement("button");
        chatBtn.type = "button";
        chatBtn.className = "gem-ws-btn gem-ws-btn--primary";
        chatBtn.setAttribute("data-gem-start-chat", gem.gemId);
        chatBtn.textContent = PERSONALIZATION_EXTENDED_COPY.useGemChat;
        chatBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          startChatWithGem(gem.gemId);
        });

        const editBtn = doc.createElement("button");
        editBtn.type = "button";
        editBtn.className = "gem-ws-btn gem-ws-btn--ghost";
        editBtn.setAttribute("data-gem-edit", gem.id);
        editBtn.textContent = UI_COPY.workspace.edit;
        editBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          openGemModal(gem);
        });

        const delBtn = doc.createElement("button");
        delBtn.type = "button";
        delBtn.className = "gem-ws-btn gem-ws-btn--danger";
        delBtn.setAttribute("data-gem-delete", gem.id);
        delBtn.setAttribute("aria-label", `Delete ${gem.name}`);
        delBtn.disabled = pendingGemIds.has(gem.id);
        setIconHtml(delBtn, Icons.trash);
        delBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          void deleteGem(gem.id);
        });

        actions.appendChild(chatBtn);
        actions.appendChild(editBtn);
        actions.appendChild(delBtn);

        card.appendChild(iconBadge);
        card.appendChild(h4);
        card.appendChild(desc);
        card.appendChild(actions);
        customGrid.appendChild(card);
      });
      customSec.appendChild(customGrid);
    }

    shell.appendChild(customSec);
  }

  function renderSavedInfoView(shell) {
    shell.appendChild(
      createHeader(
        UI_COPY.nav.savedInfo,
        {
          label: UI_COPY.workspace.addSavedInfo,
          attr: "data-saved-info-add",
          onClick: () => openSavedInfoModal(null),
        },
        "Share your work background and reply preferences so Gemini gives better-fitting answers in every chat.",
      ),
    );

    const errStrip = createErrorStrip(savedInfoState.error, () => void loadSavedInfo({ force: true }));
    if (errStrip) shell.appendChild(errStrip);

    if (savedInfoState.items.length === 0 && !savedInfoState.loading) {
      const empty = renderWorkspaceEmptyState(doc, {
        emptyKey: "noSavedInfo",
        actionLabel: UI_COPY.workspace.addSavedInfo,
        onAction: () => openSavedInfoModal(null),
      });
      if (empty) shell.appendChild(empty);
      return;
    }

    const list = doc.createElement("div");
    list.className = "gem-ws-saved-list";

    for (const item of savedInfoState.items) {
      const row = doc.createElement("article");
      row.className = item.enabled ? "gem-ws-saved-row" : "gem-ws-saved-row is-disabled";
      row.setAttribute("data-saved-info-id", item.id);
      row.setAttribute("data-enabled", item.enabled ? "true" : "false");

      const body = doc.createElement("div");
      body.className = "gem-ws-saved-body";
      const contentEl = doc.createElement("p");
      contentEl.className = "gem-ws-saved-text";
      contentEl.textContent = item.content;
      const statusEl = doc.createElement("span");
      statusEl.className = item.enabled ? "gem-ws-badge gem-ws-badge--active" : "gem-ws-badge";
      statusEl.textContent = item.enabled ? UI_COPY.workspace.enabled : UI_COPY.workspace.disabled;
      body.appendChild(contentEl);
      body.appendChild(statusEl);

      const actions = doc.createElement("div");
      actions.className = "gem-ws-row-actions";

      const toggleBtn = doc.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = item.enabled ? "gem-ws-switch is-on" : "gem-ws-switch";
      toggleBtn.setAttribute("role", "switch");
      toggleBtn.setAttribute("aria-checked", item.enabled ? "true" : "false");
      toggleBtn.setAttribute("data-saved-info-toggle", item.id);
      toggleBtn.disabled = pendingSavedInfoIds.has(item.id);
      toggleBtn.textContent = item.enabled ? UI_COPY.workspace.enabled : UI_COPY.workspace.disabled;
      toggleBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void toggleSavedInfo(item.id);
      });

      const editBtn = doc.createElement("button");
      editBtn.type = "button";
      editBtn.className = "gem-ws-btn gem-ws-btn--ghost";
      editBtn.setAttribute("data-saved-info-edit", item.id);
      editBtn.textContent = UI_COPY.workspace.edit;
      editBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        openSavedInfoModal(item);
      });

      const delBtn = doc.createElement("button");
      delBtn.type = "button";
      delBtn.className = "gem-ws-btn gem-ws-btn--ghost";
      delBtn.setAttribute("data-saved-info-delete", item.id);
      delBtn.setAttribute("aria-label", "Remove saved info");
      delBtn.disabled = pendingSavedInfoIds.has(item.id);
      setIconHtml(delBtn, Icons.trash);
      delBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void deleteSavedInfo(item.id);
      });

      actions.appendChild(toggleBtn);
      actions.appendChild(editBtn);
      actions.appendChild(delBtn);

      row.appendChild(body);
      row.appendChild(actions);
      list.appendChild(row);
    }

    shell.appendChild(list);
  }

  function renderExtensionsView(shell) {
    shell.appendChild(
      createHeader(
        UI_COPY.nav.extensions,
        {
          label: UI_COPY.workspace.refreshNow,
          attr: "data-extensions-refresh",
          variant: "tonal",
          onClick: () => void loadExtensions({ force: true }),
        },
        "Connect the Google apps and productivity tools you use so Gemini can pull live information and help get things done.",
      ),
    );

    const errStrip = createErrorStrip(extensionsState.error, () => void loadExtensions({ force: true }));
    if (errStrip) shell.appendChild(errStrip);

    if (extensionsState.items.length === 0 && !extensionsState.loading) {
      const emptyCard = doc.createElement("div");
      emptyCard.className = "gem-ws-empty-card";
      emptyCard.setAttribute("data-empty-state", "noExtensions");

      const iconBox = doc.createElement("div");
      iconBox.className = "gem-ws-empty-icon";
      setIconHtml(iconBox, Icons.hubNodes);

      const msgEl = doc.createElement("p");
      msgEl.className = "gem-ws-empty-message";
      msgEl.textContent = "No extensions available to configure yet; refresh now to load the list";

      const actionBtn = doc.createElement("button");
      actionBtn.type = "button";
      actionBtn.className = "gem-ws-btn gem-ws-btn--primary gem-ws-empty-action";
      actionBtn.setAttribute("data-empty-action", "noExtensions");
      actionBtn.textContent = UI_COPY.workspace.refreshNow;
      actionBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void loadExtensions({ force: true });
      });

      emptyCard.appendChild(iconBox);
      emptyCard.appendChild(msgEl);
      emptyCard.appendChild(actionBtn);
      shell.appendChild(emptyCard);
      return;
    }

    const grid = doc.createElement("div");
    grid.className = "gem-ws-ext-grid";

    for (const ext of extensionsState.items) {
      const card = doc.createElement("article");
      card.className = "gem-ws-card gem-ws-ext-card";
      card.setAttribute("data-extension-id", ext.id);
      card.setAttribute("data-enabled", ext.enabled ? "true" : "false");

      const top = doc.createElement("div");
      top.className = "gem-ws-ext-head";

      const brandWrap = doc.createElement("div");
      brandWrap.className = "gem-ws-ext-brand";
      const brandIcon = doc.createElement("span");
      brandIcon.className = "gem-ws-ext-icon-box";
      setIconHtml(brandIcon, resolveExtensionBadgeSvg(ext));

      const meta = doc.createElement("div");
      meta.className = "gem-ws-ext-meta";
      const nameEl = doc.createElement("h4");
      nameEl.className = "gem-ws-card-title";
      nameEl.textContent = ext.name;
      const providerEl = doc.createElement("span");
      providerEl.className = "gem-ws-meta-sub";
      providerEl.textContent = ext.provider;
      meta.appendChild(nameEl);
      meta.appendChild(providerEl);
      brandWrap.appendChild(brandIcon);
      brandWrap.appendChild(meta);

      const toggleBtn = doc.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = ext.enabled ? "gem-ws-switch is-on" : "gem-ws-switch";
      toggleBtn.setAttribute("role", "switch");
      toggleBtn.setAttribute("aria-checked", ext.enabled ? "true" : "false");
      toggleBtn.setAttribute("data-extension-toggle", ext.id);
      toggleBtn.disabled = pendingExtensionIds.has(ext.id);
      toggleBtn.textContent = ext.enabled ? UI_COPY.workspace.enabled : UI_COPY.workspace.disabled;
      toggleBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void toggleExtension(ext.id);
      });

      top.appendChild(brandWrap);
      top.appendChild(toggleBtn);

      const desc = doc.createElement("p");
      desc.className = "gem-ws-card-desc";
      desc.textContent = ext.description;

      card.appendChild(top);
      card.appendChild(desc);
      grid.appendChild(card);
    }

    shell.appendChild(grid);
  }

  function render() {
    if (destroyed || !containerEl || !doc || typeof doc.createElement !== "function") return;
    containerEl.innerHTML = "";

    const shell = doc.createElement("section");
    shell.className = "gem-ws-view-shell";
    shell.setAttribute("data-personalization-view", activeView);

    if (activeView === "gems") renderGemsView(shell);
    else if (activeView === "saved-info") renderSavedInfoView(shell);
    else if (activeView === "extensions") renderExtensionsView(shell);

    containerEl.appendChild(shell);
  }

  async function loadCurrentView({ force = false } = {}) {
    if (activeView === "gems") return loadGems({ force });
    if (activeView === "saved-info") return loadSavedInfo({ force });
    if (activeView === "extensions") return loadExtensions({ force });
    return { ok: true };
  }

  async function setView(view) {
    if (destroyed) return;
    activeView = normalizePersonalizationView(view);
    render();
    emitStateChange();
    if (autoLoad) {
      await loadCurrentView({ force: false });
    }
  }

  async function mount(nextContainer = null, view = null) {
    if (destroyed) return;
    if (nextContainer) containerEl = nextContainer;
    if (view) activeView = normalizePersonalizationView(view);

    if (!unsubscribeStore) {
      unsubscribeStore = store.subscribe((nextState) => {
        if (destroyed) return;
        const v = nextState.view;
        if (v === "personalization" || PERSONALIZATION_VIEWS.includes(v)) {
          const normalized = normalizePersonalizationView(v);
          const changed = normalized !== activeView;
          activeView = normalized;
          render();
          if (changed && autoLoad) {
            void loadCurrentView({ force: false });
          }
        }
      });
    }

    mounted = true;
    render();
    if (autoLoad) {
      await loadCurrentView({ force: false });
    }
  }

  function getState() {
    return Object.freeze({
      mounted,
      destroyed,
      view: activeView,
      gems: Object.freeze({
        builtIn: cloneList(gemsState.builtIn),
        custom: cloneList(gemsState.custom),
        loading: gemsState.loading,
        loaded: gemsState.loaded,
        error: gemsState.error ? { ...gemsState.error } : null,
      }),
      savedInfo: Object.freeze({
        items: cloneList(savedInfoState.items),
        loading: savedInfoState.loading,
        loaded: savedInfoState.loaded,
        error: savedInfoState.error ? { ...savedInfoState.error } : null,
      }),
      extensions: Object.freeze({
        items: cloneList(extensionsState.items),
        loading: extensionsState.loading,
        loaded: extensionsState.loaded,
        error: extensionsState.error ? { ...extensionsState.error } : null,
      }),
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    viewSeq.gems += 1;
    viewSeq["saved-info"] += 1;
    viewSeq.extensions += 1;
    closeActiveModal();
    if (unsubscribeStore) {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    if (containerEl) {
      containerEl.innerHTML = "";
    }
  }

  return {
    mount,
    setView,
    render,
    loadGems,
    openGemModal,
    closeGemModal,
    submitGemForm,
    deleteGem,
    startChatWithGem,
    loadSavedInfo,
    openSavedInfoModal,
    closeSavedInfoModal,
    submitSavedInfo,
    toggleSavedInfo,
    deleteSavedInfo,
    loadExtensions,
    toggleExtension,
    getState,
    destroy,
  };
}
