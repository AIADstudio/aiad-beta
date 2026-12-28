// Video maker for Creative Studio. NOT deployed until the founder says yes.
//
// start: checks who is asking (from the sign-in token, never the body), checks every limit
//        and takes the credits in one database call, then sends the job to fal.
// check: asks fal how it's going, saves the finished clip in AIAD's own storage, and only
//        then keeps the charge. Any failure gives every credit back.
//
// The browser sends its idea and choices. It never picks a provider address, a price or
// another person's job, and the fal key only ever goes to queue.fal.run.
const FAL_KEY = Deno.env.get("FAL_KEY") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const BUCKET = "artist-media";
const MAX_CLIP_BYTES = 120 * 1024 * 1024;
const MINUTE = 60_000;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

type Ask = { prompt: string; seconds: number; shape: string; imageUrl: string | null };
const MODELS: Record<string, { text: string; image: string; input: (a: Ask) => Record<string, unknown> }> = {
  standard: {
    text: "meta/muse-video-2/text-to-video",
    image: "meta/muse-video-2/image-to-video",
    input: (a) => ({
      prompt: a.prompt, duration: a.seconds, resolution: "720p", aspect_ratio: a.shape,
      ...(a.imageUrl ? { image_url: a.imageUrl } : {}),
    }),
  },
  premium: {
    text: "kling/v4.5-preview/text-to-video",
    image: "kling/v4.5-preview/image-to-video",
    // With a picture, Kling takes the clip's shape from the picture. The page crops it first.
    input: (a) => ({
      prompt: a.prompt, duration: a.seconds, resolution: "1080p", enable_safety_checker: true,
      ...(a.imageUrl ? { start_image_url: a.imageUrl } : { aspect_ratio: a.shape }),
    }),
  },
};

const SAY: Record<string, [number, string]> = {
  off: [503, "The video maker is taking a break. Try again later."],
  card_required: [402, "AIAD needs a card on file before this will run."],
  bad_option: [400, "That length or shape isn't available."],
  price_changed: [409, "The price just changed. Check it and press again."],
  busy: [429, "You already have clips being made. Start another when one finishes."],
  user_day_limit: [429, "You've made a lot of clips today. More tomorrow."],
  day_limit: [503, "The video maker is full for today. Try again tomorrow."],
  insufficient_credits: [402, "You don't have enough credits for this clip."],
};
const FAILED = "That clip didn't come out. Your credits are back.";
const REFUSED = "The AI turned this one down. Try different words or another picture. Your credits are back.";

const svc = { "Authorization": `Bearer ${SERVICE_KEY}`, "apikey": SERVICE_KEY };

async function rpc(name: string, args: Record<string, unknown>) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST", headers: { ...svc, "Content-Type": "application/json" }, body: JSON.stringify(args),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${name}: ${(d && d.message) || r.status}`);
  return d;
}

async function callerId(req: Request): Promise<string | null> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { "Authorization": `Bearer ${token}`, "apikey": SERVICE_KEY } });
  if (r.status >= 500) throw new Error("auth " + r.status);
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  return (u && typeof u.id === "string" && u.id) || null;
}

// Addresses fal returns are kept only when they are fal's own queue and this same job.
function falUrl(raw: unknown, requestId: string): string | null {
  if (typeof raw !== "string") return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.host !== "queue.fal.run" || u.username || u.password) return null;
  return u.pathname.includes(`/requests/${requestId}`) ? `https://queue.fal.run${u.pathname}` : null;
}
const fal = (url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, headers: { "Authorization": `Key ${FAL_KEY}`, "Content-Type": "application/json" }, signal: AbortSignal.timeout(30_000) });
const cancel = (statusUrl: string) =>
  fal(statusUrl.replace(/\/status$/, "/cancel"), { method: "PUT" }).then((r) => r.body?.cancel(), () => {});

async function giveBack(jobId: string, reason: string): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    try { await rpc("refund_video_credits", { p_job_id: jobId, p_reason: reason }); return true; }
    catch (e) { console.error("[video-maker] refund failed", jobId, String(e)); }
  }
  return false; // the job stays open, so the next check tries again
}

async function start(userId: string, body: any) {
  const tier = String(body.model ?? "");
  const model = Object.hasOwn(MODELS, tier) ? MODELS[tier] : null;
  const seconds = Number(body.seconds);
  const shape = String(body.shape ?? "");
  const prompt = String(body.prompt ?? "").replace(/\s+/g, " ").trim();
  if (!model || !Number.isInteger(seconds)) return json({ error: SAY.bad_option[1], code: "bad_option" }, 400);
  if (prompt.length < 3) return json({ error: "Describe the clip first.", code: "no_prompt" }, 400);
  if (prompt.length > 1500) return json({ error: "That's a bit long. Keep it under 1,500 characters.", code: "long_prompt" }, 400);

  // A start picture has to be one this artist just uploaded to their own folder.
  let imagePath: string | null = null, imageUrl: string | null = null;
  if (body.imagePath) {
    imagePath = String(body.imagePath);
    if (!imagePath.startsWith(`${userId}/video-start/`) || !/^[A-Za-z0-9-]+\/video-start\/[A-Za-z0-9-]+\.jpg$/.test(imagePath)) {
      return json({ error: "That picture can't be used. Add it again.", code: "bad_picture" }, 400);
    }
    imageUrl = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${imagePath}`;
    const h = await fetch(imageUrl, { method: "HEAD" });
    if (!h.ok || !/^image\//.test(h.headers.get("Content-Type") ?? "")) {
      return json({ error: "That picture didn't upload. Add it again.", code: "bad_picture" }, 400);
    }
  }

  const path = imageUrl ? model.image : model.text;
  const s = await rpc("start_video_job", {
    p_user: userId, p_tier: tier, p_seconds: seconds, p_shape: shape, p_prompt: prompt,
    p_model: path, p_image_path: imagePath, p_expected_credits: Number.isInteger(body.credits) ? body.credits : null,
  });
  if (!s?.ok) {
    const [status, error] = SAY[s?.code] ?? [500, "Something went wrong. Nothing was charged."];
    return json({ error, code: s?.code, credits: s?.credits, remaining: s?.remaining }, status);
  }

  const jobId: string = s.job_id;
  let statusUrl: string | null = null;
  try {
    const r = await fal(`https://queue.fal.run/${path}`, { method: "POST", body: JSON.stringify(model.input({ prompt, seconds, shape, imageUrl })) });
    const d = await r.json().catch(() => null);
    const id = typeof d?.request_id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(d.request_id) ? d.request_id : null;
    if (!r.ok || !id) {
      console.error("[video-maker] fal refused the job", r.status, JSON.stringify(d).slice(0, 300));
      const refused = JSON.stringify(d ?? "").includes("content_policy_violation");
      await giveBack(jobId, refused ? "refused" : "submit " + r.status);
      return json({ error: refused ? REFUSED : "The video maker isn't answering right now. Nothing was charged.", code: "failed" }, 502);
    }
    statusUrl = falUrl(d.status_url, id) ?? `https://queue.fal.run/${path.split("/").slice(0, 2).join("/")}/requests/${id}/status`;
    const responseUrl = falUrl(d.response_url, id) ?? statusUrl.replace(/\/status$/, "");
    const p = await fetch(`${SUPABASE_URL}/rest/v1/video_jobs?id=eq.${jobId}&status=eq.reserved`, {
      method: "PATCH", headers: { ...svc, "Content-Type": "application/json", "Prefer": "return=minimal" },
      body: JSON.stringify({ status: "submitted", fal_request_id: id, fal_status_url: statusUrl, fal_response_url: responseUrl }),
    });
    if (!p.ok) throw new Error("could not save the job: " + p.status);
  } catch (e) {
    console.error("[video-maker] start failed", jobId, String(e));
    if (statusUrl) await cancel(statusUrl);
    await giveBack(jobId, "start failed");
    return json({ error: "The video maker isn't answering right now. Nothing was charged.", code: "failed" }, 502);
  }
  return json({ status: "working", jobId, credits: s.credits, remaining: s.remaining });
}

async function check(userId: string, body: any) {
  const jobId = String(body.jobId ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return json({ error: "Unknown clip." }, 404);
  const r = await fetch(`${SUPABASE_URL}/rest/v1/video_jobs?id=eq.${jobId}&user_id=eq.${userId}&select=*`, { headers: svc });
  if (!r.ok) return json({ status: "working" });
  const job = (await r.json())[0];
  if (!job) return json({ error: "Unknown clip." }, 404);

  if (job.status === "succeeded") return json({ status: "done", url: job.output_url });
  if (job.status === "refunded" || job.status === "failed") {
    return json({ status: "failed", error: job.error_reason === "refused" ? REFUSED : FAILED });
  }
  const age = Date.now() - Date.parse(job.created_at);
  const fail = async (reason: string) =>
    (await giveBack(jobId, reason))
      ? json({ status: "failed", error: reason === "refused" ? REFUSED : FAILED })
      : json({ status: "working" });

  // Credits were taken but the job never reached fal.
  if (!job.fal_request_id || !job.fal_status_url) return age > 2 * MINUTE ? fail("never started") : json({ status: "working" });

  const st = await fal(job.fal_status_url).catch(() => null);
  if (!st || !st.ok) {
    if (st) await st.body?.cancel();
    return age > 24 * 60 * MINUTE ? fail("lost") : json({ status: "working" });
  }
  const q = await st.json().catch(() => ({}));
  if (q.status !== "COMPLETED") {
    if (age > 60 * MINUTE) { await cancel(job.fal_status_url); return fail("took too long"); }
    return json({ status: "working", queued: q.status === "IN_QUEUE" });
  }

  // fal says COMPLETED for failed jobs too; the result carries the error.
  const rr = await fal(job.fal_response_url).catch(() => null);
  if (!rr) return json({ status: "working" });
  const out = await rr.json().catch(() => null);
  if (!rr.ok || q.error) {
    // These are about AIAD's own access or a busy moment, not about the clip.
    if (!q.error && (rr.status >= 500 || [401, 403, 408, 429].includes(rr.status)) && age < 60 * MINUTE) return json({ status: "working" });
    console.error("[video-maker] clip failed", jobId, rr.status, JSON.stringify(q.error ?? out).slice(0, 300));
    return fail(JSON.stringify([q.error_type, out]).includes("content_policy_violation") ? "refused" : "generation failed");
  }
  const clip = typeof out?.video?.url === "string" && out.video.url.startsWith("https://") ? out.video.url : null;
  if (!clip) return fail("no clip in the result");

  // Save it in AIAD's storage before keeping the charge: fal deletes its copy.
  try {
    const f = await fetch(clip, { signal: AbortSignal.timeout(90_000) });
    if (!f.ok) throw new Error("download " + f.status);
    if (Number(f.headers.get("Content-Length") ?? 0) > MAX_CLIP_BYTES) return fail("clip too large");
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (bytes.byteLength < 1000) throw new Error("empty clip");
    const file = `${userId}/videos/${jobId}.mp4`;
    const up = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${file}`, {
      method: "POST", headers: { ...svc, "Content-Type": "video/mp4", "x-upsert": "true", "Cache-Control": "max-age=31536000" }, body: bytes,
    });
    if (!up.ok) throw new Error("save " + up.status);
    const done = await rpc("finish_video_job", { p_job_id: jobId, p_url: `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${file}` });
    return done.ok ? json({ status: "done", url: done.url }) : json({ status: "failed", error: FAILED });
  } catch (e) {
    console.error("[video-maker] saving failed, will retry", jobId, String(e));
    return age > 24 * 60 * MINUTE ? fail("could not save") : json({ status: "working" });
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Not found." }, 404);
  if (!FAL_KEY || !SUPABASE_URL || !SERVICE_KEY) return json({ error: "The video maker isn't set up yet." }, 503);
  try {
    const userId = await callerId(req);
    if (!userId) return json({ error: "Sign in to use the video maker." }, 401);
    const body = await req.json().catch(() => null);
    if (body?.action === "start") return await start(userId, body);
    if (body?.action === "check") return await check(userId, body);
    return json({ error: "Not found." }, 404);
  } catch (e) {
    console.error("[video-maker]", String(e));
    return json({ error: "Something went wrong. Try again in a moment." }, 500);
  }
});
