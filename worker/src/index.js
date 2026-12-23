// The members' API behind marktucker.au/login.html and /guide.html.
// The maxims never leave this Worker: the guide bundle sits in KV, is sent to
// Claude as the cached system prompt, and is never returned to the browser.
import Anthropic from "@anthropic-ai/sdk";

const enc = new TextEncoder();
const DAY = 86400;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = {
      "access-control-allow-origin": env.SITE,
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const json = (o, s = 200, h = {}) =>
      new Response(JSON.stringify(o), { status: s, headers: { ...cors, "content-type": "application/json", ...h } });
    try {
      switch (url.pathname) {
        case "/login": return json(await login(req, env));
        case "/verify": return await verify(url, env);
        case "/me": {
          const email = await member(req, env);
          if (!email) return json({ error: "signed out" }, 401);
          return json({ email, left: Math.max(0, +env.MONTHLY_QUESTIONS - (await used(env, email))) });
        }
        case "/logout":
          return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });
        case "/guide": {
          const email = await member(req, env);
          if (!email) return json({ error: "signed out" }, 401);
          return await guide(req, env, email, cors);
        }
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: "server" }, 500);
    }
  },
};

// ---------- sign-in by emailed link (no passwords)
async function login(req, env) {
  const { email = "" } = await req.json();
  const e = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return { ok: true };
  if (!(await isMember(env, e))) return { ok: true }; // same answer either way
  const token = await sign(env, { e, x: now() + 15 * 60, k: "link" });
  const link = `https://api.marktucker.au/verify?t=${encodeURIComponent(token)}`;
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: "Mark Tucker <members@marktucker.au>",
      to: e,
      subject: "Your sign-in link for marktucker.au",
      text: `Here is your link to the members' guide. It works once, for 15 minutes:\n\n${link}\n\nIf you didn't ask for it, you can ignore this email.`,
    }),
  });
  return { ok: true };
}

async function verify(url, env) {
  const p = await unsign(env, url.searchParams.get("t") || "");
  if (!p || p.k !== "link" || p.x < now() || (await env.KV.get("used:" + p.x + p.e)))
    return Response.redirect(env.SITE + "/login.html", 302);
  await env.KV.put("used:" + p.x + p.e, "1", { expirationTtl: DAY });
  const session = await sign(env, { e: p.e, x: now() + 30 * DAY, k: "s" });
  return new Response(null, { status: 302, headers: { location: env.SITE + "/guide.html", "set-cookie": cookie(session, 30 * DAY) } });
}

async function member(req, env) {
  const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)mt_s=([^;]+)/);
  const p = m && (await unsign(env, decodeURIComponent(m[1])));
  if (!p || p.k !== "s" || p.x < now()) return null;
  // re-check the membership at most once a day
  const key = "ok:" + p.e;
  if (await env.KV.get(key)) return p.e;
  if (!(await isMember(env, p.e))) return null;
  await env.KV.put(key, "1", { expirationTtl: DAY });
  return p.e;
}

// An email is a member while it has an active Stripe subscription.
async function isMember(env, email) {
  const h = { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` };
  const c = await (await fetch(`https://api.stripe.com/v1/customers?email=${encodeURIComponent(email)}&limit=10`, { headers: h })).json();
  for (const cu of c.data || []) {
    const s = await (await fetch(`https://api.stripe.com/v1/subscriptions?customer=${cu.id}&status=active&limit=1`, { headers: h })).json();
    if (s.data && s.data.length) return true;
  }
  return false;
}

// ---------- the guide
const BRIEF = `Below is a conversation between a member and you, the member guide. Write a brief of no more than two pages that the member can hand to a lawyer or other professional. Plain text, no Markdown symbols. Use these headings: The account (as the member confirmed it); The parties and their positions; What was granted, taken and owed; The equity reading (maxims by number and title only, remedies, and only authorities that appear in your skills); Questions for the professional. End with one line: 'Prepared by an AI guide from the member's own account, as analysis in equity. Not legal advice.'`;

async function guide(req, env, email, cors) {
  const month = new Date().toISOString().slice(0, 7);
  const n = await used(env, email);
  if (n >= +env.MONTHLY_QUESTIONS)
    return new Response(JSON.stringify({ message: "You've used this month's questions. They renew on the 1st." }), { status: 429, headers: { ...cors, "content-type": "application/json" } });

  const { mode, messages } = await req.json();
  let msgs = (Array.isArray(messages) ? messages : [])
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-30)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 8000) }));
  if (!msgs.length || msgs[0].role !== "user") return new Response("bad request", { status: 400, headers: cors });
  if (mode === "brief") {
    const convo = msgs.map((m) => (m.role === "user" ? "MEMBER: " : "GUIDE: ") + m.content).join("\n\n");
    msgs = [{ role: "user", content: BRIEF + "\n\n" + convo }];
  } else if (msgs.at(-1).role !== "user") return new Response("bad request", { status: 400, headers: cors });

  const bundle = await env.KV.get("bundle", "json"); // { system, skills, built }
  await env.KV.put(`n:${month}:${email}`, String(n + 1), { expirationTtl: 40 * DAY });

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const send = (o) => w.write(enc.encode(`data: ${JSON.stringify(o)}\n\n`));

  (async () => {
    try {
      const stream = client.beta.messages.stream({
        model: env.MODEL,
        max_tokens: 6000,
        output_config: { effort: "medium" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: [{ type: "text", text: bundle.system, cache_control: { type: "ephemeral" } }],
        messages: msgs,
      });
      stream.on("text", (t) => send({ t }));
      const final = await stream.finalMessage();
      if (final.stop_reason === "refusal") await send({ t: "\n\nThe guide can't help with that one." });
      await send({ done: true, cut: final.stop_reason === "max_tokens" });
    } catch (e) {
      console.error(e);
      await send({ error: "The guide could not answer just now." });
    } finally {
      await w.close();
    }
  })();
  return new Response(readable, { headers: { ...cors, "content-type": "text/event-stream", "cache-control": "no-store" } });
}

async function used(env, email) {
  const month = new Date().toISOString().slice(0, 7);
  return +((await env.KV.get(`n:${month}:${email}`)) || 0);
}

// ---------- small helpers: HMAC-signed tokens and the session cookie
const now = () => Math.floor(Date.now() / 1000);
const b64 = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
async function key(env) {
  return crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function sign(env, obj) {
  const body = b64(enc.encode(JSON.stringify(obj)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await key(env), enc.encode(body)));
  return body + "." + b64(sig);
}
async function unsign(env, tok) {
  const [body, sig] = tok.split(".");
  if (!body || !sig) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await key(env), unb64(sig), enc.encode(body));
    return ok ? JSON.parse(new TextDecoder().decode(unb64(body))) : null;
  } catch { return null; }
}
function cookie(v, age) {
  return `mt_s=${encodeURIComponent(v)}; Domain=.marktucker.au; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
}
