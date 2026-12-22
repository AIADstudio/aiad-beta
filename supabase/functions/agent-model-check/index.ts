// Moves AIAD's agents to a newer Claude Opus by themselves (H, Dec 22 2026).
// pg_cron calls this through public.run_agent_model_check(). It lists the models the
// Anthropic key can reach, and when a newer Opus than the one in public.agent_model is
// there, it runs the requests the agents really make against it. Only a model that
// passes every one becomes the agents' model. Otherwise nothing changes, the reason
// goes to public.agent_model_log, and the same model is tried again a day later.
// verify_jwt is off; the caller must hold the secret kept in the database vault.
// Body, for tests only: { "pretend": ["claude-opus-9-9"] } adds ids to the list. They
// still have to pass every test, so this cannot switch the agents to a broken model.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const API = "https://api.anthropic.com/v1";
const HEADERS = { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" };
const RETRY_FAILED_MS = 24 * 3600_000 - 10 * 60_000;
const svc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

// "claude-opus-5-6" and dated ids like "claude-opus-5-6-20270101". Variants (-fast, -preview) don't match.
export function opusVersion(id: string): number | null {
  const m = /^claude-opus-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  return m ? Number(m[1]) * 100 + Number(m[2] ?? 0) : null;
}
export function newerOpus(ids: string[], current: string): string[] {
  const now = opusVersion(current) ?? 0;
  const best = new Map<number, string>();
  for (const id of ids) {
    const v = opusVersion(id);
    if (v === null || v <= now) continue;
    const had = best.get(v);
    if (!had || id.length < had.length) best.set(v, id); // the undated name wins
  }
  return [...best.entries()].sort((a, b) => b[0] - a[0]).map(([, id]) => id);
}

// A problem with the account or the service, not with the model being tried.
class Unavailable extends Error {}

async function call(body: Record<string, unknown>): Promise<Response> {
  const r = await fetch(`${API}/messages`, { method: "POST", headers: HEADERS, body: JSON.stringify(body), signal: AbortSignal.timeout(110_000) });
  if (r.ok) return r;
  const msg = (await r.json().catch(() => null))?.error?.message ?? "";
  const text = `${r.status} ${String(msg).slice(0, 200)}`;
  if (r.status === 401 || r.status === 403 || r.status === 429 || r.status >= 500) throw new Unavailable(text);
  throw new Error(text);
}
async function ask(body: Record<string, unknown>) {
  const d = await (await call(body)).json();
  const blocks = Array.isArray(d.content) ? d.content : [];
  return { d, blocks, text: blocks.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("").trim() };
}
function finished(stop: unknown, text: string) {
  if (stop !== "end_turn") throw new Error(`stopped with ${stop}`);
  if (!text) throw new Error("empty answer");
}

const ADVISOR = "You are AIAD's career advisor for independent artists. Answer directly in plain prose, under 120 words. No markdown, no emoji.";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAAAkklEQVR42u3QQQkAAAgEMKNcFPu/jGQD/8JgCVaTcCgFggQJEiRIkCBBCBIkSJAgQYIEIUiQIEGCBAkShCBBggQJEiRIkCAECRIkSJAgQYIQJEiQIEFPgtLDQZAgQYIECRIkSBCCBAkSJEiQIEEIEiRIkCBBggQhSJAgQYIECRIkCEGCBAkSJEiQIAQJEiRI0BMLeDGCWU6k4KAAAAAASUVORK5CYII=";
const TOOLS = [
  { name: "query_database", description: "Run a READ-ONLY SQL SELECT against the AIAD Postgres DB and get rows back as JSON.", input_schema: { type: "object", properties: { sql: { type: "string", description: "A single read-only SELECT statement." } }, required: ["sql"] } },
  { name: "grant_credits", description: "Add AI credits to a user's balance.", input_schema: { type: "object", properties: { user_id: { type: "string" }, amount: { type: "integer" } }, required: ["user_id", "amount"] } },
];

// One test per request shape in use. Each throws when the agents would have broken.
export const SHAPES: Record<string, (model: string) => Promise<void>> = {
  // specialized-agent, admin-agent, creative-studio
  async plain(model) {
    const { d, text } = await ask({ model, max_tokens: 4000, system: ADVISOR, messages: [{ role: "user", content: "I have 137 YouTube subscribers. Should I drop a single or an EP first?" }] });
    finished(d.stop_reason, text);
  },
  // ai-agent: streamed, with earlier turns
  async stream(model) {
    const r = await call({ model, max_tokens: 8000, stream: true, system: ADVISOR, messages: [
      { role: "user", content: "My genre is R&B and I'm in New York." },
      { role: "assistant", content: "Good, that gives us a scene to work with. What are you releasing next?" },
      { role: "user", content: "A single in March. What do I do first?" }] });
    let text = "", stop: unknown = null, buf = "";
    const dec = new TextDecoder();
    for await (const chunk of r.body!) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const ev = JSON.parse(line.slice(5));
        if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") text += ev.delta.text;
        else if (ev.type === "message_delta") stop = ev.delta?.stop_reason ?? stop;
        else if (ev.type === "error") throw new Unavailable(ev.error?.message ?? "stream error");
      }
    }
    finished(stop, text.trim());
  },
  // admin-assistant: calls tools until it can answer, in the same loop of up to 8 steps
  async tools(model) {
    const system = "You are the AIAD Admin Agent. To answer anything about the business, call query_database with a read-only SELECT on profiles(id, role, verified), then answer briefly with the real number.";
    const messages: any[] = [{ role: "user", content: "How many profiles have verified = true? One count is all I need." }];
    let queries = 0;
    for (let step = 0; step < 8; step++) {
      const { d, blocks, text } = await ask({ model, max_tokens: 4000, tools: TOOLS, system, messages });
      if (d.stop_reason !== "tool_use") {
        finished(d.stop_reason, text);
        if (!queries) throw new Error("answered without the tool");
        if (!/47|forty-seven/i.test(text)) throw new Error("did not use the tool result");
        return;
      }
      const use = blocks.filter((b: any) => b.type === "tool_use");
      queries += use.filter((b: any) => b.name === "query_database" && typeof b.input?.sql === "string").length;
      messages.push({ role: "assistant", content: blocks });
      messages.push({ role: "user", content: use.map((b: any) => ({ type: "tool_result", tool_use_id: b.id, content: '{"rows":[{"count":47}]}' })) });
    }
    throw new Error("still calling tools after 8 steps");
  },
  // decision_capture, milestone_suggest and support drafts: a reply the app parses
  async json(model) {
    const { d, text } = await ask({ model, max_tokens: 4000, system: 'You analyze artist-AI conversations and extract key career decisions. If there is a clear decision, respond with JSON: {"decision": true, "category": "strategy|monetization|creative|release|branding", "reasoning": "one sentence", "tradeoff": "one sentence"}. If not, respond with: {"decision": false}', messages: [{ role: "user", content: "Artist: I've decided. I'm holding the album until fall and putting out two singles first." }] });
    finished(d.stop_reason, text);
    const out = JSON.parse(text.replace(/```json|```/g, "").trim());
    if (out.decision !== true || typeof out.reasoning !== "string") throw new Error("wrong JSON");
  },
  // style_reference: reads a picture
  async image(model) {
    const { d, text } = await ask({ model, max_tokens: 4000, system: "You are a visual art director. Describe the image's colors in under 40 words.", messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }, { type: "text", text: "Describe this reference." }] }] });
    finished(d.stop_reason, text);
    if (!/red|crimson|scarlet/i.test(text) || !/blue|cobalt|indigo/i.test(text)) throw new Error("did not read the picture");
  },
  // stage-agent (and fashion-agent): a full stage skill, and an answer that isn't cut off
  async skill(model) {
    const { data, error } = await svc.from("stage_skills").select("content").eq("slug", "discover").single();
    if (error || !data?.content) throw new Unavailable("stage skill not readable");
    const { d, text } = await ask({ model, max_tokens: 8000, system: data.content, messages: [{ role: "user", content: "[Context]\n137 YouTube subscribers, R&B, New York.\n\n[Question]\nWhere should I start?" }] });
    finished(d.stop_reason, text);
  },
};

export async function tryModel(model: string) {
  const checks: Record<string, string> = {};
  let failed = false, unavailable = false;
  await Promise.all(Object.entries(SHAPES).map(async ([name, run]) => {
    for (let n = 1; n <= 2; n++) { // one retry: a single odd answer shouldn't hold back a good model
      try { await run(model); checks[name] = n === 1 ? "ok" : "ok on retry"; return; }
      catch (e) {
        checks[name] = String((e as Error)?.message ?? e).slice(0, 220);
        if (n === 2) (e instanceof Unavailable || (e as Error)?.name === "TimeoutError") ? unavailable = true : failed = true;
      }
    }
  }));
  return { ok: !failed && !unavailable, failed, checks };
}

async function log(result: string, from: string, candidate: string | null, self_test: boolean, detail: unknown) {
  const { error } = await svc.from("agent_model_log").insert({ result, from_model: from, candidate, self_test, detail });
  if (error) console.error("[agent-model-check] log write failed", error.message);
}
async function seen(last_result: string) {
  await svc.from("agent_model").update({ last_checked_at: new Date().toISOString(), last_result }).eq("id", true);
}

async function check(pretend: string[]) {
  const { data: row, error } = await svc.from("agent_model").select("model,auto_update").single();
  if (error || !row) throw new Error("agent_model not readable: " + error?.message);
  if (!row.auto_update) return await seen("held: automatic updates are off");

  const r = await fetch(`${API}/models?limit=1000`, { headers: HEADERS, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`model list ${r.status}`);
  const ids = ((await r.json()).data ?? []).map((m: any) => String(m.id));

  let result = `up to date on ${row.model}`;
  for (const candidate of newerOpus([...ids, ...pretend], row.model)) {
    const selfTest = pretend.includes(candidate) && !ids.includes(candidate);
    if (!selfTest) {
      const since = new Date(Date.now() - RETRY_FAILED_MS).toISOString();
      const { data: recent } = await svc.from("agent_model_log").select("id").eq("candidate", candidate).eq("result", "failed").eq("self_test", false).gte("created_at", since).limit(1);
      if (recent?.length) { result = `kept ${row.model}: ${candidate} failed its tests in the last day`; continue; }
    }
    const t = await tryModel(candidate);
    if (!t.ok) {
      await log(t.failed ? "failed" : "error", row.model, candidate, selfTest, { checks: t.checks });
      result = `kept ${row.model}: ${candidate} ${t.failed ? "failed its tests" : "could not be tested"}`;
      continue;
    }
    const { data: moved, error: e2 } = await svc.from("agent_model")
      .update({ model: candidate, previous_model: row.model, changed_at: new Date().toISOString() })
      .eq("id", true).eq("model", row.model).eq("auto_update", true).select("model");
    if (e2) throw new Error("switch not saved: " + e2.message);
    if (moved?.length) {
      await log("switched", row.model, candidate, selfTest, { checks: t.checks });
      result = `switched from ${row.model} to ${candidate}`;
    }
    break;
  }
  await seen(result);
}

Deno.serve(async (req) => {
  const reply = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const secret = req.headers.get("x-check-secret") ?? "";
  if (req.method !== "POST" || !secret) return reply({ error: "unauthorized" }, 401);
  const { data: allowed, error } = await svc.rpc("agent_model_check_authorized", { p_secret: secret });
  if (error || allowed !== true) return reply({ error: "unauthorized" }, 401);

  const body = await req.json().catch(() => ({}));
  const pretend = Array.isArray(body?.pretend) ? body.pretend.map(String).filter((s: string) => opusVersion(s) !== null).slice(0, 3) : [];
  // The tests outlast the scheduler's patience, so the work goes on after the reply.
  (globalThis as any).EdgeRuntime.waitUntil(check(pretend).catch(async (e) => {
    const msg = String(e?.message ?? e).slice(0, 300);
    console.error("[agent-model-check]", msg);
    await log("error", "", null, false, { error: msg });
    await seen("check did not finish: " + msg);
  }));
  return reply({ started: true }, 202);
});
