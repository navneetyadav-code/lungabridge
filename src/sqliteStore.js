import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

/**
 * Lightweight, zero-dependency SQLite persistence layer using Node's built-in `node:sqlite`.
 * Falls back to `:memory:` when `dbPath` is null (e.g., isolated unit tests).
 */
export class SqlitePersistence {
  constructor(dbPath = null) {
    this.dbPath = dbPath;
    if (dbPath && dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath || ":memory:");
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        alias TEXT NOT NULL UNIQUE COLLATE NOCASE,
        client_key TEXT,
        role TEXT NOT NULL DEFAULT 'worker',
        client_name TEXT NOT NULL DEFAULT '',
        capabilities TEXT NOT NULL DEFAULT '[]',
        language TEXT NOT NULL DEFAULT 'auto',
        is_leader INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'idle',
        active_session_id TEXT,
        reconnect_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agents_client_key ON agents(client_key);

      CREATE TABLE IF NOT EXISTS memory_entries (
        key TEXT PRIMARY KEY,
        summary TEXT NOT NULL,
        value TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        author TEXT NOT NULL DEFAULT 'agent',
        updated_at TEXT NOT NULL,
        expires_at TEXT
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        kind TEXT NOT NULL, -- 'instruction' | 'reply'
        sender TEXT NOT NULL,
        recipient TEXT,
        instruction_id TEXT,
        trace_id TEXT,
        priority TEXT DEFAULT 'normal',
        status TEXT NOT NULL,
        body TEXT NOT NULL,
        context_json TEXT,
        progress_json TEXT,
        read_flag INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_channel_kind ON messages(channel, kind, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_trace ON messages(trace_id);

      CREATE TABLE IF NOT EXISTS audit_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  }

  setSetting(key, value) {
    const serialized = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value ?? null);
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, serialized, new Date().toISOString());
  }

  loadAgents() {
    const rows = this.db.prepare("SELECT * FROM agents ORDER BY created_at ASC").all();
    return rows.map((r) => ({
      id: r.id,
      alias: r.alias,
      clientKey: r.client_key || null,
      role: r.role || "worker",
      clientName: r.client_name || r.alias,
      capabilities: safeParseJson(r.capabilities, []),
      language: r.language || "auto",
      isLeader: Boolean(r.is_leader),
      status: "idle", // Always start idle on fresh server boot until reconnected
      activeSessionId: r.active_session_id || null,
      reconnectCount: Number(r.reconnect_count || 0),
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
    }));
  }

  upsertAgent(agent) {
    this.db
      .prepare(
        `INSERT INTO agents (
          id, alias, client_key, role, client_name, capabilities, language,
          is_leader, status, active_session_id, reconnect_count, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          alias = excluded.alias,
          client_key = excluded.client_key,
          role = excluded.role,
          client_name = excluded.client_name,
          capabilities = excluded.capabilities,
          language = excluded.language,
          is_leader = excluded.is_leader,
          status = excluded.status,
          active_session_id = excluded.active_session_id,
          reconnect_count = excluded.reconnect_count,
          last_seen_at = excluded.last_seen_at`
      )
      .run(
        agent.id,
        agent.alias,
        agent.clientKey || null,
        agent.role || "worker",
        agent.clientName || agent.alias,
        JSON.stringify(agent.capabilities || []),
        agent.language || "auto",
        agent.isLeader ? 1 : 0,
        agent.status || "idle",
        agent.activeSessionId || null,
        Number(agent.reconnectCount || 0),
        agent.createdAt,
        agent.lastSeenAt
      );
  }

  deleteAgent(id) {
    this.db.prepare("DELETE FROM agents WHERE id = ?").run(id);
  }

  loadMemory() {
    const nowIso = new Date().toISOString();
    this.db.prepare("DELETE FROM memory_entries WHERE expires_at IS NOT NULL AND expires_at <= ?").run(nowIso);
    const rows = this.db.prepare("SELECT * FROM memory_entries ORDER BY updated_at ASC").all();
    return rows.map((r) => ({
      key: r.key,
      summary: r.summary,
      value: r.value,
      tags: safeParseJson(r.tags, []),
      author: r.author,
      updatedAt: r.updated_at,
      expiresAt: r.expires_at || null,
    }));
  }

  upsertMemory(entry) {
    this.db
      .prepare(
        `INSERT INTO memory_entries (key, summary, value, tags, author, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           summary = excluded.summary,
           value = excluded.value,
           tags = excluded.tags,
           author = excluded.author,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`
      )
      .run(
        entry.key,
        entry.summary,
        entry.value,
        JSON.stringify(entry.tags || []),
        entry.author || "agent",
        entry.updatedAt,
        entry.expiresAt || null
      );
  }

  deleteMemory(key) {
    this.db.prepare("DELETE FROM memory_entries WHERE key = ?").run(key);
  }

  upsertMessage(channel, kind, item) {
    const body = kind === "instruction" ? item.instruction : item.message;
    this.db
      .prepare(
        `INSERT INTO messages (
          id, channel, kind, sender, recipient, instruction_id, trace_id,
          priority, status, body, context_json, progress_json, read_flag, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          progress_json = excluded.progress_json,
          read_flag = excluded.read_flag,
          updated_at = excluded.updated_at`
      )
      .run(
        item.id,
        channel,
        kind,
        item.sender || "agent",
        item.to || null,
        item.instructionId || null,
        item.traceId || null,
        item.priority || "normal",
        item.status || "queued",
        body || "",
        item.context !== undefined && item.context !== null ? JSON.stringify(item.context) : null,
        item.progress ? JSON.stringify(item.progress) : null,
        item.read ? 1 : 0,
        item.createdAt,
        item.updatedAt || item.createdAt
      );
  }

  loadRecentMessages(limitPerChannel = 100) {
    const rows = this.db
      .prepare("SELECT * FROM messages ORDER BY created_at DESC LIMIT ?")
      .all(limitPerChannel * 20);
    return rows.reverse().map((r) => ({
      channel: r.channel,
      kind: r.kind,
      item:
        r.kind === "instruction"
          ? {
              id: r.id,
              channel: r.channel,
              instruction: r.body,
              context: safeParseJson(r.context_json, null),
              priority: r.priority || "normal",
              sender: r.sender,
              to: r.recipient || r.channel,
              traceId: r.trace_id || null,
              status: r.status,
              read: Boolean(r.read_flag),
              createdAt: r.created_at,
              updatedAt: r.updated_at,
              progress: safeParseJson(r.progress_json, null),
            }
          : {
              id: r.id,
              channel: r.channel,
              instructionId: r.instruction_id || null,
              traceId: r.trace_id || null,
              message: r.body,
              status: r.status,
              sender: r.sender,
              read: Boolean(r.read_flag),
              createdAt: r.created_at,
            },
    }));
  }

  recordAuditEvent(channel, type, payload) {
    const createdAt = new Date().toISOString();
    const res = this.db
      .prepare("INSERT INTO audit_events (channel, type, payload_json, created_at) VALUES (?, ?, ?, ?)")
      .run(channel, type, JSON.stringify(payload ?? {}), createdAt);
    return {
      seq: Number(res.lastInsertRowid),
      channel,
      type,
      payload,
      at: createdAt,
    };
  }

  getAuditEventsSince(sinceSeq = 0, limit = 100) {
    const rows = this.db
      .prepare("SELECT seq, channel, type, payload_json, created_at FROM audit_events WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(Number(sinceSeq) || 0, Math.min(Number(limit) || 100, 500));
    return rows.map((r) => ({
      seq: Number(r.seq),
      channel: r.channel,
      type: r.type,
      payload: safeParseJson(r.payload_json, {}),
      at: r.created_at,
    }));
  }

  close() {
    try {
      this.db.close();
    } catch {
      // Ignore already closed
    }
  }
}

function safeParseJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
