// Opens the signed-in user's own Stripe billing portal.
// The user comes from the verified sign-in token, never from the body. This used to
// trust body.user_id, so anyone with another user's id could open their billing.
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const STRIPE_SECRET = Deno.env.get("STRIPE_SECRET_KEY")!;
const SUPABASE_URL  = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY   = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP_URL       = Deno.env.get("APP_URL") ?? "https://aiad-beta.vercel.app";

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
        if (!userId) return json({ error: "Sign in to manage billing." }, 401);

        // The app still sends user_id. It may only name the caller.
        const { user_id } = await req.json().catch(() => ({}));
        if (user_id && user_id !== userId) return json({ error: "forbidden" }, 403);

        const { data } = await supa
            .from("subscriptions")
            .select("stripe_customer_id")
            .eq("user_id", userId)
            .not("stripe_customer_id", "is", null)
            .limit(1)
            .maybeSingle();

        if (!data?.stripe_customer_id) throw new Error("No Stripe customer for user");

        const params = new URLSearchParams({
            customer:    data.stripe_customer_id,
            return_url:  `${APP_URL}/?from=billing`,
        });
        const res = await fetch("https://api.stripe.com/v1/billing_portal/sessions", {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${STRIPE_SECRET}`,
                "Content-Type":  "application/x-www-form-urlencoded",
            },
            body: params,
        });
        const session = await res.json();
        if (!res.ok) throw new Error(session?.error?.message ?? "Portal session failed");

        return json({ url: session.url });
    } catch (err) {
        return json({ error: String((err as Error).message ?? err) }, 400);
    }
});
