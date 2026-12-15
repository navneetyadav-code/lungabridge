import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createBridgeApp } from "./server.js";

const host = process.env.LUNGABRIDGE_HOST || "127.0.0.1";
const port = Number(process.env.PORT || process.env.LUNGABRIDGE_PORT || 8765);

// Always enforce a strong 256-bit Bearer token when exposing publicly via ngrok
const authToken =
  process.env.LUNGABRIDGE_TOKEN || randomBytes(32).toString("base64url");

const { app } = createBridgeApp({ authToken });

const server = await new Promise((resolve) => {
  const srv = app.listen(port, host, () => resolve(srv));
});

console.log(`LUNGABRIDGE local server running on http://${host}:${port}`);
console.log("Starting ngrok tunnel...");

const ngrokArgs = ["http", String(port)];
if (process.env.NGROK_DOMAIN) {
  ngrokArgs.push(`--domain=${process.env.NGROK_DOMAIN}`);
}

const ngrokProc = spawn("ngrok", ngrokArgs, {
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let ngrokStderr = "";
ngrokProc.stderr.on("data", (chunk) => {
  ngrokStderr += chunk.toString();
});

ngrokProc.on("error", (err) => {
  console.error("Failed to start ngrok:", err.message);
  server.close(() => process.exit(1));
});

ngrokProc.on("exit", (code) => {
  if (code !== 0 && code !== null) {
    console.error(`ngrok exited with code ${code}`);
    if (ngrokStderr.trim()) {
      console.error(ngrokStderr.trim());
    }
    server.close(() => process.exit(code));
  }
});

async function waitForNgrokUrl(maxAttempts = 30) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch("http://127.0.0.1:4040/api/tunnels");
      if (res.ok) {
        const data = await res.json();
        const httpsTunnel = (data.tunnels || []).find((t) =>
          t.public_url?.startsWith("https://")
        );
        if (httpsTunnel) {
          return httpsTunnel.public_url;
        }
      }
    } catch {
      // ngrok API not ready yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    "Timed out waiting for ngrok tunnel URL. Make sure your ngrok authtoken is configured (ngrok config add-authtoken <TOKEN>)."
  );
}

try {
  const publicUrl = await waitForNgrokUrl();
  console.log("\n==================================================");
  console.log("LUNGABRIDGE + NGROK READY");
  console.log("==================================================");
  console.log(`Public Base URL : ${publicUrl}`);
  console.log(`MCP Endpoint    : ${publicUrl}/mcp2`);
  console.log(`REST Instruct   : ${publicUrl}/api/instruct`);
  console.log(`Web Console     : ${publicUrl}/`);
  console.log(`Bearer Token    : ${authToken}`);
  console.log("--------------------------------------------------");
  console.log("Antigravity / Muse MCP URL (with token):");
  console.log(`${publicUrl}/mcp2?token=${authToken}`);
  console.log("==================================================\n");
} catch (err) {
  console.error(err.message);
  ngrokProc.kill();
  server.close(() => process.exit(1));
}

function shutdown() {
  ngrokProc.kill();
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
