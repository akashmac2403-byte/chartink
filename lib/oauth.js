import { randomBytes, createCipheriv, createDecipheriv, scryptSync, timingSafeEqual } from "node:crypto";

const COOKIE = "brahmos_upstox";
const STATE = "brahmos_state";
const cookies = (req) => Object.fromEntries(String(req.headers.cookie || "").split(";").map((s) => s.trim().split(/=(.*)/s).slice(0, 2)).filter((pair) => pair[0]));
const key = () => scryptSync(process.env.UPSTOX_API_SECRET || "", "brahmos-session-v1", 32);
const cookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
const configured = () => Boolean(process.env.UPSTOX_API_KEY && process.env.UPSTOX_API_SECRET && process.env.UPSTOX_REDIRECT_URL);
const redirectURL = () => new URL(process.env.UPSTOX_REDIRECT_URL);

// App login hand-off (iPhone / Mac home-screen app): the Upstox login may finish in Safari, whose cookies
// the installed app cannot see. The app sends a random hand-off id; the callback parks the sealed token
// under that id for 10 minutes and the app collects it with /auth/claim. Kept in memory only.
const HANDOFF_TTL = 10 * 60 * 1000;
const pendingStates = new Map(); // state -> { handoff, at }
const parkedTokens = new Map();  // handoff -> { sealed, at }
const validHandoff = (value) => /^[A-Za-z0-9_-]{32,64}$/.test(String(value || ""));
function sweep() {
  const now = Date.now();
  for (const [k, v] of pendingStates) if (now - v.at > HANDOFF_TTL) pendingStates.delete(k);
  for (const [k, v] of parkedTokens) if (now - v.at > HANDOFF_TTL) parkedTokens.delete(k);
}

function seal(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

function unseal(value) {
  try {
    const data = Buffer.from(value, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key(), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
  } catch { return null; }
}

export function sessionToken(req) {
  if (!configured()) return null;
  const value = cookies(req)[COOKIE];
  return value ? unseal(value) : null;
}

export function oauthConfigured() { return configured(); }
export { seal, unseal };

// Called with the fresh Upstox access token after every successful login (the live engine keeps it).
const loginHooks = [];
export function onLogin(fn) { loginHooks.push(fn); }
function fireLogin(token) { for (const fn of loginHooks) { try { fn(token); } catch (error) { console.error("login hook", error); } } }

function go(res, location, setCookie) {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store", ...(setCookie ? { "Set-Cookie": setCookie } : {}) });
  res.end();
}

function errorPage(res, message) {
  res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(message);
}

function validRedirect(req) {
  try {
    const target = redirectURL();
    return target.protocol === "https:" && target.pathname === "/auth/callback" &&
      target.host === (req.headers["x-forwarded-host"] || req.headers.host);
  } catch { return false; }
}

export function startLogin(req, res) {
  if (!configured() || !validRedirect(req)) return errorPage(res, "Set the three Upstox variables and use this site's /auth/callback as the exact redirect URL.");
  const state = randomBytes(24).toString("base64url");
  const handoff = new URL(req.url, "https://" + req.headers.host).searchParams.get("handoff");
  sweep();
  if (validHandoff(handoff)) pendingStates.set(state, { handoff, at: Date.now() });
  const url = new URL("https://api.upstox.com/v2/login/authorization/dialog");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", process.env.UPSTOX_API_KEY);
  url.searchParams.set("redirect_uri", process.env.UPSTOX_REDIRECT_URL);
  url.searchParams.set("state", state);
  go(res, url.toString(), cookie(STATE, state, 600));
}

export async function finishLogin(req, res) {
  if (!configured() || !validRedirect(req)) return errorPage(res, "Upstox redirect URL does not match this site.");
  const url = new URL(req.url, "https://" + req.headers.host);
  const received = url.searchParams.get("state") || "";
  const expected = cookies(req)[STATE] || "";
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  sweep();
  const pending = pendingStates.get(received);
  const cookieMatch = a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  if (!cookieMatch && !pending) return errorPage(res, "Login session did not match. Start Upstox login again from this scanner.");
  pendingStates.delete(received);
  const code = url.searchParams.get("code");
  if (!code) return errorPage(res, "Upstox did not provide an authorization code. Try connecting again.");
  const body = new URLSearchParams({ code, client_id: process.env.UPSTOX_API_KEY,
    client_secret: process.env.UPSTOX_API_SECRET, redirect_uri: process.env.UPSTOX_REDIRECT_URL,
    grant_type: "authorization_code" });
  const response = await fetch("https://api.upstox.com/v2/login/authorization/token", {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body, signal: AbortSignal.timeout(20000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) return errorPage(res, "Upstox login failed. Check API Key, API Secret, redirect URL and try again.");
  const sealed = seal(data.access_token);
  fireLogin(data.access_token);
  const cookiesOut = [cookie(COOKIE, sealed, 24 * 3600), cookie(STATE, "", 0)];
  if (pending?.handoff) {
    parkedTokens.set(pending.handoff, { sealed, at: Date.now() });
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Set-Cookie": cookiesOut });
    return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Upstox connected</title>
<body style="margin:0;font-family:-apple-system,system-ui,sans-serif;background:#0c1411;color:#eaf2ed;display:grid;place-items:center;min-height:100vh;text-align:center">
<div style="padding:24px"><div style="font-size:54px">✅</div><h2>Upstox connected</h2>
<p style="color:#91a39a;line-height:1.5">Ab Watchlist app pe wapas jao.<br>App kuch second me khud connect ho jayega.<br><br>You can close this page.</p>
<p><a href="/" style="color:#44d39a">Open scanner here instead</a></p></div></body>`);
  }
  go(res, "/", cookiesOut);
}

// The installed app collects the token parked for its hand-off id and gets its own session cookie.
export function claimLogin(req, res) {
  const handoff = new URL(req.url, "https://" + req.headers.host).searchParams.get("handoff");
  sweep();
  const parked = validHandoff(handoff) ? parkedTokens.get(handoff) : null;
  if (!parked) {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ connected: false }));
  }
  parkedTokens.delete(handoff);
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "Set-Cookie": cookie(COOKIE, parked.sealed, 24 * 3600) });
  res.end(JSON.stringify({ connected: true }));
}

export function logout(_req, res) { go(res, "/", cookie(COOKIE, "", 0)); }
