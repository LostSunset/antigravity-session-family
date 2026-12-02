---
name: side-session
description: Orchestrate parent-child conversations (Side Session, BTW, Fork), manage lineage via the drag-and-drop/right-click Session Family UI panel, and send cross-session peer messages. Use when the user asks to open a side chat, fork a conversation, ask a BTW side question, reparent/detach conversations, or inspect the conversation family tree.
---

# Side Session, BTW & Fork Workflow

Use the `session-family_tree` MCP tools to manage parent-child conversation trees and cross-session communication.

## Choosing the right child kind

- **`side`** (Side Session): A parallel workstream or sub-task related to the main conversation. Starts with a concise brief (`context_mode: "brief"`) and reports back to the parent.
- **`btw`** (By-The-Way child): A quick tangential question that should not pollute the main conversation's context. Captures recent turns (`context_mode: "last_n_turns"`) and can be closed/archived once answered.
- **`fork`** (Forked branch): Branches from the parent conversation's transcript (`context_mode: "last_n_turns"` or `"full"`) to explore an alternative direction independently; can later be detached into a top-level main conversation via `session_detach`.

## Common operations

1. **Open interactive drag-and-drop / right-click UI panel**: Call `open_session_tree` (opens in the right-hand auxiliary pane or via the left sidebar "Session Family" entry).
2. **Spawn a child conversation**: Call `session_start_child` with `kind` (`"side" | "btw" | "fork"`), `title`, `prompt`, optional `alias`, `context_mode`, and `wake_parent: true`. Always present the returned clickable link `[<title>](conversation://<conversationId>)` to the user.
3. **Reparent or promote conversations**:
   - Call `session_set_parent(child_id, parent_id, kind)` to attach an existing conversation under a parent.
   - Call `session_detach(conversation_id)` to promote a child conversation back to an independent main conversation.
   - Users can also drag-and-drop or right-click any conversation directly inside the **Session Family** panel.
4. **Cross-session messaging**:
   - Call `session_send_message(target, message)` where `target` can be `"parent"`, a sibling's `alias`, or an explicit `conversation_id`.
   - Call `session_check_inbox` to inspect or drain queued messages and child completion reports.
   - Note: Incoming messages are also auto-injected by the `PreInvocation` hook and child turn summaries are auto-collected by the `Stop` hook.
5. **Inspect family tree**: Call `session_list_family` to view all linked conversations, their live Antigravity `runState`, and delivery receipts (`peerReceipts`).
