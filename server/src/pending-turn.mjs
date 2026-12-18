// In-flight turn recovery: while a stream job is still generating, history
// sources (local cache / upstream extraction / clean timeline) may not yet
// contain the latest user message — it is only persisted after the send
// completes. Serving those turns as-is makes the user's message vanish when
// they leave and return mid-generation. Re-inject the pending user turn
// (prompt + attachments) from the live job so recovery is complete.
export function ensurePendingUserTurn(turns, job) {
  const list = Array.isArray(turns) ? turns : [];
  if (!job || job.done || job.stopping) return list;
  const prompt = String(job.prompt || "").trim();
  const attachments = Array.isArray(job.attachmentsMeta) ? job.attachmentsMeta : [];
  if (!prompt && attachments.length === 0) return list;

  const lastUser = [...list].reverse().find((t) => t?.role === "user") || null;
  const last = list.length > 0 ? list[list.length - 1] : null;
  const alreadyThere =
    lastUser &&
    String(lastUser.markdown || "").trim() === prompt &&
    // The pending turn is the tail (optionally followed by a streaming
    // model turn), not an identical older message.
    (last === lastUser || last?.role === "model");
  if (alreadyThere) {
    if (
      attachments.length > 0 &&
      (!Array.isArray(lastUser.userAttachments) || lastUser.userAttachments.length === 0)
    ) {
      return list.map((t) =>
        t === lastUser
          ? { ...t, userAttachments: attachments.map(toUserAttachment), attachmentsMeta: attachments }
          : t,
      );
    }
    return list;
  }

  const userTurn = {
    turnIndex: list.length,
    role: "user",
    markdown: prompt,
    userAttachments: attachments.map(toUserAttachment),
    ...(attachments.length > 0 ? { attachmentsMeta: attachments } : {}),
    pending: true,
    turnActions: { canEdit: true },
  };
  // Insert before a trailing streaming model turn so order stays user->model.
  if (last?.role === "model" && (last.isStreaming || !String(last.markdown || "").trim())) {
    return [...list.slice(0, -1), userTurn, { ...last, turnIndex: list.length + 1 }];
  }
  return [...list, userTurn];
}

function toUserAttachment(a) {
  return {
    mediaId: "",
    kind: String(a?.kind || "file"),
    name: String(a?.name || "attachment"),
    mimeType: String(a?.mimeType || "application/octet-stream"),
    size: Number(a?.size) || null,
    streamUrl: "",
  };
}
