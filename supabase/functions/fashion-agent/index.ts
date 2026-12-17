// Supabase Edge Function: fashion-agent
// The fashion house's eight agents (Scout, Design partner, Sourcing, Costing,
// Sampling, Campaign, Wholesale, Drop). Same pattern as stage-agent: the skill
// body lives in public.stage_skills (service-role only) and never leaves the
// server. What is new here is the handoff: every answer is saved to
// public.fashion_agent_runs under the piece's name, and each agent reads the
// earlier agents' latest answers for that piece, so a sketch walks from Scout
// to Drop without the designer copying anything across.
// Kept separate from stage-agent on purpose so the music agents are untouched.
// Required env: ANTHROPIC_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// Optional: ANTHROPIC_MODEL.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MODEL = Deno.env.get("ANTHROPIC_MODEL") ?? "claude-opus-5-5";
// Test calls (no account, read nothing, save nothing) need a key whose hash is
// below; the key itself is not in the repo.
const TEST_KEY_SHA = "817401bea6155947bd6cd4eed85b2f9c9024f137a3a07ab6cd89d00c2d71ce4a";
async function sha(s: string) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join(""); }
const DAILY_CAP = 40;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-test-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ORDER = [
  "fashion_scout", "fashion_design", "fashion_sourcing", "fashion_costing",
  "fashion_sampling", "fashion_campaign", "fashion_wholesale", "fashion_drop",
] as const;
type Stage = typeof ORDER[number];
const NAMES: Record<Stage, string> = {
  fashion_scout: "Scout", fashion_design: "Design partner", fashion_sourcing: "Sourcing",
  fashion_costing: "Costing", fashion_sampling: "Sampling", fashion_campaign: "Campaign",
  fashion_wholesale: "Wholesale", fashion_drop: "Drop",
};

const svc = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

let _skills: { at: number; rows: Record<string, { name: string; content: string }> } | null = null;
async function skills() {
  if (_skills && Date.now() - _skills.at < 5 * 60_000) return _skills.rows;
  const { data, error } = await svc.from("stage_skills").select("slug,name,content").like("slug", "fashion_%");
  if (error) throw new Error("skills read failed");
  const rows: Record<string, { name: string; content: string }> = {};
  for (const r of data ?? []) if (r.content?.trim()) rows[r.slug] = r;
  const missing = ORDER.filter((s) => !rows[s]);
  if (missing.length) throw new Error("fashion skills missing: " + missing.join(", "));
  _skills = { at: Date.now(), rows };
  return rows;
}

// Same clean-up as stage-agent: no markdown symbols or emoji reach the app.
function clean(s: string) {
  return s
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]{0,3}[-*_][ \t]*[-*_][ \t]*[-*_][-*_ \t]*$/gm, "")
    .replace(/^[ \t]*[*+][ \t]+/gm, "")
    .replace(/\*{1,3}(?=\S)|(?<=\S)\*{1,3}/g, "")
    .replace(/`{1,3}/g, "")
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "")
    .replace(/\p{Extended_Pictographic}(\u200d\p{Extended_Pictographic})*/gu, "")
    .replace(/[\u200d\ufe0f\ufe0e]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const body = await req.json().catch(() => ({}));
    const stage = String(body.stage || "") as Stage;
    const piece = String(body.piece || "").trim().slice(0, 160);
    const message = String(body.message || "").trim().slice(0, 3000);
    const handoffIn = typeof body.handoff === "string" ? body.handoff.slice(0, 12000) : "";
    if (!ORDER.includes(stage)) return json({ error: "Unknown agent" }, 400);
    if (!piece) return json({ error: "Name the piece first" }, 400);

    // Who is asking. A signed-in designer, or (test only) a caller holding the
    // test key, which reads nothing and saves nothing.
    const tk = req.headers.get("x-test-key") || "";
    const test = tk.length > 20 && (await sha(tk)) === TEST_KEY_SHA;
    let uid: string | null = null;
    if (!test) {
      const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: u } = await svc.auth.getUser(token);
      uid = u?.user?.id ?? null;
      if (!uid) return json({ error: "Sign in to use your house team" }, 401);
      const since = new Date(Date.now() - 86_400_000).toISOString();
      const { count } = await svc.from("fashion_agent_runs").select("id", { count: "exact", head: true })
        .eq("owner_id", uid).gte("created_at", since);
      if ((count ?? 0) >= DAILY_CAP) return json({ error: "Your team has done a full day's work. Try again tomorrow." }, 429);
    }

    // The handoff: the latest answer from every agent before this one, for this piece.
    let handoff = handoffIn;
    const ctx: string[] = [];
    if (uid) {
      const before = ORDER.slice(0, ORDER.indexOf(stage));
      if (before.length) {
        const { data: runs } = await svc.from("fashion_agent_runs").select("stage,output,created_at")
          .eq("owner_id", uid).eq("piece", piece).in("stage", before).order("created_at", { ascending: false }).limit(40);
        const latest: Record<string, string> = {};
        for (const r of runs ?? []) if (!latest[r.stage] && r.output) latest[r.stage] = r.output;
        handoff = before.filter((s) => latest[s]).map((s) => `[${NAMES[s]}]\n${latest[s].slice(0, 3500)}`).join("\n\n");
      }
      // A little of the designer's own world, so answers fit their store.
      const [{ data: prods }, { data: sales }, { data: coll }] = await Promise.all([
        svc.from("products").select("name,price,currency,inventory,is_active").eq("artist_id", uid).limit(20),
        svc.from("orders").select("product_name,quantity,amount,status,created_at").eq("artist_id", uid)
          .eq("status", "paid").order("created_at", { ascending: false }).limit(30),
        svc.from("fashion_collections").select("name,season,drop_at,stage,pieces").eq("user_id", uid)
          .order("updated_at", { ascending: false }).limit(3),
      ]);
      if (prods?.length) ctx.push("Their store pieces: " + prods.map((p: any) => `${p.name} ${p.price} ${p.currency || "usd"}${p.is_active ? "" : " (hidden)"}`).join("; "));
      if (sales?.length) {
        const by: Record<string, number> = {};
        for (const s of sales) by[s.product_name || "?"] = (by[s.product_name || "?"] || 0) + (s.quantity || 1);
        ctx.push("Recent sales (units): " + Object.entries(by).map(([k, v]) => `${k} ${v}`).join("; "));
      }
      if (coll?.length) ctx.push("Their collections: " + coll.map((c: any) => `${c.name}${c.season ? " (" + c.season + ")" : ""}${c.drop_at ? ", drops " + c.drop_at : ""}`).join("; "));
    }

    const sk = (await skills())[stage];
    const user = [
      `[Piece]\n${piece}`,
      ctx.length ? `[Designer data]\n${ctx.join("\n")}` : "",
      handoff ? `[Handoff so far]\n${handoff}` : "[Handoff so far]\nNothing yet. You are first on this piece or the earlier agents have not run.",
      `[Designer's note]\n${message || "Do your part for this piece."}`,
    ].filter(Boolean).join("\n\n");

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 8000, system: sk.content, messages: [{ role: "user", content: user }] }),
    });
    const data = await res.json();
    if (!res.ok) { console.error("[fashion-agent]", res.status, data?.error?.type); return json({ error: "The agent could not answer just now. Try again." }, 502); }
    const text = clean((data.content ?? []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join(""));
    if (!text) return json({ error: "The agent returned nothing. Try again." }, 502);

    let id: string | null = null;
    if (uid) {
      const { data: row } = await svc.from("fashion_agent_runs")
        .insert({ owner_id: uid, piece, stage, prompt: message || null, output: text.slice(0, 40000) }).select("id").single();
      id = row?.id ?? null;
    }
    const i = ORDER.indexOf(stage);
    return json({ id, stage, agent: NAMES[stage], next: i < ORDER.length - 1 ? ORDER[i + 1] : null, response: text });
  } catch (e) {
    console.error("[fashion-agent]", String((e as Error)?.message ?? e));
    return json({ error: "Something went wrong. Try again." }, 500);
  }
});
