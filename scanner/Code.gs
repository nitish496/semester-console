/**
 * Semester Console — Gmail scanner (Stage 3).
 *
 * Runs hourly inside YOUR Google account (script.google.com). It reads recent
 * mail, asks Gemini to pick out real deadlines / exams / quizzes / events, and
 * drops them in the console's Inbox, where you approve or ignore each one.
 * Nothing is added to your calendar on its own.
 *
 * Setup (once):
 *   1. Project Settings → Script Properties → add
 *        GEMINI_API_KEY  your key from aistudio.google.com
 *        CONSOLE_KEY     the connection key from the console (Setup → Gmail scanner)
 *      Optional:
 *        GEMINI_MODEL    optional; otherwise the newest Flash model is used
 *        GMAIL_QUERY     default below
 *   2. Run `setup` once (it asks for Gmail permission and adds the hourly trigger).
 *   3. Run `scanNow` to test; View → Executions shows what it did.
 *
 * Keys live only in Script Properties — never paste them into this file.
 * The two values below are the console's PUBLIC address and publishable key;
 * the connection key can only add inbox suggestions, nothing else.
 */

const SUPABASE_URL = "https://gcdpdndograpsyzdzanj.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_UaeLfZJoGyaVu4iVhmMUIQ_jBdOdMFK";

const DONE_LABEL = "console-scanned";
const DEFAULT_QUERY = "newer_than:3d -label:" + DONE_LABEL
  + " -category:promotions -category:social -in:chats -from:me";
const MAX_THREADS = 30;     // per run
const PER_CALL = 8;         // emails per Gemini request
const BODY_CHARS = 3500;    // of each email body sent to Gemini
const TZ = "Asia/Kolkata";

function setup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === "scanNow")
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("scanNow").timeBased().everyHours(1).create();
  label_();
  Logger.log("Hourly scan is on. Run scanNow once to test it.");
}

function scanNow() {
  const props = PropertiesService.getScriptProperties();
  const found = keys_(props.getProperties());
  const geminiKey = found.gemini, consoleKey = found.console;
  if (!consoleKey) throw new Error("No console key found. Add a script property CONSOLE_KEY with the sc_… key from the console.");
  if (!geminiKey) throw new Error("No Gemini key found. Add a script property GEMINI_API_KEY with your key from aistudio.google.com/apikey.");
  // tried in order; a model Google has retired (404) falls through to the next
  const models = [props.getProperty("GEMINI_MODEL"), "gemini-flash-latest", "gemini-3.8-flash"]
    .filter((m, i, a) => m && a.indexOf(m) === i);
  const query = props.getProperty("GMAIL_QUERY") || DEFAULT_QUERY;

  const threads = GmailApp.search(query, 0, MAX_THREADS);
  if (!threads.length) { Logger.log("Nothing new."); return; }

  const mails = threads.map(t => {
    const m = t.getMessages().pop();          // the latest message in the thread
    return {
      thread: t,
      id: m.getId(),
      from: m.getFrom(),
      subject: m.getSubject() || "(no subject)",
      date: Utilities.formatDate(m.getDate(), TZ, "yyyy-MM-dd HH:mm"),
      body: (m.getPlainBody() || "").replace(/\s+\n/g, "\n").slice(0, BODY_CHARS)
    };
  });

  let added = 0, scanned = 0;
  for (let i = 0; i < mails.length; i += PER_CALL) {
    const batch = mails.slice(i, i + PER_CALL);
    let items;
    try {
      items = extractAny_(batch, geminiKey, models);
    } catch (e) {
      // these mails stay unlabelled, so they are retried
      Logger.log("Gemini failed, will retry next hour: " + e.message);
      if (/HTTP /.test(e.message)) break;      // Gemini itself is unavailable
      continue;                                // only this batch was a problem; don't hold up the others
    }
    const byId = {};
    batch.forEach(m => byId[m.id] = m);
    const clean = items
      .filter(x => x && byId[x.msg_id] && x.title)
      .map(x => { x.due = validDue_(x.due); return x; })
      .map(x => ({
        msg_id: x.msg_id,
        title: String(x.title).slice(0, 160),
        kind: x.kind,
        due: x.due,
        all_day: x.all_day !== false || !x.due || x.due.length === 10,   // a bare date has no time to show
        course: String(x.course || "").toUpperCase().slice(0, 16),
        note: String(x.note || "").slice(0, 400),
        source: (byId[x.msg_id].from.replace(/<.*>/, "").trim() + " — " + byId[x.msg_id].subject).slice(0, 200)
      }));
    if (clean.length) added += submit_(consoleKey, clean);
    const lbl = label_();
    batch.forEach(m => m.thread.addLabel(lbl));
    scanned += batch.length;
  }
  Logger.log("Scanned " + scanned + " emails, " + added + " new suggestions.");
}

function extractAny_(batch, key, models) {
  let last;
  // retired (404) or busy (429/500/503): wait a moment, then try the next model
  for (const m of models) {
    try { return extract_(batch, key, m); }
    catch (e) {
      last = e;
      if (!/HTTP (404|429|500|503)/.test(e.message)) throw e;
      if (!/HTTP 404/.test(e.message)) Utilities.sleep(2000);
    }
  }
  throw last;
}

function extract_(batch, key, model) {
  const today = Utilities.formatDate(new Date(), TZ, "EEEE, yyyy-MM-dd");
  const prompt =
    "You read a university student's email (VIT-AP, India, timezone Asia/Kolkata). Today is " + today + ".\n"
    + "From the emails below, list only things the student must act on or attend that have a date: "
    + "exams, quizzes, assignment or form deadlines, registrations, and important events or holidays "
    + "(\"no classes\" days count). Skip newsletters, marketing, receipts, OTPs and anything already past.\n"
    + "One item per distinct deadline. title: short and specific, e.g. \"CAT-2 — Data Structures\" or "
    + "\"Submit internship form\". due: ISO 8601; use YYYY-MM-DD and all_day=true when no time is given, else "
    + "YYYY-MM-DDTHH:MM:00+05:30 and all_day=false. course: a course code like ABC1001 if one is mentioned, else \"\". "
    + "note: one short line (room, what to bring, link name). msg_id: copy the id of the email it came from.\n"
    + "Return {\"items\": []} if nothing qualifies.\n\n"
    + batch.map(m => "=== EMAIL id=" + m.id + "\nFrom: " + m.from + "\nDate: " + m.date
        + "\nSubject: " + m.subject + "\n\n" + m.body).join("\n\n");

  const schema = {
    type: "OBJECT",
    properties: {
      items: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            msg_id: { type: "STRING" },
            title: { type: "STRING" },
            kind: { type: "STRING", enum: ["exam", "deadline", "quiz", "event", "notice"] },
            due: { type: "STRING" },
            all_day: { type: "BOOLEAN" },
            course: { type: "STRING" },
            note: { type: "STRING" }
          },
          required: ["msg_id", "title", "kind", "due", "all_day"]
        }
      }
    },
    required: ["items"]
  };

  const res = UrlFetchApp.fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent",
    {
      method: "post",
      contentType: "application/json",
      headers: { "x-goog-api-key": key },
      muteHttpExceptions: true,
      payload: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, responseMimeType: "application/json", responseSchema: schema }
      })
    });
  if (res.getResponseCode() !== 200) throw new Error("HTTP " + res.getResponseCode() + " " + res.getContentText().slice(0, 300));
  const body = JSON.parse(res.getContentText());
  const text = body.candidates && body.candidates[0] && body.candidates[0].content
    && body.candidates[0].content.parts && body.candidates[0].content.parts[0].text;
  // blocked or cut short is not the same as "nothing found"
  if (!text) throw new Error("no answer (" + ((body.candidates && body.candidates[0] && body.candidates[0].finishReason)
    || (body.promptFeedback && body.promptFeedback.blockReason) || "empty") + ")");
  const out = JSON.parse(text);
  return Array.isArray(out.items) ? out.items : [];
}

function submit_(consoleKey, items) {
  const res = UrlFetchApp.fetch(SUPABASE_URL + "/rest/v1/rpc/submit_inbox", {
    method: "post",
    contentType: "application/json",
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY },
    muteHttpExceptions: true,
    payload: JSON.stringify({ p_token: consoleKey, p_items: items })
  });
  if (res.getResponseCode() !== 200) throw new Error("Console refused: HTTP " + res.getResponseCode() + " " + res.getContentText().slice(0, 300));
  return Number(res.getContentText()) || 0;
}

/* a real calendar date, or null — a bad date must never sink the whole batch.
   A time without a zone means Indian time; the database would read it as UTC. */
function validDue_(s) {
  s = String(s || "");
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  if (d.getFullYear() !== +m[1] || d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[3]) return null;
  const t = /^[T ](\d{2}:\d{2})(:\d{2})?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s.slice(10));
  if (!t) return m[0];
  s = m[0] + "T" + t[1] + (t[2] || ":00") + (t[3] || "+05:30");
  return isNaN(new Date(s).getTime()) ? m[0] : s;
}

/* Finds the two keys by their shape, so it still works if a key was pasted
   into the name box or the names are misspelt: sc_… is the console key,
   AIza… or AQ.… is the Gemini key. The proper names win when present. */
function keys_(all) {
  let gemini = String(all.GEMINI_API_KEY || "").trim(), cons = String(all.CONSOLE_KEY || "").trim();
  Object.keys(all).forEach(k => [k, all[k]].forEach(v => {
    v = String(v || "").trim();
    if (!/^sc_[0-9a-f]{20,}$/.test(cons) && /^sc_[0-9a-f]{20,}$/.test(v)) cons = v;
    if (!/^(AIza|AQ\.)/.test(gemini) && /^(AIza|AQ\.)[\w.-]{20,}$/.test(v)) gemini = v;
  }));
  return { gemini: gemini, console: cons };
}

function label_() {
  return GmailApp.getUserLabelByName(DONE_LABEL) || GmailApp.createLabel(DONE_LABEL);
}
