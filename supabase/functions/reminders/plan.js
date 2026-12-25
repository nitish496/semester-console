/* What to notify, right now, for one user. Pure: no network, no database, so
   it can be tested on its own (see plan.test.mjs).

   state    the console's synced state (settings, events, assignments)
   now      a Date
   tz       the device's IANA time zone, e.g. "Asia/Kolkata"
   inbox    new inbox_items rows [{id,title,due}]
   sent     Set of reminder keys already sent

   Returns [{rkey, title, body, url, tag}]:
     · morning, from your wake time for 3 hours: what is on today
     · evening, 8–11pm: what is on tomorrow
     · the Gmail scanner found new dates (8am–10:30pm only) */

const EVENING = 20 * 60, WINDOW = 180;
const m2n = t => { const p = String(t || "0:0").split(":"); return (+p[0] || 0) * 60 + (+p[1] || 0); };

export function local(d, tz) {
  const p = {};
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(d).forEach(x => { p[x.type] = x.value; });
  return { key: p.year + "-" + p.month + "-" + p.day, min: (+p.hour % 24) * 60 + (+p.minute) };
}

function nextDay(k) {
  const [y, m, d] = k.split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + 1));
  return x.toISOString().slice(0, 10);
}

function clock(min) {
  const h = Math.floor(min / 60), mi = min % 60, ap = h < 12 ? "am" : "pm", hh = h % 12 || 12;
  return hh + (mi ? ":" + String(mi).padStart(2, "0") : "") + ap;
}

/* everything dated on local day `k`, earliest first */
function on(state, k, tz) {
  const out = [];
  (state.events || []).forEach(e => {
    const d = new Date(e && e.when); if (!e || isNaN(d.getTime())) return;
    const l = local(d, tz); if (l.key !== k) return;
    out.push({ t: e.allDay ? -1 : l.min, s: e.title + (e.allDay ? "" : " at " + clock(l.min)), exam: e.kind === "exam" });
  });
  (state.assignments || []).forEach(a => {
    if (!a || a.status === "done" || !a.due) return;
    const d = new Date(a.due); if (isNaN(d.getTime())) return;
    const l = local(d, tz); if (l.key !== k) return;
    out.push({ t: l.min, s: a.title + " due" + (l.min >= 23 * 60 + 59 ? "" : " " + clock(l.min)), exam: false });
  });
  return out.sort((a, b) => (b.exam - a.exam) || (a.t - b.t));
}

function list(items) {
  const shown = items.slice(0, 3).map(x => x.s);
  return shown.join(" · ") + (items.length > 3 ? " · +" + (items.length - 3) + " more" : "");
}

export function plan(state, now, tz, inbox, sent) {
  tz = tz || "Asia/Kolkata";
  try { local(now, tz); } catch (e) { tz = "Asia/Kolkata"; }   // not a zone this runtime knows
  sent = sent || new Set();
  const out = [], L = local(now, tz), st = (state && state.settings) || {};
  const wake = m2n(st.wake || "08:00");

  if (L.min >= wake && L.min < wake + WINDOW && !sent.has("am|" + L.key)) {
    const items = on(state || {}, L.key, tz);
    if (items.length) out.push({ rkey: "am|" + L.key, tag: "today",
      title: items.some(x => x.exam) ? "Exam today" : "Today", body: list(items), url: "/#ev" });
  }

  const tmr = nextDay(L.key);
  if (L.min >= EVENING && L.min < EVENING + WINDOW && !sent.has("pm|" + tmr)) {
    const items = on(state || {}, tmr, tz);
    if (items.length) out.push({ rkey: "pm|" + tmr, tag: "tomorrow",
      title: items.some(x => x.exam) ? "Exam tomorrow" : "Tomorrow", body: list(items), url: "/#ev" });
  }

  const fresh = (inbox || []).filter(x => x && x.id && !sent.has("ib|" + x.id));
  if (fresh.length && L.min >= 8 * 60 && L.min < 22 * 60 + 30) {
    out.push({ rkey: fresh.map(x => "ib|" + x.id), tag: "inbox",
      title: fresh.length === 1 ? "New date from your mail" : fresh.length + " new dates from your mail",
      body: fresh.slice(0, 3).map(x => x.title).join(" · ") + (fresh.length > 3 ? " · …" : "") + " — tap to review",
      url: "/#today" });
  }
  return out;
}
