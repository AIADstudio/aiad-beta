// The one Claude model every AIAD agent runs on. It lives in public.agent_model, and
// agent-model-check moves it to a newer Opus once that model passes the agents' own
// request shapes. The old ANTHROPIC_MODEL secret is no longer read: it would pin the
// agents to one model and stop the automatic move.
const URL_ = Deno.env.get("SUPABASE_URL") ?? "";
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const TTL_MS = 5 * 60_000;
export const DEFAULT_MODEL = "claude-opus-5-6";
let cached: { at: number; model: string } | null = null;

// Never throws. A failed read keeps the last model seen, or the default.
export async function agentModel(): Promise<string> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.model;
  try {
    const r = await fetch(`${URL_}/rest/v1/agent_model?select=model&limit=1`, {
      headers: { apikey: KEY, Authorization: `Bearer ${KEY}` },
      signal: AbortSignal.timeout(3000),
    });
    const rows = r.ok ? await r.json() : null;
    const model = rows?.[0]?.model;
    if (typeof model === "string" && model) {
      cached = { at: Date.now(), model };
      return model;
    }
    console.error("[agent-model] read failed", r.status);
  } catch (e) {
    console.error("[agent-model] read failed", String(e));
  }
  return cached?.model ?? DEFAULT_MODEL;
}
