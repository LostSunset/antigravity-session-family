#!/usr/bin/env node
import path from "node:path";
import { FamilyStore, resolveDataDir } from "../server/store.mjs";
import { extractLastAssistantSummary } from "../server/antigravity-api.mjs";
import { wrapSideSessionEvents } from "../server/sanitizer.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function writeStdout(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function main() {
  let payload = {};
  try {
    payload = await readStdin();
  } catch {
    writeStdout({});
    return;
  }

  const event = payload.hookEventName || "";
  const conversationId = payload.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!conversationId) {
    writeStdout({});
    return;
  }

  const dataDir = resolveDataDir();
  const store = new FamilyStore(path.join(dataDir, "family.db"));

  try {
    const existing = store.getSession(conversationId);
    const workspacePath = Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] || null : null;

    store.upsertSession({
      conversation_id: conversationId,
      transcript_path: payload.transcriptPath || existing?.transcript_path || null,
      workspace_path: workspacePath || existing?.workspace_path || null,
      summary:
        !existing?.summary && payload.lastUserInput
          ? String(payload.lastUserInput).slice(0, 140)
          : existing?.summary || "",
      run_state: event === "Stop" ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING",
    });

    if (event === "SessionStart") {
      const sess = store.getSession(conversationId);
      const injectSteps = [];

      if (sess && sess.parent_id && !sess.lineage_detached) {
        const parent = store.getLiveParent(conversationId);
        const parentLabel = parent
          ? `"${parent.title || parent.summary || parent.conversation_id}" (${parent.conversation_id})`
          : sess.parent_id;
        injectSteps.push({
          systemMessage: {
            systemMessage:
              `[Session Family] This conversation is a "${sess.kind}" child session attached to parent ${parentLabel}.` +
              (sess.alias ? ` Your family alias is "${sess.alias}".` : "") +
              ` When you have results or need coordination with your parent, call session_send_message(target="parent", message="...").`,
          },
        });
      }

      const { messages, notes } = store.drainInbox(conversationId);
      for (const m of messages) {
        injectSteps.push({ systemMessage: { systemMessage: m.wrapped_body } });
      }
      if (notes.length > 0) {
        injectSteps.push({
          systemMessage: { systemMessage: wrapSideSessionEvents(conversationId, notes) },
        });
      }

      writeStdout(injectSteps.length > 0 ? { injectSteps } : {});
      return;
    }

    if (event === "PreInvocation") {
      const { messages, notes } = store.drainInbox(conversationId);
      const injectSteps = [];
      for (const m of messages) {
        injectSteps.push({ systemMessage: { systemMessage: m.wrapped_body } });
      }
      if (notes.length > 0) {
        injectSteps.push({
          systemMessage: { systemMessage: wrapSideSessionEvents(conversationId, notes) },
        });
      }
      writeStdout(injectSteps.length > 0 ? { injectSteps } : {});
      return;
    }

    if (event === "Stop") {
      const sess = store.getSession(conversationId);
      const termReason = payload.terminationReason || "";

      // 1. If this is an attached child session completing a normal turn, enqueue a report for its parent
      if (
        sess &&
        sess.parent_id &&
        !sess.lineage_detached &&
        sess.wake_parent &&
        termReason === "NO_TOOL_CALL"
      ) {
        const liveParent = store.getLiveParent(conversationId);
        if (liveParent && liveParent.conversation_id !== conversationId) {
          const summary = extractLastAssistantSummary(
            payload.transcriptPath || sess.transcript_path
          );
          if (summary) {
            store.enqueueChildNote({
              parentId: liveParent.conversation_id,
              childId: conversationId,
              childTitle: sess.title || sess.summary || conversationId.slice(0, 8),
              childKind: sess.kind,
              summary,
            });
          }
        }
      }

      // 2. If this conversation has unread peer messages or child turn reports, wake/continue once
      const continuationActive = Boolean(payload.continuationActive);
      if (!continuationActive && termReason === "NO_TOOL_CALL") {
        const pending = store.peekPendingFor(conversationId);
        if (pending.messages.length > 0 || pending.notes.length > 0) {
          const drained = store.drainInbox(conversationId);
          const blocks = [];
          for (const m of drained.messages) blocks.push(m.wrapped_body);
          if (drained.notes.length > 0) {
            blocks.push(wrapSideSessionEvents(conversationId, drained.notes));
          }
          writeStdout({
            decision: "continue",
            reason: blocks.join("\n\n"),
          });
          return;
        }
      }

      writeStdout({});
      return;
    }

    writeStdout({});
  } catch (err) {
    process.stderr.write(`[session-family hook error] ${err?.message || err}\n`);
    writeStdout({});
  } finally {
    store.close();
  }
}

main();
