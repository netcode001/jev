// Cloudflare Pages advanced-mode worker.
// Serves static assets and proxies /api/systemone to api.typesafe.ai.
// Two modes:
//   - BYOK: request carries an Authorization header -> forwarded as-is
//     (fallback for browsers blocked by CORS on the direct call).
//   - Free trial: no Authorization -> injects $TYPESAFE_API_KEY (env var,
//     never stored in the repo) after rate limiting:
//       per-IP 5 plays/day, site-wide 500 plays/day, state <= 20k chars.
// Counters use the Cache API when available. NOTE: on some Pages setups
// cache.match/put throws — every cache op is wrapped and fails OPEN
// (allow the request) so the proxy never 1101s.

const UPSTREAM = "https://api.typesafe.ai/v1/systemone";
const FREE_PER_IP = 5;
const FREE_DAILY_SITE = 500;
const MAX_STATE_CHARS = 20000;
const MAX_QUESTIONS = 8;

function cors(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    ...extra,
  };
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: cors({ "Content-Type": "application/json" }),
  });
}

async function sha1Hex(s) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function dayKey() {
  return new Date().toISOString().slice(0, 10); // UTC date, resets daily
}

// Cache-API counter: match -> n+1 -> put. Best-effort (races may undercount
// under heavy concurrency) which is fine for an abuse guard. Any cache
// failure fails OPEN: { ok: true, count: 0, disabled: true }.
async function bumpCount(cache, key, max) {
  const u = "https://counter.jev-ai.internal/" + key;
  let n = 0;
  try {
    const hit = await cache.match(u);
    if (hit) {
      const v = parseInt(await hit.text(), 10);
      if (!isNaN(v)) n = v;
    }
  } catch (e) {
    return { count: 0, ok: true, disabled: true };
  }
  if (n >= max) return { count: n, ok: false };
  n += 1;
  try {
    const res = new Response(String(n), {
      headers: { "Cache-Control": "public, max-age=86400" },
    });
    await cache.put(u, res.clone());
  } catch (e) {
    // put failed (match may still work); allow this request regardless
  }
  return { count: n, ok: true };
}

// A7s non-blocking AI crawler reporting (server-side / edge).
// Only automated crawlers and Signature-Agent requests are sent; A7S_SECRET_KEY
// is read from the Worker's environment secret and never exposed to browsers.
const A7S_AUTOMATED =
  /bot|crawl|spider|slurp|scrap|fetch|preview|headless|python|curl|wget|http-?client|okhttp|axios|undici|go-http|java\/|ChatGPT|OpenAI|Claude|Anthropic|Perplexity|GoogleOther|Bytespider|meta-external|Mistral|cohere|DeepSeek/i;
const A7S_ASSET = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|mp4|webm)$/i;
const A7S_SIGNATURE_AGENT = /"https?:\/\/[^"]+"/i;
const A7S_SKIP_PATH =
  /^\/(?:api(?:\/|$)|\.env(?:\.|$)|\.git(?:\/|$)|wp-login\.php|wp-admin(?:\/|$)|xmlrpc\.php|phpmyadmin(?:\/|$))/i;

function reportAiCrawler(request, env, ctx, response) {
  try {
    const key = env.A7S_SECRET_KEY;
    if (!key) return;
    const method = request.method;
    if (method !== "GET" && method !== "HEAD") return;
    const url = new URL(request.url);
    if (A7S_ASSET.test(url.pathname) || A7S_SKIP_PATH.test(url.pathname)) return;
    const ua = request.headers.get("user-agent") ?? "";
    const sa = (request.headers.get("signature-agent") ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, 256);
    if (!A7S_AUTOMATED.test(ua) && !A7S_SIGNATURE_AGENT.test(sa)) return;
    // Cloudflare Pseudo IPv4 "Overwrite headers" must stay disabled.
    const ip = request.headers.get("cf-connecting-ip")?.trim();
    const singleIp = ip && !ip.includes(",") && !/\s/.test(ip) ? ip : "";
    if (!singleIp) return;

    const sent = fetch("https://a7s.ai/api/collect", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [
          {
            t: Math.floor(Date.now() / 1000),
            u: `${url.origin}${url.pathname}`,
            ua,
            ip: singleIp,
            r: request.headers.get("referer") ?? "",
            st: response.status,
            ...(sa ? { sa } : {}),
          },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(sent);
  } catch (e) {
    // reporting must never affect asset delivery
  }
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      if (url.pathname === "/api/systemone") {
        return await handleProxy(request, env);
      }
      const response = await env.ASSETS.fetch(request);
      reportAiCrawler(request, env, ctx, response);
      return response;
    } catch (e) {
      // never leak a Cloudflare 1101 HTML page to clients
      return json({ error: "proxy_error", message: String((e && e.message) || e) }, 500);
    }
  },
};

async function handleProxy(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors() });
  }
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  let body;
  try {
    body = await request.text();
  } catch {
    return json({ error: "Invalid request body" }, 400);
  }
  if (body.length > 300000) return json({ error: "Payload too large" }, 413);

  const auth = request.headers.get("Authorization") || "";
  const headers = { Authorization: auth, "Content-Type": "application/json" };
  let freeRemaining = null;

  if (!auth) {
    // ---- free trial mode: rate-limit, then inject the site key ----
    const siteKey = env.TYPESAFE_API_KEY;
    if (!siteKey) {
      return json({ error: "free_trial_unavailable", message: "Free trial is not configured yet — bring your own key from console.typesafe.ai ($5 free credit)." }, 503);
    }
    let cache = null;
    try { cache = caches.default; } catch (e) { cache = null; }

    if (cache) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const d = dayKey();
      const site = await bumpCount(cache, "free-site-" + d, FREE_DAILY_SITE);
      if (!site.ok) {
        return json({ error: "rate_limited", message: "The free trial quota is exhausted for today. You can still run unlimited decisions with your own key." }, 429);
      }
      const ipHash = await sha1Hex(ip);
      const ipr = await bumpCount(cache, "free-ip-" + ipHash + "-" + d, FREE_PER_IP);
      if (!ipr.ok) {
        return json({ error: "rate_limited", message: "You have used all " + FREE_PER_IP + " free plays for today. Come back tomorrow, or sign up at console.typesafe.ai for $5 in free credit and run with your own key." }, 429);
      }
      if (!ipr.disabled) freeRemaining = FREE_PER_IP - ipr.count;
    }
    // cache unavailable -> rate limiting skipped (fail open); still serve
    headers.Authorization = "Bearer " + siteKey;
  }

  // sanity-check before paying for the upstream call
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const stateStr = typeof payload.state === "string" ? payload.state : JSON.stringify(payload.state || "");
  if (stateStr.length > MAX_STATE_CHARS) {
    return json({ error: "state_too_large", message: "Free trial limit is " + MAX_STATE_CHARS + " characters of state." }, 413);
  }
  const qn = payload.questions ? Object.keys(payload.questions).length : 0;
  if (!qn || qn > MAX_QUESTIONS) {
    return json({ error: "bad_questions", message: "Provide between 1 and " + MAX_QUESTIONS + " questions." }, 422);
  }

  let r;
  try {
    r = await fetch(UPSTREAM, { method: "POST", headers, body });
  } catch (e) {
    return json({ error: "Upstream request failed" }, 502);
  }
  const text = await r.text();
  const out = cors({ "Content-Type": r.headers.get("Content-Type") || "application/json" });
  if (freeRemaining !== null) {
    out["X-Free-Remaining"] = String(freeRemaining);
    out["Access-Control-Expose-Headers"] = "X-Free-Remaining";
  }
  return new Response(text, { status: r.status, headers: out });
}
