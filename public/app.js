import { UI_LANGUAGES, SDK_LANGUAGES, t, generateClientSnippet } from "./i18n.js";

const state = {
  lang: localStorage.getItem("lb_lang") || "en",
  theme: localStorage.getItem("lb_theme") || "dark",
  token: localStorage.getItem("lb_token") || "",
  pollMs: Number(localStorage.getItem("lb_poll_ms") ?? 2000),
  pollCount: 0,
  lastPollAt: null,
  lastSeq: 0,
  events: [],
  agents: [],
  tasks: [],
  allMessages: [],
  lastSentIds: [],
  memory: [],
  webhooks: [],
  metrics: null,
  status: null,
  sse: null,
  pollTimer: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toast(msg) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  $("toastStack").appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  if (options.body && typeof options.body !== "string") {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, { credentials: "same-origin", ...options, headers });
  if (res.status === 401) {
    openAuthModal();
    throw new Error("Unauthorized");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function applyLanguage(lang) {
  state.lang = lang;
  localStorage.setItem("lb_lang", lang);
  const meta = UI_LANGUAGES.find((l) => l.code === lang) || UI_LANGUAGES[0];
  document.documentElement.lang = meta.code;
  document.documentElement.dir = meta.dir;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    el.textContent = t(lang, key);
  });
}

function applyTheme(theme) {
  state.theme = theme;
  localStorage.setItem("lb_theme", theme);
  document.documentElement.setAttribute("data-theme", theme);
}

function openAuthModal() {
  const modal = $("authModal");
  if (!modal.classList.contains("open")) {
    modal.classList.add("open");
    $("authInput").focus();
  }
}

function closeAuthModal() {
  $("authModal").classList.remove("open");
}

function switchView(viewName) {
  document.querySelectorAll(".nav-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === viewName);
  });
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.id === `view-${viewName}`);
  });
}

async function refreshAll() {
  try {
    const [statusData, agentsData, tasksData, allMsgsData, memData, metricsData, hooksData] = await Promise.all([
      api("/api/status"),
      api("/api/agents"),
      api("/api/tasks?limit=60"),
      api("/api/all-messages?limit=120"),
      api("/api/memory?limit=50"),
      api("/api/metrics"),
      api("/api/webhooks"),
    ]);

    state.status = statusData;
    state.agents = agentsData.agents || [];
    state.tasks = tasksData.tasks || [];
    state.allMessages = allMsgsData.messages || [];
    state.memory = memData.entries || [];
    state.metrics = metricsData;
    state.webhooks = hooksData.webhooks || [];
    state.pollCount += 1;
    state.lastPollAt = new Date().toLocaleTimeString();

    renderAll();
  } catch (err) {
    if (err.message !== "Unauthorized") {
      setSseIndicator("err", `Sync error: ${err.message}`);
    }
  }
}

function setSseIndicator(mode, label) {
  const dot = $("sseDot");
  dot.className = `dot ${mode}`;
  $("sseLabel").textContent = label;
}

function connectSse() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  const tokenParam = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
  const es = new EventSource(`/api/events${tokenParam}`);
  state.sse = es;

  es.addEventListener("connected", () => {
    setSseIndicator("live", t(state.lang, "sseLive"));
  });

  es.addEventListener("heartbeat", () => {
    setSseIndicator("live", t(state.lang, "sseLive"));
  });

  es.addEventListener("bridge", (e) => {
    try {
      const evt = JSON.parse(e.data);
      state.lastSeq = Math.max(state.lastSeq, Number(evt.seq || 0));
      state.events.unshift(evt);
      if (state.events.length > 120) state.events.pop();
      refreshAll();
    } catch {
      // Ignore malformed event
    }
  });

  es.onerror = () => {
    setSseIndicator("warn", "Reconnecting SSE...");
  };
}

function configurePolling(ms) {
  state.pollMs = Number(ms);
  localStorage.setItem("lb_poll_ms", String(state.pollMs));
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  if (state.pollMs > 0) {
    state.pollTimer = setInterval(refreshAll, state.pollMs);
  }
}

function renderAll() {
  const onlineCount = state.agents.filter((a) => a.status === "connected").length;
  const activeTaskCount = state.tasks.filter((tk) => tk.status !== "completed").length;

  $("kpiAgents").textContent = `${onlineCount} / ${state.agents.length}`;
  $("kpiTasks").textContent = String(activeTaskCount);
  $("kpiMemory").textContent = String(state.status?.memoryCount ?? state.memory.length);
  $("kpiStorage").textContent = (state.status?.storage || "sqlite").toUpperCase();

  $("navAgentsBadge").textContent = String(state.agents.length);
  $("navOnlineBadge").textContent = String(onlineCount);
  $("navTasksBadge").textContent = String(activeTaskCount);
  $("navMemBadge").textContent = String(state.memory.length);
  $("navEventsBadge").textContent = String(state.events.length);

  $("pollMetricsTag").textContent = `Polls: ${state.pollCount} | Last: ${state.lastPollAt || "—"}`;
  $("mcpSessionsTag").textContent = `MCP Sessions: ${state.status?.activeMcpSessions ?? 0}`;
  if (state.metrics) {
    $("serverMetricsTag").textContent = `Uptime: ${state.metrics.uptimeSeconds}s | RAM: ${state.metrics.memoryRssMb} MB`;
  }

  renderOverview();
  renderAgents();
  renderTasks();
  renderAllMessages();
  renderRouterTargets();
  renderGoalAndMemory();
  renderDefaultPrompt();
  renderWebhooks();
  renderEvents();
}

function renderOverview() {
  const list = $("overviewAgentsList");
  if (state.agents.length === 0) {
    list.innerHTML = `<p class="kpi-label">${escapeHtml(t(state.lang, "noAgents"))}</p>`;
  } else {
    list.innerHTML = state.agents
      .map(
        (a) => `
      <div class="row" style="justify-content: space-between; padding: 8px 0; border-bottom: 1px solid var(--border);">
        <div>
          <strong>${escapeHtml(a.alias)}</strong>
          <span class="tag ${a.status === "connected" ? "online" : "offline"}">${escapeHtml(a.status)}</span>
          ${a.isLeader ? `<span class="tag leader">LEADER</span>` : ""}
        </div>
        <small class="kpi-label">Reconnects: ${a.reconnectCount || 0}</small>
      </div>`
      )
      .join("");
  }

  const evtBox = $("overviewEventsList");
  const recent = state.events.slice(0, 8);
  evtBox.innerHTML =
    recent.length === 0
      ? `<p class="kpi-label">Waiting for live events...</p>`
      : recent
          .map(
            (e) => `<div class="row" style="justify-content:space-between;font-size:0.82rem;">
              <span><span class="tag">${escapeHtml(e.type)}</span> ${escapeHtml(e.channel)}</span>
              <small class="kpi-label">${escapeHtml(new Date(e.at).toLocaleTimeString())}</small>
            </div>`
          )
          .join("");
}

function renderAgents() {
  const grid = $("agentsGrid");
  if (state.agents.length === 0) {
    grid.innerHTML = `<p class="kpi-label">${escapeHtml(t(state.lang, "noAgents"))}</p>`;
    return;
  }

  grid.innerHTML = state.agents
    .map((a) => {
      const caps = (a.capabilities || []).map((c) => `<span class="tag">${escapeHtml(c)}</span>`).join(" ");
      return `
      <div class="agent-card">
        <div class="row" style="justify-content: space-between;">
          <div>
            <strong>${escapeHtml(a.alias)}</strong>
            <span class="tag ${a.status === "connected" ? "online" : "offline"}">${escapeHtml(a.status)}</span>
            ${a.isLeader ? `<span class="tag leader">LEADER</span>` : ""}
          </div>
          <small class="kpi-label">${escapeHtml(a.role)} | Reconnects: ${a.reconnectCount || 0}</small>
        </div>
        <div class="kpi-label">Client: ${escapeHtml(a.clientName)} ${a.clientKey ? `(${escapeHtml(a.clientKey)})` : ""}</div>
        <div class="row">${caps || `<span class="kpi-label">No capabilities tagged</span>`}</div>
        <div class="row">
          <input class="compact" style="flex:1" data-rename-input="${escapeHtml(a.id)}" placeholder="New alias..." />
          <button class="btn sm" data-rename-btn="${escapeHtml(a.id)}">Rename</button>
          ${!a.isLeader ? `<button class="btn sm" data-leader-btn="${escapeHtml(a.id)}">Make Leader</button>` : ""}
          <button class="btn sm danger" data-remove-btn="${escapeHtml(a.id)}">Remove</button>
        </div>
      </div>`;
    })
    .join("");
}

function renderTasks() {
  const filter = $("taskStatusFilter").value;
  const rows = state.tasks.filter((tk) => filter === "all" || tk.status === filter);
  const tbody = $("tasksTableBody");
  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="kpi-label">${escapeHtml(t(state.lang, "noTasks"))}</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((tk) => {
      const pct = tk.progress?.percent ?? (tk.status === "completed" ? 100 : 15);
      const canCancel = tk.status !== "completed" && tk.status !== "cancelled" && tk.status !== "discarded";
      return `
      <tr>
        <td>
          <code>${escapeHtml((tk.traceId || tk.id).slice(0, 8))}</code><br/>
          <small class="kpi-label">${escapeHtml(new Date(tk.createdAt).toLocaleTimeString())}</small>
        </td>
        <td><strong>${escapeHtml(tk.sender)}</strong> &rarr; <strong>${escapeHtml(tk.to || tk.channel)}</strong></td>
        <td>${escapeHtml(tk.instruction)}</td>
        <td style="min-width:140px;">
          <span class="tag">${escapeHtml(tk.status)}</span>
          <div class="progress-bar" style="margin-top:6px;"><div class="progress-fill" style="width:${pct}%"></div></div>
        </td>
        <td>${tk.reply ? escapeHtml(tk.reply.message) : `<span class="kpi-label">—</span>`}</td>
        <td>
          <div class="row">
            <button class="btn sm" data-retry-task="${escapeHtml(tk.id)}">Retry</button>
            ${canCancel ? `<button class="btn sm danger" data-discard-task="${escapeHtml(tk.id)}">Discard</button>` : ""}
          </div>
        </td>
      </tr>`;
    })
    .join("");
}

function renderAllMessages() {
  const tbody = $("allMessagesBody");
  if (!tbody) return;
  const filter = $("msgKindFilter")?.value || "all";
  const rows = state.allMessages.filter((m) => {
    if (filter === "queued") return m.kind === "instruction" && m.status === "pending";
    if (filter === "instruction") return m.kind === "instruction";
    if (filter === "reply") return m.kind === "reply";
    if (filter === "discarded") return m.status === "discarded";
    return true;
  });

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="kpi-label">No messages found.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((m) => {
      const canDiscard = m.kind === "instruction" && m.status !== "discarded" && m.status !== "completed";
      return `
      <tr>
        <td>
          <span class="tag">${escapeHtml(m.kind)}</span><br/>
          <small class="kpi-label">${escapeHtml(new Date(m.createdAt).toLocaleTimeString())}</small>
        </td>
        <td><strong>${escapeHtml(m.sender)}</strong> &rarr; <strong>${escapeHtml(m.to || m.channel)}</strong></td>
        <td>${escapeHtml(m.body)}</td>
        <td><span class="tag">${escapeHtml(m.status)}</span></td>
        <td>${canDiscard ? `<button class="btn sm danger" data-discard-msg="${escapeHtml(m.id)}">Discard</button>` : `<span class="kpi-label">—</span>`}</td>
      </tr>`;
    })
    .join("");
}

function renderRouterTargets() {
  const select = $("sendTo");
  const current = select.value;
  const options = [
    `<option value="all">all (Broadcast to all agents)</option>`,
    `<option value="default">default</option>`,
    ...state.agents.map((a) => `<option value="${escapeHtml(a.alias)}">${escapeHtml(a.alias)} (${escapeHtml(a.status)})</option>`),
  ];
  select.innerHTML = options.join("");
  if (current) select.value = current;
}

function renderGoalAndMemory() {
  const goal = state.status?.sharedGoal;
  if (goal && document.activeElement !== $("goalInput") && document.activeElement !== $("milestonesInput")) {
    $("goalInput").value = goal.goal || "";
    $("milestonesInput").value = (goal.milestones || []).join("\n");
  }

  const q = $("memSearchInput").value.trim().toLowerCase();
  const entries = state.memory.filter(
    (m) => !q || m.key.toLowerCase().includes(q) || m.summary.toLowerCase().includes(q)
  );
  const list = $("memoryList");
  if (entries.length === 0) {
    list.innerHTML = `<p class="kpi-label">${escapeHtml(t(state.lang, "noMemory"))}</p>`;
    return;
  }

  list.innerHTML = entries
    .map(
      (m) => `
    <div class="agent-card">
      <div class="row" style="justify-content: space-between;">
        <strong>${escapeHtml(m.key)}</strong>
        <button class="btn sm danger" data-del-mem="${escapeHtml(m.key)}">Delete</button>
      </div>
      <div>${escapeHtml(m.summary)}</div>
      <div class="row">${(m.tags || []).map((tg) => `<span class="tag">${escapeHtml(tg)}</span>`).join(" ")}</div>
    </div>`
    )
    .join("");
}

function renderDefaultPrompt() {
  if (document.activeElement !== $("defaultPromptInput")) {
    $("defaultPromptInput").value = state.status?.defaultPrompt || "";
  }
}

function renderWebhooks() {
  const box = $("webhooksList");
  if (!box) return;
  if (state.webhooks.length === 0) {
    box.innerHTML = `<p class="kpi-label">No outbound webhooks configured.</p>`;
    return;
  }
  box.innerHTML = state.webhooks
    .map(
      (w) => `
    <div class="agent-card">
      <div class="row" style="justify-content: space-between;">
        <code>${escapeHtml(w.url)}</code>
        <button class="btn sm danger" data-del-hook="${escapeHtml(w.id)}">Delete</button>
      </div>
    </div>`
    )
    .join("");
}

function renderEvents() {
  const box = $("liveEventsList");
  if (state.events.length === 0) {
    box.innerHTML = `<p class="kpi-label">No live events captured yet.</p>`;
    return;
  }
  box.innerHTML = state.events
    .map(
      (e) => `
    <div class="agent-card">
      <div class="row" style="justify-content: space-between;">
        <span><span class="tag">${escapeHtml(e.type)}</span> <strong>${escapeHtml(e.channel)}</strong></span>
        <small class="kpi-label">#${e.seq || "?"} | ${escapeHtml(new Date(e.at).toLocaleTimeString())}</small>
      </div>
      <code style="font-size:0.78rem;word-break:break-all;">${escapeHtml(JSON.stringify(e.payload))}</code>
    </div>`
    )
    .join("");
}

function updateSdkPreview() {
  const sdk = $("sdkSelect").value;
  const baseUrl = $("sdkBaseUrl").value.trim() || window.location.origin;
  $("sdkCodeBox").textContent = generateClientSnippet(sdk, baseUrl, state.token);
}

function init() {
  // Language dropdown
  $("langSelect").innerHTML = UI_LANGUAGES.map(
    (l) => `<option value="${l.code}">${l.label}</option>`
  ).join("");
  $("langSelect").value = state.lang;
  applyLanguage(state.lang);
  applyTheme(state.theme);

  // SDK dropdown
  $("sdkSelect").innerHTML = SDK_LANGUAGES.map(
    (s) => `<option value="${s.id}">${s.label}</option>`
  ).join("");
  $("sdkBaseUrl").value = window.location.origin;
  updateSdkPreview();

  $("pollIntervalSelect").value = String(state.pollMs);
  configurePolling(state.pollMs);

  // Event bindings
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  $("langSelect").addEventListener("change", (e) => applyLanguage(e.target.value));
  $("themeToggleBtn").addEventListener("click", () =>
    applyTheme(state.theme === "dark" ? "light" : "dark")
  );
  $("pollIntervalSelect").addEventListener("change", (e) => configurePolling(e.target.value));
  $("refreshNowBtn").addEventListener("click", refreshAll);
  $("authBtn").addEventListener("click", openAuthModal);
  $("authCancelBtn").addEventListener("click", closeAuthModal);

  $("authForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const val = $("authInput").value.trim();
    if (!val) return;
    try {
      const loginRes = await fetch("/api/ui/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ passKey: val }),
      });
      if (!loginRes.ok) {
        const errData = await loginRes.json().catch(() => ({}));
        toast(errData.error || "Invalid token or passkey");
        return;
      }
      state.token = val;
      localStorage.setItem("lb_token", val);
      $("authInput").value = "";
      closeAuthModal();
      updateSdkPreview();
      connectSse();
      await refreshAll();
      toast("Authenticated");
    } catch (err) {
      toast(err.message || "Authentication failed");
    }
  });

  $("registerAgentForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const caps = $("regCapabilities").value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api("/api/agents/register", {
        method: "POST",
        body: {
          alias: $("regAlias").value.trim(),
          clientKey: $("regClientKey").value.trim(),
          role: $("regRole").value,
          capabilities: caps,
        },
      });
      $("registerAgentForm").reset();
      toast(`Registered: ${res.agent.alias}`);
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("agentsGrid").addEventListener("click", async (e) => {
    const renameId = e.target.getAttribute("data-rename-btn");
    const leaderId = e.target.getAttribute("data-leader-btn");
    const removeId = e.target.getAttribute("data-remove-btn");

    try {
      if (renameId) {
        const input = document.querySelector(`[data-rename-input="${renameId}"]`);
        const newAlias = input?.value.trim();
        if (!newAlias) return;
        await api(`/api/agents/${encodeURIComponent(renameId)}/alias`, {
          method: "PATCH",
          body: { newAlias },
        });
        toast("Agent renamed");
        refreshAll();
      } else if (leaderId) {
        await api(`/api/agents/${encodeURIComponent(leaderId)}/leader`, { method: "POST" });
        toast("Leader updated");
        refreshAll();
      } else if (removeId) {
        await api(`/api/agents/${encodeURIComponent(removeId)}`, { method: "DELETE" });
        toast("Agent removed");
        refreshAll();
      }
    } catch (err) {
      toast(err.message);
    }
  });

  $("taskStatusFilter").addEventListener("change", renderTasks);
  $("msgKindFilter").addEventListener("change", renderAllMessages);

  $("sendForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await api("/api/send", {
        method: "POST",
        body: {
          from: $("sendFrom").value.trim() || "leader",
          to: $("sendTo").value || "default",
          priority: $("sendPriority").value,
          waitForReply: $("sendWait").value === "true",
          timeoutSeconds: 30,
          message: $("sendMessageInput").value.trim(),
        },
      });
      const sentIds = (res.items || (res.item ? [res.item] : [])).map((i) => i.id).filter(Boolean);
      state.lastSentIds = sentIds;
      $("discardLastSentBtn").style.display = sentIds.length > 0 ? "inline-flex" : "none";
      $("sendResultBox").style.display = "block";
      $("sendResultBox").textContent = JSON.stringify(res, null, 2);
      $("sendMessageInput").value = "";
      toast("Message sent");
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("discardLastSentBtn").addEventListener("click", async () => {
    if (!state.lastSentIds.length) return;
    try {
      for (const id of state.lastSentIds) {
        await api(`/api/tasks/${encodeURIComponent(id)}/discard`, { method: "POST", body: {} });
      }
      state.lastSentIds = [];
      $("discardLastSentBtn").style.display = "none";
      toast("Sent prompt discarded");
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("goalForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const milestones = $("milestonesInput").value
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      await api("/api/goal", {
        method: "PUT",
        body: { goal: $("goalInput").value.trim(), milestones },
      });
      toast("Shared goal saved");
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("memoryForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const tags = $("memTags").value.split(",").map((s) => s.trim()).filter(Boolean);
      const ttl = Number($("memTtl").value || 0) || null;
      await api("/api/memory", {
        method: "POST",
        body: {
          key: $("memKey").value.trim(),
          value: $("memValue").value,
          tags,
          ttlSeconds: ttl,
        },
      });
      $("memoryForm").reset();
      toast("Memory saved");
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("memSearchInput").addEventListener("input", renderGoalAndMemory);
  $("memoryList").addEventListener("click", async (e) => {
    const key = e.target.getAttribute("data-del-mem");
    if (!key) return;
    try {
      await api(`/api/memory/${encodeURIComponent(key)}`, { method: "DELETE" });
      toast("Memory deleted");
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("promptForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/default-prompt", {
        method: "PUT",
        body: { prompt: $("defaultPromptInput").value },
      });
      toast("Default prompt saved");
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("sdkSelect").addEventListener("change", updateSdkPreview);
  $("sdkBaseUrl").addEventListener("input", updateSdkPreview);
  $("copySdkBtn").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("sdkCodeBox").textContent);
    toast("Copied to clipboard");
  });

  $("clearLogsBtn").addEventListener("click", () => {
    state.events = [];
    renderEvents();
  });

  $("tasksTableBody").addEventListener("click", async (e) => {
    const retryId = e.target.getAttribute("data-retry-task");
    const discardId = e.target.getAttribute("data-discard-task");
    try {
      if (retryId) {
        await api(`/api/tasks/${encodeURIComponent(retryId)}/retry`, { method: "POST" });
        toast("Task re-queued");
        refreshAll();
      } else if (discardId) {
        await api(`/api/tasks/${encodeURIComponent(discardId)}/discard`, { method: "POST", body: {} });
        toast("Prompt discarded");
        refreshAll();
      }
    } catch (err) {
      toast(err.message);
    }
  });

  $("allMessagesBody").addEventListener("click", async (e) => {
    const discardId = e.target.getAttribute("data-discard-msg");
    if (!discardId) return;
    try {
      await api(`/api/tasks/${encodeURIComponent(discardId)}/discard`, { method: "POST", body: {} });
      toast("Prompt discarded");
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("routeCapForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await api("/api/route", {
        method: "POST",
        body: {
          capability: $("capNameInput").value.trim(),
          message: $("capMsgInput").value.trim(),
        },
      });
      $("routeCapForm").reset();
      toast(`Routed to ${res.routedTo}`);
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("webhookForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/webhooks", {
        method: "POST",
        body: { url: $("webhookUrlInput").value.trim() },
      });
      $("webhookForm").reset();
      toast("Webhook added");
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  $("webhooksList").addEventListener("click", async (e) => {
    const id = e.target.getAttribute("data-del-hook");
    if (!id) return;
    try {
      await api(`/api/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
      toast("Webhook deleted");
      refreshAll();
    } catch (err) {
      toast(err.message);
    }
  });

  connectSse();
  refreshAll();
}

init();
