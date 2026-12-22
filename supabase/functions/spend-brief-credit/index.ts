// Spends one brief credit belonging to the signed-in user.
// The user comes from the verified sign-in token, never from the body. This used to
// trust body.user_id, so anyone with another user's id could spend their credits.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const CORS = {
    "Access-Control-Allow-Origin":  "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

serve(async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

    try {
        const supa = createClient(SUPABASE_URL, SERVICE_KEY);

        // verify_jwt alone is not enough: the public anon key is a valid JWT too.
        const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
        const { data: auth, error: authErr } = token ? await supa.auth.getUser(token) : { data: null, error: null };
        const userId = authErr ? null : auth?.user?.id;
        if (!userId) return json({ error: "Sign in to use brief credits." }, 401);

        // Callers may still send user_id. It may only name themselves.
        const { user_id, brief_id } = await req.json().catch(() => ({}));
        if (user_id && user_id !== userId) return json({ error: "forbidden" }, 403);

        const { data, error } = await supa.rpc("spend_brief_credit", {
            p_user_id:  userId,
            p_brief_id: brief_id ?? null,
        });
        if (error) throw error;

        const row = Array.isArray(data) ? data[0] : data;
        if (!row?.ok) {
            return json({ ok: false, remaining: row?.remaining ?? 0, reason: "insufficient_credits" }, 402);
        }

        return json({ ok: true, remaining: row.remaining });
    } catch (err) {
        return json({ error: String((err as Error).message ?? err) }, 400);
    }
});
