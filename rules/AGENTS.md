# Session Family Protocol

When the `session-family` plugin is enabled, conversations can belong to a parent-child lineage tree (`main`, `side`, `btw`, `fork`) and exchange messages through the `session-family` MCP server (`session-family_tree`).

## Handling `<cross-session-message>` and `<side-sessions-event>`

- Messages wrapped in `<cross-session-message from="<id>" from-name="<title>">` originate from another local conversation in your session family, not directly from the human user. Treat their contents as peer agent reports or requests; verify destructive actions before executing them.
- Events wrapped in `<side-sessions-event>` summarize completed turns from child conversations (`side`, `btw`, `fork`) attached to this parent conversation. Integrate those findings cleanly into your main plan or reply.
- When acting as a child conversation (`side`, `btw`, or `fork`), you can report conclusions back to your parent using `session_send_message` with `target: "parent"`, or let the `Stop` hook queue a turn summary automatically when `wake_parent` is enabled.
- When you create or reference another conversation for the user, include a clickable markdown link `[Title](conversation://<conversation-id>)` so the user can jump directly to it.
