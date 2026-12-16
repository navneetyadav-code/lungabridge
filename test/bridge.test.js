import assert from "node:assert/strict";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createBridgeApp } from "../src/server.js";
import { BridgeStore } from "../src/bridgeStore.js";
import { createAutoDispatcher } from "../src/autoDispatch.js";

async function runTests() {
  const { app } = createBridgeApp({ dispatcher: { enabled: false }, persistPath: null });
  const server = await new Promise((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const mcpUrl = new URL(`${baseUrl}/mcp2`);

  const antigravityClient = new Client({ name: "antigravity-test", version: "1.0.0" });
  const museClient = new Client({ name: "muse-test", version: "1.0.0" });

  const agyTransport = new StreamableHTTPClientTransport(mcpUrl);
  const museTransport = new StreamableHTTPClientTransport(mcpUrl);

  try {
    await antigravityClient.connect(agyTransport);
    await museClient.connect(museTransport);

    // 0. Verify connecting MCP clients are auto-registered as agents with aliases
    const autoAgentsRes = await fetch(`${baseUrl}/api/agents`);
    const autoAgentsData = await autoAgentsRes.json();
    assert.ok(autoAgentsData.agents.some((a) => a.alias === "antigravity-test"));
    assert.ok(autoAgentsData.agents.some((a) => a.alias === "muse-test"));

    // 1. Verify tool discovery
    const { tools } = await antigravityClient.listTools();
    const toolNames = tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "delete_memory",
      "get_antigravity_replies",
      "get_bridge_status",
      "get_default_prompt",
      "get_goal",
      "get_memory",
      "get_muse_messages",
      "get_status",
      "instruct_antigravity",
      "list_agents",
      "list_chats",
      "list_tasks",
      "new_chat",
      "read_chat",
      "register_agent",
      "remove_agent",
      "rename_agent",
      "reply_to_muse",
      "report_progress",
      "route_by_capability",
      "save_memory",
      "search_memory",
      "send_to_agent",
      "set_default_prompt",
      "set_goal",
      "wait_for_agent_messages",
      "wait_for_muse_instruction",
    ]);

    // 2. Antigravity waits for Muse instruction while Muse sends one with waitForReply=true
    const waitPromise = antigravityClient.callTool({
      name: "wait_for_muse_instruction",
      arguments: { channel: "test-room", timeoutSeconds: 5 },
    });

    // Give the listener a brief moment to register
    await new Promise((r) => setTimeout(r, 50));

    const museInstructPromise = museClient.callTool({
      name: "instruct_antigravity",
      arguments: {
        channel: "test-room",
        instruction: "Create a hello world function",
        priority: "high",
        waitForReply: true,
        timeoutSeconds: 5,
      },
    });

    const waitResult = await waitPromise;
    const waitPayload = JSON.parse(waitResult.content[0].text);
    assert.equal(waitPayload.timedOut, false);
    assert.equal(waitPayload.instructions.length, 1);
    assert.equal(waitPayload.instructions[0].instruction, "Create a hello world function");

    const instructionId = waitPayload.instructions[0].id;

    // 3. Antigravity replies back to Muse
    const replyCall = await antigravityClient.callTool({
      name: "reply_to_muse",
      arguments: {
        channel: "test-room",
        instructionId,
        message: "Done! helloWorld() created.",
        status: "completed",
      },
    });
    const replyCallPayload = JSON.parse(replyCall.content[0].text);
    assert.equal(replyCallPayload.delivered, true);

    const museResult = await museInstructPromise;
    const musePayload = JSON.parse(museResult.content[0].text);
    assert.equal(musePayload.timedOut, false);
    assert.equal(musePayload.reply.message, "Done! helloWorld() created.");

    // 4. Verify REST API works for non-MCP Muse clients
    const restRes = await fetch(`${baseUrl}/api/instruct`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "rest-room",
        instruction: "Ping from REST",
      }),
    });
    assert.equal(restRes.status, 201);
    const restData = await restRes.json();
    assert.equal(restData.queued, true);
    assert.equal(restData.instruction.instruction, "Ping from REST");

    const statusRes = await fetch(`${baseUrl}/api/status?channel=rest-room`);
    const statusData = await statusRes.json();
    assert.equal(statusData.unreadInstructions, 1);
    assert.equal(statusData.state, "busy");
    assert.equal(statusData.activeTask.instruction, "Ping from REST");

    // 4b. Verify live progress & ETA reporting reflects in get_status
    const progRes = await fetch(`${baseUrl}/api/progress`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "rest-room",
        currentStep: "Running unit checks",
        completedSteps: 2,
        totalSteps: 4,
        etaSeconds: 15,
      }),
    });
    assert.equal(progRes.status, 200);
    const progStatus = await (await fetch(`${baseUrl}/api/status?channel=rest-room`)).json();
    assert.equal(progStatus.activeTask.progress.currentStep, "Running unit checks");
    assert.equal(progStatus.activeTask.progress.percent, 50);
    assert.equal(progStatus.activeTask.progress.etaSeconds, 15);

    // 5. Verify Bearer token auth AND PASS_KEY UI session cookie auth
    const { app: authedApp } = createBridgeApp({
      authToken: "secret-bridge-token",
      passKey: "test-ui-passkey",
      persistPath: null,
    });
    const authedServer = await new Promise((resolve) => {
      const srv = authedApp.listen(0, "127.0.0.1", () => resolve(srv));
    });
    try {
      const authedPort = authedServer.address().port;
      const unauthRes = await fetch(`http://127.0.0.1:${authedPort}/api/status`);
      assert.equal(unauthRes.status, 401);

      const okRes = await fetch(`http://127.0.0.1:${authedPort}/api/status`, {
        headers: { Authorization: "Bearer secret-bridge-token" },
      });
      assert.equal(okRes.status, 200);

      const badLogin = await fetch(`http://127.0.0.1:${authedPort}/api/ui/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passKey: "wrong-passkey" }),
      });
      assert.equal(badLogin.status, 401);

      const goodLogin = await fetch(`http://127.0.0.1:${authedPort}/api/ui/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passKey: "test-ui-passkey" }),
      });
      assert.equal(goodLogin.status, 200);
      const setCookie = goodLogin.headers.get("set-cookie");
      assert.ok(setCookie && setCookie.includes("lungabridge_ui="));
      assert.equal(setCookie.includes("Max-Age"), false); // session cookie expires on browser close

      const cookiePair = setCookie.split(";")[0];
      const sessionStatus = await fetch(`http://127.0.0.1:${authedPort}/api/status`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(sessionStatus.status, 200);
    } finally {
      await new Promise((resolve) => authedServer.close(resolve));
    }

    // 6. Verify auto-dispatch triggers ConversationService when no listener is active
    let dispatchedPrompt = null;
    const mockLsApp = express();
    mockLsApp.use(express.json());
    mockLsApp.post("/product.v1.ConversationService/CreateConversation", (req, res) => {
      dispatchedPrompt = req.body.prompt?.[0]?.text || "";
      res.json({ conversation: { id: "conv-auto-123" } });
    });
    const mockLsServer = await new Promise((resolve) => {
      const srv = mockLsApp.listen(0, "127.0.0.1", () => resolve(srv));
    });
    try {
      const mockLsPort = mockLsServer.address().port;
      const dispatcher = createAutoDispatcher({
        lsAddress: `127.0.0.1:${mockLsPort}`,
        csrfToken: "mock-csrf",
        projectId: "proj-1",
      });
      const { app: autoApp } = createBridgeApp({ dispatcher, persistPath: null });
      const autoServer = await new Promise((resolve) => {
        const srv = autoApp.listen(0, "127.0.0.1", () => resolve(srv));
      });
      try {
        const autoPort = autoServer.address().port;
        const autoRes = await fetch(`http://127.0.0.1:${autoPort}/api/instruct`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instruction: "Run automated check" }),
        });
        assert.equal(autoRes.status, 201);
        const autoData = await autoRes.json();
        assert.equal(autoData.autoDispatch.dispatched, true);
        assert.equal(autoData.autoDispatch.conversationId, "conv-auto-123");
        assert.match(dispatchedPrompt, /Run automated check/);

        // 7. Verify POST /api/new_chat works with keepListening=true
        const newChatRes = await fetch(`http://127.0.0.1:${autoPort}/api/new_chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            instruction: "Start fresh feature chat",
            title: "Feature X",
            channel: "feature-x",
            keepListening: true,
          }),
        });
        assert.equal(newChatRes.status, 201);
        const newChatData = await newChatRes.json();
        assert.equal(newChatData.dispatched, true);
        assert.equal(newChatData.conversationId, "conv-auto-123");
        assert.match(dispatchedPrompt, /Start fresh feature chat/);
        assert.match(dispatchedPrompt, /wait-once\.mjs feature-x/);

        // 8. Verify list_chats and read_chat work for current conversation
        const chatsRes = await fetch(`${baseUrl}/api/chats`);
        assert.equal(chatsRes.status, 200);
        const chatsData = await chatsRes.json();
        assert.ok(Array.isArray(chatsData.conversations));

        if (process.env.ANTIGRAVITY_CONVERSATION_ID) {
          const readRes = await fetch(`${baseUrl}/api/chats/current?limit=5`);
          assert.equal(readRes.status, 200);
          const readData = await readRes.json();
          assert.equal(readData.conversationId, process.env.ANTIGRAVITY_CONVERSATION_ID);
          assert.ok(readData.messages.length >= 1);
        }

        // 9. Verify /mcp reverse proxy forwards to LocalBridge target URL
        const mockLbApp = express();
        mockLbApp.use(express.json());
        mockLbApp.post("/mcp", (req, res) => {
          res.setHeader("x-localbridge", "ok");
          res.json({ proxied: true, received: req.body });
        });
        const mockLbServer = await new Promise((resolve) => {
          const srv = mockLbApp.listen(0, "127.0.0.1", () => resolve(srv));
        });
        try {
          const lbPort = mockLbServer.address().port;
          const { app: proxyApp } = createBridgeApp({
            dispatcher: { enabled: false },
            localBridgeUrl: `http://127.0.0.1:${lbPort}/mcp`,
            persistPath: null,
          });
          const proxyServer = await new Promise((resolve) => {
            const srv = proxyApp.listen(0, "127.0.0.1", () => resolve(srv));
          });
          try {
            const proxyPort = proxyServer.address().port;
            const proxyRes = await fetch(`http://127.0.0.1:${proxyPort}/mcp`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ hello: "localbridge" }),
            });
            assert.equal(proxyRes.status, 200);
            assert.equal(proxyRes.headers.get("x-localbridge"), "ok");
            const proxyData = await proxyRes.json();
            assert.equal(proxyData.proxied, true);
            assert.deepEqual(proxyData.received, { hello: "localbridge" });
          } finally {
            await new Promise((resolve) => proxyServer.close(resolve));
          }
        } finally {
          await new Promise((resolve) => mockLbServer.close(resolve));
        }

        // 10. Verify agent aliases, rename, leader, global default prompt, and peer-to-peer messaging
        const reg1 = await (await fetch(`${baseUrl}/api/agents/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ alias: "navneet-agy", role: "leader", isLeader: true }),
        })).json();
        assert.equal(reg1.agent.isLeader, true);

        const reg2 = await (await fetch(`${baseUrl}/api/agents/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ alias: "friend-agy", role: "worker" }),
        })).json();
        assert.equal(reg2.agent.isLeader, false);

        const renamed = await (await fetch(`${baseUrl}/api/agents/${reg2.agent.id}/alias`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ newAlias: "rohit-agy" }),
        })).json();
        assert.equal(renamed.agent.alias, "rohit-agy");

        await fetch(`${baseUrl}/api/default-prompt`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Always run tests before replying." }),
        });

        const peerWait = museClient.callTool({
          name: "wait_for_agent_messages",
          arguments: { agent: "rohit-agy", timeoutSeconds: 5 },
        });
        await new Promise((r) => setTimeout(r, 50));

        await antigravityClient.callTool({
          name: "send_to_agent",
          arguments: { from: "navneet-agy", to: "rohit-agy", message: "Review the PR" },
        });

        const peerMsg = JSON.parse((await peerWait).content[0].text);
        assert.equal(peerMsg.timedOut, false);
        assert.equal(peerMsg.instructions[0].sender, "navneet-agy");
        assert.match(peerMsg.instructions[0].instruction, /Always run tests before replying\./);
        assert.match(peerMsg.instructions[0].instruction, /Review the PR/);

        // 11. Verify Shared Goal + Bounded Shared Memory (100h+ scalability)
        await antigravityClient.callTool({
          name: "set_goal",
          arguments: { goal: "Ship LUNGABRIDGE v2", milestones: ["Auth", "Memory"] },
        });
        const goalRes = JSON.parse((await museClient.callTool({ name: "get_goal", arguments: {} })).content[0].text);
        assert.equal(goalRes.goal, "Ship LUNGABRIDGE v2");

        await antigravityClient.callTool({
          name: "save_memory",
          arguments: { key: "deploy_target", value: "Render Docker service", tags: ["infra"], author: "navneet-agy" },
        });
        await antigravityClient.callTool({
          name: "save_memory",
          arguments: { key: "deploy_target", value: "Render Docker service (updated)", tags: ["infra"], author: "navneet-agy" },
        });

        const searchRes = JSON.parse(
          (await museClient.callTool({ name: "search_memory", arguments: { tag: "infra" } })).content[0].text
        );
        assert.equal(searchRes.totalEntries, 1);
        assert.equal(searchRes.entries[0].key, "deploy_target");

        const fullMem = JSON.parse(
          (await museClient.callTool({ name: "get_memory", arguments: { key: "deploy_target" } })).content[0].text
        );
        assert.equal(fullMem.value, "Render Docker service (updated)");

        // Verify strict memory & queue bounds (no unbounded growth over 100h+ runs)
        const boundedStore = new BridgeStore({ maxChannelItems: 5, maxMemoryEntries: 3 });
        for (let i = 0; i < 12; i++) {
          boundedStore.addInstruction({ instruction: `Task ${i}` });
          boundedStore.addReply({ message: `Reply ${i}` });
        }
        assert.equal(boundedStore.getStatus("default").totalInstructions, 5);
        assert.equal(boundedStore.getStatus("default").totalReplies, 5);

        for (let i = 0; i < 6; i++) {
          boundedStore.saveMemory({ key: `k${i}`, value: `v${i}` });
        }
        assert.equal(boundedStore.searchMemory({ limit: 10 }).totalEntries, 3);
        assert.equal(boundedStore.getMemory("k0"), null);
        assert.ok(boundedStore.getMemory("k5"));

        // 12. Verify remove_agent / DELETE /api/agents/:id
        const delAgentRes = await fetch(`${baseUrl}/api/agents/rohit-agy`, { method: "DELETE" });
        assert.equal(delAgentRes.status, 200);
        const delAgentData = await delAgentRes.json();
        assert.equal(delAgentData.removed, true);
        assert.equal(delAgentData.agent.alias, "rohit-agy");

        // 13. Verify auto-assigned unique names & zero-duplicate reconnection
        const dedupStore = new BridgeStore({ persistPath: null });
        const a1 = dedupStore.registerAgent({ sessionId: "s1", clientKey: "ws-1" });
        const a2 = dedupStore.registerAgent({ sessionId: "s2", clientKey: "ws-2" });
        assert.notEqual(a1.alias, a2.alias);
        dedupStore.disconnectSession("s1");
        assert.equal(dedupStore.listAgents().find((x) => x.id === a1.id).status, "offline");
        const a1Reconnected = dedupStore.registerAgent({ sessionId: "s1-new", clientKey: "ws-1" });
        assert.equal(a1Reconnected.id, a1.id);
        assert.equal(a1Reconnected.alias, a1.alias);
        assert.equal(a1Reconnected.reconnectCount, 1);
        assert.equal(dedupStore.listAgents().length, 2);
        dedupStore.close();

        // 14. Verify A2A agent-card, /api/tasks, and /api/poll
        const cardRes = await fetch(`${baseUrl}/.well-known/agent-card.json`);
        assert.equal(cardRes.status, 200);
        const card = await cardRes.json();
        assert.equal(card.name, "LUNGABRIDGE");

        const tasksRes = await fetch(`${baseUrl}/api/tasks`);
        assert.equal(tasksRes.status, 200);
        const tasksData = await tasksRes.json();
        assert.ok(Array.isArray(tasksData.tasks) && tasksData.tasks.length > 0);

        const pollRes = await fetch(`${baseUrl}/api/poll?since=0&timeoutMs=1000`);
        assert.equal(pollRes.status, 200);
        const pollData = await pollRes.json();
        assert.ok(Array.isArray(pollData.events) && pollData.events.length > 0);

        // 15. Verify public /health and /healthz endpoints
        const healthRes = await fetch(`${baseUrl}/health`);
        assert.equal(healthRes.status, 200);
        const healthData = await healthRes.json();
        assert.equal(healthData.ok, true);
        assert.equal(healthData.status, "healthy");

        const healthzRes = await fetch(`${baseUrl}/healthz`);
        assert.equal(healthzRes.status, 200);

        // 16. Verify priority queue, task cancel/retry, capability routing, metrics & webhooks
        const pqStore = new BridgeStore({ persistPath: null });
        pqStore.addInstruction({ instruction: "Low task", priority: "low", channel: "pq" });
        pqStore.addInstruction({ instruction: "High task", priority: "high", channel: "pq" });
        const picked = pqStore.getInstructions({ channel: "pq", unreadOnly: true, markRead: true });
        assert.equal(picked[0].rawInstruction, "High task");
        assert.equal(picked[1].rawInstruction, "Low task");
        pqStore.close();

        const regCapRes = await fetch(`${baseUrl}/api/agents/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientKey: "py-cap-1", capabilities: ["python", "ml"] }),
        });
        assert.equal(regCapRes.status, 201);
        const capAgent = (await regCapRes.json()).agent;

        const routeRes = await fetch(`${baseUrl}/api/route`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ capability: "python", message: "Run ML script" }),
        });
        assert.equal(routeRes.status, 201);
        const routed = await routeRes.json();
        assert.equal(routed.routedTo, capAgent.alias);

        const cancelRes = await fetch(`${baseUrl}/api/tasks/${routed.item.id}/cancel`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "No longer needed" }),
        });
        assert.equal(cancelRes.status, 200);
        assert.equal((await cancelRes.json()).task.status, "cancelled");

        const retryRes = await fetch(`${baseUrl}/api/tasks/${routed.item.id}/retry`, { method: "POST" });
        assert.equal(retryRes.status, 201);
        assert.equal((await retryRes.json()).retried, true);

        const metricsRes = await fetch(`${baseUrl}/api/metrics`);
        assert.equal(metricsRes.status, 200);
        const metricsData = await metricsRes.json();
        assert.ok(metricsData.tasksTotal > 0);

        const hookAdd = await fetch(`${baseUrl}/api/webhooks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: "https://example.com/hook" }),
        });
        assert.equal(hookAdd.status, 201);
        const hookId = (await hookAdd.json()).webhook.id;
        const hookDel = await fetch(`${baseUrl}/api/webhooks/${hookId}`, { method: "DELETE" });
        assert.equal(hookDel.status, 200);

        // 17. Verify MCP Resources & Prompts
        const { resources } = await antigravityClient.listResources();
        assert.ok(resources.some((r) => r.uri === "lungabridge://goal"));
        const { prompts } = await antigravityClient.listPrompts();
        assert.ok(prompts.some((p) => p.name === "coordinate_swarm"));

        // 18. Verify /api/all-messages and POST /api/tasks/:id/discard
        const sendDiscardRes = await fetch(`${baseUrl}/api/send`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: "leader", to: "discard-room", message: "Oops wrong prompt" }),
        });
        const sentItemId = (await sendDiscardRes.json()).items[0].id;
        const discardRes = await fetch(`${baseUrl}/api/tasks/${sentItemId}/discard`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "User discarded" }),
        });
        assert.equal(discardRes.status, 200);
        assert.equal((await discardRes.json()).item.status, "discarded");

        const allMsgsRes = await fetch(`${baseUrl}/api/all-messages`);
        assert.equal(allMsgsRes.status, 200);
        const allMsgs = await allMsgsRes.json();
        assert.ok(allMsgs.messages.some((m) => m.id === sentItemId && m.status === "discarded"));
      } finally {
        await new Promise((resolve) => autoServer.close(resolve));
      }
    } finally {
      await new Promise((resolve) => mockLsServer.close(resolve));
    }

    console.log("ALL LUNGABRIDGE TESTS PASSED");
  } finally {
    await Promise.allSettled([agyTransport.close(), museTransport.close()]);
    await new Promise((resolve) => server.close(resolve));
  }
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
