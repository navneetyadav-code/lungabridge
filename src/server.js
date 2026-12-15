import express from "express";
import path from "node:path";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { BridgeStore } from "./bridgeStore.js";
import { createMcpServer } from "./mcpServer.js";
import { createAutoDispatcher } from "./autoDispatch.js";
import { createChatReader } from "./chatReader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const DEFAULT_PERSIST_PATH = path.resolve(__dirname, "..", "data", "bridge-state.json");

export function createBridgeApp({
  authToken = process.env.LUNGABRIDGE_TOKEN || "",
  passKey = process.env.PASS_KEY || "",
  dispatcher = null,
  chatReader = null,
  localBridgeUrl = process.env.LOCALBRIDGE_TARGET_URL || "http://127.0.0.1:3000/mcp",
  persistPath = DEFAULT_PERSIST_PATH,
} = {}) {
  const app = express();
  const store = new BridgeStore({ persistPath });
  const transports = new Map();
  const uiSessionSecret = authToken || passKey || randomUUID();

  function safeEqualStr(a, b) {
    const bufA = Buffer.from(String(a || ""), "utf8");
    const bufB = Buffer.from(String(b || ""), "utf8");
    if (bufA.length === 0 || bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
  }

  function signUiSession(nonce) {
    const sig = createHmac("sha256", uiSessionSecret).update(nonce).digest("base64url");
    return `${nonce}.${sig}`;
  }

  function parseCookies(cookieHeader = "") {
    const out = {};
    for (const part of String(cookieHeader).split(";")) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    return out;
  }

  function hasValidUiSession(req) {
    if (!passKey && !authToken) return true;
    const cookies = parseCookies(req.headers.cookie || "");
    const raw = cookies.lungabridge_ui || "";
    const dot = raw.indexOf(".");
    if (dot === -1) return false;
    const nonce = raw.slice(0, dot);
    if (!nonce) return false;
    return safeEqualStr(raw, signUiSession(nonce));
  }
  const resolvedDispatcher =
    dispatcher ||
    createAutoDispatcher({
      authToken,
      localPort: Number(process.env.PORT || process.env.LUNGABRIDGE_PORT || 8765),
    });
  const resolvedChatReader = chatReader || createChatReader();

  app.use(express.json({ limit: "2mb" }));

  // Allow local browser / remote Muse clients to connect without CORS issues
  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Accept, Authorization, mcp-session-id, Last-Event-ID"
    );
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Optional Bearer token authentication for MCP / API, plus UI session cookie for Web UI
  const requireMcpAuth = (req, res, next) => {
    if (!authToken) return next();
    const header = req.headers.authorization || "";
    const queryToken = typeof req.query.token === "string" ? req.query.token : "";
    const provided = header.startsWith("Bearer ") ? header.slice(7).trim() : queryToken;
    if (!safeEqualStr(provided, authToken)) {
      res.status(401).json({ error: "Unauthorized: invalid or missing Bearer token" });
      return;
    }
    next();
  };

  const requireApiAuth = (req, res, next) => {
    if (!authToken && !passKey) return next();
    if (hasValidUiSession(req)) return next();
    if (authToken) {
      const header = req.headers.authorization || "";
      const queryToken = typeof req.query.token === "string" ? req.query.token : "";
      const provided = header.startsWith("Bearer ") ? header.slice(7).trim() : queryToken;
      if (safeEqualStr(provided, authToken)) return next();
    }
    res.status(401).json({ error: "Unauthorized: login with PASS_KEY or provide Bearer token" });
  };

  app.use(express.static(PUBLIC_DIR));

  // UI PassKey login/session endpoints (browser session cookie — cleared on browser close)
  app.get("/api/ui/session", (req, res) => {
    const authRequired = Boolean(passKey || authToken);
    res.json({
      authenticated: !authRequired || hasValidUiSession(req),
      authRequired,
      passKeyConfigured: Boolean(passKey),
    });
  });

  app.post("/api/ui/login", (req, res) => {
    const provided = String(req.body?.passKey || "");
    const expected = passKey || authToken;
    if (!expected || safeEqualStr(provided, expected)) {
      const tokenVal = signUiSession(randomUUID());
      res.setHeader(
        "Set-Cookie",
        `lungabridge_ui=${encodeURIComponent(tokenVal)}; Path=/; HttpOnly; SameSite=Lax`
      );
      res.json({ ok: true });
      return;
    }
    res.status(401).json({ ok: false, error: "Invalid PASS_KEY" });
  });

  app.post("/api/ui/logout", (_req, res) => {
    res.setHeader("Set-Cookie", "lungabridge_ui=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
    res.json({ ok: true });
  });

  app.use("/mcp2", requireMcpAuth);
  app.use("/api", requireApiAuth);

  // --- Reverse Proxy for LocalBridge (/mcp -> LOCALBRIDGE_TARGET_URL) ---
  app.all(["/mcp", "/mcp/*splat"], async (req, res) => {
    try {
      const targetBase = new URL(localBridgeUrl);
      const suffix = req.originalUrl.replace(/^\/mcp/, "");
      const targetUrl = `${targetBase.origin}${targetBase.pathname.replace(/\/$/, "")}${suffix}`;

      const forwardHeaders = {};
      for (const key of [
        "content-type",
        "accept",
        "authorization",
        "mcp-session-id",
        "last-event-id",
      ]) {
        if (req.headers[key]) {
          forwardHeaders[key] = req.headers[key];
        }
      }

      const hasBody = !["GET", "HEAD"].includes(req.method.toUpperCase());
      const upstream = await fetch(targetUrl, {
        method: req.method,
        headers: forwardHeaders,
        body: hasBody && req.body !== undefined ? JSON.stringify(req.body) : undefined,
      });

      res.status(upstream.status);
      upstream.headers.forEach((val, key) => {
        if (!["transfer-encoding", "connection", "content-encoding"].includes(key.toLowerCase())) {
          res.setHeader(key, val);
        }
      });

      if (!upstream.body) {
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({
          error: "LocalBridge upstream unreachable",
          target: localBridgeUrl,
          detail: err.message,
        });
      }
    }
  });

  // --- Streamable HTTP MCP Endpoint (/mcp2) ---
  app.all("/mcp2", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"];

    try {
      if (req.method === "POST") {
        let transport = sessionId ? transports.get(sessionId) : undefined;

        if (!transport) {
          if (!isInitializeRequest(req.body)) {
            res.status(400).json({
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "Bad Request: No valid MCP session ID and not an initialize request",
              },
              id: null,
            });
            return;
          }

          const clientInfoName = String(req.body?.params?.clientInfo?.name || "mcp-client").trim();
          const preferredAlias = typeof req.query.alias === "string" ? req.query.alias.trim() : "";
          const resolvedAlias =
            preferredAlias || (clientInfoName && clientInfoName !== "mcp-client" ? clientInfoName : "");

          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (newSessionId) => {
              transports.set(newSessionId, transport);
              store.registerAgent({
                id: newSessionId,
                alias: resolvedAlias,
                clientName: clientInfoName,
              });
            },
          });

          transport.onclose = () => {
            if (transport.sessionId) {
              transports.delete(transport.sessionId);
              const agent = store.agents.get(transport.sessionId);
              if (agent) {
                agent.status = "offline";
              }
            }
          };

          const mcpServer = createMcpServer(store, resolvedDispatcher, resolvedChatReader);
          await mcpServer.connect(transport);
        }

        await transport.handleRequest(req, res, req.body);
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        const transport = sessionId ? transports.get(sessionId) : undefined;
        if (!transport) {
          res.status(400).send("Invalid or missing mcp-session-id");
          return;
        }
        await transport.handleRequest(req, res);
        return;
      }

      res.status(405).send("Method Not Allowed");
    } catch (err) {
      console.error("[LUNGABRIDGE] MCP request error:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  // --- REST API for Muse / Web Console (non-CLI HTTP integration) ---

  app.post("/api/instruct", async (req, res) => {
    const {
      instruction,
      context = null,
      channel = "default",
      priority = "normal",
      sender = "muse",
      waitForReply = false,
      timeoutSeconds = 120,
    } = req.body ?? {};

    if (!instruction || typeof instruction !== "string") {
      res.status(400).json({ error: "instruction (non-empty string) is required" });
      return;
    }

    const { item, hadListeners } = store.addInstruction({
      instruction,
      context,
      channel,
      priority,
      sender,
    });
    let autoDispatch = { dispatched: false };
    if (!hadListeners && resolvedDispatcher?.enabled) {
      try {
        autoDispatch = await resolvedDispatcher.dispatch(item);
      } catch (err) {
        autoDispatch = { dispatched: false, error: err.message };
      }
    }

    if (!waitForReply) {
      res.status(201).json({
        queued: true,
        autoDispatch,
        instruction: item,
        status: store.getStatus(channel),
      });
      return;
    }

    const replyResult = await store.waitForReply({
      channel,
      instructionId: item.id,
      timeoutSeconds,
    });
    res.json({ instruction: item, ...replyResult });
  });

  app.post("/api/new_chat", async (req, res) => {
    const {
      instruction,
      title,
      context = null,
      channel = "default",
      model = "flash",
      keepListening = true,
      waitForReply = false,
      timeoutSeconds = 120,
    } = req.body ?? {};

    if (!instruction || typeof instruction !== "string") {
      res.status(400).json({ error: "instruction (non-empty string) is required" });
      return;
    }
    if (!resolvedDispatcher?.canDispatch) {
      res.status(503).json({
        error: "new_chat requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN",
      });
      return;
    }

    const { item } = store.addInstruction({
      instruction,
      context,
      channel,
      priority: "normal",
      sender: "muse",
    });

    try {
      const dispatchResult = await resolvedDispatcher.dispatch(item, {
        title,
        model,
        keepListening,
      });

      if (!waitForReply) {
        res.status(201).json({
          ...dispatchResult,
          channel,
          instruction: item,
        });
        return;
      }

      const replyResult = await store.waitForReply({
        channel,
        instructionId: item.id,
        timeoutSeconds,
      });
      res.json({ ...dispatchResult, channel, instruction: item, ...replyResult });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get("/api/messages", (req, res) => {
    const channel = String(req.query.channel || "default");
    const unreadOnly = req.query.unreadOnly !== "false";
    const instructions = store.getInstructions({ channel, unreadOnly, markRead: true });
    res.json({ count: instructions.length, instructions });
  });

  app.get("/api/wait", async (req, res) => {
    const channel = String(req.query.channel || "default");
    const timeoutSeconds = Number(req.query.timeoutSeconds || 300);
    const result = await store.waitForInstruction({ channel, timeoutSeconds });
    res.json(result);
  });

  app.post("/api/reply", (req, res) => {
    const {
      message,
      instructionId = null,
      status = "completed",
      channel = "default",
    } = req.body ?? {};

    if (!message || typeof message !== "string") {
      res.status(400).json({ error: "message (non-empty string) is required" });
      return;
    }

    const reply = store.addReply({ message, instructionId, status, channel });
    res.status(201).json({ delivered: true, reply });
  });

  app.post("/api/progress", (req, res) => {
    const {
      instructionId = null,
      channel = "default",
      currentStep,
      completedSteps = null,
      totalSteps = null,
      percent = null,
      etaSeconds = null,
      note = null,
    } = req.body ?? {};

    if (!currentStep || typeof currentStep !== "string") {
      res.status(400).json({ error: "currentStep (non-empty string) is required" });
      return;
    }

    const updated = store.updateProgress({
      instructionId,
      channel,
      currentStep,
      completedSteps,
      totalSteps,
      percent,
      etaSeconds,
      note,
    });
    if (!updated) {
      res.status(404).json({ updated: false, error: "No active instruction found" });
      return;
    }
    res.json({ updated: true, instructionId: updated.id, progress: updated.progress });
  });

  app.get("/api/replies", (req, res) => {
    const channel = String(req.query.channel || "default");
    const unreadOnly = req.query.unreadOnly !== "false";
    const replies = store.getReplies({ channel, unreadOnly, markRead: true });
    res.json({ count: replies.length, replies });
  });

  app.get("/api/status", (req, res) => {
    const channel = String(req.query.channel || "default");
    res.json({
      service: "lungabridge",
      activeMcpSessions: transports.size,
      autoDispatchEnabled: Boolean(resolvedDispatcher?.enabled),
      ...store.getStatus(channel),
    });
  });

  app.get("/api/chats", async (req, res) => {
    try {
      const pageSize = Number(req.query.pageSize || 20);
      const includeArchived = req.query.includeArchived === "true";
      const data = await resolvedChatReader.listChats({ pageSize, includeArchived });
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/chats/:conversationId", (req, res) => {
    try {
      const limit = Number(req.query.limit || 30);
      const includeToolCalls = req.query.includeToolCalls === "true";
      const conversationId =
        req.params.conversationId === "current" ? "" : req.params.conversationId;
      const data = resolvedChatReader.readChat({ conversationId, limit, includeToolCalls });
      res.json(data);
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  // --- Multi-Agent Aliases, Leader & Default Prompt REST Endpoints ---

  app.get("/api/agents", (_req, res) => {
    const agents = store.listAgents().map((agent) => {
      const chStatus = store.getStatus(agent.alias);
      return {
        ...agent,
        taskState: chStatus.state,
        activeTask: chStatus.activeTask,
        unreadInstructions: chStatus.unreadInstructions,
        activeListeners: chStatus.activeAntigravityListeners,
      };
    });
    res.json({
      defaultPrompt: store.getDefaultPrompt(),
      agents,
    });
  });

  app.post("/api/agents/register", (req, res) => {
    const { alias = "", role = "worker", clientName = "", isLeader = false } = req.body ?? {};
    const agent = store.registerAgent({ alias, role, clientName, isLeader: Boolean(isLeader) });
    res.status(201).json({ registered: true, agent });
  });

  app.patch("/api/agents/:id/alias", (req, res) => {
    const { newAlias } = req.body ?? {};
    if (!newAlias || typeof newAlias !== "string") {
      res.status(400).json({ error: "newAlias (non-empty string) is required" });
      return;
    }
    try {
      const agent = store.renameAgent(req.params.id, newAlias);
      if (!agent) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      res.json({ renamed: true, agent });
    } catch (err) {
      res.status(409).json({ error: err.message });
    }
  });

  app.post("/api/agents/:id/leader", (req, res) => {
    const agent = store.setLeader(req.params.id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    res.json({ updated: true, agent });
  });

  app.delete("/api/agents/:id", (req, res) => {
    const removed = store.removeAgent(req.params.id);
    if (!removed) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    res.json({ removed: true, agent: removed });
  });

  app.get("/api/default-prompt", (_req, res) => {
    res.json({ defaultPrompt: store.getDefaultPrompt() });
  });

  app.put("/api/default-prompt", (req, res) => {
    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt : "";
    const saved = store.setDefaultPrompt(prompt);
    res.json({ updated: true, defaultPrompt: saved });
  });

  app.post("/api/send", async (req, res) => {
    const {
      from = "leader",
      to = "default",
      message,
      context = null,
      priority = "normal",
      waitForReply = false,
      timeoutSeconds = 120,
    } = req.body ?? {};

    if (!message || typeof message !== "string") {
      res.status(400).json({ error: "message (non-empty string) is required" });
      return;
    }

    const targets =
      String(to).trim().toLowerCase() === "all"
        ? store
            .listAgents()
            .filter((a) => a.alias.toLowerCase() !== String(from).trim().toLowerCase())
            .map((a) => a.alias)
        : [String(to).trim() || "default"];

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
        sender: String(from).trim() || "leader",
        to: targetAlias,
        applyDefault: true,
      });
      queued.push(item);
    }

    if (!waitForReply || queued.length !== 1) {
      res.status(201).json({ sent: true, count: queued.length, items: queued });
      return;
    }

    const replyResult = await store.waitForReply({
      channel: queued[0].channel,
      instructionId: queued[0].id,
      timeoutSeconds,
    });
    res.json({ sent: true, item: queued[0], ...replyResult });
  });

  // --- Shared Goal & Bounded Shared Memory REST Endpoints ---

  app.get("/api/goal", (_req, res) => {
    res.json(store.getGoal());
  });

  app.put("/api/goal", (req, res) => {
    const goal = typeof req.body?.goal === "string" ? req.body.goal : "";
    const milestones = Array.isArray(req.body?.milestones) ? req.body.milestones : [];
    const saved = store.setGoal({ goal, milestones });
    res.json({ updated: true, sharedGoal: saved });
  });

  app.get("/api/memory", (req, res) => {
    const query = typeof req.query.query === "string" ? req.query.query : "";
    const tag = typeof req.query.tag === "string" ? req.query.tag : "";
    const limit = Number(req.query.limit || 20);
    res.json(store.searchMemory({ query, tag, limit }));
  });

  app.get("/api/memory/:key", (req, res) => {
    const entry = store.getMemory(req.params.key);
    if (!entry) {
      res.status(404).json({ error: "Memory key not found" });
      return;
    }
    res.json(entry);
  });

  app.post("/api/memory", (req, res) => {
    try {
      const entry = store.saveMemory(req.body ?? {});
      res.status(201).json({ saved: true, entry });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete("/api/memory/:key", (req, res) => {
    const deleted = store.deleteMemory(req.params.key);
    res.json({ deleted, key: req.params.key });
  });

  return { app, store, transports };
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const host = process.env.LUNGABRIDGE_HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
  const port = Number(process.env.PORT || process.env.LUNGABRIDGE_PORT || 8765);
  const { app } = createBridgeApp();

  app.listen(port, host, () => {
    console.log(`LUNGABRIDGE listening on http://${host}:${port}`);
    console.log(`  LocalBridge  : http://${host}:${port}/mcp -> ${process.env.LOCALBRIDGE_TARGET_URL || "http://127.0.0.1:3000/mcp"}`);
    console.log(`  MCP Endpoint : http://${host}:${port}/mcp2`);
    console.log(`  REST API     : http://${host}:${port}/api/instruct`);
    console.log(`  Web Console  : http://${host}:${port}/`);
  });
}
