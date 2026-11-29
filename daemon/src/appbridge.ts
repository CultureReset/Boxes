import type http from "node:http";
import { randomBytes, timingSafeEqual, createHmac } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { askPaperclipWait } from "./modules/paperclip.js";

/**
 * App bridge: one door for any app (Twenty, downloaded apps, agents) to reach
 * Paperclip's Lead the same way Jarvis does (paperclipAsk).
 *   POST /api/bridge/ask   {"request": "...", "title"?: "...", "source"?: "Twenty"}
 *   POST /api/bridge/mcp   MCP (JSON-RPC over HTTP), one tool: paperclipAsk
 * Auth: "Authorization: Bearer <token>" (or "x-node-token"). The token is
 * generated on first start into ~/.config/nodeos/app-token (mode 600).
 */
const TOKEN_FILE = process.env.NODEOS_APP_TOKEN_FILE ?? path.join(os.homedir(), ".config/nodeos/app-token");

function token(): string {
  if (!existsSync(TOKEN_FILE)) {
    mkdirSync(path.dirname(TOKEN_FILE), { recursive: true, mode: 0o700 });
    writeFileSync(TOKEN_FILE, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  }
  chmodSync(TOKEN_FILE, 0o600);
  return readFileSync(TOKEN_FILE, "utf8").trim();
}
token();

function authed(req: http.IncomingMessage): boolean {
  const h = req.headers.authorization ?? "";
  const got = (h.startsWith("Bearer ") ? h.slice(7) : String(req.headers["x-node-token"] ?? "")).trim();
  const want = token();
  return got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

async function body(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const t = Buffer.concat(chunks).toString("utf8");
  return t ? JSON.parse(t) : {};
}

function bridgeMeta(value: Record<string, unknown>): import("./modules/paperclip.js").PaperclipRequestMeta {
  const requestId = String(value.request_id ?? "").trim();
  const conversationId = String(value.conversation_id ?? "").trim();
  if (!requestId && !conversationId) return {};
  if (!requestId || requestId.length > 200) throw new Error("request_id is required with conversation_id (1-200 characters)");
  if (!conversationId || conversationId.length > 200) throw new Error("conversation_id is required with request_id (1-200 characters)");
  if (requestId === conversationId) throw new Error("request_id and conversation_id must be distinct");
  return { request_id: requestId, conversation_id: conversationId };
}

function send(res: http.ServerResponse, code: number, v: unknown): void {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(v));
}

const TOOL = {
  name: "paperclipAsk",
  description: "Send a request (question OR job) to Paperclip's Lead agent and wait for the answer. Returns Lead's answer text and the issue id.",
  inputSchema: { type: "object", properties: { request: { type: "string", description: "The full request in plain words" }, title: { type: "string", description: "Short title (optional)" }, request_id: { type: "string", description: "Stable request ID; retries reuse this exact value" }, conversation_id: { type: "string", description: "Immutable originating conversation ID" } }, required: ["request"] },
};

/* ---------- Twenty CRM -> Paperclip ----------
 * Twenty's webhook (signed with the NODE app token as its secret) posts here on
 * task.created. A task whose title starts with "Ask Paperclip" is sent to Lead;
 * Lead's answer is written back into the task and the task is marked done.
 */
function twentyBase(): string {
  return (process.env.NODEOS_TWENTY_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
}
function twentyKeyFile(): string {
  return process.env.NODEOS_TWENTY_KEY_FILE ?? path.join(os.homedir(), ".config/nodeos/twenty-api-key");
}
const seenNonces = new Set<string>();

/** Write a task back to Twenty. A non-2xx response is a failure, not a success we swallow. */
export async function twentyPatchTask(id: string, data: Record<string, unknown>): Promise<void> {
  let key: string;
  try {
    key = readFileSync(twentyKeyFile(), "utf8").trim();
  } catch (e) {
    const message = `Twenty writeback failed for task ${id}: API key unreadable (${(e as Error).message})`;
    console.error(message);
    throw new Error(message);
  }
  const res = await fetch(`${twentyBase()}/rest/tasks/${id}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(15_000),
  });
  const detail = await res.text().catch(() => "");
  if (!res.ok) {
    const message = `Twenty writeback failed for task ${id}: HTTP ${res.status}${detail ? ` ${detail.slice(0, 300)}` : ""}`;
    console.error(message);
    throw new Error(message);
  }
}

async function twentyWebhook(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  // Sign the raw body. JSON.stringify(parsed) reorders keys and drops whitespace, so a
  // valid Twenty signature fails whenever the payload is not already in that exact form.
  const rawBody = Buffer.concat(chunks).toString("utf8");
  let payload: any;
  try { payload = JSON.parse(rawBody); } catch { return send(res, 400, { error: "bad JSON" }); }
  const ts = String(req.headers["x-twenty-webhook-timestamp"] ?? "");
  const sig = String(req.headers["x-twenty-webhook-signature"] ?? "");
  const nonce = String(req.headers["x-twenty-webhook-nonce"] ?? "");
  const want = createHmac("sha256", token()).update(`${ts}:${rawBody}`).digest("hex");
  const sigBuf = Buffer.from(sig);
  const wantBuf = Buffer.from(want);
  const fresh = Math.abs(Date.now() - Number(ts)) < 5 * 60_000;
  // Compare buffers, not string lengths: a non-ASCII signature must 401, not throw.
  if (!ts || sigBuf.length !== wantBuf.length || !timingSafeEqual(sigBuf, wantBuf) || !fresh || seenNonces.has(nonce)) return send(res, 401, { error: "bad signature" });
  seenNonces.add(nonce); if (seenNonces.size > 500) seenNonces.clear();
  send(res, 200, { ok: true }); // Twenty waits only 5 s; the work continues below.
  const rec = payload?.record ?? {};
  const title = String(rec.title ?? "");
  if (payload?.eventName !== "task.created" || !/^ask paperclip\b/i.test(title) || !rec.id) return;
  const question = [title.replace(/^ask paperclip\s*[:\-–]?\s*/i, ""), rec.bodyV2?.markdown ?? ""].filter((x) => String(x).trim()).join("\n\n");
  try {
    await twentyPatchTask(rec.id, { status: "IN_PROGRESS" });
    const r = await askPaperclipWait(question || title, "Twenty CRM", title.slice(0, 90));
    await twentyPatchTask(rec.id, { status: r.ok ? "DONE" : "TODO", bodyV2: { markdown: `${rec.bodyV2?.markdown ? rec.bodyV2.markdown + "\n\n" : ""}**Paperclip ${r.issue} (${r.status}):** ${r.answer}` } });
  } catch (e) {
    console.error("twenty -> paperclip failed:", (e as Error).message);
  }
}

export async function handleBridge(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if ((req.url ?? "").split("?")[0] === "/api/bridge/twenty-webhook" && req.method === "POST") return twentyWebhook(req, res);
  if (!authed(req)) return send(res, 401, { error: "NODE app token required (Authorization: Bearer <token>)" });
  const url = (req.url ?? "").split("?")[0];
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });
  let b: any;
  try { b = await body(req); } catch { return send(res, 400, { error: "bad JSON" }); }

  if (url === "/api/bridge/ask") {
    const request = String(b.request ?? b.prompt ?? "").trim();
    if (!request) return send(res, 400, { error: "request is required" });
    try {
      const r = await askPaperclipWait(request.slice(0, 20_000), String(b.source ?? "an app via NODE").slice(0, 60), b.title ? String(b.title) : undefined, bridgeMeta(b));
      return send(res, 200, r);
    } catch (e) { return send(res, 502, { error: (e as Error).message }); }
  }

  if (url === "/api/bridge/mcp") {
    const one = async (m: any): Promise<any> => {
      const id = m?.id;
      const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
      switch (m?.method) {
        case "initialize": return reply({ protocolVersion: m.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "node-paperclip", version: "1.0.0" } });
        case "notifications/initialized": return null;
        case "ping": return reply({});
        case "tools/list": return reply({ tools: [TOOL] });
        case "tools/call": {
          if (m.params?.name !== "paperclipAsk") return { jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool" } };
          const a = m.params?.arguments ?? {};
          try {
            const r = await askPaperclipWait(String(a.request ?? "").slice(0, 20_000), "an MCP client via NODE", a.title, bridgeMeta(a));
            return reply({ content: [{ type: "text", text: `${r.issue} (${r.status}, ${r.seconds}s): ${r.answer}` }], isError: !r.ok && r.status !== "still_working" });
          } catch (e) { return reply({ content: [{ type: "text", text: `paperclipAsk failed: ${(e as Error).message}` }], isError: true }); }
        }
        default: return id === undefined ? null : { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } };
      }
    };
    const out = Array.isArray(b) ? (await Promise.all(b.map(one))).filter(Boolean) : await one(b);
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); res.end(); return; }
    return send(res, 200, out);
  }
  return send(res, 404, { error: "Not found" });
}
