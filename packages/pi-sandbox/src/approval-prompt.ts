import type { BoundaryRequest } from "@erichll/pi-auto-review/broker";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Default character budget for the assistant-text snippet in approval prompts. */
export const APPROVAL_CONTEXT_MAX_CHARS = 600;

/**
 * Assistant text from the current turn (entries after the last user message),
 * tail-truncated to maxChars. Returns undefined when the turn has no assistant
 * text, e.g. for user-run `!` commands.
 */
export function assistantContextSnippet(
  entries: readonly SessionEntry[] | undefined,
  maxChars = APPROVAL_CONTEXT_MAX_CHARS,
): string | undefined {
  if (!entries) return undefined;
  const latUserMsg = entries
    .map((entry) => entry.type === "message" && entry.message.role === "user")
    .lastIndexOf(true);
  const text = entries
    .slice(latUserMsg + 1)
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant"
        ? entry.message.content.flatMap((block) =>
            block.type === "text" ? [block.text] : [],
          )
        : [],
    )
    .join("\n")
    .trim();
  if (!text) return undefined;
  return text.length > maxChars ? `...${text.slice(-maxChars)}` : text;
}

/**
 * Multi-line approval prompt. The first line keeps the operation/target summary
 * (it is also used for the blocked-status report); command, cwd, agent, fallback
 * reason and the assistant-text snippet follow when available.
 */
export function formatApprovalTitle(
  request: BoundaryRequest,
  reason?: string,
  contextSnippet?: string,
): string {
  const target =
    request.surface === "host-ipc"
      ? request.command ?? request.operation
      : request.resolvedPath ??
        request.path ??
        request.destination ??
        request.operation;
  const lines = [`Sandbox approval required: ${request.operation} ${target}`];
  if (request.surface === "host-ipc") {
    lines.push(
      request.matchedPolicy?.rule === "unix-socket-eperm"
        ? "Warning: the first sandboxed attempt may already have had partial side effects. The retry runs on the host outside the OS sandbox."
        : "Warning: this command will run on the host outside the OS sandbox.",
    );
  }
  if (request.command && request.surface !== "host-ipc") {
    lines.push(`Command: ${request.command}`);
  }
  if (request.cwd) lines.push(`Cwd: ${request.cwd}`);
  if (request.agentName) lines.push(`Agent: ${request.agentName}`);
  if (reason) lines.push(`Reason: ${reason}`);
  if (contextSnippet) lines.push(`Context: ${contextSnippet}`);
  return lines.join("\n");
}
