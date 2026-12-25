import test from "node:test";
import assert from "node:assert/strict";
import { merge, same } from "./sync.js";

const base = {
  theme: "auto", settings: { wake: "08:40", sleep: "23:00" },
  courses: [{ code: "ABC1001", name: "", diff: 3 }],
  tasks: [{ id: "a", text: "one", done: false }, { id: "b", text: "two", done: false }],
  log: { "2026-12-24": { studied: ["ABC1001"], gym: false } }
};
const edit = fn => { const x = structuredClone(base); fn(x); return x; };

test("equality ignores key order", () => {
  assert.ok(same({ a: 1, b: [{ x: 1, y: 2 }] }, { b: [{ y: 2, x: 1 }], a: 1 }));
  assert.ok(!same({ a: 1 }, { a: 1, b: undefined }));
  assert.ok(!same([1, 2], [2, 1]));
});

test("edits on two devices are both kept", () => {
  const phone = edit(s => { s.tasks.push({ id: "p", text: "phone" }); s.log["2026-12-24"].gym = true; });
  const laptop = edit(s => { s.tasks.push({ id: "l", text: "laptop" }); s.tasks[0].done = true;
    s.log["2026-12-24"].water = 2; s.settings.wake = "07:00"; s.courses[0].name = "Maths"; });
  for(const newer of [true, false]){
    const m = merge(base, phone, laptop, newer);
    assert.deepEqual(m.tasks.map(t => t.id), ["a", "b", "l", "p"]);
    assert.equal(m.tasks[0].done, true);
    assert.deepEqual(m.log["2026-12-24"], { studied: ["ABC1001"], gym: true, water: 2 });
    assert.equal(m.settings.wake, "07:00");
    assert.equal(m.courses[0].name, "Maths");
  }
});

test("a deletion holds, unless the other device edited that item", () => {
  const deleted = edit(s => { s.tasks.shift(); });
  assert.deepEqual(merge(base, deleted, edit(s => { s.theme = "dark"; }), true).tasks.map(t => t.id), ["b"]);
  const edited = edit(s => { s.tasks[0].text = "one, changed"; });
  assert.equal(merge(base, deleted, edited, true).tasks.find(t => t.id === "a").text, "one, changed");
});

test("the newer copy wins only for the same value", () => {
  const a = edit(s => { s.theme = "dark"; }), b = edit(s => { s.theme = "light"; });
  assert.equal(merge(base, a, b, true).theme, "dark");
  assert.equal(merge(base, a, b, false).theme, "light");
});
