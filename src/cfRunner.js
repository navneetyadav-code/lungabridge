import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { bin, install, tunnel } from "cloudflared";
import { createBridgeApp } from "./server.js";

const host = process.env.LUNGABRIDGE_HOST || "127.0.0.1";
const port = Number(process.env.PORT || process.env.LUNGABRIDGE_PORT || 8765);

// Always enforce a strong 256-bit Bearer token when exposing publicly
const authToken =
  process.env.LUNGABRIDGE_TOKEN || randomBytes(32).toString("base64url");

if (!fs.existsSync(bin)) {
  console.log("Downloading cloudflared binary...");
  await install(bin);
}

const { app } = createBridgeApp({ authToken });

const server = await new Promise((resolve) => {
  const srv = app.listen(port, host, () => resolve(srv));
});

console.log(`LUNGABRIDGE local server running on http://${host}:${port}`);
console.log("Starting Cloudflare Quick Tunnel...");

const cf = tunnel({ "--url": `http://${host}:${port}` });

cf.on("error", (err) => {
  console.error("Cloudflare tunnel error:", err);
});

const publicUrl = await cf.url;
await Promise.all(cf.connections);

console.log("\n==================================================");
console.log("LUNGABRIDGE + CLOUDFLARE TUNNEL READY");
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

function shutdown() {
  cf.stop();
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
