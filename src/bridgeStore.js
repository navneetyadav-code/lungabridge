import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SqlitePersistence } from "./sqliteStore.js";

const MAX_CHANNEL_ITEMS = 300;
const MAX_MEMORY_ENTRIES = 1000;
const MAX_MEMORY_VALUE_CHARS = 32000;
const MAX_WAIT_SECONDS = 900;

const AUTO_CODENAMES = [
  "nova", "orion", "vega", "lyra", "zenith", "helix",
  "pulse", "prism", "quartz", "nexus", "vector", "aurora",
];

/**
 * Hybrid SQLite + in-memory EventEmitter broker for LUNGABRIDGE.
 * Guarantees durable persistence, zero-duplicate agent reconnection,
 * auto-assigned unique names, A2A task lifecycles, and real-time event streaming.
 */
export class BridgeStore extends EventEmitter {
  constructor({
    persistPath = null,
    maxChannelItems = MAX_CHANNEL_ITEMS,
    maxMemoryEntries = MAX_MEMORY_ENTRIES,
  } = {}) {
    super();
    this.setMaxListeners(200);
    this.channels = new Map();
    this.agents = new Map();
    this.sessionToAgent = new Map();
    this.memory = new Map();
    this.defaultPrompt = "";
    this.sharedGoal = { goal: "", milestones: [], updatedAt: null };
    this.maxChannelItems = maxChannelItems;
    this.maxMemoryEntries = maxMemoryEntries;
    this._agentCounter = 0;

    const resolvedDbPath = this._resolveDbPath(persistPath);
    this.persistPath = resolvedDbPath;
    this.db = new SqlitePersistence(resolvedDbPath);

    this._loadFromSqlite(persistPath);
  }

  _resolveDbPath(persistPath) {
    if (!persistPath) return null;
    if (persistPath === ":memory:") return ":memory:";
    if (persistPath.endsWith(".json")) {
      return path.join(path.dirname(persistPath), "lungabridge.db");
    }
    return persistPath;
  }

  _loadFromSqlite(legacyPath = null) {
    const savedPrompt = this.db.getSetting("defaultPrompt", "");
    if (typeof savedPrompt === "string") {
      this.defaultPrompt = savedPrompt;
    }

    const savedGoal = this.db.getSetting("sharedGoal", null);
    if (savedGoal && typeof savedGoal === "object") {
      this.sharedGoal = {
        goal: String(savedGoal.goal || ""),
        milestones: Array.isArray(savedGoal.milestones) ? savedGoal.milestones : [],
        updatedAt: savedGoal.updatedAt || null,
      };
    }

    for (const entry of this.db.loadMemory()) {
      this.memory.set(entry.key, entry);
    }

    const loadedAgents = this.db.loadAgents();
    for (const agent of loadedAgents) {
      this.agents.set(agent.id, agent);
    }
    this._agentCounter = this.agents.size;

    for (const row of this.db.loadRecentMessages(100)) {
      const { data } = this._getChannel(row.channel);
      if (row.kind === "instruction") {
        data.instructions.push(row.item);
      } else {
        data.replies.push(row.item);
      }
    }

    // One-time migration from legacy JSON file if SQLite is empty
    if (
      legacyPath &&
      legacyPath.endsWith(".json") &&
      fs.existsSync(legacyPath) &&
      this.agents.size === 0 &&
      this.memory.size === 0 &&
      !this.defaultPrompt
    ) {
      try {
        const raw = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
        if (typeof raw.defaultPrompt === "string") this.setDefaultPrompt(raw.defaultPrompt);
        if (raw.sharedGoal) this.setGoal(raw.sharedGoal);
        if (Array.isArray(raw.memory)) {
          for (const m of raw.memory) {
            if (m?.key) this.saveMemory(m);
          }
        }
        if (Array.isArray(raw.agents)) {
          for (const a of raw.agents) {
            if (a?.alias) this.registerAgent({ ...a, status: "idle" });
          }
        }
      } catch {
        // Ignore corrupt legacy JSON
      }
    }
  }

  close() {
    this.db.close();
  }

  _emitGlobalEvent(channel, type, payload) {
    const evt = this.db.recordAuditEvent(channel, type, payload);
    this.emit("event", evt);
    this._dispatchWebhooks(evt);
    return evt;
  }

  // --- Outbound Webhooks ---

  getWebhooks() {
    const list = this.db.getSetting("webhooks", []);
    return Array.isArray(list) ? list : [];
  }

  addWebhook({ url, events = ["instruction", "reply", "agent_offline"] } = {}) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      throw new Error("Valid http(s) webhook URL is required");
    }
    const hooks = this.getWebhooks();
    const entry = {
      id: randomUUID(),
      url: cleanUrl,
      events: Array.isArray(events) && events.length > 0 ? events : ["instruction", "reply"],
      createdAt: new Date().toISOString(),
    };
    hooks.push(entry);
    this.db.setSetting("webhooks", hooks.slice(0, 20));
    return entry;
  }

  removeWebhook(id) {
    const hooks = this.getWebhooks();
    const next = hooks.filter((h) => h.id !== id);
    if (next.length === hooks.length) return false;
    this.db.setSetting("webhooks", next);
    return true;
  }

  _dispatchWebhooks(evt) {
    const hooks = this.getWebhooks();
    if (hooks.length === 0) return;
    for (const hook of hooks) {
      if (hook.events.includes("*") || hook.events.includes(evt.type)) {
        fetch(hook.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(evt),
          signal: AbortSignal.timeout(5000),
        }).catch(() => {
          // Non-fatal webhook delivery failure
        });
      }
    }
  }

  // --- Global Default Prompt ---

  getDefaultPrompt() {
    return this.defaultPrompt;
  }

  setDefaultPrompt(prompt = "") {
    this.defaultPrompt = String(prompt || "").trim();
    this.db.setSetting("defaultPrompt", this.defaultPrompt);
    this._emitGlobalEvent("system", "default_prompt_updated", {
      length: this.defaultPrompt.length,
    });
    return this.defaultPrompt;
  }

  applyDefaultPrompt(instruction) {
    const clean = String(instruction || "").trim();
    const parts = [];
    if (this.defaultPrompt) {
      parts.push(`[Default Prompt]\n${this.defaultPrompt}`);
    }
    if (this.sharedGoal?.goal) {
      parts.push(`[Shared Goal]\n${this.sharedGoal.goal}`);
    }
    if (parts.length === 0) return clean;
    parts.push(`[Instruction]\n${clean}`);
    return parts.join("\n\n");
  }

  // --- Shared Goal & Bounded Shared Memory ---

  getGoal() {
    return this.sharedGoal;
  }

  setGoal({ goal = "", milestones = [] } = {}) {
    this.sharedGoal = {
      goal: String(goal || "").trim(),
      milestones: Array.isArray(milestones)
        ? milestones.map((m) => String(m).trim()).filter(Boolean).slice(0, 50)
        : [],
      updatedAt: new Date().toISOString(),
    };
    this.db.setSetting("sharedGoal", this.sharedGoal);
    this._emitGlobalEvent("system", "goal_updated", {
      goal: this.sharedGoal.goal,
      milestonesCount: this.sharedGoal.milestones.length,
    });
    return this.sharedGoal;
  }

  _pruneExpiredMemory(now = Date.now()) {
    for (const [k, entry] of this.memory.entries()) {
      if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) {
        this.memory.delete(k);
        this.db.deleteMemory(k);
      }
    }
  }

  saveMemory({ key, value, summary = "", tags = [], author = "agent", ttlSeconds = null } = {}) {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) throw new Error("Memory key is required");

    this._pruneExpiredMemory();

    const rawVal = typeof value === "string" ? value : JSON.stringify(value ?? "");
    const clippedVal = rawVal.slice(0, MAX_MEMORY_VALUE_CHARS);
    const cleanSummary =
      String(summary || "").trim() || clippedVal.replace(/\s+/g, " ").slice(0, 160);
    const cleanTags = Array.isArray(tags)
      ? tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 12)
      : [];

    if (this.memory.has(cleanKey)) {
      this.memory.delete(cleanKey);
    }
    while (this.memory.size >= this.maxMemoryEntries) {
      const oldestKey = this.memory.keys().next().value;
      this.memory.delete(oldestKey);
      this.db.deleteMemory(oldestKey);
    }

    const now = Date.now();
    const entry = {
      key: cleanKey,
      summary: cleanSummary,
      value: clippedVal,
      tags: cleanTags,
      author: String(author || "agent").trim(),
      updatedAt: new Date(now).toISOString(),
      expiresAt:
        ttlSeconds && Number(ttlSeconds) > 0
          ? new Date(now + Number(ttlSeconds) * 1000).toISOString()
          : null,
    };

    this.memory.set(cleanKey, entry);
    this.db.upsertMemory(entry);
    this._emitGlobalEvent("system", "memory_saved", { key: cleanKey, author: entry.author });
    return entry;
  }

  getMemory(key) {
    this._pruneExpiredMemory();
    return this.memory.get(String(key || "").trim()) || null;
  }

  searchMemory({ query = "", tag = "", limit = 20 } = {}) {
    this._pruneExpiredMemory();
    const q = String(query || "").trim().toLowerCase();
    const t = String(tag || "").trim().toLowerCase();
    const max = Math.max(1, Math.min(Number(limit) || 20, 50));

    const results = [];
    for (const entry of [...this.memory.values()].reverse()) {
      if (t && !entry.tags.includes(t)) continue;
      if (
        q &&
        !entry.key.toLowerCase().includes(q) &&
        !entry.summary.toLowerCase().includes(q) &&
        !entry.value.toLowerCase().includes(q)
      ) {
        continue;
      }
      results.push({
        key: entry.key,
        summary: entry.summary,
        tags: entry.tags,
        author: entry.author,
        updatedAt: entry.updatedAt,
        expiresAt: entry.expiresAt,
      });
      if (results.length >= max) break;
    }

    return {
      totalEntries: this.memory.size,
      returned: results.length,
      entries: results,
    };
  }

  deleteMemory(key) {
    const clean = String(key || "").trim();
    const existed = this.memory.delete(clean);
    if (existed) {
      this.db.deleteMemory(clean);
      this._emitGlobalEvent("system", "memory_deleted", { key: clean });
    }
    return existed;
  }

  // --- Agent Registry, Auto-Naming & Zero-Duplicate Reconnection ---

  _findAgent(idOrAlias) {
    if (!idOrAlias) return null;
    if (this.agents.has(idOrAlias)) return this.agents.get(idOrAlias);
    const mappedId = this.sessionToAgent.get(idOrAlias);
    if (mappedId && this.agents.has(mappedId)) return this.agents.get(mappedId);
    const needle = String(idOrAlias).trim().toLowerCase();
    for (const agent of this.agents.values()) {
      if (agent.alias.toLowerCase() === needle) return agent;
    }
    return null;
  }

  _findAgentByClientKey(clientKey) {
    if (!clientKey) return null;
    const needle = String(clientKey).trim();
    for (const agent of this.agents.values()) {
      if (agent.clientKey && agent.clientKey === needle) return agent;
    }
    return null;
  }

  _sanitizeBaseName(raw) {
    const cleaned = String(raw || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    if (!cleaned || cleaned === "mcp-client" || cleaned === "unknown") {
      return "";
    }
    return cleaned;
  }

  _uniqueAlias(preferred) {
    const sanitized = this._sanitizeBaseName(preferred);
    let base = sanitized;
    if (!base) {
      const idx = this._agentCounter % AUTO_CODENAMES.length;
      base = `agent-${AUTO_CODENAMES[idx]}`;
    }
    let candidate = base;
    let suffix = 2;
    while (this._findAgent(candidate)) {
      candidate = `${base}-${suffix++}`;
    }
    return candidate;
  }

  registerAgent({
    id = null,
    clientKey = null,
    sessionId = null,
    alias = "",
    role = "worker",
    clientName = "",
    capabilities = [],
    language = "auto",
    isLeader = false,
  } = {}) {
    const now = new Date().toISOString();
    const cleanClientKey = clientKey ? String(clientKey).trim() : null;
    const cleanSessionId = sessionId ? String(sessionId).trim() : null;

    // 1. Match existing agent by id, clientKey, or alias (zero-duplicate reconnect)
    let existing =
      (id ? this.agents.get(id) : null) ||
      (cleanClientKey ? this._findAgentByClientKey(cleanClientKey) : null) ||
      (alias ? this._findAgent(alias) : null);

    // If no explicit alias/clientKey was given, check if an offline/idle agent has the exact same clientName
    if (!existing && clientName && this._sanitizeBaseName(clientName)) {
      const norm = this._sanitizeBaseName(clientName);
      for (const a of this.agents.values()) {
        if (
          this._sanitizeBaseName(a.clientName) === norm &&
          (a.status === "offline" || a.status === "idle")
        ) {
          existing = a;
          break;
        }
      }
    }

    if (existing) {
      const wasOfflineOrNewSession =
        cleanSessionId && existing.activeSessionId !== cleanSessionId;
      if (wasOfflineOrNewSession) {
        existing.reconnectCount = Number(existing.reconnectCount || 0) + 1;
      }
      if (cleanSessionId) {
        existing.activeSessionId = cleanSessionId;
        this.sessionToAgent.set(cleanSessionId, existing.id);
      }
      if (cleanClientKey && !existing.clientKey) {
        existing.clientKey = cleanClientKey;
      }
      existing.lastSeenAt = now;
      existing.status = "connected";
      if (clientName) existing.clientName = clientName;
      if (role) existing.role = role;
      if (Array.isArray(capabilities) && capabilities.length > 0) {
        existing.capabilities = [...new Set(capabilities.map((c) => String(c).trim()).filter(Boolean))];
      }
      if (language && language !== "auto") existing.language = language;
      if (isLeader) {
        for (const other of this.agents.values()) {
          other.isLeader = other.id === existing.id;
        }
      }

      this.db.upsertAgent(existing);
      this._emitGlobalEvent("system", "agent_reconnected", {
        agentId: existing.id,
        alias: existing.alias,
        reconnectCount: existing.reconnectCount,
      });
      return existing;
    }

    // 2. Register brand new unique agent with auto-assigned name
    this._agentCounter += 1;
    const assignedAlias = this._uniqueAlias(alias || clientName);
    const hasLeader = Array.from(this.agents.values()).some((a) => a.isLeader);
    const agentId = id || randomUUID();
    const resolvedSessionId = cleanSessionId || agentId;

    const agent = {
      id: agentId,
      alias: assignedAlias,
      clientKey: cleanClientKey,
      role: role || (isLeader || !hasLeader ? "leader" : "worker"),
      clientName: clientName || assignedAlias,
      capabilities: Array.isArray(capabilities)
        ? [...new Set(capabilities.map((c) => String(c).trim()).filter(Boolean))]
        : [],
      language: language || "auto",
      isLeader: Boolean(isLeader || !hasLeader),
      status: "connected",
      activeSessionId: resolvedSessionId,
      reconnectCount: 0,
      createdAt: now,
      lastSeenAt: now,
    };

    if (agent.isLeader) {
      for (const other of this.agents.values()) {
        other.isLeader = false;
        this.db.upsertAgent(other);
      }
    }

    this.agents.set(agent.id, agent);
    this.sessionToAgent.set(resolvedSessionId, agent.id);
    this.db.upsertAgent(agent);

    this._emitGlobalEvent("system", "agent_registered", {
      agentId: agent.id,
      alias: agent.alias,
      role: agent.role,
    });
    return agent;
  }

  disconnectSession(sessionId) {
    if (!sessionId) return null;
    const agentId = this.sessionToAgent.get(sessionId) || sessionId;
    this.sessionToAgent.delete(sessionId);
    const agent = this.agents.get(agentId);
    if (!agent) return null;

    // Only mark offline if this closing session is still the agent's active session
    if (agent.activeSessionId === sessionId || !agent.activeSessionId) {
      agent.status = "offline";
      agent.lastSeenAt = new Date().toISOString();
      this.db.upsertAgent(agent);
      this._emitGlobalEvent("system", "agent_offline", {
        agentId: agent.id,
        alias: agent.alias,
      });
    }
    return agent;
  }

  heartbeatAgent(idOrAliasOrSession) {
    const agent = this._findAgent(idOrAliasOrSession);
    if (!agent) return null;
    agent.lastSeenAt = new Date().toISOString();
    agent.status = "connected";
    this.db.upsertAgent(agent);
    return agent;
  }

  updateAgent(idOrAlias, { capabilities, role, language } = {}) {
    const agent = this._findAgent(idOrAlias);
    if (!agent) return null;
    if (Array.isArray(capabilities)) {
      agent.capabilities = [...new Set(capabilities.map((c) => String(c).trim()).filter(Boolean))];
    }
    if (role && typeof role === "string") agent.role = role.trim();
    if (language && typeof language === "string") agent.language = language.trim();
    agent.lastSeenAt = new Date().toISOString();
    this.db.upsertAgent(agent);
    this._emitGlobalEvent("system", "agent_updated", {
      agentId: agent.id,
      alias: agent.alias,
      capabilities: agent.capabilities,
      role: agent.role,
    });
    return agent;
  }

  renameAgent(idOrAlias, newAlias) {
    const agent = this._findAgent(idOrAlias);
    if (!agent) return null;
    const clean = String(newAlias || "").trim();
    if (!clean) throw new Error("newAlias must be a non-empty string");

    const conflict = this._findAgent(clean);
    if (conflict && conflict.id !== agent.id) {
      throw new Error(`Alias "${clean}" is already in use`);
    }

    const oldAlias = agent.alias;
    agent.alias = clean;
    agent.lastSeenAt = new Date().toISOString();

    if (this.channels.has(oldAlias) && !this.channels.has(clean)) {
      this.channels.set(clean, this.channels.get(oldAlias));
      this.channels.delete(oldAlias);
    }

    this.db.upsertAgent(agent);
    this._emitGlobalEvent("system", "agent_renamed", { oldAlias, newAlias: clean });
    return agent;
  }

  setLeader(idOrAlias) {
    const target = this._findAgent(idOrAlias);
    if (!target) return null;
    for (const agent of this.agents.values()) {
      agent.isLeader = agent.id === target.id;
      if (agent.isLeader && agent.role === "worker") {
        agent.role = "leader";
      }
      this.db.upsertAgent(agent);
    }
    target.lastSeenAt = new Date().toISOString();
    this.db.upsertAgent(target);
    this._emitGlobalEvent("system", "leader_changed", { alias: target.alias });
    return target;
  }

  listAgents() {
    return Array.from(this.agents.values());
  }

  findAgentsByCapability(capability) {
    const needle = String(capability || "").trim().toLowerCase();
    if (!needle) return this.listAgents();
    return this.listAgents().filter((a) =>
      (a.capabilities || []).some((c) => c.toLowerCase().includes(needle))
    );
  }

  removeAgent(idOrAlias) {
    const target = this._findAgent(idOrAlias);
    if (!target) return null;
    this.agents.delete(target.id);
    if (target.activeSessionId) {
      this.sessionToAgent.delete(target.activeSessionId);
    }
    this.db.deleteAgent(target.id);

    if (target.isLeader && this.agents.size > 0) {
      const next = this.agents.values().next().value;
      if (next) {
        next.isLeader = true;
        this.db.upsertAgent(next);
      }
    }
    this._emitGlobalEvent("system", "agent_removed", { alias: target.alias });
    return target;
  }

  // --- Channels & Messaging ---

  _getChannel(name = "default") {
    const channelName = (name || "default").trim() || "default";
    if (!this.channels.has(channelName)) {
      this.channels.set(channelName, {
        instructions: [],
        replies: [],
        activeListeners: 0,
        events: [],
      });
    }
    return { name: channelName, data: this.channels.get(channelName) };
  }

  _recordEvent(channelData, channelName, type, payload) {
    const evt = {
      id: randomUUID(),
      type,
      timestamp: new Date().toISOString(),
      ...payload,
    };
    channelData.events.push(evt);
    if (channelData.events.length > 200) {
      channelData.events.shift();
    }
    this._emitGlobalEvent(channelName, type, payload);
  }

  addInstruction({
    instruction,
    context = null,
    channel = "default",
    priority = "normal",
    sender = "muse",
    to = null,
    applyDefault = true,
    traceId = null,
  }) {
    const targetChannel = to ? String(to).trim() : channel;
    const { name, data } = this._getChannel(targetChannel);
    const effectiveInstruction = applyDefault
      ? this.applyDefaultPrompt(instruction)
      : String(instruction || "").trim();

    const now = new Date().toISOString();
    const item = {
      id: randomUUID(),
      traceId: traceId || randomUUID(),
      channel: name,
      sender,
      to: to || name,
      rawInstruction: String(instruction || "").trim(),
      instruction: effectiveInstruction,
      hasDefaultPrompt: Boolean(applyDefault && this.defaultPrompt),
      context,
      priority,
      status: "pending",
      read: false,
      createdAt: now,
      updatedAt: now,
      reply: null,
      dispatchedConversationId: null,
    };

    data.instructions.push(item);
    if (data.instructions.length > this.maxChannelItems) {
      const readIdx = data.instructions.findIndex((i) => i.read);
      data.instructions.splice(readIdx !== -1 ? readIdx : 0, 1);
    }

    this.db.upsertMessage(name, "instruction", item);
    this._recordEvent(data, name, "instruction", {
      instructionId: item.id,
      traceId: item.traceId,
      sender,
      to: item.to,
      hasDefaultPrompt: item.hasDefaultPrompt,
      preview: `${sender} -> ${item.to}: ${item.rawInstruction.slice(0, 110)}`,
    });

    const hadListeners = data.activeListeners > 0;
    this.emit(`instruction:${name}`, item);
    return { item, hadListeners };
  }

  getInstructions({ channel = "default", unreadOnly = true, markRead = true } = {}) {
    const { name, data } = this._getChannel(channel);
    const rank = { high: 0, normal: 1, low: 2 };
    const items = (unreadOnly
      ? data.instructions.filter((item) => !item.read)
      : [...data.instructions]
    ).sort((a, b) => {
      const pa = rank[a.priority] ?? 1;
      const pb = rank[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      return Date.parse(a.createdAt) - Date.parse(b.createdAt);
    });

    if (markRead) {
      const now = new Date().toISOString();
      for (const item of items) {
        item.read = true;
        item.updatedAt = now;
        if (item.status === "pending") {
          item.status = "delivered";
        }
        this.db.upsertMessage(name, "instruction", item);
      }
    }
    return items;
  }

  waitForInstruction({ channel = "default", timeoutSeconds = 120 } = {}) {
    const { name, data } = this._getChannel(channel);
    const existing = this.getInstructions({ channel: name, unreadOnly: true, markRead: true });
    if (existing.length > 0) {
      return Promise.resolve({ timedOut: false, instructions: existing });
    }

    const timeoutMs = Math.max(1, Math.min(Number(timeoutSeconds) || 120, MAX_WAIT_SECONDS)) * 1000;
    data.activeListeners += 1;
    this.emit(`status:${name}`);

    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off(`instruction:${name}`, onInstruction);
        data.activeListeners = Math.max(0, data.activeListeners - 1);
        this.emit(`status:${name}`);
      };

      const onInstruction = () => {
        const items = this.getInstructions({ channel: name, unreadOnly: true, markRead: true });
        cleanup();
        resolve({ timedOut: false, instructions: items });
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({ timedOut: true, instructions: [] });
      }, timeoutMs);

      this.on(`instruction:${name}`, onInstruction);
    });
  }

  addReply({
    message,
    instructionId = null,
    status = "completed",
    channel = "default",
    sender = "antigravity",
  }) {
    const { name, data } = this._getChannel(channel);
    const target = instructionId
      ? data.instructions.find((item) => item.id === instructionId)
      : null;

    const now = new Date().toISOString();
    const reply = {
      id: randomUUID(),
      channel: name,
      instructionId,
      traceId: target?.traceId || null,
      sender,
      message,
      status,
      read: false,
      createdAt: now,
    };

    data.replies.push(reply);
    if (data.replies.length > this.maxChannelItems) {
      const readIdx = data.replies.findIndex((r) => r.read);
      data.replies.splice(readIdx !== -1 ? readIdx : 0, 1);
    }

    if (target) {
      target.status = status;
      target.updatedAt = now;
      target.reply = reply;
      this.db.upsertMessage(name, "instruction", target);
    }

    this.db.upsertMessage(name, "reply", reply);
    this._recordEvent(data, name, "reply", {
      replyId: reply.id,
      instructionId,
      traceId: reply.traceId,
      sender,
      status,
      preview: `${sender}: ${message.slice(0, 110)}`,
    });

    this.emit(`reply:${name}`, reply);
    if (instructionId) {
      this.emit(`reply:${name}:${instructionId}`, reply);
    }
    return reply;
  }

  waitForReply({ channel = "default", instructionId, timeoutSeconds = 120 }) {
    const { name, data } = this._getChannel(channel);
    const existing = data.replies.find((r) => r.instructionId === instructionId);
    if (existing) {
      existing.read = true;
      this.db.upsertMessage(name, "reply", existing);
      return Promise.resolve({ timedOut: false, reply: existing });
    }

    const timeoutMs = Math.max(1, Math.min(Number(timeoutSeconds) || 120, MAX_WAIT_SECONDS)) * 1000;
    return new Promise((resolve) => {
      let settled = false;
      const eventKey = `reply:${name}:${instructionId}`;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off(eventKey, onReply);
      };

      const onReply = (reply) => {
        reply.read = true;
        this.db.upsertMessage(name, "reply", reply);
        cleanup();
        resolve({ timedOut: false, reply });
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({ timedOut: true, reply: null });
      }, timeoutMs);

      this.on(eventKey, onReply);
    });
  }

  getReplies({ channel = "default", unreadOnly = true, markRead = true } = {}) {
    const { name, data } = this._getChannel(channel);
    const items = unreadOnly
      ? data.replies.filter((item) => !item.read)
      : [...data.replies];

    if (markRead) {
      for (const item of items) {
        item.read = true;
        this.db.upsertMessage(name, "reply", item);
      }
    }
    return items;
  }

  updateProgress({
    instructionId = null,
    channel = "default",
    currentStep,
    completedSteps = null,
    totalSteps = null,
    percent = null,
    etaSeconds = null,
    note = null,
  }) {
    const { name, data } = this._getChannel(channel);
    let target = instructionId
      ? data.instructions.find((i) => i.id === instructionId)
      : [...data.instructions].reverse().find((i) => !i.reply && i.status !== "completed");

    if (!target) {
      return null;
    }

    const computedPercent =
      percent !== null && percent !== undefined
        ? percent
        : completedSteps !== null && totalSteps > 0
          ? Math.min(100, Math.round((completedSteps / totalSteps) * 100))
          : target.progress?.percent ?? null;

    const now = new Date().toISOString();
    target.status = "in_progress";
    target.updatedAt = now;
    target.progress = {
      currentStep: currentStep ?? target.progress?.currentStep ?? null,
      completedSteps: completedSteps ?? target.progress?.completedSteps ?? null,
      totalSteps: totalSteps ?? target.progress?.totalSteps ?? null,
      percent: computedPercent,
      etaSeconds: etaSeconds ?? target.progress?.etaSeconds ?? null,
      note: note ?? target.progress?.note ?? null,
      updatedAt: now,
    };

    this.db.upsertMessage(name, "instruction", target);
    this._recordEvent(data, name, "progress", {
      instructionId: target.id,
      traceId: target.traceId,
      percent: computedPercent,
      preview: `${target.progress.currentStep || "Working"}${computedPercent !== null ? ` (${computedPercent}%)` : ""}`,
    });

    return target;
  }

  listTasks({ channel = null, limit = 50 } = {}) {
    const tasks = [];
    const entries = channel
      ? [[channel, this._getChannel(channel).data]]
      : Array.from(this.channels.entries());

    for (const [chName, data] of entries) {
      for (const item of data.instructions) {
        tasks.push({
          id: item.id,
          traceId: item.traceId,
          channel: chName,
          sender: item.sender,
          to: item.to,
          instruction: item.rawInstruction || item.instruction,
          priority: item.priority,
          status: item.status,
          progress: item.progress || null,
          reply: item.reply ? { id: item.reply.id, sender: item.reply.sender, message: item.reply.message, createdAt: item.reply.createdAt } : null,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt || item.createdAt,
        });
      }
    }

    return tasks
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, Math.min(Number(limit) || 50, 200));
  }

  listAllMessages({ channel = null, limit = 120 } = {}) {
    const items = [];
    const entries = channel
      ? [[channel, this._getChannel(channel).data]]
      : Array.from(this.channels.entries());

    for (const [chName, data] of entries) {
      for (const item of data.instructions) {
        items.push({
          id: item.id,
          kind: "instruction",
          traceId: item.traceId || null,
          channel: chName,
          sender: item.sender,
          to: item.to || chName,
          body: item.rawInstruction || item.instruction,
          priority: item.priority || "normal",
          status: item.status,
          read: Boolean(item.read),
          createdAt: item.createdAt,
          updatedAt: item.updatedAt || item.createdAt,
        });
      }
      for (const rep of data.replies) {
        items.push({
          id: rep.id,
          kind: "reply",
          traceId: rep.traceId || null,
          instructionId: rep.instructionId || null,
          channel: chName,
          sender: rep.sender,
          to: chName,
          body: rep.message,
          priority: "normal",
          status: rep.status || "completed",
          read: Boolean(rep.read),
          createdAt: rep.createdAt,
          updatedAt: rep.createdAt,
        });
      }
    }

    return items
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, Math.min(Number(limit) || 120, 300));
  }

  discardMessage(instructionId, reason = "Discarded by sender") {
    for (const [chName, data] of this.channels.entries()) {
      const target = data.instructions.find((i) => i.id === instructionId);
      if (target) {
        const now = new Date().toISOString();
        target.status = "discarded";
        target.read = true;
        target.updatedAt = now;
        target.progress = {
          ...(target.progress || {}),
          currentStep: reason,
          updatedAt: now,
        };
        this.db.upsertMessage(chName, "instruction", target);
        this._recordEvent(data, chName, "message_discarded", {
          instructionId: target.id,
          traceId: target.traceId,
          reason,
        });
        return target;
      }
    }
    return null;
  }

  cancelTask(instructionId, reason = "Cancelled by operator") {
    for (const [chName, data] of this.channels.entries()) {
      const target = data.instructions.find((i) => i.id === instructionId);
      if (target) {
        const now = new Date().toISOString();
        target.status = "cancelled";
        target.read = true;
        target.updatedAt = now;
        target.progress = {
          ...(target.progress || {}),
          currentStep: reason,
          updatedAt: now,
        };
        this.db.upsertMessage(chName, "instruction", target);
        this._recordEvent(data, chName, "task_cancelled", {
          instructionId: target.id,
          traceId: target.traceId,
          reason,
        });
        return target;
      }
    }
    return null;
  }

  retryTask(instructionId) {
    for (const [chName, data] of this.channels.entries()) {
      const orig = data.instructions.find((i) => i.id === instructionId);
      if (orig) {
        return this.addInstruction({
          instruction: orig.rawInstruction || orig.instruction,
          context: orig.context,
          channel: chName,
          priority: orig.priority || "normal",
          sender: orig.sender || "operator",
          to: orig.to || chName,
          applyDefault: false,
          traceId: orig.traceId,
        });
      }
    }
    return null;
  }

  getMetrics() {
    const tasks = this.listTasks({ limit: 200 });
    const byStatus = { pending: 0, delivered: 0, in_progress: 0, completed: 0, cancelled: 0 };
    for (const t of tasks) {
      byStatus[t.status] = (byStatus[t.status] || 0) + 1;
    }
    const agents = this.listAgents();
    const mem = process.memoryUsage();
    return {
      uptimeSeconds: Math.round(process.uptime()),
      memoryRssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
      agentsTotal: agents.length,
      agentsConnected: agents.filter((a) => a.status === "connected").length,
      tasksTotal: tasks.length,
      tasksByStatus: byStatus,
      memoryEntries: this.memory.size,
      webhooksCount: this.getWebhooks().length,
      storage: this.persistPath ? "sqlite" : "sqlite-memory",
    };
  }

  waitForEvents({ sinceSeq = 0, timeoutMs = 25000 } = {}) {
    const immediate = this.db.getAuditEventsSince(sinceSeq, 100);
    if (immediate.length > 0) {
      return Promise.resolve({ timedOut: false, events: immediate });
    }

    const boundedMs = Math.max(1000, Math.min(Number(timeoutMs) || 25000, 60000));
    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off("event", onEvent);
      };

      const onEvent = () => {
        const events = this.db.getAuditEventsSince(sinceSeq, 100);
        if (events.length > 0) {
          cleanup();
          resolve({ timedOut: false, events });
        }
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({ timedOut: true, events: [] });
      }, boundedMs);

      this.on("event", onEvent);
    });
  }

  getStatus(channel = "default") {
    const { name, data } = this._getChannel(channel);
    const active = [...data.instructions]
      .reverse()
      .find((i) => !i.reply && i.status !== "completed");
    const lastDone = [...data.instructions]
      .reverse()
      .find((i) => i.status === "completed" || Boolean(i.reply));

    const formatTask = (item) => {
      if (!item) return null;
      const elapsedSeconds = Math.max(
        0,
        Math.round((Date.now() - Date.parse(item.createdAt)) / 1000)
      );
      return {
        instructionId: item.id,
        traceId: item.traceId || null,
        instruction: item.instruction,
        status: item.status,
        elapsedSeconds,
        progress: item.progress || {
          currentStep: item.status === "pending" ? "Queued (waiting for pickup)" : "Processing",
          completedSteps: null,
          totalSteps: null,
          percent: item.status === "completed" ? 100 : null,
          etaSeconds: null,
          note: null,
          updatedAt: item.createdAt,
        },
      };
    };

    return {
      channel: name,
      state: active ? "busy" : "idle",
      storage: this.persistPath ? "sqlite" : "sqlite-memory",
      defaultPrompt: this.defaultPrompt,
      sharedGoal: this.sharedGoal,
      memoryCount: this.memory.size,
      agents: this.listAgents(),
      activeTask: formatTask(active),
      lastCompletedTask: formatTask(lastDone),
      activeAntigravityListeners: data.activeListeners,
      unreadInstructions: data.instructions.filter((i) => !i.read).length,
      totalInstructions: data.instructions.length,
      unreadReplies: data.replies.filter((r) => !r.read).length,
      totalReplies: data.replies.length,
      recentEvents: data.events.slice(-30),
    };
  }
}
