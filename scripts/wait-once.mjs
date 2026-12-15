const baseUrl = process.env.LUNGABRIDGE_URL || "http://127.0.0.1:8765";
const token = process.env.LUNGABRIDGE_TOKEN || "";
const channel = process.argv[2] || "default";
// 0 (default) = endless wait until an instruction arrives
const totalTimeoutSeconds = Number(process.argv[3] ?? 0);

const headers = {};
if (token) {
  headers.Authorization = `Bearer ${token}`;
}

const hasDeadline = totalTimeoutSeconds > 0;
const deadline = hasDeadline ? Date.now() + totalTimeoutSeconds * 1000 : Infinity;

while (Date.now() < deadline) {
  const remainingSec = hasDeadline
    ? Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
    : 240;
  // Keep each HTTP request <= 240s so Node undici's 300s headersTimeout never fires
  const chunkSec = Math.min(240, remainingSec);
  const url = `${baseUrl}/api/wait?channel=${encodeURIComponent(channel)}&timeoutSeconds=${chunkSec}`;

  try {
    const res = await fetch(url, { headers });
    if (res.status >= 500) {
      // Transient 502/503 during Render redeploy — wait 3s and retry
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (!res.ok) {
      console.error(`HTTP ${res.status}: ${await res.text()}`);
      process.exit(1);
    }

    const data = await res.json();
    if (!data.timedOut && Array.isArray(data.instructions) && data.instructions.length > 0) {
      console.log(JSON.stringify(data, null, 2));
      process.exit(0);
    }
  } catch {
    // Transient network error — wait 3s and retry
    await new Promise((r) => setTimeout(r, 3000));
  }
}

console.log(JSON.stringify({ timedOut: true, instructions: [] }, null, 2));
