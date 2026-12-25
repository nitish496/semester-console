// Semester Console — phone reminders (Supabase Edge Function "reminders").
//
//   GET                      -> { publicKey }   the push key browsers subscribe with
//   POST {action:"run"}      -> sends what is due; called every 15 min by pg_cron
//                               with the x-cron-secret header (see reminders.sql)
//   POST {action:"test"}     -> sends a test to the signed-in caller's devices
//
// Deployed with --no-verify-jwt because the cron call has no user; every POST
// checks its own credential instead. The push keys are made on first use and
// stored in private.push_config — nobody has to handle them.

import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";
import { plan } from "./plan.js";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SUBJECT = "https://semester-console-rq2o.vercel.app";
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function config(): Promise<Record<string, string>> {
  let { data, error } = await db.rpc("push_config_get");
  if (error) throw error;
  if (!data.vapid) {
    // first run: make the key pair; stored as one value so two racing runs can't mix halves
    const k = webpush.generateVAPIDKeys();
    await db.rpc("push_config_set", { p_key: "vapid", p_value: k.publicKey + "." + k.privateKey });
    ({ data, error } = await db.rpc("push_config_get"));
    if (error) throw error;
  }
  return data;
}

async function vapid() {
  const cfg = await config();
  const [pub, priv] = String(cfg.vapid).split(".");
  webpush.setVapidDetails(SUBJECT, pub, priv);
  return { cfg, pub };
}

type Sub = { endpoint: string; user_id: string; p256dh: string; auth: string; tz: string };

/* "gone": the device unsubscribed; its row is removed and there is nothing to retry */
async function send(sub: Sub, payload: Record<string, unknown>): Promise<"sent" | "gone" | "failed"> {
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload), { TTL: 6 * 3600 });
    return "sent";
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (code === 404 || code === 410) {
      await db.from("push_subscriptions").delete().eq("endpoint", sub.endpoint);
      return "gone";
    }
    console.warn("push failed", code, (e as Error).message);
    return "failed";
  }
}

async function run() {
  const { data: subs, error } = await db.from("push_subscriptions").select("*");
  if (error) throw error;
  const byUser = new Map<string, Sub[]>();
  (subs as Sub[]).forEach(s => byUser.set(s.user_id, [...(byUser.get(s.user_id) || []), s]));

  let sent = 0;
  const now = new Date();
  for (const [uid, devices] of byUser) {
    // one person's bad data must not stop everyone else's reminders
    try { sent += await runFor(uid, devices, now); }
    catch (e) { console.error("reminders failed for", uid, e); }
  }
  // keep the log short
  await db.from("push_log").delete().lt("sent_at", new Date(now.getTime() - 30 * 86400e3).toISOString());
  return sent;
}

async function runFor(uid: string, devices: Sub[], now: Date) {
  let sent = 0;
  const [{ data: st }, { data: inbox }, { data: log }] = await Promise.all([
    db.from("console_state").select("state").eq("user_id", uid).maybeSingle(),
    db.from("inbox_items").select("id,title").eq("user_id", uid).eq("status", "new")
      .gte("created_at", new Date(now.getTime() - 48 * 3600e3).toISOString()),
    db.from("push_log").select("rkey").eq("user_id", uid)
      .gte("sent_at", new Date(now.getTime() - 4 * 86400e3).toISOString()),
  ]);
  const done = new Set((log || []).map((r: { rkey: string }) => r.rkey));
  const todo = plan(st ? st.state : {}, now, devices[0].tz, inbox || [], done);

  for (const n of todo) {
    // claim first, so an overlapping run can never send the same reminder twice
    const keys = Array.isArray(n.rkey) ? n.rkey : [n.rkey];
    const { error: dup } = await db.from("push_log").insert(keys.map(k => ({ user_id: uid, rkey: k })));
    if (dup) continue;
    const results = [];
    for (const d of devices) results.push(await send(d, n));
    sent += results.filter(r => r === "sent").length;
    // reached nobody because the push service was down: let the next run try again
    if (results.includes("failed") && !results.includes("sent"))
      await db.from("push_log").delete().eq("user_id", uid).in("rkey", keys);
  }
  return sent;
}

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const { cfg, pub } = await vapid();
    if (req.method === "GET") return json({ publicKey: pub });

    const body = (await req.json().catch(() => null)) || {};
    if (body.action === "run") {
      if (req.headers.get("x-cron-secret") !== cfg.cron_secret) return json({ error: "no" }, 401);
      return json({ sent: await run() });
    }
    if (body.action === "test") {
      const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: u } = await db.auth.getUser(token);
      if (!u || !u.user) return json({ error: "sign in first" }, 401);
      const { data: subs } = await db.from("push_subscriptions").select("*").eq("user_id", u.user.id);
      let n = 0;
      for (const s of (subs || []) as Sub[]) if (await send(s, {
        title: "Reminders are on", body: "This is how deadlines and exams will reach you.", url: "/#today", tag: "test",
      }) === "sent") n++;
      return json({ sent: n });
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server error" }, 500);   // details stay in the function log
  }
});
