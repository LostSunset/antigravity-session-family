#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FamilyStore, resolveDataDir } from "./store.mjs";
import { AntigravityClient, buildForkContext } from "./antigravity-api.mjs";
import { wrapSideSessionEvents } from "./sanitizer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://session-family/app.html";

function parseCliArgs(argv) {
  let dataDir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--data-dir" && argv[i + 1]) {
      dataDir = argv[i + 1];
      i++;
    } else if (argv[i].startsWith("--data-dir=")) {
      dataDir = argv[i].slice("--data-dir=".length);
    }
  }
  return { dataDir };
}

const { dataDir: cliDataDir } = parseCliArgs(process.argv.slice(2));
const dataDir = resolveDataDir(cliDataDir);
const store = new FamilyStore(path.join(dataDir, "family.db"));
const agClient = new AntigravityClient();

function readAppHtml() {
  const custom = process.env.SESSION_FAMILY_APP_HTML;
  const htmlPath = custom || path.resolve(__dirname, "..", "dist", "app.html");
  if (!fs.existsSync(htmlPath)) {
    return `<!doctype html><html><body><h3>Session Family UI not built yet</h3><p>Run <code>npm run build</code> in the plugin directory.</p></body></html>`;
  }
  return fs.readFileSync(htmlPath, "utf8");
}

/**
 * Sync live Antigravity conversations into local SQLite lineage store without overwriting user reparenting.
 */
async function syncWithAntigravity({ includeArchived = false } = {}) {
  const live = await agClient.listConversations({ pageSize: 100, includeArchived });
  if (!live.ok) {
    return { synced: false, error: live.error || "unavailable", liveCount: 0 };
  }

  for (const conv of live.conversations) {
    const id = conv.id;
    if (!id) continue;
    const existing = store.getSession(id);
    const nativeParent = conv.metadata?.parentConversationId || null;

    // Only adopt native parent if the user hasn't manually reparented or detached this session
    const parentId = existing
      ? existing.parent_id
      : nativeParent;

    const title = conv.annotations?.title || existing?.title || "";
    const summary = conv.state?.summary || existing?.summary || "";
    const archived = Boolean(conv.annotations?.archived);
    const runState = conv.state?.runState || "RUN_STATE_IDLE";
    const projectId = conv.metadata?.projectId || existing?.project_id || null;

    store.upsertSession({
      conversation_id: id,
      parent_id: parentId,
      kind: existing ? existing.kind : parentId ? "side" : "main",
      title,
      summary,
      project_id: projectId,
      archived,
      run_state: runState,
      lineage_detached: existing ? existing.lineage_detached : false,
    });
  }

  return { synced: true, error: null, liveCount: live.conversations.length };
}

async function syncGroupToAntigravity(conversationId) {
  if (!agClient.isConfigured()) return;
  const sess = store.getSession(conversationId);
  if (!sess) return;
  const isChild = Boolean(sess.parent_id && !sess.lineage_detached);
  const groupId = isChild ? `family-${sess.root_id.slice(0, 12)}` : "";
  await agClient.updateConversation(conversationId, {
    conversationGroupId: groupId,
  });
  if (isChild && sess.root_id && sess.root_id !== conversationId) {
    await agClient.updateConversation(sess.root_id, {
      conversationGroupId: groupId,
    });
  }
}

async function buildTreeSnapshot({ includeArchived = false } = {}) {
  const syncStatus = await syncWithAntigravity({ includeArchived });
  const sessions = store.listSessions({ includeArchived });
  const pendingCounts = store.getPendingCountsByConversation();
  const receipts = store.getRecentReceipts(40);

  const byId = new Map();
  for (const s of sessions) {
    byId.set(s.conversation_id, {
      ...s,
      display_title: s.title || s.summary || `Conversation ${s.conversation_id.slice(0, 8)}`,
      unread_count: pendingCounts.get(s.conversation_id) || 0,
      children: [],
    });
  }

  const roots = [];
  for (const node of byId.values()) {
    const pid = !node.lineage_detached ? node.display_parent_id || node.parent_id : null;
    if (pid && byId.has(pid) && pid !== node.conversation_id) {
      byId.get(pid).children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Sort roots and children by updated_at DESC
  const sortNodes = (arr) => {
    arr.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
    for (const n of arr) sortNodes(n.children);
  };
  sortNodes(roots);

  return {
    currentConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || null,
    currentProjectId: process.env.ANTIGRAVITY_PROJECT_ID || null,
    syncStatus,
    totalCount: sessions.length,
    roots,
    flat: Array.from(byId.values()).map(({ children, ...rest }) => rest),
    receipts,
  };
}

async function startChildSession({
  parent_id,
  kind = "side",
  title,
  prompt,
  alias,
  context_mode,
  max_turns = 6,
  model = "flash",
  wake_parent = true,
  project_id,
}) {
  const effectiveParentId = parent_id || process.env.ANTIGRAVITY_CONVERSATION_ID || null;
  const parentSess = effectiveParentId ? store.getSession(effectiveParentId) : null;
  const defaultContextMode =
    context_mode || (kind === "fork" || kind === "btw" ? "last_n_turns" : "brief");

  let forkExcerpt = "";
  if (effectiveParentId && defaultContextMode !== "brief") {
    forkExcerpt = buildForkContext(
      effectiveParentId,
      parentSess?.transcript_path,
      defaultContextMode,
      max_turns
    );
  }

  const parentTitle =
    parentSess?.title || parentSess?.summary || effectiveParentId || "main conversation";
  const prefixLines = [
    `[Session Family — ${kind.toUpperCase()} Child Session]`,
    effectiveParentId ? `Parent Conversation: "${parentTitle}" (${effectiveParentId})` : "",
    alias ? `Alias: ${alias}` : "",
    `When finished or when coordinating with the parent, call session_send_message(target="parent", message="...").`,
  ].filter(Boolean);

  const fullPrompt = [
    prefixLines.join("\n"),
    forkExcerpt ? `\n--- Inherited Context from Parent (${defaultContextMode}) ---\n${forkExcerpt}\n--- End Inherited Context ---` : "",
    `\nTask / Question:\n${prompt}`,
  ]
    .filter(Boolean)
    .join("\n");

  const effectiveProjectId =
    project_id || parentSess?.project_id || process.env.ANTIGRAVITY_PROJECT_ID || undefined;
  const tags = [
    `session-family`,
    `kind:${kind}`,
    ...(effectiveParentId ? [`parent:${effectiveParentId}`] : []),
    ...(alias ? [`alias:${alias}`] : []),
  ];

  const created = await agClient.createConversation({
    projectId: effectiveProjectId,
    title: title || `[${kind.toUpperCase()}] ${prompt.slice(0, 48)}`,
    tags,
    model,
    prompt: fullPrompt,
  });

  if (!created.ok || !created.conversation?.id) {
    return {
      ok: false,
      error: created.error || "ConversationService CreateConversation failed",
    };
  }

  const childId = created.conversation.id;
  if (effectiveParentId && !store.getSession(effectiveParentId)) {
    store.upsertSession({
      conversation_id: effectiveParentId,
      kind: "main",
      project_id: effectiveProjectId || null,
    });
  }

  store.upsertSession({
    conversation_id: childId,
    parent_id: effectiveParentId,
    kind,
    alias: alias || null,
    title: title || created.conversation.annotations?.title || `[${kind.toUpperCase()}]`,
    summary: prompt.slice(0, 140),
    project_id: effectiveProjectId || null,
    lineage_detached: false,
    wake_parent,
    run_state: created.conversation.state?.runState || "RUN_STATE_RUNNING",
  });

  if (effectiveParentId) {
    await syncGroupToAntigravity(childId);
  }

  return {
    ok: true,
    conversation_id: childId,
    parent_id: effectiveParentId,
    kind,
    title: store.getSession(childId)?.title,
    link: `[${store.getSession(childId)?.title || childId}](conversation://${childId})`,
    context_inherited_chars: forkExcerpt.length,
  };
}

// ---------------- MCP Server ----------------

const server = new McpServer({
  name: "session-family",
  version: "1.0.0",
});

// UI Resource (SEP-1865 MCP App)
server.registerResource(
  "session-family-app",
  APP_URI,
  {
    title: "Session Family Tree UI",
    description: "Interactive drag-and-drop and right-click parent-child conversation manager",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: readAppHtml(),
      },
    ],
  })
);

const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Session Family" },
      { type: "global", title: "Session Family" },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

// 1. Entrypoint tool for MCP App UI (both aux_pane and global left sidebar!)
server.registerTool(
  "open_session_tree",
  {
    title: "Session Family",
    description:
      "Open the interactive Session Family UI panel to view, drag-and-drop, and right-click manage Main ↔ Child (Side / BTW / Fork) conversations and cross-session peer messages.",
    inputSchema: {
      include_archived: z.boolean().optional().describe("Include archived conversations"),
    },
    _meta: PANE_META,
  },
  async (args = {}) => {
    const snapshot = await buildTreeSnapshot({
      includeArchived: Boolean(args?.include_archived),
    });
    return {
      content: [
        {
          type: "text",
          text: `Opened Session Family panel (${snapshot.totalCount} conversations, ${snapshot.roots.length} root/main conversations).`,
        },
      ],
      structuredContent: snapshot,
    };
  }
);

// 2. Model-visible: Spawn child conversation (side / btw / fork)
server.registerTool(
  "session_start_child",
  {
    title: "Start Child Session",
    description:
      "Create a Side Session, BTW child, or Forked child conversation linked under a parent conversation, optionally inheriting parent transcript context and grouping them in the sidebar.",
    inputSchema: {
      kind: z.enum(["side", "btw", "fork"]).default("side").describe("Child session kind"),
      title: z.string().min(1).max(120).describe("User-visible title for the child conversation"),
      prompt: z.string().min(1).describe("Initial prompt / task brief for the child conversation"),
      parent_id: z.string().optional().describe("Parent conversation ID (defaults to current conversation)"),
      alias: z.string().optional().describe("Optional short alias within the family (e.g. 'researcher')"),
      context_mode: z
        .enum(["brief", "last_n_turns", "full"])
        .optional()
        .describe("How much parent transcript context to inherit"),
      max_turns: z.number().int().min(1).max(30).optional().describe("Max turns when context_mode is last_n_turns"),
      model: z.string().optional().describe("Model alias ('flash_lite', 'flash', 'pro') or model ID"),
      wake_parent: z.boolean().optional().describe("Queue turn-end report back to parent automatically"),
    },
  },
  async (args) => {
    const res = await startChildSession(args);
    if (!res.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: `Failed to start child session: ${res.error}` }],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `Created ${res.kind} child session ${res.link} (id: ${res.conversation_id}, parent: ${res.parent_id || "none"}, inherited ${res.context_inherited_chars} chars of context).`,
        },
      ],
      structuredContent: res,
    };
  }
);

// 3. Model-visible: Set parent (reparent)
server.registerTool(
  "session_set_parent",
  {
    title: "Set Conversation Parent",
    description: "Attach an existing conversation as a child (side / btw / fork) of a parent conversation.",
    inputSchema: {
      child_id: z.string().min(1).describe("Conversation ID to make a child"),
      parent_id: z.string().min(1).describe("Parent conversation ID"),
      kind: z.enum(["side", "btw", "fork"]).optional().describe("Child kind (default: side)"),
    },
  },
  async ({ child_id, parent_id, kind }) => {
    try {
      const updated = store.setParent(child_id, parent_id, kind || "side");
      await syncGroupToAntigravity(child_id);
      return {
        content: [
          {
            type: "text",
            text: `Attached conversation ${child_id} as "${updated.kind}" child of ${parent_id} (root: ${updated.root_id}).`,
          },
        ],
        structuredContent: updated,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

// 4. Model-visible: Detach from parent (promote to Main)
server.registerTool(
  "session_detach",
  {
    title: "Detach Child to Main Conversation",
    description: "Detach a child conversation from its parent so it becomes an independent top-level Main conversation.",
    inputSchema: {
      conversation_id: z.string().optional().describe("Conversation ID to detach (defaults to current)"),
    },
  },
  async ({ conversation_id }) => {
    const targetId = conversation_id || process.env.ANTIGRAVITY_CONVERSATION_ID;
    if (!targetId) {
      return { isError: true, content: [{ type: "text", text: "conversation_id is required." }] };
    }
    const updated = store.detachFromParent(targetId);
    await syncGroupToAntigravity(targetId);
    return {
      content: [
        {
          type: "text",
          text: `Detached ${targetId}; it is now an independent main conversation.`,
        },
      ],
      structuredContent: updated,
    };
  }
);

// 5. Model-visible: List family tree
server.registerTool(
  "session_list_family",
  {
    title: "List Session Family",
    description: "List conversations in the current session family (or all tracked conversations) with live run state and unread counts.",
    inputSchema: {
      conversation_id: z.string().optional().describe("Focus conversation ID (defaults to current)"),
      linked_only: z.boolean().optional().describe("Only return conversations in the same linked family"),
      include_archived: z.boolean().optional().describe("Include archived conversations"),
    },
  },
  async ({ conversation_id, linked_only = false, include_archived = false } = {}) => {
    const snapshot = await buildTreeSnapshot({ includeArchived: include_archived });
    const focusId = conversation_id || snapshot.currentConversationId;
    let list = snapshot.flat;
    if (linked_only && focusId) {
      const fam = store.getFamilyIds(focusId);
      list = list.filter((s) => fam.has(s.conversation_id));
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              focus: focusId,
              sync: snapshot.syncStatus,
              count: list.length,
              sessions: list,
            },
            null,
            2
          ),
        },
      ],
      structuredContent: { sessions: list, syncStatus: snapshot.syncStatus },
    };
  }
);

// 6. Model-visible: Send cross-session peer message
server.registerTool(
  "session_send_message",
  {
    title: "Send Cross-Session Message",
    description:
      'Send a sanitized <cross-session-message> to another conversation in your family. Target can be "parent", a sibling alias, or a conversation_id.',
    inputSchema: {
      target: z.string().min(1).describe('"parent", sibling alias, or target conversation_id'),
      message: z.string().min(1).describe("Message content to deliver"),
      from_id: z.string().optional().describe("Sender conversation ID (defaults to current conversation)"),
    },
  },
  async ({ target, message, from_id }) => {
    const senderId = from_id || process.env.ANTIGRAVITY_CONVERSATION_ID || "external";
    const resolved = store.resolveTarget(senderId, target);
    if (!resolved) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Could not resolve target "${target}" (no attached live parent or matching alias/ID).`,
          },
        ],
      };
    }
    try {
      const receipt = store.enqueuePeerMessage({
        fromId: senderId,
        toId: resolved,
        body: message,
      });
      return {
        content: [
          {
            type: "text",
            text: `Queued cross-session message ${receipt.message_id} to ${resolved} (status: ${receipt.status}). It will be injected automatically on the target's next PreInvocation/Stop hook or when it checks its inbox.`,
          },
        ],
        structuredContent: receipt,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }
);

// 7. Model-visible: Check & drain inbox
server.registerTool(
  "session_check_inbox",
  {
    title: "Check Cross-Session Inbox",
    description: "Read and mark read any queued cross-session peer messages or child turn reports addressed to this conversation.",
    inputSchema: {
      conversation_id: z.string().optional().describe("Conversation ID (defaults to current)"),
    },
  },
  async ({ conversation_id } = {}) => {
    const cid = conversation_id || process.env.ANTIGRAVITY_CONVERSATION_ID;
    if (!cid) {
      return { isError: true, content: [{ type: "text", text: "conversation_id is required." }] };
    }
    const { messages, notes } = store.drainInbox(cid);
    if (messages.length === 0 && notes.length === 0) {
      return {
        content: [{ type: "text", text: "No pending cross-session messages or child reports." }],
        structuredContent: { messages: [], notes: [] },
      };
    }
    const blocks = [];
    for (const m of messages) blocks.push(m.wrapped_body);
    if (notes.length > 0) blocks.push(wrapSideSessionEvents(cid, notes));
    return {
      content: [{ type: "text", text: blocks.join("\n\n") }],
      structuredContent: { messages, notes },
    };
  }
);

// ---------------- App-Only Tools (called by Drag-and-Drop / Right-Click UI) ----------------

server.registerTool(
  "app_get_tree",
  {
    title: "App: Get Session Tree",
    description: "Fetch live synchronized conversation tree for the Session Family UI",
    inputSchema: {
      include_archived: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ include_archived = false } = {}) => {
    const snapshot = await buildTreeSnapshot({ includeArchived: include_archived });
    return {
      content: [{ type: "text", text: `Loaded ${snapshot.totalCount} conversations.` }],
      structuredContent: snapshot,
    };
  }
);

server.registerTool(
  "app_set_parent",
  {
    title: "App: Set Parent",
    description: "Drag-and-drop / right-click reparenting handler",
    inputSchema: {
      child_id: z.string().min(1),
      parent_id: z.string().min(1),
      kind: z.enum(["side", "btw", "fork"]).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ child_id, parent_id, kind }) => {
    try {
      store.setParent(child_id, parent_id, kind || "side");
      await syncGroupToAntigravity(child_id);
      const snapshot = await buildTreeSnapshot();
      return {
        content: [{ type: "text", text: "Updated parent relationship." }],
        structuredContent: { ok: true, snapshot },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        structuredContent: { ok: false, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }
);

server.registerTool(
  "app_detach",
  {
    title: "App: Detach to Main",
    description: "Promote a child conversation back to a standalone Main conversation",
    inputSchema: {
      conversation_id: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversation_id }) => {
    store.detachFromParent(conversation_id);
    await syncGroupToAntigravity(conversation_id);
    const snapshot = await buildTreeSnapshot();
    return {
      content: [{ type: "text", text: "Promoted conversation to Main." }],
      structuredContent: { ok: true, snapshot },
    };
  }
);

server.registerTool(
  "app_set_kind",
  {
    title: "App: Change Child Kind",
    description: "Change conversation kind between main, side, btw, fork",
    inputSchema: {
      conversation_id: z.string().min(1),
      kind: z.enum(["main", "side", "btw", "fork"]),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversation_id, kind }) => {
    store.setKind(conversation_id, kind);
    await syncGroupToAntigravity(conversation_id);
    const snapshot = await buildTreeSnapshot();
    return {
      content: [{ type: "text", text: `Changed kind to ${kind}.` }],
      structuredContent: { ok: true, snapshot },
    };
  }
);

server.registerTool(
  "app_start_child",
  {
    title: "App: Spawn Child Conversation",
    description: "Spawn a new Side / BTW / Fork child conversation from the UI",
    inputSchema: {
      parent_id: z.string().min(1),
      kind: z.enum(["side", "btw", "fork"]),
      title: z.string().min(1),
      prompt: z.string().min(1),
      alias: z.string().optional(),
      context_mode: z.enum(["brief", "last_n_turns", "full"]).optional(),
      model: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const res = await startChildSession(args);
    const snapshot = await buildTreeSnapshot();
    return {
      isError: !res.ok,
      content: [{ type: "text", text: res.ok ? `Created ${res.conversation_id}` : res.error }],
      structuredContent: { ...res, snapshot },
    };
  }
);

server.registerTool(
  "app_send_peer_message",
  {
    title: "App: Send Peer Message",
    description: "Send a cross-session peer message from the UI",
    inputSchema: {
      from_id: z.string().min(1),
      to_id: z.string().min(1),
      message: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  async ({ from_id, to_id, message }) => {
    try {
      const receipt = store.enqueuePeerMessage({ fromId: from_id, toId: to_id, body: message });
      const snapshot = await buildTreeSnapshot();
      return {
        content: [{ type: "text", text: `Queued ${receipt.message_id}` }],
        structuredContent: { ok: true, receipt, snapshot },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        structuredContent: { ok: false, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }
);

server.registerTool(
  "app_archive_family",
  {
    title: "App: Archive Family",
    description: "Archive a conversation and all its attached descendants",
    inputSchema: {
      conversation_id: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversation_id }) => {
    const familyIds = store.getFamilyIds(conversation_id);
    for (const id of familyIds) {
      store.upsertSession({ conversation_id: id, archived: true });
      await agClient.updateConversation(id, { archived: true });
    }
    const snapshot = await buildTreeSnapshot();
    return {
      content: [{ type: "text", text: `Archived ${familyIds.size} conversation(s).` }],
      structuredContent: { ok: true, archivedCount: familyIds.size, snapshot },
    };
  }
);

async function start() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

start().catch((err) => {
  process.stderr.write(`[session-family fatal] ${err?.stack || err}\n`);
  process.exit(1);
});
