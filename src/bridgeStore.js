import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_CHANNEL_ITEMS = 200;
const MAX_MEMORY_ENTRIES = 500;
const MAX_MEMORY_VALUE_CHARS = 16000;

/**
 * In-memory (with optional JSON persistence for config/aliases/goal/memory) message and
 * instruction broker between Muse, Antigravity, ChatGPT, and any peer MCP/REST agents.
 * Queues and shared memory are strictly bounded so 100h+ runs never leak RAM.
 */
export class BridgeStore extends EventEmitter {
  constructor({
    persistPath = null,
    maxChannelItems = MAX_CHANNEL_ITEMS,
    maxMemoryEntries = MAX_MEMORY_ENTRIES,
  } = {}) {
    super();
    this.channels = new Map();
    this.agents = new Map();
    this.memory = new Map();
    this.defaultPrompt = "";
    this.sharedGoal = { goal: "", milestones: [], updatedAt: null };
    this.persistPath = persistPath;
    this.maxChannelItems = maxChannelItems;
    this.maxMemoryEntries = maxMemoryEntries;
    this._agentCounter = 0;

    if (this.persistPath) {
      this._loadPersistedState();
    }
  }

  _loadPersistedState() {
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.persistPath, "utf8"));
      if (typeof raw.defaultPrompt === "string") {
        this.defaultPrompt = raw.defaultPrompt;
      }
      if (raw.sharedGoal && typeof raw.sharedGoal === "object") {
        this.sharedGoal = {
          goal: String(raw.sharedGoal.goal || ""),
          milestones: Array.isArray(raw.sharedGoal.milestones) ? raw.sharedGoal.milestones : [],
          updatedAt: raw.sharedGoal.updatedAt || null,
        };
      }
      if (Array.isArray(raw.memory)) {
        const now = Date.now();
        for (const m of raw.memory) {
          if (m?.key && (!m.expiresAt || Date.parse(m.expiresAt) > now)) {
            this.memory.set(m.key, m);
          }
        }
      }
      if (Array.isArray(raw.agents)) {
        for (const a of raw.agents) {
          if (a?.id && a?.alias) {
            this.agents.set(a.id, {
              id: a.id,
              alias: a.alias,
              role: a.role || "worker",
              clientName: a.clientName || a.alias,
              isLeader: Boolean(a.isLeader),
              status: "idle",
              createdAt: a.createdAt || new Date().toISOString(),
              lastSeenAt: a.lastSeenAt || new Date().toISOString(),
            });
          }
        }
        this._agentCounter = this.agents.size;
      }
    } catch {
      // Ignore corrupt/missing persisted state
    }
  }

  _savePersistedState() {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const payload = {
        defaultPrompt: this.defaultPrompt,
        sharedGoal: this.sharedGoal,
        agents: Array.from(this.agents.values()),
        memory: Array.from(this.memory.values()),
      };
      fs.writeFileSync(this.persistPath, JSON.stringify(payload, null, 2));
    } catch {
      // Non-fatal persistence error
    }
  }

  // --- Global Default Prompt ---

  getDefaultPrompt() {
    return this.defaultPrompt;
  }

  setDefaultPrompt(prompt = "") {
    this.defaultPrompt = String(prompt || "").trim();
    this._savePersistedState();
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

  // --- Shared Goal & Bounded Shared Memory (100h+ Scalable) ---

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
    this._savePersistedState();
    return this.sharedGoal;
  }

  _pruneExpiredMemory(now = Date.now()) {
    for (const [k, entry] of this.memory.entries()) {
      if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) {
        this.memory.delete(k);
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
      ? tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 10)
      : [];

    // Re-insert so Map iteration order reflects most-recently-updated (for LRU eviction)
    if (this.memory.has(cleanKey)) {
      this.memory.delete(cleanKey);
    }
    while (this.memory.size >= this.maxMemoryEntries) {
      const oldestKey = this.memory.keys().next().value;
      this.memory.delete(oldestKey);
    }

    const now = Date.now();
    const entry = {
      key: cleanKey,
      summary: cleanSummary,
      value: clippedVal,
      tags: cleanTags,
      author: String(author || "agent").trim(),
      updatedAt: new Date(now).toISOString(),
      expiresAt: ttlSeconds && Number(ttlSeconds) > 0
        ? new Date(now + Number(ttlSeconds) * 1000).toISOString()
        : null,
    };

    this.memory.set(cleanKey, entry);
    this._savePersistedState();
    return entry;
  }

  getMemory(key) {
    this._pruneExpiredMemory();
    const entry = this.memory.get(String(key || "").trim());
    return entry || null;
  }

  searchMemory({ query = "", tag = "", limit = 10 } = {}) {
    this._pruneExpiredMemory();
    const q = String(query || "").trim().toLowerCase();
    const t = String(tag || "").trim().toLowerCase();
    const max = Math.max(1, Math.min(Number(limit) || 10, 30));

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
    const existed = this.memory.delete(String(key || "").trim());
    if (existed) {
      this._savePersistedState();
    }
    return existed;
  }

  // --- Agent Registry & Aliases ---

  _findAgent(idOrAlias) {
    if (!idOrAlias) return null;
    if (this.agents.has(idOrAlias)) return this.agents.get(idOrAlias);
    const needle = String(idOrAlias).trim().toLowerCase();
    for (const agent of this.agents.values()) {
      if (agent.alias.toLowerCase() === needle) return agent;
    }
    return null;
  }

  _uniqueAlias(preferred) {
    const base = String(preferred || "").trim() || `agent-${++this._agentCounter}`;
    let candidate = base;
    let suffix = 2;
    while (this._findAgent(candidate)) {
      candidate = `${base}-${suffix++}`;
    }
    return candidate;
  }

  registerAgent({ id = null, alias = "", role = "worker", clientName = "", isLeader = false } = {}) {
    if (id && this.agents.has(id)) {
      const existing = this.agents.get(id);
      existing.lastSeenAt = new Date().toISOString();
      existing.status = "connected";
      if (clientName) existing.clientName = clientName;
      if (role) existing.role = role;
      this._savePersistedState();
      return existing;
    }

    const existingByAlias = alias ? this._findAgent(alias) : null;
    if (existingByAlias) {
      existingByAlias.lastSeenAt = new Date().toISOString();
      existingByAlias.status = "connected";
      if (clientName) existingByAlias.clientName = clientName;
      this._savePersistedState();
      return existingByAlias;
    }

    const assignedAlias = this._uniqueAlias(alias || clientName);
    const hasLeader = Array.from(this.agents.values()).some((a) => a.isLeader);
    const agent = {
      id: id || randomUUID(),
      alias: assignedAlias,
      role: role || (isLeader || !hasLeader ? "leader" : "worker"),
      clientName: clientName || assignedAlias,
      isLeader: Boolean(isLeader || !hasLeader),
      status: "connected",
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };

    if (agent.isLeader) {
      for (const other of this.agents.values()) {
        other.isLeader = false;
      }
    }

    this.agents.set(agent.id, agent);
    this._savePersistedState();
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

    // Migrate any queued channel listeners/messages from oldAlias -> newAlias
    if (this.channels.has(oldAlias) && !this.channels.has(clean)) {
      this.channels.set(clean, this.channels.get(oldAlias));
      this.channels.delete(oldAlias);
    }

    this._savePersistedState();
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
    }
    target.lastSeenAt = new Date().toISOString();
    this._savePersistedState();
    return target;
  }

  listAgents() {
    return Array.from(this.agents.values());
  }

  removeAgent(idOrAlias) {
    const target = this._findAgent(idOrAlias);
    if (!target) return null;
    this.agents.delete(target.id);
    if (target.isLeader && this.agents.size > 0) {
      const next = this.agents.values().next().value;
      if (next) next.isLeader = true;
    }
    this._savePersistedState();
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

  _recordEvent(channelData, type, payload) {
    channelData.events.push({
      id: randomUUID(),
      type,
      timestamp: new Date().toISOString(),
      ...payload,
    });
    if (channelData.events.length > 200) {
      channelData.events.shift();
    }
  }

  /**
   * Enqueues an instruction from a sender (e.g., Muse, Leader, or any peer agent)
   * to a target channel/alias and wakes any waiting listener.
   */
  addInstruction({
    instruction,
    context = null,
    channel = "default",
    priority = "normal",
    sender = "muse",
    to = null,
    applyDefault = true,
  }) {
    const targetChannel = to ? String(to).trim() : channel;
    const { name, data } = this._getChannel(targetChannel);
    const effectiveInstruction = applyDefault
      ? this.applyDefaultPrompt(instruction)
      : String(instruction || "").trim();

    const item = {
      id: randomUUID(),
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
      createdAt: new Date().toISOString(),
      reply: null,
      dispatchedConversationId: null,
    };
    data.instructions.push(item);
    if (data.instructions.length > this.maxChannelItems) {
      const readIdx = data.instructions.findIndex((i) => i.read);
      data.instructions.splice(readIdx !== -1 ? readIdx : 0, 1);
    }
    this._recordEvent(data, "instruction", {
      instructionId: item.id,
      sender,
      to: item.to,
      hasDefaultPrompt: item.hasDefaultPrompt,
      preview: `${sender} → ${item.to}: ${item.rawInstruction.slice(0, 110)}`,
    });
    const hadListeners = data.activeListeners > 0;
    this.emit(`instruction:${name}`, item);
    return { item, hadListeners };
  }

  /**
   * Returns queued instructions, optionally filtering to unread only and marking them read.
   */
  getInstructions({ channel = "default", unreadOnly = true, markRead = true } = {}) {
    const { data } = this._getChannel(channel);
    const items = unreadOnly
      ? data.instructions.filter((item) => !item.read)
      : [...data.instructions];

    if (markRead) {
      for (const item of items) {
        item.read = true;
        if (item.status === "pending") {
          item.status = "delivered";
        }
      }
    }
    return items;
  }

  /**
   * Waits for an unread instruction on the channel, resolving immediately if one is already queued.
   */
  waitForInstruction({ channel = "default", timeoutSeconds = 120 } = {}) {
    const { name, data } = this._getChannel(channel);
    const existing = this.getInstructions({ channel: name, unreadOnly: true, markRead: true });
    if (existing.length > 0) {
      return Promise.resolve({ timedOut: false, instructions: existing });
    }

    const timeoutMs = Math.max(1, Math.min(timeoutSeconds, 600)) * 1000;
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

  /**
   * Records a reply from an agent back to sender/channel and wakes any reply waiter.
   */
  addReply({ message, instructionId = null, status = "completed", channel = "default", sender = "antigravity" }) {
    const { name, data } = this._getChannel(channel);
    const reply = {
      id: randomUUID(),
      channel: name,
      instructionId,
      sender,
      message,
      status,
      read: false,
      createdAt: new Date().toISOString(),
    };
    data.replies.push(reply);
    if (data.replies.length > this.maxChannelItems) {
      const readIdx = data.replies.findIndex((r) => r.read);
      data.replies.splice(readIdx !== -1 ? readIdx : 0, 1);
    }

    if (instructionId) {
      const target = data.instructions.find((item) => item.id === instructionId);
      if (target) {
        target.status = status;
        target.reply = reply;
      }
    }

    this._recordEvent(data, "reply", {
      replyId: reply.id,
      instructionId,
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

  /**
   * Waits for a reply correlated to a specific instructionId.
   */
  waitForReply({ channel = "default", instructionId, timeoutSeconds = 120 }) {
    const { name, data } = this._getChannel(channel);
    const existing = data.replies.find((r) => r.instructionId === instructionId);
    if (existing) {
      existing.read = true;
      return Promise.resolve({ timedOut: false, reply: existing });
    }

    const timeoutMs = Math.max(1, Math.min(timeoutSeconds, 600)) * 1000;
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

  /**
   * Returns replies from an agent, optionally filtering to unread only.
   */
  getReplies({ channel = "default", unreadOnly = true, markRead = true } = {}) {
    const { data } = this._getChannel(channel);
    const items = unreadOnly
      ? data.replies.filter((item) => !item.read)
      : [...data.replies];

    if (markRead) {
      for (const item of items) {
        item.read = true;
      }
    }
    return items;
  }

  /**
   * Updates live step/progress/ETA metadata on an active instruction.
   */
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
    const { data } = this._getChannel(channel);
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

    target.status = "in_progress";
    target.progress = {
      currentStep: currentStep ?? target.progress?.currentStep ?? null,
      completedSteps: completedSteps ?? target.progress?.completedSteps ?? null,
      totalSteps: totalSteps ?? target.progress?.totalSteps ?? null,
      percent: computedPercent,
      etaSeconds: etaSeconds ?? target.progress?.etaSeconds ?? null,
      note: note ?? target.progress?.note ?? null,
      updatedAt: new Date().toISOString(),
    };

    this._recordEvent(data, "progress", {
      instructionId: target.id,
      preview: `${target.progress.currentStep || "Working"}${computedPercent !== null ? ` (${computedPercent}%)` : ""}`,
    });

    return target;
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
      recentEvents: data.events.slice(-20),
    };
  }
}
