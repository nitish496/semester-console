// The scanner with Google's services replaced by fakes. No network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SRC = fs.readFileSync(new URL("./Code.gs", import.meta.url), "utf8");
const KEYS = { GEMINI_API_KEY: "test-gemini", CONSOLE_KEY: "test-console" };

/* answers: one per Gemini request, either items or a raw response body */
function run(mailCount, answers) {
  const sent = [], labelled = [];
  const reply = (code, body) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(body) });
  const ctx = vm.createContext({
    Logger: { log() {} },
    Utilities: { formatDate: () => "2026-12-25", sleep() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperties: () => KEYS, getProperty: k => KEYS[k] || null }) },
    GmailApp: {
      getUserLabelByName: () => ({}),
      search: () => Array.from({ length: mailCount }, (_, i) => ({
        addLabel: () => labelled.push("m" + i),
        getMessages: () => [{ getId: () => "m" + i, getFrom: () => "Office <a@example.test>", getSubject: () => "S",
          getDate: () => new Date(), getPlainBody: () => "body" }]
      }))
    },
    UrlFetchApp: {
      fetch(url, opt) {
        if (url.includes("submit_inbox")) { sent.push(...JSON.parse(opt.payload).p_items); return reply(200, 1); }
        const a = answers.shift();
        return Array.isArray(a)
          ? reply(200, { candidates: [{ content: { parts: [{ text: JSON.stringify({ items: a }) }] } }] })
          : reply(a.status || 200, a);
      }
    }
  });
  vm.runInContext(SRC, ctx);
  ctx.scanNow();
  return { sent, labelled };
}
const item = o => Object.assign({ msg_id: "m0", title: "Quiz", kind: "quiz", due: "2026-12-30", all_day: true }, o);

test("a time without a zone is Indian time", () => {
  const dues = ["2026-12-30T14:00:00", "2026-12-30 14:00", "2026-12-30T14:00:00+05:30", "2026-12-30T08:30:00Z"];
  const { sent } = run(1, [dues.map(due => item({ due, all_day: false }))]);
  sent.forEach(x => {
    assert.match(x.due, /(Z|\+05:30)$/);     // without one the database reads UTC
    assert.equal(new Date(x.due).toISOString(), "2026-12-30T08:30:00.000Z");
    assert.equal(x.all_day, false);
  });
});

test("a date without a usable time is an all-day item, and a bad date is no date", () => {
  const { sent } = run(1, [["2026-12-30", "2026-12-30T25:00:00", "2026-02-31", "soon"].map(due => item({ due, all_day: false }))]);
  assert.deepEqual(sent.map(x => x.due), ["2026-12-30", "2026-12-30", null, null]);
  assert.ok(sent.every(x => x.all_day === true));
});

test("mail Gemini gave no answer for is retried, and does not hold up the rest", () => {
  const { sent, labelled } = run(9, [{ candidates: [{ finishReason: "MAX_TOKENS" }] }, [item({ msg_id: "m8" })]]);
  assert.deepEqual(labelled, ["m8"]);
  assert.equal(sent.length, 1);
});

test("nothing is labelled while Gemini is down", () => {
  const down = { status: 503 };
  assert.deepEqual(run(9, [down, down, down, down]).labelled, []);
});

test("mail with nothing in it is labelled, and unknown message ids are dropped", () => {
  const { sent, labelled } = run(2, [[item({ msg_id: "invented" })]]);
  assert.deepEqual(labelled, ["m0", "m1"]);
  assert.deepEqual(sent, []);
});
