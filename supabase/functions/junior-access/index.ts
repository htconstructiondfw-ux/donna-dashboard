import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Donna for Junior Entrepreneurs: how the kid gets in (v1). The kid never signs up alone and has no password.
// A parent approves every device. Two ways in (Hubert, Dec 1 2026):
//   1. The kid's own phone or tablet: the parent makes a short code in the Parent corner; the kid types it (or scans it).
//   2. Kid mode on the parent's phone: the parent hands the phone over; a parent PIN is needed to get back.
// The kid's login is a real Supabase user (role member) with a made-up address and no usable password. Sessions are
// handed out here as one-time tokens that the dashboard trades for a session (auth.verifyOtp with token_hash).
//
// Parent (JWT):  status | pin_set {pin} | device_code {label} | device_revoke {id} | kid_mode_start
// Kid (JWT):     status {device_id} | device_seen {device_id} | kid_mode_exit {device_id, pin}
// No login:      device_link {code}
// Table junior_access (service role only): kind pin | kid_device | kid_mode.

const SUPA_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(SUPA_URL, SERVICE_ROLE, { auth: { persistSession: false } });
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const nowIso = () => new Date().toISOString();
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
const CODE_MINUTES = 15; const MAX_DEVICES = 5; const MAX_PIN_FAILS = 5;

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join("");
async function sha256(s: string): Promise<string> { return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))); }
async function pinHash(pin: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100_000 }, key, 256));
}
function newCode(): string { const r = crypto.getRandomValues(new Uint8Array(6)); return Array.from(r).map((x) => CODE_CHARS[x % CODE_CHARS.length]).join(""); }
function sessionIdOf(jwt: string): string | null { try { const p = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); return /^[0-9a-f-]{36}$/i.test(String(p.session_id || "")) ? String(p.session_id) : null; } catch { return null; } }

const isJunior = (a: any) => String(a?.industry || "") === "junior" || a?.settings?.features?.junior === true;
async function loadAccount(id: string) { const { data } = await admin.from("accounts").select("id, name, industry, settings").eq("id", id).maybeSingle(); return data as any; }

// One-time token the dashboard trades for a session. Nothing is emailed.
async function mintToken(userId: string): Promise<string | null> {
  const { data: u } = await admin.auth.admin.getUserById(userId); const email = u?.user?.email; if (!email) return null;
  const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
  if (error) { console.error("generateLink", error.message); return null; }
  return (data as any)?.properties?.hashed_token || null;
}

// The kid's login. Made once, by the server, only after the parent has given permission.
async function ensureKid(acct: any, parentId: string | null): Promise<string | null> {
  const j = acct.settings?.junior || {};
  if (j.kid_user_id) { const { data: u } = await admin.from("users").select("id, is_active").eq("id", j.kid_user_id).eq("account_id", acct.id).maybeSingle(); if (u && (u as any).is_active !== false) return (u as any).id; }
  const name = String(j.kid_first_name || "").trim() || "Junior";
  const email = `kid.${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}@kids.sidekicklogistics.com`;
  const token = "staff_" + crypto.randomUUID().replace(/-/g, "");
  const { error: invErr } = await admin.from("staff_invites").insert({ token, account_id: acct.id, email, full_name: name, role: "member", is_bookable: false, created_by: parentId });
  if (invErr) { console.error("staff_invites", invErr.message); return null; }
  const password = crypto.randomUUID() + crypto.randomUUID(); // never shown, never stored
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { staff_token: token, full_name: name, title: "Junior entrepreneur" } });
  const id = data?.user?.id || null;
  if (error || !id) { console.error("createUser", error?.message); await admin.from("staff_invites").delete().eq("token", token); return null; }
  let ok = false; for (let i = 0; i < 10 && !ok; i++) { const { data: row } = await admin.from("users").select("id").eq("id", id).eq("account_id", acct.id).maybeSingle(); ok = !!row; if (!ok) await new Promise((r) => setTimeout(r, 250)); }
  if (!ok) { console.error("kid users row missing"); return null; }
  const fresh = await loadAccount(acct.id); const settings = { ...(fresh?.settings || {}), junior: { ...(fresh?.settings?.junior || {}), kid_user_id: id } };
  await admin.from("accounts").update({ settings }).eq("id", acct.id); acct.settings = settings;
  return id;
}

async function endSession(sessionId: string | null) { if (!sessionId) return; try { await admin.rpc("junior_end_session", { p_session: sessionId }); } catch (e) { console.error("end_session", String(e)); } }

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  let body: any = {}; try { body = await req.json(); } catch { return json({ ok: false, error: "bad_body" }, 400); }
  const action = String(body.action || "");

  // ---------------------------------------------------------------- no login: the kid types the parent's code
  if (action === "device_link") {
    const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const bad = () => json({ ok: false, error: "bad_code", message: "That code did not work. Ask your parent for a new one." });
    if (code.length !== 6) return bad();
    const { data: row } = await admin.from("junior_access").select("*").eq("kind", "kid_device").eq("status", "pending").eq("secret_hash", await sha256(code)).gt("expires_at", nowIso()).maybeSingle();
    if (!row) return bad();
    const acct = await loadAccount((row as any).account_id);
    if (!acct || !isJunior(acct) || !acct.settings?.junior?.consent_at) return bad();
    const kidId = await ensureKid(acct, (row as any).created_by); if (!kidId) return json({ ok: false, error: "kid_login", message: "Could not finish. Ask your parent to try again." });
    // Claim the code first so it can never be used twice.
    const { data: claimed } = await admin.from("junior_access").update({ status: "active", secret_hash: null, user_id: kidId, linked_at: nowIso(), last_seen_at: nowIso() }).eq("id", (row as any).id).eq("status", "pending").select("id").maybeSingle();
    if (!claimed) return bad();
    const token = await mintToken(kidId); if (!token) return json({ ok: false, error: "token", message: "Could not finish. Ask your parent to try again." });
    return json({ ok: true, token_hash: token, device_id: (row as any).id, kid_first_name: acct.settings?.junior?.kid_first_name || "" });
  }

  // ---------------------------------------------------------------- everything else needs a signed-in user
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return json({ ok: false, error: "unauthorized" }, 401);
  const { data: au } = await admin.auth.getUser(jwt); const user = au?.user; if (!user) return json({ ok: false, error: "unauthorized" }, 401);
  const { data: me } = await admin.from("users").select("id, account_id, role, is_active").eq("id", user.id).maybeSingle();
  if (!(me as any)?.account_id || (me as any).is_active === false) return json({ ok: false, error: "unauthorized" }, 401);
  const acct = await loadAccount((me as any).account_id); if (!acct) return json({ ok: false, error: "no_account" }, 404);
  if (!isJunior(acct)) return json({ ok: false, error: "not_junior" }, 403);
  const A = acct.id; const j = acct.settings?.junior || {};
  const parent = (me as any).role === "owner" || ((me as any).role === "admin" && user.id !== j.kid_user_id);
  const parentOnly = () => json({ ok: false, error: "parent_only", message: "A parent needs to do that one." }, 403);
  const kid = String(j.kid_first_name || "").trim() || "your child";

  if (action === "status") {
    if (!parent) {
      const id = String(body.device_id || ""); if (!id) return json({ ok: true, role: "kid", device_ok: true });
      const { data: d } = await admin.from("junior_access").select("status, kind").eq("id", id).eq("account_id", A).maybeSingle();
      return json({ ok: true, role: "kid", device_ok: !!d && (d as any).status === "active", kid_mode: (d as any)?.kind === "kid_mode" });
    }
    const [{ data: pin }, { data: devs }] = await Promise.all([
      admin.from("junior_access").select("id, locked_until").eq("account_id", A).eq("kind", "pin").maybeSingle(),
      admin.from("junior_access").select("id, kind, status, label, linked_at, last_seen_at, created_at, expires_at").eq("account_id", A).in("kind", ["kid_device", "kid_mode"]).in("status", ["active", "pending"]).order("created_at", { ascending: false }),
    ]);
    const live = (devs || []).filter((d: any) => d.status === "active" || (d.status === "pending" && d.expires_at > nowIso()));
    return json({ ok: true, role: "parent", setup_done: !!j.consent_at && !!j.kid_first_name, pin_set: !!pin, devices: live.map((d: any) => ({ id: d.id, kind: d.kind, status: d.status, label: d.label, linked_at: d.linked_at, last_seen_at: d.last_seen_at })) });
  }

  if (action === "pin_set") {
    if (!parent) return parentOnly();
    const pin = String(body.pin || ""); if (!/^\d{4,6}$/.test(pin)) return json({ ok: false, error: "invalid", message: "Use 4 to 6 numbers." });
    if (/^(\d)\1+$/.test(pin) || ["1234", "12345", "123456", "4321"].includes(pin)) return json({ ok: false, error: "weak", message: "Pick a PIN that is harder to guess." });
    const salt = crypto.randomUUID(); const row = { account_id: A, kind: "pin", status: "active", secret_hash: await pinHash(pin, salt), salt, fails: 0, locked_until: null, created_by: user.id };
    const { data: cur } = await admin.from("junior_access").select("id").eq("account_id", A).eq("kind", "pin").maybeSingle();
    const { error } = cur ? await admin.from("junior_access").update(row).eq("id", (cur as any).id) : await admin.from("junior_access").insert(row);
    if (error) return json({ ok: false, error: "save", message: "Could not save the PIN." });
    return json({ ok: true });
  }

  if (action === "device_code") {
    if (!parent) return parentOnly();
    if (!j.consent_at || !j.kid_first_name) return json({ ok: false, error: "setup_needed", message: "Finish setup and give permission first." });
    const { count } = await admin.from("junior_access").select("id", { count: "exact", head: true }).eq("account_id", A).eq("kind", "kid_device").eq("status", "active");
    if ((count || 0) >= MAX_DEVICES) return json({ ok: false, error: "too_many", message: `${kid} already has ${MAX_DEVICES} devices. Remove one first.` });
    // Only one unused code at a time.
    await admin.from("junior_access").update({ status: "ended", secret_hash: null, ended_at: nowIso() }).eq("account_id", A).eq("kind", "kid_device").eq("status", "pending");
    const code = newCode(); const expires = new Date(Date.now() + CODE_MINUTES * 60_000).toISOString();
    const { error } = await admin.from("junior_access").insert({ account_id: A, kind: "kid_device", status: "pending", label: String(body.label || "").trim().slice(0, 40) || `${kid}'s device`, secret_hash: await sha256(code), expires_at: expires, created_by: user.id, parent_user_id: user.id });
    if (error) return json({ ok: false, error: "save", message: "Could not make a code. Try again." });
    return json({ ok: true, code, expires_at: expires, minutes: CODE_MINUTES });
  }

  if (action === "device_revoke") {
    if (!parent) return parentOnly();
    const { data: d } = await admin.from("junior_access").update({ status: "revoked", secret_hash: null, ended_at: nowIso() }).eq("id", String(body.id || "")).eq("account_id", A).in("kind", ["kid_device", "kid_mode"]).select("session_id").maybeSingle();
    if (!d) return json({ ok: false, error: "not_found" }, 404);
    await endSession((d as any).session_id);
    return json({ ok: true });
  }

  if (action === "kid_mode_start") {
    if (!parent) return parentOnly();
    if (!j.consent_at || !j.kid_first_name) return json({ ok: false, error: "setup_needed", message: "Finish setup and give permission first." });
    const { data: pin } = await admin.from("junior_access").select("id").eq("account_id", A).eq("kind", "pin").maybeSingle();
    if (!pin) return json({ ok: false, error: "no_pin", message: "Set a parent PIN first. You need it to get back to the Parent corner." });
    const kidId = await ensureKid(acct, user.id); if (!kidId) return json({ ok: false, error: "kid_login", message: "Could not start kid mode. Try again." });
    const { data: row, error } = await admin.from("junior_access").insert({ account_id: A, kind: "kid_mode", status: "active", label: "This phone (kid mode)", user_id: kidId, parent_user_id: user.id, created_by: user.id, linked_at: nowIso(), last_seen_at: nowIso() }).select("id").maybeSingle();
    if (error || !row) return json({ ok: false, error: "save", message: "Could not start kid mode. Try again." });
    const token = await mintToken(kidId); if (!token) return json({ ok: false, error: "token", message: "Could not start kid mode. Try again." });
    return json({ ok: true, token_hash: token, device_id: (row as any).id });
  }

  // The kid's session reports in once after linking, so a parent can end exactly this session later.
  if (action === "device_seen") {
    const { data: d } = await admin.from("junior_access").select("id, status, user_id").eq("id", String(body.device_id || "")).eq("account_id", A).maybeSingle();
    if (!d || (d as any).status !== "active" || (d as any).user_id !== user.id) return json({ ok: false, error: "not_found" }, 404);
    await admin.from("junior_access").update({ session_id: sessionIdOf(jwt), last_seen_at: nowIso() }).eq("id", (d as any).id);
    return json({ ok: true });
  }

  // Back to the parent, on the phone the parent handed over. Needs the kid session of that phone plus the PIN.
  if (action === "kid_mode_exit") {
    const { data: d } = await admin.from("junior_access").select("*").eq("id", String(body.device_id || "")).eq("account_id", A).eq("kind", "kid_mode").maybeSingle();
    if (!d || (d as any).status !== "active" || (d as any).user_id !== user.id || !(d as any).parent_user_id) return json({ ok: false, error: "not_kid_mode", message: "Ask a parent to sign in with their email and password." });
    const { data: pin } = await admin.from("junior_access").select("*").eq("account_id", A).eq("kind", "pin").maybeSingle();
    const lockedMsg = "Too many wrong tries. A parent needs to sign in with their email and password.";
    if (!pin) return json({ ok: false, error: "no_pin", message: "Ask a parent to sign in with their email and password." });
    if ((pin as any).locked_until && (pin as any).locked_until > nowIso()) return json({ ok: false, error: "locked", message: lockedMsg });
    const good = (await pinHash(String(body.pin || ""), String((pin as any).salt || ""))) === (pin as any).secret_hash;
    if (!good) {
      const fails = Number((pin as any).fails || 0) + 1; const lock = fails >= MAX_PIN_FAILS;
      await admin.from("junior_access").update({ fails: lock ? 0 : fails, locked_until: lock ? new Date(Date.now() + 60 * 60_000).toISOString() : null }).eq("id", (pin as any).id);
      return json({ ok: false, error: lock ? "locked" : "wrong_pin", message: lock ? lockedMsg : `That PIN is not right. ${MAX_PIN_FAILS - fails} ${MAX_PIN_FAILS - fails === 1 ? "try" : "tries"} left.` });
    }
    await admin.from("junior_access").update({ fails: 0, locked_until: null }).eq("id", (pin as any).id);
    const token = await mintToken((d as any).parent_user_id); if (!token) return json({ ok: false, error: "token", message: "Could not switch. Sign in with your email and password." });
    await admin.from("junior_access").update({ status: "ended", ended_at: nowIso() }).eq("id", (d as any).id);
    await endSession(sessionIdOf(jwt));
    return json({ ok: true, token_hash: token });
  }

  return json({ ok: false, error: "unknown_action" }, 400);
});
