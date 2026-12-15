// Only this fixed adapter is evaluated. Never return SDK objects or exception data.
async function missionWorkBuddy(input) {
  const wb = globalThis.wb;
  const fail = (Failure) => ({ Failure });
  if (!wb?.account || !wb.conversations?.get) return fail("loading");
  const identity = async () => {
    if ((await wb.account.status()) !== "authenticated") return "";
    const p = await wb.account.profile();
    if (!p?.uid) return "";
    const bytes = new TextEncoder().encode(JSON.stringify([
      "workbuddy.account.v1", String(p.uid), p.enterpriseId ?? "", p.type ?? "personal", p.idp ?? "",
    ]));
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
  };
  const Owner = await identity();
  if (!Owner) return fail("login");
  if (input.Owner && input.Owner !== Owner) return fail("owner");
  const models = async () => {
    const raw = await wb.models.list({ scope: "conversation" });
    const items = Array.isArray(raw) ? raw : raw?.items;
    if (!Array.isArray(items)) throw Error();
    return items.filter((m) => !m.disabled && (!m.configurable || m.configured) &&
      typeof m.id === "string" && m.id.length > 0 && m.id.length <= 191)
      .map((m) => ({ ID: m.id, Name: typeof m.name === "string" && m.name ? m.name.slice(0, 191) : m.id,
        IsDefault: m.isDefault === true }));
  };
  const run = async () => {
    const { Op, Session, Request, Cwd, Model, Prompt } = input;
    if (Op === "status") return {};
    if (Op === "models") return { Models: await models() };
    if (!/^[a-f0-9]{32}$/.test(Session) || !/^[a-f0-9]{32}$/.test(Request)) return fail("session");
    const c = Op === "create" ? await wb.conversations.create({
      conversationId: Session, title: "Mission", transport: "local", conversationOrigin: "local",
      cwd: Cwd, isPlayground: false, mode: "ask", permissionMode: "default",
      addonSelection: { version: 1, interactionMode: "ask", permissionMode: "default" },
    }) : await wb.conversations.get(Session);
    if (!c || c.errorCode || c.info?.id !== Session || c.info.transport !== "local") return fail("session");
    const check = () => {
      if (!Cwd || c.info.space?.cwd !== Cwd) return fail("directory");
      if (c.configManager?.mode !== "ask" || c.configManager.permissionMode !== "default") return fail("permission");
      if (c.info.state !== "idle") return fail("busy");
    };
    if (Op === "create" || Op === "submit") {
      const issue = check();
      if (issue) return issue;
      if (Op === "create") return {};
      if (Model) {
        if (!(await models()).some((m) => m.ID === Model)) return fail("model");
        if ((await identity()) !== Owner) return fail("owner");
        const result = await c.configManager.setModel(Model);
        if (result?.errorCode || c.configManager.model !== Model) return fail("model");
      }
      if ((await identity()) !== Owner) return fail("owner");
      const changed = check();
      if (changed) return changed;
      void c.runPrompt([{ type: "text", text: Prompt }], {
        clientRequestId: Request, _meta: { "codebuddy.ai/conversationRequestId": Request },
        clientTimestamp: Date.now(),
      }).catch(() => {});
      return { State: "submitted" };
    }
    if (Op !== "observe" && Op !== "cancel") return fail("session");
    if (c.info.space?.cwd !== Cwd) return fail("directory");
    // The SDK caches the default 5 MiB page. A non-default size gets fresh history.
    let cursor;
    for (let i = 0; i < 32; i++) {
      const page = await c.requestEntries({ byteLength: 5242879, resultScope: "page",
        ...(cursor ? { beforeRequestId: cursor } : {}) });
      if (!page.historyReady || !Array.isArray(page.requests)) break;
      const r = page.requests.find((item) => item.id === Request);
      if (r) {
        if (Op === "cancel") {
          if (["completed", "error", "cancelled", "canceled"].includes(r.state)) return { State: r.state };
          if (i || page.requests.at(-1)?.id !== Request || c.info.state === "idle") return fail("cancel");
          if ((await identity()) !== Owner) return fail("owner");
          await c.cancel();
          return { State: "stopping" };
        }
        const blocks = r.assistantMessage?.content;
        const Text = Array.isArray(blocks) ? blocks.filter((b) => b.type === "text" &&
          typeof b.text === "string").map((b) => b.text).join("\n") : "";
        return { State: r.state, Text };
      }
      if (!page.hasOlder || Op === "cancel") break;
      const first = page.requests[0];
      const next = first?.conversationRequestId || first?.id;
      if (!next || cursor === next) break;
      cursor = next;
    }
    return Op === "cancel" ? fail("cancel") : { State: "pending" };
  };
  const result = await run();
  return (await identity()) === Owner ? { Owner, ...result } : fail("owner");
}
