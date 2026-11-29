import { randomBytes, createCipheriv, createDecipheriv, scryptSync, timingSafeEqual } from "node:crypto";

const COOKIE = "brahmos_upstox";
const STATE = "brahmos_state";
const cookies = (req) => Object.fromEntries(String(req.headers.cookie || "").split(";").map((s) => s.trim().split(/=(.*)/s).slice(0, 2)).filter((pair) => pair[0]));
const key = () => scryptSync(process.env.UPSTOX_API_SECRET || "", "brahmos-session-v1", 32);
const cookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
const configured = () => Boolean(process.env.UPSTOX_API_KEY && process.env.UPSTOX_API_SECRET && process.env.UPSTOX_REDIRECT_URL);
const redirectURL = () => new URL(process.env.UPSTOX_REDIRECT_URL);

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
  if (!a.length || a.length !== b.length || !timingSafeEqual(a, b)) return errorPage(res, "Login session did not match. Start Upstox login again from this scanner.");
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
  go(res, "/", [cookie(COOKIE, seal(data.access_token), 24 * 3600), cookie(STATE, "", 0)]);
}

export function logout(_req, res) { go(res, "/", cookie(COOKIE, "", 0)); }
