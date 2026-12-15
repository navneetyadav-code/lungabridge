# LUNGABRIDGE

A **Streamable HTTP MCP Server + REST Hub + Web Control Center** that connects **Antigravity**, **Muse**, **ChatGPT**, **Claude**, and peer laptops together **without needing a CLI**.

## Features

- **Multi-Agent Aliases & Leader**: Register connected AIs with custom aliases (e.g., `navneet-agy`, `friend-agy`, `muse`, `chatgpt`), rename aliases anytime, and designate a **Leader** agent.
- **Peer-to-Peer & Broadcast Messaging**: Any agent (or the Leader) can send tasks to another agent by alias (`send_to_agent`) or broadcast to `all`.
- **Global Default Prompt**: Set a definite prompt in the Web UI (or via `set_default_prompt`) that is automatically attached to every instruction and peer message.
- **Instant Live Status (`get_status`)**: Non-blocking status, active step, progress `%`, and ETA (`report_progress`) — never waits in the task queue.
- **Web Control Center (`/`)**: Manage aliases, Leader, Global Default Prompt, route messages (`From -> To`), and watch live events in your browser.
- **Bearer Token Security**: `/mcp2` and `/api/*` are protected by `LUNGABRIDGE_TOKEN` (`Authorization: Bearer <token>` or `?token=<token>`).

---

## Deploy on Render (Recommended — 24/7 Public HTTPS)

### Option A: Blueprint Deploy (`render.yaml`)
1. Push this repository to your GitHub account.
2. Open [Render Dashboard](https://dashboard.render.com/) → **New +** → **Blueprint**.
3. Select this repository (`lungabridge`).
4. Render reads `render.yaml`, builds from `Dockerfile`, and auto-generates `LUNGABRIDGE_TOKEN`.
5. Once live, open your Render service **Environment** tab to copy your generated `LUNGABRIDGE_TOKEN`.

### Option B: Manual Web Service
1. **New +** → **Web Service** → Connect this GitHub repo.
2. **Runtime:** `Docker` (uses `Dockerfile`).
3. **Environment Variables:**
   - `LUNGABRIDGE_TOKEN` = `<your-strong-random-secret>`
   - `LUNGABRIDGE_AUTO_DISPATCH` = `false`
4. **Health Check Path:** `/`

---

## Connect Clients (You, Your Friend, Muse, ChatGPT)

Replace `<YOUR_APP_URL>` (e.g., `https://lungabridge.onrender.com`) and `<TOKEN>` with your values.

### Antigravity (`~/.gemini/config/mcp_config.json`)
Both you and your friend can add this to Antigravity:
```json
{
  "mcpServers": {
    "lungabridge": {
      "url": "https://<YOUR_APP_URL>/mcp2?token=<TOKEN>"
    }
  }
}
```

### Muse / ChatGPT / Remote MCP Clients
- **MCP Endpoint:** `https://<YOUR_APP_URL>/mcp2`
- **Header:** `Authorization: Bearer <TOKEN>` (or query `?token=<TOKEN>`)

### Web Dashboard
- Open `https://<YOUR_APP_URL>/` and paste `<TOKEN>` into the **Bearer Token** box.

---

## MCP Tools (18)

| Category | Tools |
| :--- | :--- |
| **Multi-Agent & Aliases** | `register_agent`, `rename_agent`, `list_agents`, `send_to_agent`, `wait_for_agent_messages` |
| **Global Default Prompt** | `set_default_prompt`, `get_default_prompt` |
| **Muse ↔ Antigravity** | `instruct_antigravity`, `new_chat`, `wait_for_muse_instruction`, `get_muse_messages`, `reply_to_muse`, `get_antigravity_replies` |
| **Status & Progress** | `get_status`, `get_bridge_status`, `report_progress` |
| **Chat History** | `list_chats`, `read_chat` |

## REST API Endpoints

All `/api/*` endpoints require `Authorization: Bearer <TOKEN>` (or `?token=<TOKEN>`) when `LUNGABRIDGE_TOKEN` is set:

- `GET /api/status` — Bridge state, agents, default prompt, active task progress, recent events
- `GET /api/agents` | `POST /api/agents/register` | `PATCH /api/agents/:id/alias` | `POST /api/agents/:id/leader`
- `GET /api/default-prompt` | `PUT /api/default-prompt`
- `POST /api/send` — Send message from any alias to any alias (or `all`)
- `POST /api/instruct` | `GET /api/messages` | `GET /api/wait` | `POST /api/reply` | `GET /api/replies` | `POST /api/progress`

---

## Local Development

```bash
npm install
npm test
npm start
```

- Local MCP endpoint: `http://127.0.0.1:8765/mcp2`
- Local Web Console: `http://127.0.0.1:8765/`
- Optional ngrok tunnel: `npm run start:ngrok`

## Environment Variables

| Variable | Description |
| :--- | :--- |
| `LUNGABRIDGE_TOKEN` | Bearer token protecting `/mcp2` and `/api/*` |
| `PORT` | HTTP port (default `8765` locally; `8080` in Docker / Render) |
| `LUNGABRIDGE_AUTO_DISPATCH` | Set `"false"` to keep instructions in queue/channels instead of auto-spawning chats |
| `LOCALBRIDGE_TARGET_URL` | Optional local proxy target for `/mcp` (local use only) |
