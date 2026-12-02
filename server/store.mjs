import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { sanitizePeerBody, wrapCrossSessionMessage } from "./sanitizer.mjs";

const MAX_DEPTH = 32;
const VALID_KINDS = new Set(["main", "side", "btw", "fork"]);

export function resolveDataDir(cliDataDir) {
  const dir =
    cliDataDir ||
    process.env.PLUGIN_DATA ||
    process.env.SESSION_FAMILY_DATA_DIR ||
    path.join(
      process.env.USERPROFILE || process.env.HOME || process.cwd(),
      ".gemini",
      "config",
      "plugin-data",
      "session-family"
    );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export class FamilyStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = OFF;");
    this.#initSchema();
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT,
        root_id TEXT,
        display_parent_id TEXT,
        kind TEXT NOT NULL DEFAULT 'main',
        alias TEXT,
        title TEXT,
        summary TEXT,
        project_id TEXT,
        transcript_path TEXT,
        workspace_path TEXT,
        lineage_detached INTEGER NOT NULL DEFAULT 0,
        wake_parent INTEGER NOT NULL DEFAULT 1,
        archived INTEGER NOT NULL DEFAULT 0,
        run_state TEXT,
        forked_at_step INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root_id);

      CREATE TABLE IF NOT EXISTS peer_messages (
        message_id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        from_name TEXT,
        to_id TEXT NOT NULL,
        raw_body TEXT NOT NULL,
        wrapped_body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        reason TEXT,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        read_at INTEGER,
        replied_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_peer_to_status ON peer_messages(to_id, status);
      CREATE INDEX IF NOT EXISTS idx_peer_from ON peer_messages(from_id);

      CREATE TABLE IF NOT EXISTS queued_notes (
        note_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL,
        child_id TEXT NOT NULL,
        child_title TEXT,
        child_kind TEXT,
        summary TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_notes_parent_del ON queued_notes(parent_id, delivered);
    `);
  }

  getSession(conversationId) {
    if (!conversationId) return null;
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
      .get(conversationId);
    return row ? this.#hydrateSession(row) : null;
  }

  listSessions({ includeArchived = false } = {}) {
    const sql = includeArchived
      ? "SELECT * FROM sessions ORDER BY updated_at DESC"
      : "SELECT * FROM sessions WHERE archived = 0 ORDER BY updated_at DESC";
    return this.db.prepare(sql).all().map((r) => this.#hydrateSession(r));
  }

  #hydrateSession(row) {
    return {
      conversation_id: row.conversation_id,
      parent_id: row.parent_id ?? null,
      root_id: row.root_id ?? row.conversation_id,
      display_parent_id: row.display_parent_id ?? null,
      kind: row.kind || "main",
      alias: row.alias ?? null,
      title: row.title ?? "",
      summary: row.summary ?? "",
      project_id: row.project_id ?? null,
      transcript_path: row.transcript_path ?? null,
      workspace_path: row.workspace_path ?? null,
      lineage_detached: Boolean(row.lineage_detached),
      wake_parent: Boolean(row.wake_parent),
      archived: Boolean(row.archived),
      run_state: row.run_state ?? "RUN_STATE_IDLE",
      forked_at_step: row.forked_at_step ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  upsertSession(input) {
    const now = Date.now();
    const id = String(input.conversation_id || "").trim();
    if (!id) throw new Error("conversation_id is required");

    const existing = this.getSession(id);
    const kind =
      input.kind && VALID_KINDS.has(input.kind)
        ? input.kind
        : existing?.kind || (input.parent_id ? "side" : "main");

    const parentId =
      input.parent_id !== undefined ? input.parent_id : existing?.parent_id ?? null;
    const detached =
      input.lineage_detached !== undefined
        ? input.lineage_detached
          ? 1
          : 0
        : existing?.lineage_detached
        ? 1
        : 0;
    const wakeParent =
      input.wake_parent !== undefined
        ? input.wake_parent
          ? 1
          : 0
        : existing
        ? existing.wake_parent
          ? 1
          : 0
        : 1;
    const archived =
      input.archived !== undefined
        ? input.archived
          ? 1
          : 0
        : existing?.archived
        ? 1
        : 0;

    const alias =
      input.alias !== undefined
        ? input.alias
          ? String(input.alias).trim().toLowerCase()
          : null
        : existing?.alias ?? null;

    const rootId = this.#computeRootId(id, detached ? null : parentId);

    this.db
      .prepare(
        `INSERT INTO sessions (
          conversation_id, parent_id, root_id, display_parent_id, kind, alias,
          title, summary, project_id, transcript_path, workspace_path,
          lineage_detached, wake_parent, archived, run_state, forked_at_step,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          parent_id = excluded.parent_id,
          root_id = excluded.root_id,
          display_parent_id = excluded.display_parent_id,
          kind = excluded.kind,
          alias = excluded.alias,
          title = excluded.title,
          summary = excluded.summary,
          project_id = excluded.project_id,
          transcript_path = excluded.transcript_path,
          workspace_path = excluded.workspace_path,
          lineage_detached = excluded.lineage_detached,
          wake_parent = excluded.wake_parent,
          archived = excluded.archived,
          run_state = excluded.run_state,
          forked_at_step = excluded.forked_at_step,
          updated_at = excluded.updated_at`
      )
      .run(
        id,
        parentId,
        rootId,
        input.display_parent_id !== undefined
          ? input.display_parent_id
          : existing?.display_parent_id ?? null,
        kind,
        alias,
        input.title !== undefined ? input.title : existing?.title ?? "",
        input.summary !== undefined ? input.summary : existing?.summary ?? "",
        input.project_id !== undefined ? input.project_id : existing?.project_id ?? null,
        input.transcript_path !== undefined
          ? input.transcript_path
          : existing?.transcript_path ?? null,
        input.workspace_path !== undefined
          ? input.workspace_path
          : existing?.workspace_path ?? null,
        detached,
        wakeParent,
        archived,
        input.run_state !== undefined
          ? input.run_state
          : existing?.run_state ?? "RUN_STATE_IDLE",
        input.forked_at_step !== undefined
          ? input.forked_at_step
          : existing?.forked_at_step ?? null,
        existing?.created_at ?? now,
        now
      );

    return this.getSession(id);
  }

  #computeRootId(conversationId, parentId) {
    if (!parentId) return conversationId;
    let cur = parentId;
    const seen = new Set([conversationId]);
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const row = this.db
        .prepare("SELECT parent_id, lineage_detached FROM sessions WHERE conversation_id = ?")
        .get(cur);
      if (!row || !row.parent_id || row.lineage_detached) {
        return cur;
      }
      cur = row.parent_id;
    }
    return cur;
  }

  #recomputeSubtreeRoots(startId) {
    const queue = [startId];
    const visited = new Set();
    while (queue.length > 0) {
      const id = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);
      const sess = this.getSession(id);
      if (!sess) continue;
      const newRoot = this.#computeRootId(
        id,
        sess.lineage_detached ? null : sess.parent_id
      );
      if (newRoot !== sess.root_id) {
        this.db
          .prepare("UPDATE sessions SET root_id = ?, updated_at = ? WHERE conversation_id = ?")
          .run(newRoot, Date.now(), id);
      }
      const children = this.db
        .prepare("SELECT conversation_id FROM sessions WHERE parent_id = ?")
        .all(id);
      for (const ch of children) queue.push(ch.conversation_id);
    }
  }

  /**
   * Attach childId under parentId. Prevents self-parenting and cycles.
   */
  setParent(childId, parentId, kind = "side") {
    if (!childId) throw new Error("childId is required");
    if (!parentId) return this.detachFromParent(childId);
    if (childId === parentId) {
      throw new Error("A conversation cannot be its own parent.");
    }

    // Ensure both rows exist
    if (!this.getSession(parentId)) {
      this.upsertSession({ conversation_id: parentId, kind: "main" });
    }
    if (!this.getSession(childId)) {
      this.upsertSession({ conversation_id: childId, kind: "side" });
    }

    // Cycle check: walk up from parentId to ensure childId is not an ancestor
    let cur = parentId;
    const seen = new Set();
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      if (cur === childId) {
        throw new Error(
          `Cycle detected: "${childId}" is already an ancestor of "${parentId}".`
        );
      }
      if (seen.has(cur)) break;
      seen.add(cur);
      const row = this.db
        .prepare("SELECT parent_id, lineage_detached FROM sessions WHERE conversation_id = ?")
        .get(cur);
      if (!row || !row.parent_id || row.lineage_detached) break;
      cur = row.parent_id;
    }

    const effectiveKind =
      kind && VALID_KINDS.has(kind) && kind !== "main" ? kind : "side";
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE sessions
         SET parent_id = ?, display_parent_id = NULL, lineage_detached = 0,
             kind = ?, updated_at = ?
         WHERE conversation_id = ?`
      )
      .run(parentId, effectiveKind, now, childId);

    this.#recomputeSubtreeRoots(childId);
    return this.getSession(childId);
  }

  /**
   * Promote a child conversation back to a standalone Main conversation.
   */
  detachFromParent(conversationId) {
    if (!conversationId) throw new Error("conversationId is required");
    if (!this.getSession(conversationId)) {
      this.upsertSession({ conversation_id: conversationId, kind: "main" });
    }
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE sessions
         SET parent_id = NULL, display_parent_id = NULL, lineage_detached = 1,
             kind = 'main', root_id = ?, updated_at = ?
         WHERE conversation_id = ?`
      )
      .run(conversationId, now, conversationId);

    this.#recomputeSubtreeRoots(conversationId);
    return this.getSession(conversationId);
  }

  setKind(conversationId, kind) {
    if (!VALID_KINDS.has(kind)) {
      throw new Error(`Invalid kind "${kind}". Expected main | side | btw | fork.`);
    }
    if (kind === "main") {
      return this.detachFromParent(conversationId);
    }
    const existing = this.getSession(conversationId);
    if (!existing) {
      throw new Error(`Session "${conversationId}" not found.`);
    }
    this.db
      .prepare("UPDATE sessions SET kind = ?, updated_at = ? WHERE conversation_id = ?")
      .run(kind, Date.now(), conversationId);
    return this.getSession(conversationId);
  }

  /**
   * Find nearest live (non-archived, non-detached) parent above conversationId.
   */
  getLiveParent(conversationId) {
    let cur = this.getSession(conversationId);
    if (!cur || cur.lineage_detached || !cur.parent_id) return null;
    const seen = new Set([conversationId]);
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const pid = cur.parent_id;
      if (!pid || seen.has(pid)) return null;
      seen.add(pid);
      const parent = this.getSession(pid);
      if (!parent) return null;
      if (!parent.archived) return parent;
      if (parent.lineage_detached) return null;
      cur = parent;
    }
    return null;
  }

  /**
   * Return all conversation IDs belonging to the same linked family tree.
   */
  getFamilyIds(conversationId) {
    const sess = this.getSession(conversationId);
    if (!sess) return new Set([conversationId]);
    const rootId = this.#computeRootId(
      conversationId,
      sess.lineage_detached ? null : sess.parent_id
    );
    const ids = new Set([rootId, conversationId]);
    const queue = [rootId];
    while (queue.length > 0) {
      const cur = queue.shift();
      const children = this.db
        .prepare(
          "SELECT conversation_id FROM sessions WHERE parent_id = ? AND lineage_detached = 0"
        )
        .all(cur);
      for (const ch of children) {
        if (!ids.has(ch.conversation_id)) {
          ids.add(ch.conversation_id);
          queue.push(ch.conversation_id);
        }
      }
    }
    return ids;
  }

  /**
   * Resolve "parent", sibling alias, or explicit conversation_id.
   */
  resolveTarget(callerId, targetRef) {
    const ref = String(targetRef || "").trim();
    if (!ref) return null;
    const lower = ref.toLowerCase();

    if (lower === "parent") {
      const p = this.getLiveParent(callerId);
      return p ? p.conversation_id : null;
    }

    // Direct ID hit
    const direct = this.getSession(ref);
    if (direct) return direct.conversation_id;

    // Alias lookup within the same linked family
    if (callerId) {
      const familyIds = this.getFamilyIds(callerId);
      for (const id of familyIds) {
        if (id === callerId) continue;
        const s = this.getSession(id);
        if (s?.alias && s.alias.toLowerCase() === lower) {
          return s.conversation_id;
        }
      }
    }

    // Fallback: allow targeting a known Antigravity conversation ID not yet in DB
    if (/^[0-9a-f-]{8,}$/i.test(ref)) {
      return ref;
    }
    return null;
  }

  enqueuePeerMessage({ fromId, toId, body }) {
    if (!fromId || !toId) throw new Error("fromId and toId are required");
    if (fromId === toId) {
      throw new Error("Refusing to send a peer message to the same conversation.");
    }
    const sender = this.getSession(fromId);
    const cleanBody = sanitizePeerBody(body);
    if (!cleanBody) throw new Error("Message body cannot be empty.");

    const wrapped = wrapCrossSessionMessage({
      fromId,
      fromName: sender?.title || sender?.alias || "",
      kind: sender?.kind,
      body: cleanBody,
    });
    const messageId = `pm_${crypto.randomUUID()}`;
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO peer_messages (
          message_id, from_id, from_name, to_id, raw_body, wrapped_body, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)`
      )
      .run(
        messageId,
        fromId,
        sender?.title || sender?.alias || fromId.slice(0, 8),
        toId,
        cleanBody,
        wrapped,
        now
      );

    // If sender is replying to someone who previously messaged sender, stamp replied_at
    this.db
      .prepare(
        `UPDATE peer_messages
         SET status = 'replied', replied_at = ?
         WHERE from_id = ? AND to_id = ? AND status IN ('delivered', 'read') AND replied_at IS NULL`
      )
      .run(now, toId, fromId);

    return {
      message_id: messageId,
      from_id: fromId,
      to_id: toId,
      status: "queued",
      wrapped_body: wrapped,
      created_at: now,
    };
  }

  enqueueChildNote({ parentId, childId, childTitle, childKind, summary }) {
    const clean = sanitizePeerBody(summary, 4000);
    if (!clean) return null;
    const noteId = `sn_${crypto.randomUUID()}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO queued_notes (
          note_id, parent_id, child_id, child_title, child_kind, summary, delivered, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        noteId,
        parentId,
        childId,
        childTitle || childId.slice(0, 8),
        childKind || "side",
        clean,
        now
      );
    return { note_id: noteId, parent_id: parentId, child_id: childId, created_at: now };
  }

  peekPendingFor(conversationId) {
    const messages = this.db
      .prepare(
        "SELECT * FROM peer_messages WHERE to_id = ? AND status = 'queued' ORDER BY created_at ASC"
      )
      .all(conversationId);
    const notes = this.db
      .prepare(
        "SELECT * FROM queued_notes WHERE parent_id = ? AND delivered = 0 ORDER BY created_at ASC"
      )
      .all(conversationId);
    return { messages, notes };
  }

  drainInbox(conversationId) {
    const { messages, notes } = this.peekPendingFor(conversationId);
    const now = Date.now();

    if (messages.length > 0) {
      const stmt = this.db.prepare(
        "UPDATE peer_messages SET status = 'read', delivered_at = COALESCE(delivered_at, ?), read_at = ? WHERE message_id = ?"
      );
      for (const m of messages) {
        stmt.run(now, now, m.message_id);
      }
    }
    if (notes.length > 0) {
      const stmt = this.db.prepare(
        "UPDATE queued_notes SET delivered = 1, delivered_at = ? WHERE note_id = ?"
      );
      for (const n of notes) {
        stmt.run(now, n.note_id);
      }
    }
    return { messages, notes };
  }

  getMessagesForConversation(conversationId, limit = 40) {
    if (conversationId) {
      return this.db
        .prepare(
          `SELECT * FROM peer_messages
           WHERE from_id = ? OR to_id = ?
           ORDER BY created_at DESC LIMIT ?`
        )
        .all(conversationId, conversationId, limit);
    }
    return this.db
      .prepare("SELECT * FROM peer_messages ORDER BY created_at DESC LIMIT ?")
      .all(limit);
  }

  getPendingCountsByConversation() {
    const msgCounts = new Map();
    const rows1 = this.db
      .prepare(
        "SELECT to_id AS cid, COUNT(*) AS cnt FROM peer_messages WHERE status = 'queued' GROUP BY to_id"
      )
      .all();
    for (const r of rows1) msgCounts.set(r.cid, (msgCounts.get(r.cid) || 0) + Number(r.cnt));

    const rows2 = this.db
      .prepare(
        "SELECT parent_id AS cid, COUNT(*) AS cnt FROM queued_notes WHERE delivered = 0 GROUP BY parent_id"
      )
      .all();
    for (const r of rows2) msgCounts.set(r.cid, (msgCounts.get(r.cid) || 0) + Number(r.cnt));

    return msgCounts;
  }

  getRecentReceipts(limit = 50) {
    return this.db
      .prepare(
        `SELECT message_id, from_id, from_name, to_id, raw_body, status, created_at, delivered_at, read_at, replied_at
         FROM peer_messages ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit);
  }
}
