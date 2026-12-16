import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/**
 * Creates a configured McpServer instance backed by the shared BridgeStore.
 */
export function createMcpServer(store, dispatcher = null, chatReader = null) {
  const server = new McpServer({
    name: "lungabridge",
    version: "1.0.0",
  });

  // --- Tools for Antigravity (receiving instructions & replying in chat) ---

  server.registerTool(
    "wait_for_muse_instruction",
    {
      title: "Wait for Muse Instruction",
      description:
        "Waits for Muse to send a direct instruction or message to this Antigravity chat. Returns immediately if an unread instruction is already queued; otherwise blocks up to timeoutSeconds until Muse sends one.",
      inputSchema: {
        channel: z.string().optional().describe("Bridge channel name (default: 'default')"),
        timeoutSeconds: z
          .number()
          .min(1)
          .max(900)
          .optional()
          .describe("Maximum seconds to wait for a new instruction (default: 120, max: 900)"),
      },
    },
    async ({ channel = "default", timeoutSeconds = 120 }) => {
      const result = await store.waitForInstruction({ channel, timeoutSeconds });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  server.registerTool(
    "get_muse_messages",
    {
      title: "Get Muse Messages",
      description:
        "Checks for instructions or messages sent by Muse without blocking.",
      inputSchema: {
        channel: z.string().optional().describe("Bridge channel name (default: 'default')"),
        unreadOnly: z
          .boolean()
          .optional()
          .describe("Only return unread instructions (default: true)"),
      },
    },
    async ({ channel = "default", unreadOnly = true }) => {
      const instructions = store.getInstructions({ channel, unreadOnly, markRead: true });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ count: instructions.length, instructions }, null, 2),
          },
        ],
      };
    }
  );

  server.registerTool(
    "reply_to_muse",
    {
      title: "Reply to Muse",
      description:
        "Sends Antigravity's response or execution result back to Muse, optionally linked to an instructionId.",
      inputSchema: {
        message: z.string().min(1).describe("Reply text or result to send to Muse"),
        instructionId: z
          .string()
          .optional()
          .describe("Optional ID of the Muse instruction being answered"),
        status: z
          .enum(["completed", "in_progress", "blocked", "error"])
          .optional()
          .describe("Completion status (default: 'completed')"),
        channel: z.string().optional().describe("Bridge channel name (default: 'default')"),
      },
    },
    async ({ message, instructionId, status = "completed", channel = "default" }) => {
      const reply = store.addReply({ message, instructionId, status, channel });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ delivered: true, reply }, null, 2),
          },
        ],
      };
    }
  );

  // --- Tools for Muse (instructing Antigravity & reading replies) ---

  server.registerTool(
    "instruct_antigravity",
    {
      title: "Instruct Antigravity",
      description:
        "Sends a direct instruction or message from Muse to Antigravity in the active chat. Optionally waits for Antigravity's reply.",
      inputSchema: {
        instruction: z.string().min(1).describe("The instruction or prompt for Antigravity"),
        context: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional structured context from Muse"),
        channel: z.string().optional().describe("Bridge channel name (default: 'default')"),
        priority: z
          .enum(["low", "normal", "high", "urgent"])
          .optional()
          .describe("Instruction priority (default: 'normal')"),
        waitForReply: z
          .boolean()
          .optional()
          .describe("Wait for Antigravity to call reply_to_muse (default: false)"),
        timeoutSeconds: z
          .number()
          .min(1)
          .max(600)
          .optional()
          .describe("Max seconds to wait if waitForReply is true (default: 120)"),
      },
    },
    async ({
      instruction,
      context,
      channel = "default",
      priority = "normal",
      waitForReply = false,
      timeoutSeconds = 120,
    }) => {
      const { item, hadListeners } = store.addInstruction({
        instruction,
        context: context ?? null,
        channel,
        priority,
        sender: "muse",
      });

      let autoDispatch = { dispatched: false };
      if (!hadListeners && dispatcher?.enabled) {
        try {
          autoDispatch = await dispatcher.dispatch(item);
        } catch (err) {
          autoDispatch = { dispatched: false, error: err.message };
        }
      }

      if (!waitForReply) {
        const status = store.getStatus(channel);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  queued: true,
                  autoDispatch,
                  instruction: item,
                  activeAntigravityListeners: status.activeAntigravityListeners,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const replyResult = await store.waitForReply({
        channel,
        instructionId: item.id,
        timeoutSeconds,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                instruction: item,
                ...replyResult,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "get_antigravity_replies",
    {
      title: "Get Antigravity Replies",
      description: "Reads replies sent by Antigravity back to Muse.",
      inputSchema: {
        channel: z.string().optional().describe("Bridge channel name (default: 'default')"),
        unreadOnly: z
          .boolean()
          .optional()
          .describe("Only return unread replies (default: true)"),
      },
    },
    async ({ channel = "default", unreadOnly = true }) => {
      const replies = store.getReplies({ channel, unreadOnly, markRead: true });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ count: replies.length, replies }, null, 2),
          },
        ],
      };
    }
  );

  const buildStatus = (channel = "default") => ({
    ...store.getStatus(channel),
    autoDispatchEnabled: Boolean(dispatcher?.enabled),
    newChatAvailable: Boolean(dispatcher?.canDispatch),
  });

  const statusToolConfig = {
    title: "Get Status",
    description:
      "Returns current LUNGABRIDGE status, active Antigravity listeners, auto-dispatch/new_chat availability, queue counts, and recent events.",
    inputSchema: {
      channel: z.string().optional().describe("Bridge channel name (default: 'default')"),
    },
  };

  server.registerTool("get_bridge_status", statusToolConfig, async ({ channel = "default" }) => ({
    content: [{ type: "text", text: JSON.stringify(buildStatus(channel), null, 2) }],
  }));

  server.registerTool("get_status", statusToolConfig, async ({ channel = "default" }) => ({
    content: [{ type: "text", text: JSON.stringify(buildStatus(channel), null, 2) }],
  }));

  server.registerTool(
    "report_progress",
    {
      title: "Report Task Progress",
      description:
        "Updates the current step, completion percentage, and estimated time remaining (ETA) for an active instruction so get_status shows live progress.",
      inputSchema: {
        currentStep: z.string().min(1).describe("Current step description"),
        instructionId: z
          .string()
          .optional()
          .describe("Target instruction ID (defaults to latest active instruction)"),
        completedSteps: z.number().int().min(0).optional().describe("Steps completed so far"),
        totalSteps: z.number().int().min(1).optional().describe("Total planned steps"),
        percent: z.number().min(0).max(100).optional().describe("Completion percentage (0-100)"),
        etaSeconds: z.number().min(0).optional().describe("Estimated seconds remaining"),
        note: z.string().optional().describe("Optional short status note"),
        channel: z.string().optional().describe("Bridge channel name (default: 'default')"),
      },
    },
    async (args) => {
      const updated = store.updateProgress(args);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              updated ? { updated: true, instructionId: updated.id, progress: updated.progress } : { updated: false, error: "No active instruction found" },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "new_chat",
    {
      title: "Open New Antigravity Chat",
      description:
        "Opens a brand-new Antigravity conversation with Muse's instruction and optionally keeps that new chat listening on the channel so Muse can continue the conversation there.",
      inputSchema: {
        instruction: z.string().min(1).describe("Initial instruction or prompt for the new chat"),
        title: z.string().optional().describe("Optional title for the new Antigravity chat"),
        context: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional structured context from Muse"),
        channel: z
          .string()
          .optional()
          .describe("Channel name for continuing the conversation (default: 'default')"),
        model: z
          .enum(["flash_lite", "flash", "pro"])
          .optional()
          .describe("Model tier for the new chat (default: 'flash')"),
        keepListening: z
          .boolean()
          .optional()
          .describe("Have the new chat keep listening for follow-ups on the channel (default: true)"),
        waitForReply: z
          .boolean()
          .optional()
          .describe("Wait for the new chat to reply via reply_to_muse (default: false)"),
        timeoutSeconds: z
          .number()
          .min(1)
          .max(600)
          .optional()
          .describe("Max seconds to wait if waitForReply is true (default: 120)"),
      },
    },
    async ({
      instruction,
      title,
      context,
      channel = "default",
      model = "flash",
      keepListening = true,
      waitForReply = false,
      timeoutSeconds = 120,
    }) => {
      if (!dispatcher?.canDispatch) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  error:
                    "new_chat requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN in LUNGABRIDGE environment.",
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const { item } = store.addInstruction({
        instruction,
        context: context ?? null,
        channel,
        priority: "normal",
        sender: "muse",
      });

      const dispatchResult = await dispatcher.dispatch(item, {
        title,
        model,
        keepListening,
      });

      if (!waitForReply) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...dispatchResult,
                  channel,
                  instruction: item,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const replyResult = await store.waitForReply({
        channel,
        instructionId: item.id,
        timeoutSeconds,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...dispatchResult,
                channel,
                instruction: item,
                ...replyResult,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "list_chats",
    {
      title: "List Antigravity Chats",
      description:
        "Lists recent Antigravity conversations (id, title/summary, runState, updateTime) and identifies the current active chat.",
      inputSchema: {
        pageSize: z.number().int().min(1).max(100).optional().describe("Max chats to return (default: 20)"),
        includeArchived: z.boolean().optional().describe("Include archived chats (default: false)"),
      },
    },
    async ({ pageSize = 20, includeArchived = false }) => {
      if (!chatReader) {
        return { isError: true, content: [{ type: "text", text: "Chat reader not configured" }] };
      }
      const data = await chatReader.listChats({ pageSize, includeArchived });
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.registerTool(
    "read_chat",
    {
      title: "Read Antigravity Chat History",
      description:
        "Reads the ongoing conversation messages (user prompts and Antigravity replies) from an Antigravity chat. Defaults to the current chat if conversationId is omitted.",
      inputSchema: {
        conversationId: z
          .string()
          .optional()
          .describe("Target conversation ID (defaults to the current active chat)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Number of most recent messages to return (default: 30)"),
        includeToolCalls: z
          .boolean()
          .optional()
          .describe("Include tool call names made by Antigravity (default: false)"),
      },
    },
    async ({ conversationId, limit = 30, includeToolCalls = false }) => {
      if (!chatReader) {
        return { isError: true, content: [{ type: "text", text: "Chat reader not configured" }] };
      }
      try {
        const data = chatReader.readChat({ conversationId, limit, includeToolCalls });
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err.message }] };
      }
    }
  );

  // --- Multi-Agent Aliases, Leader & Peer-to-Peer Tools ---

  server.registerTool(
    "register_agent",
    {
      title: "Register Agent Alias",
      description:
        "Registers or reconnects an AI client with an auto-assigned unique alias (if omitted), capabilities, and optional leader flag without creating duplicates.",
      inputSchema: {
        alias: z.string().optional().describe("Preferred alias (auto-assigned if omitted)"),
        clientKey: z.string().optional().describe("Stable client key so reconnections reuse the same agent"),
        role: z.string().optional().describe("Role label (e.g., 'leader', 'coder', 'reviewer')"),
        clientName: z.string().optional().describe("Client type name (e.g., 'antigravity', 'chatgpt')"),
        capabilities: z.array(z.string()).optional().describe("Capabilities list (e.g., ['git', 'browser', 'python'])"),
        language: z.string().optional().describe("Preferred UI/response language code (e.g., 'en', 'hi', 'es')"),
        isLeader: z.boolean().optional().describe("Set as the Leader agent (default: false unless first agent)"),
      },
    },
    async ({ alias, clientKey, role, clientName, capabilities, language, isLeader = false }) => {
      const agent = store.registerAgent({ alias, clientKey, role, clientName, capabilities, language, isLeader });
      return { content: [{ type: "text", text: JSON.stringify({ registered: true, agent }, null, 2) }] };
    }
  );

  server.registerTool(
    "rename_agent",
    {
      title: "Rename Agent Alias",
      description: "Changes an existing agent's alias so all participants see the new name.",
      inputSchema: {
        target: z.string().min(1).describe("Current agent ID or alias"),
        newAlias: z.string().min(1).describe("New unique alias"),
      },
    },
    async ({ target, newAlias }) => {
      try {
        const agent = store.renameAgent(target, newAlias);
        if (!agent) {
          return { isError: true, content: [{ type: "text", text: `Agent "${target}" not found` }] };
        }
        return { content: [{ type: "text", text: JSON.stringify({ renamed: true, agent }, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err.message }] };
      }
    }
  );

  server.registerTool(
    "list_agents",
    {
      title: "List Connected Agents",
      description: "Lists all registered agents, their aliases, leader status, and the active global default prompt.",
      inputSchema: {},
    },
    async () => {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                defaultPrompt: store.getDefaultPrompt(),
                agents: store.listAgents(),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "remove_agent",
    {
      title: "Remove Agent",
      description: "Removes a registered agent by ID or alias from the hub.",
      inputSchema: {
        target: z.string().min(1).describe("Agent ID or alias to remove"),
      },
    },
    async ({ target }) => {
      const removed = store.removeAgent(target);
      if (!removed) {
        return { isError: true, content: [{ type: "text", text: `Agent "${target}" not found` }] };
      }
      return { content: [{ type: "text", text: JSON.stringify({ removed: true, agent: removed }, null, 2) }] };
    }
  );

  server.registerTool(
    "send_to_agent",
    {
      title: "Send Message to Agent",
      description:
        "Sends a message or task from any agent alias (e.g. Leader) to another agent alias (or 'all' to broadcast to all registered agents). Automatically prepends the global default prompt.",
      inputSchema: {
        from: z.string().min(1).describe("Sender agent alias (e.g., 'leader', 'muse', 'chatgpt')"),
        to: z.string().min(1).describe("Target agent alias, or 'all' to broadcast"),
        message: z.string().min(1).describe("Instruction or message text"),
        context: z.record(z.string(), z.unknown()).optional().describe("Optional structured context"),
        priority: z.enum(["low", "normal", "high", "urgent"]).optional().describe("Priority (default: 'normal')"),
        waitForReply: z.boolean().optional().describe("Wait for target agent's reply (default: false)"),
        timeoutSeconds: z.number().min(1).max(600).optional().describe("Max seconds to wait if waitForReply=true"),
      },
    },
    async ({
      from,
      to,
      message,
      context = null,
      priority = "normal",
      waitForReply = false,
      timeoutSeconds = 120,
    }) => {
      const targets =
        to.trim().toLowerCase() === "all"
          ? store
              .listAgents()
              .filter((a) => a.alias.toLowerCase() !== from.trim().toLowerCase())
              .map((a) => a.alias)
          : [to.trim()];

      if (targets.length === 0) {
        targets.push("default");
      }

      const queued = [];
      for (const targetAlias of targets) {
        const { item } = store.addInstruction({
          instruction: message,
          context,
          channel: targetAlias,
          priority,
          sender: from.trim(),
          to: targetAlias,
          applyDefault: true,
        });
        queued.push(item);
      }

      if (!waitForReply || queued.length !== 1) {
        return {
          content: [{ type: "text", text: JSON.stringify({ sent: true, count: queued.length, items: queued }, null, 2) }],
        };
      }

      const replyResult = await store.waitForReply({
        channel: queued[0].channel,
        instructionId: queued[0].id,
        timeoutSeconds,
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ sent: true, item: queued[0], ...replyResult }, null, 2) }],
      };
    }
  );

  server.registerTool(
    "wait_for_agent_messages",
    {
      title: "Wait for Messages Addressed to Agent",
      description: "Waits for messages sent to a specific agent alias via send_to_agent.",
      inputSchema: {
        agent: z.string().min(1).describe("Your agent alias (used as the inbox channel)"),
        timeoutSeconds: z.number().min(1).max(600).optional().describe("Max seconds to wait (default: 120)"),
      },
    },
    async ({ agent, timeoutSeconds = 120 }) => {
      const result = await store.waitForInstruction({ channel: agent, timeoutSeconds });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.registerTool(
    "set_default_prompt",
    {
      title: "Set Global Default Prompt",
      description: "Sets a definite global prompt that is automatically attached to all instructions and peer messages.",
      inputSchema: {
        prompt: z.string().describe("Global default prompt text (empty string clears it)"),
      },
    },
    async ({ prompt }) => {
      const saved = store.setDefaultPrompt(prompt);
      return { content: [{ type: "text", text: JSON.stringify({ updated: true, defaultPrompt: saved }, null, 2) }] };
    }
  );

  server.registerTool(
    "get_default_prompt",
    {
      title: "Get Global Default Prompt",
      description: "Returns the currently configured global default prompt.",
      inputSchema: {},
    },
    async () => {
      return { content: [{ type: "text", text: JSON.stringify({ defaultPrompt: store.getDefaultPrompt() }, null, 2) }] };
    }
  );

  // --- Shared Goal & Bounded Shared Memory (100h+ Scalable) ---

  server.registerTool(
    "set_goal",
    {
      title: "Set Shared Goal",
      description:
        "Sets the overarching shared goal and milestones so all connected agents stay aligned across long runs.",
      inputSchema: {
        goal: z.string().describe("Main goal description"),
        milestones: z.array(z.string()).optional().describe("Optional list of milestones"),
      },
    },
    async ({ goal, milestones = [] }) => {
      const saved = store.setGoal({ goal, milestones });
      return { content: [{ type: "text", text: JSON.stringify({ updated: true, sharedGoal: saved }, null, 2) }] };
    }
  );

  server.registerTool(
    "get_goal",
    {
      title: "Get Shared Goal",
      description: "Reads the current shared goal and milestones.",
      inputSchema: {},
    },
    async () => {
      return { content: [{ type: "text", text: JSON.stringify(store.getGoal(), null, 2) }] };
    }
  );

  server.registerTool(
    "save_memory",
    {
      title: "Save Shared Memory",
      description:
        "Upserts a keyed shared memory entry (bounded, LRU-evicted, optional TTL) so agents share findings without re-reading everything or bloating context.",
      inputSchema: {
        key: z.string().min(1).describe("Unique memory key (e.g., 'auth_flow', 'deploy_url')"),
        value: z.string().min(1).describe("Full memory content (max 16KB)"),
        summary: z.string().optional().describe("Short 1-line summary for compact search results"),
        tags: z.array(z.string()).optional().describe("Optional tags for filtering"),
        author: z.string().optional().describe("Author agent alias"),
        ttlSeconds: z.number().int().positive().optional().describe("Optional auto-expiry in seconds"),
      },
    },
    async (args) => {
      try {
        const entry = store.saveMemory(args);
        return { content: [{ type: "text", text: JSON.stringify({ saved: true, key: entry.key, updatedAt: entry.updatedAt }, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err.message }] };
      }
    }
  );

  server.registerTool(
    "search_memory",
    {
      title: "Search Shared Memory",
      description:
        "Searches shared memory and returns compact summaries (key, summary, tags, author) to keep context usage minimal.",
      inputSchema: {
        query: z.string().optional().describe("Optional text query"),
        tag: z.string().optional().describe("Optional tag filter"),
        limit: z.number().int().min(1).max(30).optional().describe("Max results (default: 10)"),
      },
    },
    async (args) => {
      const results = store.searchMemory(args);
      return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
    }
  );

  server.registerTool(
    "get_memory",
    {
      title: "Get Shared Memory Entry",
      description: "Retrieves the full value of a single shared memory entry by key.",
      inputSchema: {
        key: z.string().min(1).describe("Memory key to read"),
      },
    },
    async ({ key }) => {
      const entry = store.getMemory(key);
      if (!entry) {
        return { isError: true, content: [{ type: "text", text: `Memory key "${key}" not found` }] };
      }
      return { content: [{ type: "text", text: JSON.stringify(entry, null, 2) }] };
    }
  );

  server.registerTool(
    "delete_memory",
    {
      title: "Delete Shared Memory Entry",
      description: "Deletes an obsolete shared memory entry by key.",
      inputSchema: {
        key: z.string().min(1).describe("Memory key to delete"),
      },
    },
    async ({ key }) => {
      const deleted = store.deleteMemory(key);
      return { content: [{ type: "text", text: JSON.stringify({ deleted, key }, null, 2) }] };
    }
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List Tasks",
      description: "Lists recent tasks across channels with traceId, status, and progress.",
      inputSchema: {
        channel: z.string().optional().describe("Optional channel/alias filter"),
        limit: z.number().int().min(1).max(200).optional().describe("Max tasks to return (default: 40)"),
      },
    },
    async ({ channel, limit = 40 }) => {
      const tasks = store.listTasks({ channel, limit });
      return { content: [{ type: "text", text: JSON.stringify({ count: tasks.length, tasks }, null, 2) }] };
    }
  );

  server.registerTool(
    "route_by_capability",
    {
      title: "Route Task by Capability",
      description: "Finds an agent matching a capability tag and sends it an instruction.",
      inputSchema: {
        capability: z.string().min(1).describe("Required capability tag (e.g., 'python', 'browser', 'git')"),
        from: z.string().optional().describe("Sender alias"),
        message: z.string().min(1).describe("Instruction to send"),
        priority: z.enum(["low", "normal", "high"]).optional(),
      },
    },
    async ({ capability, from = "leader", message, priority = "normal" }) => {
      const matches = store.findAgentsByCapability(capability);
      if (matches.length === 0) {
        return {
          isError: true,
          content: [{ type: "text", text: `No agent registered with capability "${capability}"` }],
        };
      }
      const target = matches.find((a) => a.status === "connected") || matches[0];
      const { item } = store.addInstruction({
        instruction: message,
        channel: target.alias,
        sender: from,
        to: target.alias,
        priority,
        applyDefault: true,
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ routedTo: target.alias, item }, null, 2) }],
      };
    }
  );

  // --- MCP Resources (Readable live bridge state) ---

  server.registerResource(
    "shared-goal",
    "lungabridge://goal",
    {
      title: "Shared Goal & Milestones",
      description: "Current shared goal and milestones for all connected agents",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(store.getGoal(), null, 2) }],
    })
  );

  server.registerResource(
    "connected-agents",
    "lungabridge://agents",
    {
      title: "Connected Agents Registry",
      description: "Live list of registered agents, aliases, capabilities, and status",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(store.listAgents(), null, 2) }],
    })
  );

  server.registerResource(
    "default-prompt",
    "lungabridge://default-prompt",
    {
      title: "Global Default Prompt",
      description: "Global instruction prefix applied to bridged tasks",
      mimeType: "text/plain",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/plain", text: store.getDefaultPrompt() || "(empty)" }],
    })
  );

  server.registerResource(
    "recent-tasks",
    "lungabridge://tasks",
    {
      title: "Recent Tasks",
      description: "Recent tasks and trace status across channels",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(store.listTasks({ limit: 30 }), null, 2) }],
    })
  );

  // --- MCP Prompts (Reusable coordination templates) ---

  server.registerPrompt(
    "coordinate_swarm",
    {
      title: "Coordinate Multi-Agent Swarm",
      description: "Generates a structured coordination plan for delegating work across connected agents.",
      argsSchema: {
        objective: z.string().describe("Main objective to accomplish"),
      },
    },
    ({ objective }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Coordinate connected LUNGABRIDGE agents to achieve: "${objective}".\n1. Call list_agents to inspect capabilities.\n2. Save key context via save_memory.\n3. Delegate sub-tasks with send_to_agent or route_by_capability.\n4. Track completion via list_tasks.`,
          },
        },
      ],
    })
  );

  return server;
}
