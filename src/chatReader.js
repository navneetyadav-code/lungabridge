import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

function extractUserRequest(rawContent = "") {
  const match = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return match ? match[1].trim() : rawContent.trim();
}

/**
 * Reads local Antigravity conversation metadata and transcripts.
 */
export function createChatReader({
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "",
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "",
  currentConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || "",
  brainDir = path.join(os.homedir(), ".gemini", "antigravity", "brain"),
} = {}) {
  async function listChats({ pageSize = 20, includeArchived = false } = {}) {
    if (lsAddress && csrfToken) {
      const baseUrl = lsAddress.startsWith("http") ? lsAddress : `http://${lsAddress}`;
      const res = await fetch(`${baseUrl}/product.v1.ConversationService/ListConversations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        body: JSON.stringify({ pageSize, includeArchived }),
      });
      if (res.ok) {
        const data = await res.json();
        const conversations = (data.conversations || []).map((c) => ({
          id: c.id,
          title: c.annotations?.title || c.state?.summary || "(untitled)",
          runState: c.state?.runState || null,
          updateTime: c.state?.updateTime || null,
          tags: c.annotations?.tags || c.metadata?.tags || [],
          isCurrent: c.id === currentConversationId,
        }));
        return { currentConversationId, conversations };
      }
    }

    // Fallback: list directories in brainDir that have a transcript.jsonl
    const entries = fs.existsSync(brainDir) ? fs.readdirSync(brainDir, { withFileTypes: true }) : [];
    const conversations = entries
      .filter((e) => e.isDirectory() && SAFE_ID_RE.test(e.name))
      .map((e) => {
        const logPath = path.join(brainDir, e.name, ".system_generated", "logs", "transcript.jsonl");
        if (!fs.existsSync(logPath)) return null;
        const stat = fs.statSync(logPath);
        return {
          id: e.name,
          title: e.name === currentConversationId ? "(current chat)" : e.name,
          runState: null,
          updateTime: stat.mtime.toISOString(),
          tags: [],
          isCurrent: e.name === currentConversationId,
        };
      })
      .filter(Boolean)
      .sort((a, b) => Date.parse(b.updateTime) - Date.parse(a.updateTime))
      .slice(0, pageSize);

    return { currentConversationId, conversations };
  }

  function readChat({ conversationId = "", limit = 30, includeToolCalls = false } = {}) {
    const targetId = (conversationId || currentConversationId || "").trim();
    if (!targetId || !SAFE_ID_RE.test(targetId)) {
      throw new Error("Invalid or missing conversationId");
    }

    const logPath = path.join(brainDir, targetId, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(logPath)) {
      throw new Error(`Transcript not found for conversation ${targetId}`);
    }

    const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean);
    const messages = [];

    for (const line of lines) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }

      if (entry.type === "USER_INPUT" && entry.content) {
        messages.push({
          role: "user",
          stepIndex: entry.step_index,
          createdAt: entry.created_at,
          text: extractUserRequest(entry.content),
        });
      } else if (entry.type === "PLANNER_RESPONSE") {
        const hasText = typeof entry.content === "string" && entry.content.trim().length > 0;
        const toolNames = Array.isArray(entry.tool_calls)
          ? entry.tool_calls.map((t) => t.name).filter(Boolean)
          : [];

        if (hasText || (includeToolCalls && toolNames.length > 0)) {
          messages.push({
            role: "assistant",
            stepIndex: entry.step_index,
            createdAt: entry.created_at,
            text: hasText ? entry.content.trim() : "",
            ...(includeToolCalls && toolNames.length > 0 ? { toolCalls: toolNames } : {}),
          });
        }
      }
    }

    const sliced = messages.slice(-Math.max(1, Math.min(limit, 200)));
    return {
      conversationId: targetId,
      isCurrent: targetId === currentConversationId,
      totalMessages: messages.length,
      returnedMessages: sliced.length,
      messages: sliced,
    };
  }

  return { listChats, readChat };
}
