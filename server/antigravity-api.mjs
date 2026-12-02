import fs from "node:fs";
import path from "node:path";

/**
 * Local Antigravity ConversationService HTTP+JSON client + transcript reader.
 */
export class AntigravityClient {
  constructor() {
    this.address = process.env.ANTIGRAVITY_LS_ADDRESS || "";
    this.csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
  }

  isConfigured() {
    return Boolean(this.address && this.csrfToken);
  }

  async #rpc(method, body) {
    if (!this.isConfigured()) {
      return { ok: false, error: "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN not set" };
    }
    const url = `http://${this.address}/product.v1.ConversationService/${method}`;
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": this.csrfToken,
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        return { ok: false, status: resp.status, error: text || `HTTP ${resp.status}` };
      }
      const data = await resp.json();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async listConversations({ pageSize = 50, includeArchived = false, projectId, parentConversationId } = {}) {
    const body = { pageSize, includeArchived };
    if (projectId) body.projectId = projectId;
    if (parentConversationId !== undefined) body.parentConversationId = parentConversationId;
    const res = await this.#rpc("ListConversations", body);
    if (!res.ok) return { ok: false, conversations: [], error: res.error };
    return {
      ok: true,
      conversations: res.data?.conversations || [],
      nextPageToken: res.data?.nextPageToken || "",
    };
  }

  async getConversation(conversationId) {
    const res = await this.#rpc("GetConversation", { conversationId });
    if (!res.ok) return { ok: false, conversation: null, error: res.error };
    return { ok: true, conversation: res.data?.conversation || res.data || null };
  }

  async createConversation({ projectId, title, tags, model, prompt } = {}) {
    const body = {};
    if (projectId) body.projectId = projectId;
    if (title) body.title = title;
    if (Array.isArray(tags) && tags.length > 0) body.tags = tags;
    if (model) body.model = model;
    if (prompt) body.prompt = [{ text: prompt }];
    const res = await this.#rpc("CreateConversation", body);
    if (!res.ok) return { ok: false, conversation: null, error: res.error };
    return { ok: true, conversation: res.data?.conversation || null };
  }

  async updateConversation(conversationId, annotations) {
    const res = await this.#rpc("UpdateConversation", { conversationId, annotations });
    if (!res.ok) return { ok: false, conversation: null, error: res.error };
    return { ok: true, conversation: res.data?.conversation || res.data || null };
  }
}

/**
 * Resolve default Antigravity transcript path for a conversation ID.
 */
export function resolveTranscriptPath(conversationId, explicitPath) {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (!home || !conversationId) return null;
  const candidates = [
    path.join(home, ".gemini", "antigravity", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"),
    path.join(home, ".gemini", "antigravity-cli", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Parse user & assistant text turns from an Antigravity transcript.jsonl file.
 */
export function parseTranscriptTurns(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const turns = [];

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const role = entry.role || entry.type || entry.sender || "";
    let text = "";

    if (typeof entry.text === "string") {
      text = entry.text;
    } else if (typeof entry.content === "string") {
      text = entry.content;
    } else if (Array.isArray(entry.content)) {
      text = entry.content
        .map((c) => (typeof c === "string" ? c : c?.text || ""))
        .filter(Boolean)
        .join("\n");
    } else if (typeof entry.message === "string") {
      text = entry.message;
    } else if (entry.userMessage && typeof entry.userMessage === "string") {
      text = entry.userMessage;
    } else if (entry.response && typeof entry.response === "string") {
      text = entry.response;
    }

    const clean = text.trim();
    if (!clean) continue;

    const normalizedRole = /user|human/i.test(role)
      ? "user"
      : /assistant|model|agent/i.test(role)
      ? "assistant"
      : null;

    if (normalizedRole) {
      turns.push({ role: normalizedRole, text: clean });
    }
  }
  return turns;
}

/**
 * Build fork/BTW context excerpt from a parent conversation's transcript.
 */
export function buildForkContext(conversationId, explicitPath, mode = "last_n_turns", maxTurns = 6) {
  if (mode === "brief") return "";
  const tp = resolveTranscriptPath(conversationId, explicitPath);
  if (!tp) return "";
  const turns = parseTranscriptTurns(tp);
  if (turns.length === 0) return "";

  const selected = mode === "full" ? turns.slice(-30) : turns.slice(-Math.max(1, maxTurns));
  const formatted = selected
    .map((t, idx) => {
      const body = t.text.length > 1200 ? t.text.slice(0, 1200) + "...[truncated]" : t.text;
      return `[Turn ${idx + 1} - ${t.role.toUpperCase()}]\n${body}`;
    })
    .join("\n\n");

  return formatted.slice(0, 12000);
}

/**
 * Extract the last assistant message from transcript.jsonl for Stop hook auto-reporting.
 */
export function extractLastAssistantSummary(transcriptPath, maxChars = 1500) {
  const turns = parseTranscriptTurns(transcriptPath);
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "assistant") {
      const txt = turns[i].text.trim();
      return txt.length > maxChars ? txt.slice(0, maxChars) + "...[truncated]" : txt;
    }
  }
  return "";
}
