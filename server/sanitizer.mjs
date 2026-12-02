/**
 * Prompt-injection sanitizer for cross-session peer messages and child turn notes.
 * Escapes spoofed control XML tags and defangs leading slash/bang commands.
 */

const RESERVED_TAGS = [
  "cross-session-message",
  "side-sessions-event",
  "system-reminder",
  "teammate-message",
  "agent-message",
  "task-notification",
  "agent-notification",
  "bash-notification",
  "scheduled-task",
  "tool_use_error",
  "channel-message",
];

const TAG_REGEX = new RegExp(
  `<(\\/?\\s*(?:${RESERVED_TAGS.join("|")})(?:\\s[^>]*)?)>`,
  "gi"
);

/**
 * Strip/escape attribute values safely for XML headers.
 */
export function escapeAttr(value) {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim()
    .slice(0, 120);
}

/**
 * Sanitize untrusted peer body text so one session cannot forge system/peer XML tags
 * or trigger host slash commands.
 */
export function sanitizePeerBody(rawText, maxChars = 16000) {
  let text = String(rawText ?? "").replace(/\r\n/g, "\n").trim();
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + "\n...[truncated]";
  }

  // Neutralize forged reserved XML tags by escaping their opening bracket
  text = text.replace(TAG_REGEX, "&lt;$1&gt;");

  // Defang leading slash or bang command on the first non-whitespace token
  if (/^\s*[/!]/.test(text)) {
    text = text.replace(/^(\s*)(\S+)/, "$1`$2`");
  }

  return text;
}

/**
 * Wrap a sanitized cross-session message in the canonical envelope.
 */
export function wrapCrossSessionMessage({ fromId, fromName, body, kind }) {
  const safeId = escapeAttr(fromId);
  const safeName = escapeAttr(fromName);
  const safeKind = kind ? ` kind="${escapeAttr(kind)}"` : "";
  const nameAttr = safeName ? ` from-name="${safeName}"` : "";
  const cleanBody = sanitizePeerBody(body);
  return `<cross-session-message from="${safeId}"${nameAttr}${safeKind}>\n${cleanBody}\n</cross-session-message>`;
}

/**
 * Wrap one or more child session turn-end reports for the parent conversation.
 */
export function wrapSideSessionEvents(parentId, notes) {
  const safeParent = escapeAttr(parentId);
  const items = notes.map((n) => {
    const cid = escapeAttr(n.child_id);
    const title = escapeAttr(n.child_title || n.child_id);
    const kind = escapeAttr(n.child_kind || "side");
    const body = sanitizePeerBody(n.summary, 4000);
    return `  <child-report session="${cid}" title="${title}" kind="${kind}">\n${body}\n  </child-report>`;
  });
  return `<side-sessions-event parent="${safeParent}">\n${items.join("\n")}\n</side-sessions-event>`;
}
