/**
 * Automatically dispatches Muse instructions to Antigravity's local ConversationService
 * whenever no manual Antigravity listener is currently waiting on the channel.
 */
export function createAutoDispatcher({
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "",
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "",
  projectId = process.env.ANTIGRAVITY_PROJECT_ID || "",
  localPort = Number(process.env.PORT || process.env.LUNGABRIDGE_PORT || 8765),
  authToken = process.env.LUNGABRIDGE_TOKEN || "",
} = {}) {
  const disabledByFlag =
    String(process.env.LUNGABRIDGE_AUTO_DISPATCH || "").toLowerCase() === "false";
  const canDispatch = Boolean(lsAddress && csrfToken);
  const enabled = !disabledByFlag && canDispatch;

  async function dispatch(item, { title, model = "flash", keepListening = false } = {}) {
    if (!canDispatch) {
      return { dispatched: false, reason: "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN not set" };
    }

    const baseUrl = lsAddress.startsWith("http") ? lsAddress : `http://${lsAddress}`;
    const url = `${baseUrl}/product.v1.ConversationService/CreateConversation`;

    const contextBlock = item.context
      ? `\n\nContext from Muse:\n${JSON.stringify(item.context, null, 2)}`
      : "";

    const continueNote = keepListening
      ? `\nAfter sending your reply, continue listening in this new chat on channel "${item.channel}" by running \`node --env-file-if-exists=.env scripts/wait-once.mjs ${item.channel} 300\` in the background (or calling wait_for_muse_instruction) so Muse can continue the conversation here.`
      : "";

    const promptText = [
      `[LUNGABRIDGE ${keepListening ? "New Chat" : "Auto-Dispatched"} Instruction from Muse]`,
      `Instruction ID: ${item.id}`,
      `Channel: ${item.channel}`,
      `Priority: ${item.priority}`,
      ``,
      `Task:`,
      item.instruction + contextBlock,
      ``,
      `When you finish (or if blocked), send your reply back to Muse by calling reply_to_muse (if available) OR posting to http://127.0.0.1:${localPort}/api/reply with:`,
      `- Header: Content-Type: application/json`,
      authToken ? `- Header: Authorization: Bearer ${authToken}` : null,
      `- JSON body: {"instructionId": "${item.id}", "channel": "${item.channel}", "status": "completed", "message": "<your concise response>"}`,
      continueNote,
    ]
      .filter(Boolean)
      .join("\n");

    const body = {
      title: title || `Muse: ${item.instruction.slice(0, 50)}`,
      model,
      tags: ["lungabridge", "muse"],
      prompt: [{ text: promptText }],
    };
    if (projectId) {
      body.projectId = projectId;
    }

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`ConversationService returned ${res.status}: ${text}`);
    }

    const data = await res.json();
    const conversationId = data?.conversation?.id || null;
    item.status = "dispatched";
    item.read = true;
    item.dispatchedConversationId = conversationId;

    return { dispatched: true, conversationId };
  }

  return { enabled, canDispatch, dispatch };
}
