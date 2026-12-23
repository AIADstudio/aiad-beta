import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

// Every call needs a signed-in AIAD user. verify_jwt alone is not that check: the
// public anon key is a valid JWT too. And the fal key is only ever sent to fal's own
// queue, for the job being asked about, never to an address the caller supplies.
const FAL_KEY = Deno.env.get("FAL_KEY") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const MUSIC_MODELS: Record<string,string> = {
  'minimax': 'fal-ai/minimax-music/v2.6',
  'minimax-2.6': 'fal-ai/minimax-music/v2.6',
  'minimax-v2': 'fal-ai/minimax-music/v2',
  'stable-audio': 'fal-ai/stable-audio-25/text-to-audio',
};
function modelPath(m?: string){ return (m && MUSIC_MODELS[m]) ? MUSIC_MODELS[m] : 'fal-ai/minimax-music/v2.6'; }

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
function jsonResponse(data: any, status = 200) { return new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } }); }

async function callerId(req: Request): Promise<string | null> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token || !SUPABASE_URL || !SERVICE_KEY) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { "Authorization": `Bearer ${token}`, "apikey": SERVICE_KEY } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  return (u && typeof u.id === "string" && u.id) || null;
}

// A fal job address the browser hands back is accepted only if it is exactly fal's
// queue address for this same job. Anything else returns null.
function falJobUrl(raw: unknown, requestId: string, status: boolean): string | null {
  if (typeof raw !== "string") return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.host !== "queue.fal.run" || u.username || u.password) return null;
  const m = u.pathname.match(/^\/fal-ai\/(?:minimax-music|stable-audio-25)(?:\/[A-Za-z0-9._-]+)*\/requests\/([A-Za-z0-9-]+)(\/status)?$/);
  if (!m || m[1] !== requestId || !!m[2] !== status) return null;
  return `https://queue.fal.run${u.pathname}`;
}

// What the audio proxy may fetch: fal's media hosts and our own storage.
function proxyAllowed(raw: string): URL | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.port || u.username || u.password) return null;
  if (u.hostname === "fal.media" || u.hostname.endsWith(".fal.media")) return u;
  if (u.hostname === "storage.googleapis.com" && u.pathname.startsWith("/falserverless/")) return u;
  if (SUPABASE_URL && u.hostname === new URL(SUPABASE_URL).hostname && u.pathname.startsWith("/storage/v1/object/")) return u;
  return null;
}
async function proxyFetch(raw: string): Promise<Response | null> {
  let next = proxyAllowed(raw);
  for (let hop = 0; next && hop < 4; hop++) {
    const r = await fetch(next.href, { redirect: "manual" });
    if (r.status < 300 || r.status >= 400) return r;
    const loc = r.headers.get("location");
    next = loc ? proxyAllowed(new URL(loc, next).href) : null;
  }
  return null;
}

function extractAudio(r: any): string {
  if (!r) return "";
  return r?.audio?.url || r?.data?.audio?.url || r?.output?.audio?.url || r?.audio_url ||
    (r?.audio_file && r.audio_file.url) || (typeof r?.audio === "string" ? r.audio : "") ||
    (Array.isArray(r?.audios) && r.audios[0] && (r.audios[0].url || r.audios[0])) ||
    (Array.isArray(r?.data?.audios) && r.data.audios[0] && (r.data.audios[0].url || r.data.audios[0])) || "";
}

// Download the provider audio and store it in our own bucket (service role bypasses RLS/CORS).
// Returns a permanent public URL, or the original url if anything fails.
async function persistAudio(audioUrl: string, requestId: string): Promise<string> {
  try {
    const SU = SUPABASE_URL;
    const SK = SERVICE_KEY;
    if (!SU || !SK) return audioUrl;
    const aRes = await fetch(audioUrl);
    if (!aRes.ok) return audioUrl;
    const buf = new Uint8Array(await aRes.arrayBuffer());
    if (buf.byteLength < 1000) return audioUrl;
    const path = `generated/${requestId}.mp3`;
    const up = await fetch(`${SU}/storage/v1/object/music-references/${path}`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${SK}`, "Content-Type": "audio/mpeg", "x-upsert": "true" },
      body: buf,
    });
    if (!up.ok) return audioUrl;
    return `${SU}/storage/v1/object/public/music-references/${path}`;
  } catch (_e) { return audioUrl; }
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    if (!(await callerId(req))) return jsonResponse({ error: "Sign in to use the music maker." }, 401);
  } catch (_e) { return jsonResponse({ error: "Could not check your sign-in. Try again." }, 503); }
  const url = new URL(req.url);
  const proxyUrl = url.searchParams.get("proxy");
  if (proxyUrl) {
    if (!proxyAllowed(proxyUrl)) return jsonResponse({ error: "That address can't be loaded here." }, 400);
    try {
      const audioRes = await proxyFetch(proxyUrl);
      if (!audioRes) return jsonResponse({ error: "That address can't be loaded here." }, 400);
      if (!audioRes.ok) return jsonResponse({ error: `Proxy upstream error: ${audioRes.status}` }, 502);
      const type = audioRes.headers.get("Content-Type") || "audio/mpeg";
      if (!/^(audio\/|video\/mp4|application\/octet-stream|binary\/octet-stream)/i.test(type)) return jsonResponse({ error: "That file isn't audio." }, 415);
      const audioBlob = await audioRes.arrayBuffer();
      return new Response(audioBlob, { headers: { ...corsHeaders, "Content-Type": type, "Content-Length": audioBlob.byteLength.toString() } });
    } catch (e) { return jsonResponse({ error: "Proxy fetch failed: " + e.message }, 500); }
  }
  try {
    if (!FAL_KEY) return jsonResponse({ error: "FAL_KEY not set." }, 500);
    const body = await req.json();
    const model = modelPath(body.model);
    const isV26 = model.indexOf("v2.6") !== -1;

    if (body.workId) {
      const requestId = String(body.workId);
      if (!/^[A-Za-z0-9-]{8,64}$/.test(requestId)) return jsonResponse({ error: "Unknown job." }, 400);
      const statusUrl = body.statusUrl ? falJobUrl(body.statusUrl, requestId, true) : `https://queue.fal.run/${model}/requests/${requestId}/status`;
      const responseUrl = body.responseUrl ? falJobUrl(body.responseUrl, requestId, false) : `https://queue.fal.run/${model}/requests/${requestId}`;
      if (!statusUrl || !responseUrl) return jsonResponse({ error: "Unknown job." }, 400);
      const statusRes = await fetch(statusUrl + "?logs=true", { method: "GET", headers: { "Authorization": `Key ${FAL_KEY}` } });
      if (!statusRes.ok) { const errText = await statusRes.text(); return jsonResponse({ status: "processing", debug: `Status HTTP ${statusRes.status}: ${errText.slice(0, 200)}` }); }
      const statusData = await statusRes.json();
      if (statusData.status === "COMPLETED") {
        const resultRes = await fetch(responseUrl, { method: "GET", headers: { "Authorization": `Key ${FAL_KEY}` } });
        const resultData = await resultRes.json();
        const audioUrl = extractAudio(resultData);
        const title = body.title || "Generated Track";
        if (!audioUrl) return jsonResponse({ status: "failed", error: "No audio URL in result", raw: JSON.stringify(resultData).slice(0, 300) });
        const permanentUrl = await persistAudio(audioUrl, requestId);
        return jsonResponse({ status: "done", audioUrl: permanentUrl, persisted: permanentUrl !== audioUrl, title, tracks: [{ title, audioUrl: permanentUrl, imageUrl: "", lyrics: "" }] });
      } else if (statusData.status === "FAILED") {
        return jsonResponse({ status: "failed", error: statusData.error || statusData.detail || "Generation failed on fal" });
      } else {
        return jsonResponse({ status: "processing", queuePosition: statusData.queue_position || null });
      }
    }

    const { prompt, style, title, instrumental, lyrics, referenceUrl } = body;
    let musicPrompt = "";
    if (style) { musicPrompt = style; if (prompt && !style.toLowerCase().includes(prompt.toLowerCase().slice(0, 20))) musicPrompt += ". " + prompt; }
    else { musicPrompt = prompt || ""; }
    if (musicPrompt.length < 10) musicPrompt = musicPrompt.padEnd(10, ".");
    if (musicPrompt.length > 280) musicPrompt = musicPrompt.slice(0, 280);

    let lyricsText = "";
    if (instrumental) {
      lyricsText = "[Intro]\n[Verse]\n[Chorus]\n[Verse]\n[Chorus]\n[Bridge]\n[Chorus]\n[Outro]";
    } else if (lyrics && lyrics.trim().length >= 10) {
      lyricsText = lyrics.trim();
    } else {
      const theme = prompt || title || "life and dreams";
      lyricsText = `[Verse 1]\nWoke up this morning with ${theme} on my mind\nEvery step I take, I'm leaving doubt behind\nThe rhythm in my chest is beating like a drum\nThis is just the start of everything to come\n\n[Chorus]\nThis is the sound of ${theme}\nRising up through the night\nEvery beat tells a story\nShining like a guiding light\n\n[Verse 2]\nMiles on the road but I'm never looking back\nHolding to the vision, staying on my track\nEvery voice that doubted only made me strong\nNow I'm right where I belong, singing my song\n\n[Chorus]\nThis is the sound of ${theme}\nRising up through the night\nEvery beat tells a story\nShining like a guiding light\n\n[Bridge]\nAnd when the lights go down\nI still hear the sound\nCarrying me on\nTill the break of dawn\n\n[Chorus]\nThis is the sound of ${theme}\nRising up through the night\nEvery beat tells a story\nShining like a guiding light\n\n[Outro]\nShining like a guiding light`;
    }
    if (lyricsText.length < 10) lyricsText = lyricsText.padEnd(10, ".");
    if (lyricsText.length > 3000) lyricsText = lyricsText.slice(0, 3000);

    let falInput: any;
    if (isV26) {
      falInput = { prompt: musicPrompt, lyrics: lyricsText, is_instrumental: !!instrumental, lyrics_optimizer: false };
    } else {
      falInput = { prompt: musicPrompt, lyrics_prompt: lyricsText };
    }
    if (referenceUrl && !isV26) falInput.reference_audio_url = referenceUrl;

    const submitRes = await fetch(`https://queue.fal.run/${model}`, { method: "POST", headers: { "Authorization": `Key ${FAL_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(falInput) });
    const submitText = await submitRes.text();
    let submitData; try { submitData = JSON.parse(submitText); } catch { return jsonResponse({ error: "fal returned non-JSON: " + submitText.slice(0, 200) }, 500); }
    if (!submitRes.ok) return jsonResponse({ error: submitData?.detail || submitData?.message || "fal submission failed (HTTP " + submitRes.status + ")", raw: JSON.stringify(submitData).slice(0,300) }, 400);
    const requestId = submitData.request_id;
    if (!requestId) return jsonResponse({ error: "No request_id from fal", raw: submitData }, 500);
    return jsonResponse({ workId: requestId, status: "queued", statusUrl: submitData.status_url || null, responseUrl: submitData.response_url || null });
  } catch (err) {
    return jsonResponse({ error: err.message || "Internal error" }, 500);
  }
});
