// node supabase/functions/reminders/plan.test.mjs
import assert from "node:assert/strict";
import { plan, local } from "./plan.js";

const TZ = "Asia/Kolkata";
const at = s => new Date(s);   // ISO with +05:30
const state = {
  settings: { wake: "08:40" },
  events: [
    { title: "CAT-2 — Sample", when: "2026-09-28T09:00:00+05:30", allDay: true, kind: "exam" },
    { title: "Club meet", when: "2026-09-28T17:30:00+05:30", allDay: false, kind: "personal" },
    { title: "Holiday", when: "2026-10-02T09:00:00+05:30", allDay: true, kind: "admin" }
  ],
  assignments: [
    { title: "Lab record", due: "2026-09-28T23:59:00+05:30", status: "todo" },
    { title: "Old report", due: "2026-09-28T10:00:00+05:30", status: "done" }
  ]
};

assert.deepEqual(local(at("2026-09-27T20:05:00+05:30"), TZ), { key: "2026-09-27", min: 20 * 60 + 5 });

// evening before: exam first, then by time
let r = plan(state, at("2026-09-27T20:05:00+05:30"), TZ, [], new Set());
assert.equal(r.length, 1);
assert.equal(r[0].rkey, "pm|2026-09-28");
assert.equal(r[0].title, "Exam tomorrow");
assert.equal(r[0].body, "CAT-2 — Sample · Club meet at 5:30pm · Lab record due");

// already sent -> nothing
assert.equal(plan(state, at("2026-09-27T21:00:00+05:30"), TZ, [], new Set(["pm|2026-09-28"])).length, 0);
// too late in the evening -> nothing
assert.equal(plan(state, at("2026-09-27T23:10:00+05:30"), TZ, [], new Set()).length, 0);

// morning of: not before wake time, then yes
assert.equal(plan(state, at("2026-09-28T08:30:00+05:30"), TZ, [], new Set()).length, 0);
r = plan(state, at("2026-09-28T08:45:00+05:30"), TZ, [], new Set());
assert.equal(r[0].rkey, "am|2026-09-28");
assert.equal(r[0].title, "Exam today");

// a day with nothing -> nothing
assert.equal(plan(state, at("2026-09-30T09:00:00+05:30"), TZ, [], new Set()).length, 0);

// inbox: once per item, only in waking hours
const inbox = [{ id: "a", title: "Quiz 3" }, { id: "b", title: "Form" }];
r = plan({}, at("2026-09-30T12:00:00+05:30"), TZ, inbox, new Set(["ib|a"]));
assert.equal(r.length, 1);
assert.deepEqual(r[0].rkey, ["ib|b"]);
assert.equal(r[0].title, "New date from your mail");
assert.equal(plan({}, at("2026-09-30T23:00:00+05:30"), TZ, inbox, new Set()).length, 0);

// month rollover for "tomorrow"
r = plan({ events: [{ title: "X", when: "2026-10-01T09:00:00+05:30", allDay: true }] },
  at("2026-09-30T20:30:00+05:30"), TZ, [], new Set());
assert.equal(r[0].rkey, "pm|2026-10-01");

console.log("plan: all tests pass");
