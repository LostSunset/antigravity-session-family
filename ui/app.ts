import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

interface SessionNode {
  conversation_id: string;
  parent_id: string | null;
  root_id: string;
  kind: "main" | "side" | "btw" | "fork";
  alias: string | null;
  title: string;
  summary: string;
  display_title: string;
  lineage_detached: boolean;
  archived: boolean;
  run_state: string;
  unread_count: number;
  updated_at: number;
  children?: SessionNode[];
}

interface Receipt {
  message_id: string;
  from_id: string;
  from_name: string | null;
  to_id: string;
  raw_body: string;
  status: string;
  created_at: number;
}

interface TreeSnapshot {
  currentConversationId: string | null;
  currentProjectId: string | null;
  syncStatus: { synced: boolean; error: string | null; liveCount: number };
  totalCount: number;
  roots: SessionNode[];
  flat: SessionNode[];
  receipts: Receipt[];
}

const app = new App({ name: "Session Family", version: "1.0.0" }, {});

let snapshot: TreeSnapshot | null = null;
let collapsed = new Set<string>();
let draggedId: string | null = null;
let searchQuery = "";
let includeArchived = false;
let canSendMessage = false;

const treeContainer = document.getElementById("treeContainer")!;
const rootDropzone = document.getElementById("rootDropzone")!;
const syncPill = document.getElementById("syncPill")!;
const searchInput = document.getElementById("searchInput") as HTMLInputElement;
const showArchivedCb = document.getElementById("showArchived") as HTMLInputElement;
const refreshBtn = document.getElementById("refreshBtn")!;
const receiptsToggle = document.getElementById("receiptsToggle")!;
const receiptsList = document.getElementById("receiptsList")!;
const receiptsCount = document.getElementById("receiptsCount")!;
const ctxMenu = document.getElementById("ctxMenu")!;
const modalBackdrop = document.getElementById("modalBackdrop")!;
const modalBox = document.getElementById("modalBox")!;
const toastEl = document.getElementById("toast")!;

let toastTimer: number | null = null;
function showToast(msg: string, isError = false) {
  toastEl.textContent = msg;
  toastEl.className = "toast show" + (isError ? " error" : "");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.className = "toast";
  }, 2800);
}

function escapeHtml(s: string): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isDescendant(candidateDescendantId: string, ancestorId: string): boolean {
  if (!snapshot) return false;
  const map = new Map(snapshot.flat.map((s) => [s.conversation_id, s]));
  let cur = map.get(candidateDescendantId);
  const seen = new Set<string>();
  for (let i = 0; i < 32 && cur && cur.parent_id && !cur.lineage_detached; i++) {
    if (cur.parent_id === ancestorId) return true;
    if (seen.has(cur.parent_id)) break;
    seen.add(cur.parent_id);
    cur = map.get(cur.parent_id);
  }
  return false;
}

function getTitleById(id: string): string {
  const s = snapshot?.flat.find((x) => x.conversation_id === id);
  return s ? s.display_title : id.slice(0, 8);
}

function filterTree(nodes: SessionNode[], q: string): SessionNode[] {
  if (!q) return nodes;
  const lower = q.toLowerCase();
  const out: SessionNode[] = [];
  for (const n of nodes) {
    const filteredChildren = filterTree(n.children || [], q);
    const matches =
      n.display_title.toLowerCase().includes(lower) ||
      n.conversation_id.toLowerCase().includes(lower) ||
      (n.alias || "").toLowerCase().includes(lower) ||
      n.kind.toLowerCase().includes(lower);
    if (matches || filteredChildren.length > 0) {
      out.push({ ...n, children: filteredChildren });
    }
  }
  return out;
}

function render() {
  if (!snapshot) {
    treeContainer.innerHTML = `<div class="empty-state">尚未取得對話資料，請點右上角重新整理。</div>`;
    return;
  }

  // Sync status pill
  if (snapshot.syncStatus.synced) {
    syncPill.className = "pill ok";
    syncPill.textContent = `● 已同步 (${snapshot.totalCount})`;
  } else {
    syncPill.className = "pill warn";
    syncPill.textContent = `● 本地模式 (${snapshot.totalCount})`;
    syncPill.title = snapshot.syncStatus.error || "ConversationService offline";
  }

  const filteredRoots = filterTree(snapshot.roots, searchQuery.trim());
  if (filteredRoots.length === 0) {
    treeContainer.innerHTML = `<div class="empty-state">目前沒有符合條件的對話。<br/>在 Antigravity 開啟對話或點重新整理後即可在此拖拉/右鍵管理主子關係。</div>`;
  } else {
    treeContainer.innerHTML = "";
    for (const root of filteredRoots) {
      treeContainer.appendChild(renderNodeBranch(root));
    }
  }

  // Receipts
  const recs = snapshot.receipts || [];
  receiptsCount.textContent = String(recs.length);
  if (recs.length === 0) {
    receiptsList.innerHTML = `<div style="font-size:11.5px;color:var(--text-3);padding-top:6px;">尚無跨對話訊息記錄。右鍵任一對話可發送跨對話訊息。</div>`;
  } else {
    receiptsList.innerHTML = recs
      .map((r) => {
        const fromLabel = escapeHtml(r.from_name || getTitleById(r.from_id));
        const toLabel = escapeHtml(getTitleById(r.to_id));
        const time = new Date(r.created_at).toLocaleTimeString();
        const statusColor =
          r.status === "replied"
            ? "#22c55e"
            : r.status === "read" || r.status === "delivered"
            ? "#38bdf8"
            : "#fbbf24";
        return `<div class="receipt-item">
          <div class="receipt-head">
            <span>${fromLabel} → ${toLabel}</span>
            <span style="color:${statusColor};font-weight:600;">${escapeHtml(r.status)} · ${time}</span>
          </div>
          <div style="white-space:pre-wrap;word-break:break-word;">${escapeHtml(r.raw_body.slice(0, 180))}</div>
        </div>`;
      })
      .join("");
  }
}

function renderNodeBranch(node: SessionNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "tree-group";

  const hasChildren = (node.children?.length || 0) > 0;
  const isCollapsed = collapsed.has(node.conversation_id);
  const isCurrent = snapshot?.currentConversationId === node.conversation_id;
  const isRunning = node.run_state === "RUN_STATE_RUNNING";

  const row = document.createElement("div");
  row.className = `node-row${isCurrent ? " is-current" : ""}`;
  row.draggable = true;
  row.dataset.id = node.conversation_id;

  const shortId = node.conversation_id.slice(0, 8);
  const aliasHtml = node.alias ? `<span>@${escapeHtml(node.alias)}</span>` : "";
  const unreadHtml =
    node.unread_count > 0
      ? `<span class="unread-badge" title="未讀跨對話訊息/回報">${node.unread_count}</span>`
      : "";

  row.innerHTML = `
    <span class="drag-handle" title="拖曳以變更主子關係">⋮⋮</span>
    <span class="chevron${hasChildren ? "" : " empty"}">${isCollapsed ? "▸" : "▾"}</span>
    <span class="run-dot${isRunning ? " running" : ""}" title="${escapeHtml(node.run_state)}"></span>
    <span class="kind-badge kind-${node.kind}">${node.kind}</span>
    <div class="node-main">
      <div class="node-title" title="${escapeHtml(node.display_title)}">${escapeHtml(node.display_title)}</div>
      <div class="node-meta">
        <span>#${escapeHtml(shortId)}</span>
        ${aliasHtml}
        ${isCurrent ? `<span style="color:var(--accent);font-weight:600;">目前對話</span>` : ""}
        ${node.archived ? `<span>已封存</span>` : ""}
      </div>
    </div>
    ${unreadHtml}
    <button class="menu-btn" title="更多操作（或直接按右鍵）">⋯</button>
  `;

  // Expand / collapse chevron
  const chev = row.querySelector(".chevron")!;
  chev.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!hasChildren) return;
    if (collapsed.has(node.conversation_id)) collapsed.delete(node.conversation_id);
    else collapsed.add(node.conversation_id);
    render();
  });

  // "..." button opens context menu
  const menuBtn = row.querySelector(".menu-btn")!;
  menuBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const rect = (menuBtn as HTMLElement).getBoundingClientRect();
    openContextMenu(node, rect.right, rect.bottom + 4);
  });

  // Right-click opens context menu
  row.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    openContextMenu(node, ev.clientX, ev.clientY);
  });

  // Drag & Drop handlers
  row.addEventListener("dragstart", (ev) => {
    draggedId = node.conversation_id;
    row.classList.add("dragging");
    rootDropzone.classList.add("active-drag");
    ev.dataTransfer?.setData("text/plain", node.conversation_id);
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
  });

  row.addEventListener("dragend", () => {
    draggedId = null;
    row.classList.remove("dragging");
    rootDropzone.classList.remove("active-drag", "drag-over");
    document
      .querySelectorAll(".node-row.drop-target, .node-row.drop-invalid")
      .forEach((el) => el.classList.remove("drop-target", "drop-invalid"));
  });

  row.addEventListener("dragover", (ev) => {
    if (!draggedId || draggedId === node.conversation_id) return;
    ev.preventDefault();
    const invalid = isDescendant(node.conversation_id, draggedId);
    row.classList.toggle("drop-invalid", invalid);
    row.classList.toggle("drop-target", !invalid);
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = invalid ? "none" : "move";
  });

  row.addEventListener("dragleave", () => {
    row.classList.remove("drop-target", "drop-invalid");
  });

  row.addEventListener("drop", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    row.classList.remove("drop-target", "drop-invalid");
    const sourceId = draggedId || ev.dataTransfer?.getData("text/plain");
    if (!sourceId || sourceId === node.conversation_id) return;
    if (isDescendant(node.conversation_id, sourceId)) {
      showToast("不能把父對話拖進自己的子孫對話裡（會造成循環）", true);
      return;
    }
    await callAppTool("app_set_parent", {
      child_id: sourceId,
      parent_id: node.conversation_id,
      kind: "side",
    });
    showToast(`已將「${getTitleById(sourceId)}」設為「${node.display_title}」的子對話`);
  });

  group.appendChild(row);

  if (hasChildren && !isCollapsed) {
    const childWrap = document.createElement("div");
    childWrap.className = "tree-children";
    for (const ch of node.children!) {
      childWrap.appendChild(renderNodeBranch(ch));
    }
    group.appendChild(childWrap);
  }

  return group;
}

// Top Root Dropzone: drag any child here to promote to Main Conversation
rootDropzone.addEventListener("dragover", (ev) => {
  if (!draggedId) return;
  ev.preventDefault();
  rootDropzone.classList.add("drag-over");
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
});
rootDropzone.addEventListener("dragleave", () => {
  rootDropzone.classList.remove("drag-over");
});
rootDropzone.addEventListener("drop", async (ev) => {
  ev.preventDefault();
  rootDropzone.classList.remove("drag-over", "active-drag");
  const sourceId = draggedId || ev.dataTransfer?.getData("text/plain");
  if (!sourceId) return;
  await callAppTool("app_detach", { conversation_id: sourceId });
  showToast(`已將「${getTitleById(sourceId)}」升級為獨立主對話`);
});

// ---------------- Context Menu ----------------

function closeContextMenu() {
  ctxMenu.classList.remove("open");
}

function openContextMenu(node: SessionNode, x: number, y: number) {
  const isChild = Boolean(node.parent_id && !node.lineage_detached);
  ctxMenu.innerHTML = `
    <div class="ctx-header">${escapeHtml(node.display_title)}</div>
    ${
      isChild
        ? `<button class="ctx-item" data-act="detach">⬆ 設為主對話（Detach）</button>`
        : ""
    }
    <button class="ctx-item" data-act="reparent">↳ 設為其他對話的子對話...</button>
    <div class="ctx-sep"></div>
    <div class="ctx-kinds">
      <button class="ctx-kind-btn${node.kind === "side" ? " active" : ""}" data-kind="side">Side</button>
      <button class="ctx-kind-btn${node.kind === "btw" ? " active" : ""}" data-kind="btw">BTW</button>
      <button class="ctx-kind-btn${node.kind === "fork" ? " active" : ""}" data-kind="fork">Fork</button>
    </div>
    <div class="ctx-sep"></div>
    <button class="ctx-item" data-act="spawn">✨ 從此開新子對話（Side / BTW / Fork）</button>
    <button class="ctx-item" data-act="send">💬 發送跨對話訊息...</button>
    ${
      canSendMessage
        ? `<button class="ctx-item" data-act="jump">🔗 在聊天室貼出跳轉連結</button>`
        : ""
    }
    <div class="ctx-sep"></div>
    <button class="ctx-item" data-act="copy">📋 複製 Conversation ID</button>
    <button class="ctx-item danger" data-act="archive">📦 封存整個家族</button>
  `;

  // Wire handlers
  ctxMenu.querySelectorAll<HTMLElement>("[data-kind]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const k = btn.dataset.kind as "side" | "btw" | "fork";
      closeContextMenu();
      await callAppTool("app_set_kind", { conversation_id: node.conversation_id, kind: k });
      showToast(`已切換為 ${k.toUpperCase()}`);
    });
  });

  ctxMenu.querySelectorAll<HTMLElement>("[data-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const act = btn.dataset.act;
      closeContextMenu();
      if (act === "detach") {
        await callAppTool("app_detach", { conversation_id: node.conversation_id });
        showToast("已升級為主對話");
      } else if (act === "reparent") {
        openReparentModal(node);
      } else if (act === "spawn") {
        openSpawnModal(node);
      } else if (act === "send") {
        openSendModal(node);
      } else if (act === "jump") {
        try {
          await app.sendMessage({
            role: "user",
            content: [
              {
                type: "text",
                text: `開啟對話：[${node.display_title}](conversation://${node.conversation_id})`,
              },
            ],
          });
          showToast("已於聊天室送出跳轉連結");
        } catch (err) {
          showToast(`無法送出訊息：${err instanceof Error ? err.message : err}`, true);
        }
      } else if (act === "copy") {
        try {
          await navigator.clipboard.writeText(node.conversation_id);
          showToast(`已複製 ${node.conversation_id.slice(0, 8)}...`);
        } catch {
          showToast(node.conversation_id);
        }
      } else if (act === "archive") {
        await callAppTool("app_archive_family", { conversation_id: node.conversation_id });
        showToast("已封存該對話家族");
      }
    });
  });

  ctxMenu.classList.add("open");
  const mw = ctxMenu.offsetWidth || 220;
  const mh = ctxMenu.offsetHeight || 260;
  const left = Math.min(x, window.innerWidth - mw - 8);
  const top = Math.min(y, window.innerHeight - mh - 8);
  ctxMenu.style.left = `${Math.max(6, left)}px`;
  ctxMenu.style.top = `${Math.max(6, top)}px`;
}

document.addEventListener("click", () => closeContextMenu());
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeContextMenu();
    closeModal();
  }
});

// ---------------- Modals ----------------

function closeModal() {
  modalBackdrop.classList.remove("open");
}
modalBackdrop.addEventListener("click", (e) => {
  if (e.target === modalBackdrop) closeModal();
});

function openReparentModal(node: SessionNode) {
  const candidates = (snapshot?.flat || []).filter(
    (s) =>
      s.conversation_id !== node.conversation_id &&
      !isDescendant(s.conversation_id, node.conversation_id)
  );
  modalBox.innerHTML = `
    <h3>設為子對話</h3>
    <div class="field">
      <label>對象對話：<strong>${escapeHtml(node.display_title)}</strong></label>
    </div>
    <div class="field">
      <label>選擇新的父對話</label>
      <select id="mParent">
        ${candidates
          .map(
            (c) =>
              `<option value="${escapeHtml(c.conversation_id)}">[${c.kind.toUpperCase()}] ${escapeHtml(
                c.display_title
              )} (#${c.conversation_id.slice(0, 8)})</option>`
          )
          .join("")}
      </select>
    </div>
    <div class="field">
      <label>子對話類型</label>
      <select id="mKind">
        <option value="side" ${node.kind === "side" ? "selected" : ""}>Side（平行支線任務）</option>
        <option value="btw" ${node.kind === "btw" ? "selected" : ""}>BTW（順帶發問，不污染主線）</option>
        <option value="fork" ${node.kind === "fork" ? "selected" : ""}>Fork（歷史分支探索）</option>
      </select>
    </div>
    <div class="modal-actions">
      <button class="btn" id="mCancel">取消</button>
      <button class="btn primary" id="mConfirm" ${candidates.length === 0 ? "disabled" : ""}>確定掛載</button>
    </div>
  `;
  modalBackdrop.classList.add("open");
  document.getElementById("mCancel")!.addEventListener("click", closeModal);
  document.getElementById("mConfirm")!.addEventListener("click", async () => {
    const parentId = (document.getElementById("mParent") as HTMLSelectElement).value;
    const kind = (document.getElementById("mKind") as HTMLSelectElement).value as "side" | "btw" | "fork";
    closeModal();
    await callAppTool("app_set_parent", { child_id: node.conversation_id, parent_id: parentId, kind });
    showToast("已更新主子關係");
  });
}

function openSpawnModal(parentNode: SessionNode) {
  modalBox.innerHTML = `
    <h3>從「${escapeHtml(parentNode.display_title)}」開新子對話</h3>
    <div class="field">
      <label>類型</label>
      <select id="sKind">
        <option value="side">Side Session（支線任務，完成自動回報）</option>
        <option value="btw">BTW（順帶提問，繼承最近脈絡）</option>
        <option value="fork">Fork（分支繼承父對話歷史）</option>
      </select>
    </div>
    <div class="field">
      <label>子對話標題</label>
      <input id="sTitle" type="text" placeholder="例如：調查 auth token 過期原因" />
    </div>
    <div class="field">
      <label>別名（選填，方便家族內直接指定傳訊）</label>
      <input id="sAlias" type="text" placeholder="例如：auth-debug" />
    </div>
    <div class="field">
      <label>繼承上下文模式</label>
      <select id="sCtx">
        <option value="last_n_turns">最近 6 輪對話（推薦）</option>
        <option value="brief">僅帶簡短任務說明</option>
        <option value="full">完整最近歷史（最多 30 輪）</option>
      </select>
    </div>
    <div class="field">
      <label>給子對話的任務 / 問題</label>
      <textarea id="sPrompt" placeholder="輸入子對話要處理的任務..."></textarea>
    </div>
    <div class="modal-actions">
      <button class="btn" id="sCancel">取消</button>
      <button class="btn primary" id="sGo">建立子對話</button>
    </div>
  `;
  modalBackdrop.classList.add("open");
  document.getElementById("sCancel")!.addEventListener("click", closeModal);
  document.getElementById("sGo")!.addEventListener("click", async () => {
    const kind = (document.getElementById("sKind") as HTMLSelectElement).value as "side" | "btw" | "fork";
    const title = (document.getElementById("sTitle") as HTMLInputElement).value.trim() || `[${kind.toUpperCase()}] Sub-session`;
    const alias = (document.getElementById("sAlias") as HTMLInputElement).value.trim() || undefined;
    const context_mode = (document.getElementById("sCtx") as HTMLSelectElement).value as "brief" | "last_n_turns" | "full";
    const prompt = (document.getElementById("sPrompt") as HTMLTextAreaElement).value.trim();
    if (!prompt) {
      showToast("請輸入任務或問題內容", true);
      return;
    }
    closeModal();
    showToast("正在建立子對話...");
    const res = await callAppTool("app_start_child", {
      parent_id: parentNode.conversation_id,
      kind,
      title,
      alias,
      context_mode,
      prompt,
    });
    if (res?.ok) showToast(`已建立子對話「${title}」`);
  });
}

function openSendModal(node: SessionNode) {
  const others = (snapshot?.flat || []).filter((s) => s.conversation_id !== node.conversation_id);
  const defaultTarget =
    node.parent_id && !node.lineage_detached
      ? node.parent_id
      : others[0]?.conversation_id || "";

  modalBox.innerHTML = `
    <h3>發送跨對話訊息（&lt;cross-session-message&gt;）</h3>
    <div class="field">
      <label>發送方：<strong>${escapeHtml(node.display_title)}</strong></label>
    </div>
    <div class="field">
      <label>接收方對話</label>
      <select id="pTo">
        ${others
          .map(
            (o) =>
              `<option value="${escapeHtml(o.conversation_id)}" ${
                o.conversation_id === defaultTarget ? "selected" : ""
              }>[${o.kind.toUpperCase()}] ${escapeHtml(o.display_title)} (#${o.conversation_id.slice(
                0,
                8
              )})</option>`
          )
          .join("")}
      </select>
    </div>
    <div class="field">
      <label>訊息內容</label>
      <textarea id="pBody" placeholder="輸入要傳遞給對方的訊息（將自動淨化並透過 Hook 注入）..."></textarea>
    </div>
    <div class="modal-actions">
      <button class="btn" id="pCancel">取消</button>
      <button class="btn primary" id="pSend" ${others.length === 0 ? "disabled" : ""}>送出訊息</button>
    </div>
  `;
  modalBackdrop.classList.add("open");
  document.getElementById("pCancel")!.addEventListener("click", closeModal);
  document.getElementById("pSend")!.addEventListener("click", async () => {
    const to_id = (document.getElementById("pTo") as HTMLSelectElement).value;
    const message = (document.getElementById("pBody") as HTMLTextAreaElement).value.trim();
    if (!message) {
      showToast("請輸入訊息內容", true);
      return;
    }
    closeModal();
    const res = await callAppTool("app_send_peer_message", {
      from_id: node.conversation_id,
      to_id,
      message,
    });
    if (res?.ok) showToast(`訊息已排入佇列 → ${getTitleById(to_id)}`);
  });
}

// ---------------- Server Tool Bridge ----------------

async function callAppTool(name: string, args: Record<string, unknown>) {
  try {
    const res = await app.callServerTool({ name, arguments: args });
    const sc = (res as any)?.structuredContent;
    if (sc?.snapshot) {
      snapshot = sc.snapshot;
      render();
    } else if (sc?.roots) {
      snapshot = sc;
      render();
    }
    if ((res as any)?.isError || sc?.ok === false) {
      const errText =
        sc?.error ||
        (res as any)?.content?.[0]?.text ||
        "操作失敗";
      showToast(errText, true);
    }
    return sc;
  } catch (err) {
    showToast(`呼叫失敗：${err instanceof Error ? err.message : err}`, true);
    return null;
  }
}

async function refresh() {
  await callAppTool("app_get_tree", { include_archived: includeArchived });
}

// Wire toolbar controls
searchInput.addEventListener("input", () => {
  searchQuery = searchInput.value;
  render();
});
showArchivedCb.addEventListener("change", () => {
  includeArchived = showArchivedCb.checked;
  refresh();
});
refreshBtn.addEventListener("click", () => refresh());
receiptsToggle.addEventListener("click", () => {
  receiptsList.classList.toggle("open");
});

// ---------------- MCP App Handshake ----------------

app.ontoolinput = () => {
  treeContainer.innerHTML = `<div class="empty-state">同步對話家族樹中...</div>`;
};

app.ontoolresult = (result: any) => {
  if (result?.structuredContent?.roots) {
    snapshot = result.structuredContent;
    render();
  }
};

app.onhostcontextchanged = (ctx: any) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  await app.connect();
  const ctx: any = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps: any = app.getHostCapabilities();
  canSendMessage = Boolean(caps?.message);

  // If opened directly without pre-populated snapshot, fetch immediately
  if (!snapshot) {
    await refresh();
  }
}

boot().catch((err) => {
  treeContainer.innerHTML = `<div class="empty-state">初始化失敗：${escapeHtml(
    err instanceof Error ? err.message : String(err)
  )}</div>`;
});
