import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  SessionEntry,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { BoundaryRequest } from "@erichll/pi-auto-review/broker";
import {
  APPROVAL_CONTEXT_MAX_CHARS,
  assistantContextSnippet,
  formatApprovalTitle,
} from "../src/approval-prompt.ts";
import { registerPiSandbox } from "../src/index.ts";

// Session-entry builders shared by the snippet and integration tests.
// Casts keep the fixtures minimal: only the fields the code reads are set.

function userEntry(text: string): SessionEntry {
  return {
    type: "message",
    message: { role: "user", content: text },
  } as unknown as SessionEntry;
}

function assistantEntry(text?: string): SessionEntry {
  const content: unknown[] = [];
  if (text !== undefined) content.push({ type: "text", text });
  content.push({
    type: "toolCall",
    id: "call-1",
    name: "bash",
    arguments: { command: "printf ok" },
  });
  return {
    type: "message",
    message: { role: "assistant", content },
  } as unknown as SessionEntry;
}

describe("assistantContextSnippet", () => {
  it("collects assistant text of the current turn only", () => {
    const entries = [
      assistantEntry("previous turn"),
      userEntry("new task"),
      assistantEntry("first"),
      {
        type: "message",
        message: { role: "toolResult", content: [] },
      } as unknown as SessionEntry,
      assistantEntry("second"),
    ];
    assert.equal(assistantContextSnippet(entries), "first\nsecond");
  });

  it("tail-truncates to the character budget", () => {
    const long = "x".repeat(APPROVAL_CONTEXT_MAX_CHARS * 2) + "tail";
    const snippet = assistantContextSnippet([userEntry("go"), assistantEntry(long)]);
    assert.ok(snippet);
    assert.equal(snippet.length, APPROVAL_CONTEXT_MAX_CHARS + 3);
    assert.ok(snippet.startsWith("..."));
    assert.ok(snippet.endsWith("tail"));
    assert.equal(
      assistantContextSnippet([userEntry("go"), assistantEntry("abcdefghij")], 4),
      "...ghij",
    );
  });

  it("is undefined without assistant text in the turn", () => {
    assert.equal(assistantContextSnippet(undefined), undefined);
    assert.equal(assistantContextSnippet([]), undefined);
    assert.equal(assistantContextSnippet([userEntry("!")]), undefined);
    assert.equal(
      assistantContextSnippet([userEntry("go"), assistantEntry()]),
      undefined,
    );
  });
});

describe("formatApprovalTitle", () => {
  const networkRequest = {
    id: "r1",
    source: "sandbox-runtime",
    surface: "network",
    operation: "connect",
    cwd: "/work",
    command: "curl https://example.com",
    destination: "example.com:443",
    agentName: "scout",
    matchedPolicy: { decision: "ask", rule: "network-unmatched" },
  } as unknown as BoundaryRequest;

  it("adds command, cwd, agent, reason and context lines for network", () => {
    const lines = formatApprovalTitle(networkRequest, "broker unavailable", "why it runs").split("\n");
    assert.equal(lines[0], "Sandbox approval required: connect example.com:443");
    assert.ok(lines.includes("Command: curl https://example.com"));
    assert.ok(lines.includes("Cwd: /work"));
    assert.ok(lines.includes("Agent: scout"));
    assert.ok(lines.includes("Reason: broker unavailable"));
    assert.ok(lines.includes("Context: why it runs"));
    const minimal = {
      surface: "network",
      operation: "connect",
      destination: "example.com:443",
    } as unknown as BoundaryRequest;
    assert.equal(
      formatApprovalTitle(minimal),
      "Sandbox approval required: connect example.com:443",
    );
  });

  it("shows the host-ipc command once, as the target", () => {
    const request = {
      ...networkRequest,
      surface: "host-ipc",
      operation: "execute-host",
      command: "tmux ls",
      matchedPolicy: { decision: "ask", rule: "preflight-prefix:tmux" },
    } as unknown as BoundaryRequest;
    const title = formatApprovalTitle(request);
    assert.equal(title.split("\n")[0], "Sandbox approval required: execute-host tmux ls");
    assert.ok(!title.includes("Command:"));
    assert.match(title, /Warning: this command will run on the host/);
  });
});

describe("humanApproval wiring", () => {
  it("carries context end to end; deny and no-context paths", async () => {
    let bashTool: ToolDefinition | undefined;
    const pi = {
      registerTool(tool: ToolDefinition) {
        if (tool.name === "bash") bashTool = tool;
      },
      on() {},
      getActiveTools() {
        return ["bash"];
      },
    } as unknown as ExtensionAPI;
    await registerPiSandbox(pi, {
      subagentProvider: "off",
      hostIPC: {
        mode: "ask",
        preflightCommandPrefixes: ["printf"],
        retryOnUnixSocketError: false,
      },
    });
    assert.ok(bashTool);

    const cwd = mkdtempSync(join(tmpdir(), "pi-sandbox-prompt-"));
    const prompts: string[] = [];
    let answer = "Allow this exact operation once";
    let entries: SessionEntry[] = [
      userEntry("run the probe"),
      assistantEntry("Checking the release index before fetching."),
    ];
    const ctx = {
      cwd,
      hasUI: true,
      ui: {
        async select(prompt: string) {
          prompts.push(prompt);
          return answer;
        },
        notify() {},
      },
      sessionManager: {
        getSessionId: () => "prompt-session",
        getSessionFile: () => undefined,
        getBranch: () => entries,
      },
    } as unknown as ExtensionToolContext;
    const execute = async (command: string) => {
      const result = await bashTool!.execute("call-1", { command }, undefined, undefined, ctx);
      return result.content[0]?.type === "text" ? result.content[0].text : "";
    };

    try {
      assert.match(await execute("printf prompt-context-ok"), /prompt-context-ok/);
      assert.equal(prompts.length, 1);
      const prompt = prompts[0];
      assert.ok(prompt);
      assert.match(prompt, /^Sandbox approval required: execute-host printf prompt-context-ok/);
      assert.ok(prompt.includes(`Cwd: ${cwd}`));
      assert.match(prompt, /Context: Checking the release index before fetching\./);

      answer = "Deny";
      assert.match(await execute("printf should-not-run"), /host-IPC execution denied/);

      answer = "Allow this exact operation once";
      entries = [userEntry("!printf ok")];
      await execute("printf ok");
      const last = prompts[prompts.length - 1];
      assert.ok(last);
      assert.ok(!last.includes("Context:"));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
