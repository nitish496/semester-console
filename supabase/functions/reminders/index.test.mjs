// The edge function with web-push, supabase-js and Deno replaced by fakes. No network.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const fake = src => "data:text/javascript," + encodeURIComponent(src);
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith("npm:web-push")) return { url: fake("export default globalThis.fakePush"), shortCircuit: true };
    if (spec.startsWith("npm:@supabase")) return { url: fake("export const createClient = () => globalThis.fakeDb"), shortCircuit: true };
    return next(spec, ctx);
  }
});

let tables, pushes, pushError, configError;
const CONFIG = { vapid: "pub.priv", cron_secret: "test-cron" };

function from(name) {
  const tests = []; let op = "select", rows = null, single = false;
  const q = {
    select: () => q, delete: () => { op = "delete"; return q; },
    insert: r => { op = "insert"; rows = r; return q; },
    eq: (k, v) => { tests.push(r => r[k] === v); return q; },
    in: (k, v) => { tests.push(r => v.includes(r[k])); return q; },
    gte: () => q, lt: () => { tests.push(() => false); return q; },
    maybeSingle: () => { single = true; return q; },
    then(done) {
      const hit = r => tests.every(t => t(r));
      if (op === "insert") tables[name].push(...rows);
      if (op === "delete") tables[name] = tables[name].filter(r => !hit(r));
      const data = tables[name].filter(hit);
      done({ data: single ? data[0] || null : data, error: null });
    }
  };
  return q;
}
globalThis.fakeDb = {
  from,
  rpc: async () => configError ? { data: null, error: { message: "secret detail" } } : { data: CONFIG, error: null },
  auth: { getUser: async t => t === "good" ? { data: { user: { id: "u1" } } } : { data: { user: null }, error: {} } }
};
globalThis.fakePush = {
  setVapidDetails() {},
  async sendNotification(s, body) { if (pushError) throw pushError; pushes.push([s.endpoint, JSON.parse(body)]); }
};
let handler;
globalThis.Deno = { env: { get: () => "x" }, serve: f => { handler = f; } };
await import("./index.ts");

const sub = (user_id, tz = "Asia/Kolkata") => ({ endpoint: "https://push.test/" + user_id, user_id, p256dh: "p", auth: "a", tz });
function reset() {
  tables = { push_subscriptions: [sub("u1")], push_log: [],
    console_state: [{ user_id: "u1", state: { events: [{ title: "CAT", when: "2026-12-26T09:00:00+05:30", allDay: true, kind: "exam" }] } }],
    inbox_items: [] };
  pushes = []; pushError = null; configError = false;
}
const post = async (body, headers = {}) => {
  const r = await handler(new Request("https://f.test", { method: "POST", headers, body: JSON.stringify(body) }));
  return [r.status, await r.json()];
};
const cron = { "x-cron-secret": "test-cron" };
function evening(t) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-25T20:05:00+05:30") });
  t.mock.method(console, "warn", () => {}); t.mock.method(console, "error", () => {});
  reset();
}

test("every POST needs its own credential", async t => {
  evening(t);
  assert.equal((await post({ action: "run" }))[0], 401);
  assert.equal((await post({ action: "run" }, { "x-cron-secret": "wrong" }))[0], 401);
  assert.equal((await post({ action: "test" }))[0], 401);
  assert.equal((await post({ action: "test" }, { authorization: "Bearer bad" }))[0], 401);
  assert.equal((await post({ action: "other" }))[0], 400);
  assert.equal((await post(null))[0], 400);
  assert.equal(pushes.length, 0);
});

test("a test goes only to the caller's own devices", async t => {
  evening(t);
  tables.push_subscriptions.push(sub("u2"));
  assert.deepEqual(await post({ action: "test" }, { authorization: "Bearer good" }), [200, { sent: 1 }]);
  assert.equal(pushes[0][0], "https://push.test/u1");
});

test("a reminder is sent once", async t => {
  evening(t);
  assert.deepEqual(await post({ action: "run" }, cron), [200, { sent: 1 }]);
  assert.deepEqual(await post({ action: "run" }, cron), [200, { sent: 0 }]);
});

test("one person's bad data does not stop the others", async t => {
  evening(t);
  tables.push_subscriptions.unshift(sub("u0"), sub("u2", "Not/AZone"));
  tables.console_state.unshift({ user_id: "u0", state: { events: "not a list" } },
    { user_id: "u2", state: tables.console_state[0].state });
  assert.deepEqual(await post({ action: "run" }, cron), [200, { sent: 2 }]);
});

test("a push outage is retried, a device that is gone is removed", async t => {
  evening(t);
  pushError = { statusCode: 503, message: "busy" };
  await post({ action: "run" }, cron);
  assert.equal(tables.push_log.length, 0);
  pushError = null;
  assert.deepEqual(await post({ action: "run" }, cron), [200, { sent: 1 }]);

  reset(); pushError = { statusCode: 410 };
  await post({ action: "run" }, cron);
  assert.equal(tables.push_subscriptions.length, 0);
  assert.equal(tables.push_log.length, 1);
});

test("server errors do not leak details", async t => {
  evening(t);
  configError = true;
  assert.deepEqual(await post({ action: "run" }, cron), [500, { error: "server error" }]);
});
