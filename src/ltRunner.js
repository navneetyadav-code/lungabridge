import { randomBytes } from "node:crypto";
import localtunnel from "localtunnel";
import { createBridgeApp } from "./server.js";

const host = process.env.LUNGABRIDGE_HOST || "127.0.0.1";
const port = Number(process.env.PORT || process.env.LUNGABRIDGE_PORT || 8765);

// Always enforce a strong 256-bit Bearer token when exposing publicly
const authToken =
  process.env.LUNGABRIDGE_TOKEN || randomBytes(32).toString("base64url");

const { app } = createBridgeApp({ authToken });

const server = await new Promise((resolve) => {
  const srv = app.listen(port, host, () => resolve(srv));
});

console.log(`LUNGABRIDGE local server running on http://${host}:${port}`);
console.log("Starting localtunnel...");

const lt = await localtunnel({
  port,
  local_host: host,
  subdomain: process.env.LT_SUBDOMAIN || undefined,
});

lt.on("error", (err) => {
  console.error("Localtunnel error:", err);
});

lt.on("close", () => {
  console.log("Localtunnel closed.");
});

console.log("\n==================================================");
console.log("LUNGABRIDGE + LOCALTUNNEL READY");
console.log("==================================================");
console.log(`Public Base URL : ${lt.url}`);
console.log(`MCP Endpoint    : ${lt.url}/mcp2`);
console.log(`REST Instruct   : ${lt.url}/api/instruct`);
console.log(`Web Console     : ${lt.url}/`);
console.log(`Bearer Token    : ${authToken}`);
console.log("--------------------------------------------------");
console.log("Antigravity / Muse MCP URL (with token):");
console.log(`${lt.url}/mcp2?token=${authToken}`);
console.log("==================================================\n");

function shutdown() {
  lt.close();
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
