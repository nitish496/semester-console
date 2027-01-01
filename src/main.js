import './style.css';
import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './config.js';
import { merge, same } from './sync.js';
import SCANNER_CODE from '../scanner/Code.gs?raw';   // shown in Setup to copy into Apps Script; public values only

(function(){
"use strict";

const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

/* ============================ timetable + gym split ============================
   The personal schedule lives in the synced state (S.timetable, S.gym), not
   in this file: once deployed, this JavaScript is public to anyone who opens
   the site, while the state sits behind the sign-in.
   S.timetable: [{d:0=Sun..6=Sat, s:"HH:MM", e:"HH:MM", c:course, slot, room, t:"theory"|"lab"}]
   S.gym:       seven names, Sunday first; "Rest" means no gym that day. */
const REST_WEEK = ["Rest","Rest","Rest","Rest","Rest","Rest","Rest"];

const DAYS  = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
const DAYS3 = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
const MONS  = ["January","February","March","April","May","June","July","August","September","October","November","December"];

const DEFAULTS = {
  v: 2,
  courses: [],          // {code,name,diff,exam} — comes from your synced data
  timetable: [],        // see REST_WEEK above
  gym: REST_WEEK.slice(),
  settings: {
    wake:"08:40", sleep:"23:00",
    breakfastMins:20, walkMins:20,   // right after waking, before anything else
    gymLate:["18:20","19:40"],    // days that run to ~6pm
    gymEarly:["17:30","19:00"],   // days that finish earlier or have no class
    lateAfter:"17:00",            // a class ending at/after this makes it a "late" day
    freshenMins:30, messMins:40, messRest:"19:30",
    studyMax:150, studyMin:45,
    review:true, reviewStart:"21:15", reviewMins:40,
    readMins:20, dsaMins:45,
    waterTargetL:3, stepsTarget:10000,
    lunch:["13:00","14:00"], travel:10
  },
  tasks: [],        // {id,text,course,date,done,ts}
  events: [],       // {id,title,when(ISO),kind,note,allDay}
  assignments: [],  // {id,title,course,due,prio,status,est,prog,notes}
  log: {},          // "YYYY-MM-DD": {focus:"CODE", pinned:bool, studied:["CODE"]}
  dismissedSuggestionIds: [],  // ids of inbox-derived event suggestions the user deleted — never resurrect them
  attendance: {base:{}, marks:{}},   // see PARTS.att
  reviews: {},      // see PARTS.review
  dsaDay: 1,        // sprint days COMPLETED. Self-paced, so it is a counter, never derived from the date
  theme: "auto",
  updatedAt: 0
};

/* ============================ utils ============================ */
const $  = (s,r)=> (r||document).querySelector(s);
const $$ = (s,r)=> Array.from((r||document).querySelectorAll(s));
const pad = n => String(n).padStart(2,"0");
const esc = s => String(s==null?"":s).replace(/[&<>"']/g, m => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2,7);

const m2n = t => { const p=String(t||"0:0").split(":"); return (+p[0]||0)*60 + (+p[1]||0); };      // "14:30" -> 870
const n2m = n => pad(Math.floor(n/60)%24)+":"+pad(Math.round(n)%60);                                // 870 -> "14:30"
const h12 = n => { const h=Math.floor(n/60)%24, mi=n%60; const ap=h<12?"am":"pm"; const hh=h%12===0?12:h%12; return hh+(mi?":"+pad(mi):"")+ap; };
const dur = n => n>=60 ? (n%60 ? Math.floor(n/60)+"h "+(n%60)+"m" : Math.floor(n/60)+"h") : n+"m";

const key  = d => d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate());
const fromKey = k => { const p=k.split("-"); return new Date(+p[0], +p[1]-1, +p[2]); };
const addDays = (d,n) => { const x=new Date(d); x.setDate(x.getDate()+n); return x; };
const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const daysBetween = (a,b) => Math.round((startOfDay(b)-startOfDay(a))/86400000);

function ordinal(n){ const s=["th","st","nd","rd"], v=n%100; return n+(s[(v-20)%10]||s[v]||s[0]); }

/* ============================ state ============================ */
const LSK = "semester-console-v1";
let S = null, user = null, saveTimer = null, syncState = "local", syncing = null, started = false;

/* The cloud copy this device last agreed on: {uid, rev, state}. rev is the
   row's updated_at, null when there is no row yet, undefined when the cloud
   has not been reached. It is stored next to the state, always as a pair. */
const BSK = LSK + "-base";
let BASE = null, baseJSON = "";
function setBase(b){ BASE = b; baseJSON = b ? JSON.stringify(b) : ""; }

function clone(o){ return JSON.parse(JSON.stringify(o)); }

function migrate(raw){
  const st = Object.assign(clone(DEFAULTS), raw||{});
  if(raw && !(raw.v >= 2)) st.v = 1;
  st.settings = Object.assign(clone(DEFAULTS.settings), (raw&&raw.settings)||{});
  st.courses = (Array.isArray(st.courses) ? st.courses : [])
    .filter(c => c && c.code)
    .map(c => Object.assign({code:"", name:"", diff:3, exam:""}, c));
  st.timetable = (Array.isArray(st.timetable) ? st.timetable : [])
    .filter(x => x && typeof x.d === "number" && x.s && x.e);
  st.gym = (Array.isArray(st.gym) && st.gym.length === 7) ? st.gym.map(n => String(n || "Rest")) : REST_WEEK.slice();
  const items = a => (Array.isArray(a) ? a : []).filter(x => x && typeof x === "object");
  st.tasks = items(st.tasks);
  st.assignments = items(st.assignments);
  st.events = items(st.events);
  st.log = st.log && typeof st.log==="object" ? st.log : {};
  st.dismissedSuggestionIds = Array.isArray(st.dismissedSuggestionIds) ? st.dismissedSuggestionIds : [];
  const at = st.attendance && typeof st.attendance === "object" ? st.attendance : {};
  st.attendance = {
    base: at.base && typeof at.base === "object" ? at.base : {},
    marks: at.marks && typeof at.marks === "object" ? at.marks : {}
  };
  st.reviews = st.reviews && typeof st.reviews === "object" && !Array.isArray(st.reviews) ? st.reviews : {};
  st.dsaDay = Math.max(0, Math.min(91, +st.dsaDay || 0));
  // one-time bump: anyone still on the old shipped default wake time (or who never had the
  // field at all) picks up the new real wake time — but a wake time he deliberately changed
  // to something else of his own is left alone. Version 2 means the bump has happened,
  // so 07:30 can be chosen again.
  if(st.v < 2 && st.settings.wake === "07:30") st.settings.wake = "08:40";
  st.v = 2;
  return st;
}

function readLocal(k){
  try{ const r = localStorage.getItem(k || LSK); return r ? JSON.parse(r) : null; }catch(e){ return null; }
}
function writeLocal(){
  try{
    if(baseJSON) localStorage.setItem(BSK, baseJSON); else localStorage.removeItem(BSK);
    localStorage.setItem(LSK, JSON.stringify(S));
  }catch(e){
    try{ localStorage.removeItem(BSK); }catch(e2){}   // never leave a base that belongs to another state
  }
}

function setSync(s, label){
  syncState = s;
  const chip = $("#sync"); if(!chip) return;
  chip.dataset.s = s;
  $("#synctxt").textContent = label;
}

/* Every edit lands in localStorage immediately (so nothing is lost offline or
   on a tab close), then is pushed to Supabase after a short debounce. The
   whole console is one JSON document in one row per user — the same shape
   the app always had, so migrate(), backup and restore keep working as-is. */
function save(){
  S.updatedAt = Date.now();
  writeLocal();
  if(!user){ setSync("local","On this device"); return; }
  setSync("saving","Saving");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(pushRemote, 900);
}

const unsynced = () => !BASE || BASE.rev == null || S.updatedAt !== BASE.state.updatedAt;

/* one request in flight at a time; a caller that arrives late waits for it */
function exclusive(fn){
  if(syncing) return syncing;
  syncing = fn().finally(() => { syncing = null; });
  return syncing;
}

async function pullRemote(){
  const { data, error } = await sb.from("console_state").select("state,updated_at").eq("user_id", user.id).maybeSingle();
  if(error) throw error;
  return data;
}

/* Takes in the cloud row. Edits made here since the last sync are merged into
   it, never thrown away; without any, the cloud copy is simply used. */
function adopt(row){
  if(!row){ setBase({uid:user.id, rev:null, state:migrate(null)}); writeLocal(); return; }
  const theirs = migrate(row.state), tT = theirs.updatedAt || 0, mT = S.updatedAt || 0;
  // no base: this device last ran a version that did not keep one
  const edited = BASE ? mT !== BASE.state.updatedAt : mT > tT;
  if(edited){
    const m = migrate(merge(BASE ? BASE.state : migrate(null), S, theirs, mT >= tT));
    m.updatedAt = tT;
    if(!same(m, theirs)) m.updatedAt = Math.max(Date.now(), tT + 1);
    S = m;
  } else S = clone(theirs);
  setBase({uid:user.id, rev:row.updated_at, state:theirs});
  writeLocal(); applyTheme(); renderSoon();
}

/* Writes only over the copy this device has seen (updated_at still equals our
   rev). If another device got there first, take its changes in and try again. */
async function pushOnce(){
  for(let i = 0; i < 4; i++){
    if(!BASE || BASE.rev === undefined) adopt(await pullRemote());
    if(!unsynced()) return;
    const sent = clone(S), row = { state: sent, updated_at: new Date().toISOString() };
    const q = BASE.rev === null
      ? sb.from("console_state").insert(Object.assign({ user_id: user.id }, row))
      : sb.from("console_state").update(row).eq("user_id", user.id).eq("updated_at", BASE.rev);
    const { data, error } = await q.select("updated_at");
    if(error && error.code !== "23505") throw error;      // 23505: another device made the row first
    if(!error && data.length){
      setBase({uid:user.id, rev:data[0].updated_at, state:sent});
      writeLocal();
      return;
    }
    adopt(await pullRemote());
  }
  throw new Error("other devices kept saving");
}

function syncFailed(err){
  console.warn("Sync failed — kept on this device, retrying:", err && err.message);
  // the server answered, so it is not the connection
  setSync("local", err && err.code ? "Sync error · saved here" : "Offline · saved here");
  clearTimeout(saveTimer);
  if(unsynced()) saveTimer = setTimeout(pushRemote, 8000);
}

async function pushRemote(){
  if(syncing) await syncing;
  if(!user || !unsynced()) return;
  await exclusive(async function(){
    try{
      await pushOnce();
      if(!unsynced()) setSync("saved","Synced");          // else an edit made meanwhile has its own timer
    }catch(err){ syncFailed(err); }
  });
}

/* Coming back to the tab (e.g. after using the phone): take in what changed in
   the cloud. Skipped while an edit is still on its way up or a modal is open,
   so a pull can never disturb something you are in the middle of. */
async function refreshFromRemote(){
  if(!user || syncState === "saving" || syncing || !$("#scrim").hidden) return;
  await exclusive(async function(){
    try{
      const row = await pullRemote();
      if(!row || !BASE || row.updated_at !== BASE.rev) adopt(row);
      if(unsynced()) await pushOnce();                    // edits made while offline still need to go up
      if(!unsynced()) setSync("saved","Synced");
    }catch(e){ syncFailed(e); }
  });
}

/* pulls the Gmail-derived suggestions (a hardcoded snapshot, refreshed daily by a
   scheduled Routine, same technique as the AI feed) into real events — once. A
   suggestion the user already has, or already dismissed, is never re-added. */
function mergeInboxEvents(){
  const src = (typeof GMAIL_SUGGESTED_EVENTS !== "undefined" && Array.isArray(GMAIL_SUGGESTED_EVENTS)) ? GMAIL_SUGGESTED_EVENTS : [];
  if(!src.length) return false;
  let changed = false;
  const byId = {}; (S.events||[]).forEach(function(e){ if(e && e.id) byId[e.id] = e; });
  const dismissed = {}; (S.dismissedSuggestionIds||[]).forEach(function(id){ dismissed[id] = true; });
  src.forEach(function(sug){
    if(!sug || !sug.id || dismissed[sug.id]) return;
    const existing = byId[sug.id];
    if(existing){
      /* already merged on an earlier day — do not touch anything the user may
         have edited, but a metadata flag like "pin" (added to a suggestion
         after it was already merged) still needs to reach it. */
      const wantPin = sug.pin === true;
      if(!!existing.pin !== wantPin){ existing.pin = wantPin; changed = true; }
      return;
    }
    S.events.push({id:sug.id, title:String(sug.title||"Untitled"), when:sug.when,
      kind:sug.kind||"deadline", note:sug.note||"", allDay: sug.allDay !== false,
      suggested:true, pin: sug.pin === true});
    byId[sug.id] = true;
    changed = true;
  });
  return changed;
}

async function boot(){
  const mcss = document.createElement("style");
  mcss.textContent = Object.keys(window.PARTS||{}).map(n=>(window.PARTS[n].css||"")).join("\n");
  document.head.appendChild(mcss);
  S = migrate(readLocal());      // the gate needs a theme before anyone signs in
  applyTheme();
  wireGate();
  let session = null, failed = false;
  try{ const r = await sb.auth.getSession(); session = r.data.session; failed = !!r.error && r.error.name === "AuthRetryableFetchError"; }catch(e){ failed = true; }
  if(!session){
    showGate();
    if(failed){   // still signed in, but the session could not be renewed
      $("#gate-err").textContent = "Can’t reach the server to renew your sign-in. This page reloads when you’re back online.";
      window.addEventListener("online", () => { if(!user) location.reload(); });
    }
    return;
  }
  await startWithUser(session.user);
}

/* Brings this device and the cloud together. A first sign-in (no row yet)
   uploads whatever is on this device, so nothing is left behind. */
async function startWithUser(u){
  user = u;
  hideGate();
  setSync("saving","Syncing");
  let local = readLocal(), base = readLocal(BSK);
  if(base && base.uid !== u.id){ local = null; base = null; }   // someone else's console
  if(base) base.state = migrate(base.state);
  S = migrate(local);
  // a device with nothing on it yet: whatever is added before the cloud answers is new
  setBase(base || (local ? null : {uid:u.id, rev:undefined, state:migrate(null)}));
  applyTheme();
  if(local) render();       // don't wait for the network to show what is already here
  let failed = null;
  await exclusive(async function(){
    try{ adopt(await pullRemote()); }
    catch(e){ failed = e || new Error("unreachable"); }
  });
  if(mergeInboxEvents()) S.updatedAt = Date.now();
  writeLocal();
  applyTheme();
  if(local) renderSoon(); else render();
  // a notification tap opens e.g. /#ev — land on that tab
  const hashTab = location.hash.slice(1);
  if(TAB_KEYS.indexOf(hashTab) >= 0){ go(hashTab); history.replaceState(null, "", location.pathname); }
  window.PARTS.inbox.load();
  window.PARTS.push.boot();
  if(!started){ started = true; tick(); setInterval(tick, 30000); setInterval(window.PARTS.inbox.load, 10*60*1000); }
  if(failed) syncFailed(failed);                          // keeps trying; this device's copy is on screen
  else if(unsynced()) pushRemote();
  else setSync("saved","Synced");
}

/* ---------- sign-in gate ---------- */
function showGate(){
  document.body.classList.remove("booting");
  document.body.classList.add("locked");
  $("#gate").hidden = false;
  setTimeout(()=>{ const e = $("#g-email"); if(e) e.focus(); }, 30);
}
function hideGate(){
  document.body.classList.remove("booting","locked");
  $("#gate").hidden = true;
}
function wireGate(){
  const f = $("#gateform");
  if(!f || f.dataset.wired) return;
  f.dataset.wired = "1";
  f.addEventListener("submit", async function(ev){
    ev.preventDefault();
    const btn = $("#g-go"), err = $("#gate-err");
    err.textContent = ""; btn.disabled = true; btn.textContent = "Signing in…";
    let res;
    try{ res = await sb.auth.signInWithPassword({ email: $("#g-email").value.trim(), password: $("#g-pass").value }); }
    catch(e){ res = { error: e }; }
    btn.disabled = false; btn.textContent = "Sign in";
    if(res.error){
      const m = String(res.error.message || "");
      err.textContent = /invalid login/i.test(m) ? "That email and password don’t match."
        : /fetch|network|failed/i.test(m) ? "Can’t reach the server. Check your connection and try again."
        : m;
      return;
    }
    $("#g-pass").value = "";
    await startWithUser(res.data.user);
  });
}

/* Clearing this device's copy on sign-out matters on a lab or borrowed
   machine — but never while edits are still unsynced, or they'd be lost. */
async function doSignOut(){
  clearTimeout(saveTimer);
  if(unsynced()) await pushRemote();
  if(unsynced()){ toast("Not signed out: some edits haven’t synced yet. Try again once you’re online."); return; }
  const u = user;
  user = null;                                   // the listener below must not reload before we are done
  const { error } = await sb.auth.signOut();
  if(error){ user = u; toast("Not signed out: couldn’t reach the server. Try again once you’re online."); return; }
  try{ localStorage.removeItem(LSK); localStorage.removeItem(BSK); }catch(e){}
  await window.PARTS.push.forget();              // no more of your deadlines on this device
  location.reload();
}

sb.auth.onAuthStateChange(function(event){
  if(event === "SIGNED_OUT" && user){ user = null; location.reload(); }   // signed out in another tab
});
document.addEventListener("visibilitychange", function(){
  if(document.visibilityState === "visible"){ refreshFromRemote(); window.PARTS.inbox.load(); }
});
window.addEventListener("online", refreshFromRemote);

/* ============================ derived: courses, urgency ============================ */
function course(code){ return S.courses.find(c=>c.code===code) || {code:code,name:"",diff:3,exam:""}; }
function cname(code){ const c=course(code); return c.name && c.name.trim() ? c.name.trim() : code; }
function cshort(code){ const c=course(code); const n=(c.name||"").trim(); return n ? n : code; }

function urgency(a, now){
  if(a.status === "done") return {k:"done", days:0, label:"Done"};
  if(!a.due) return {k:"none", days:999, label:"No date"};
  const due = new Date(a.due);
  const ms = due - now;
  const d = daysBetween(now, due);
  if(ms < 0) return {k:"overdue", days:d, label: d===0 ? "Overdue" : Math.abs(d)+"d late"};
  if(d === 0) return {k:"soon", days:0, label:"Today " + h12(due.getHours()*60+due.getMinutes())};
  if(d === 1) return {k:"soon", days:1, label:"Tomorrow"};
  if(d <= 3)  return {k:"soon", days:d, label:"In "+d+" days"};
  return {k:"ok", days:d, label:"In "+d+" days"};
}
function openAsn(){ return S.assignments.filter(a=>a.status!=="done"); }

let SIM = null;   // forward simulation used by the week view so it plans ahead instead of repeating one subject
function lastStudied(code, before){
  let best = null;
  if(SIM && SIM[code] && SIM[code] <= before) best = SIM[code];
  Object.keys(S.log).forEach(k=>{
    const l = S.log[k];
    if(l && Array.isArray(l.studied) && l.studied.indexOf(code)>=0){
      const d = fromKey(k);
      if(d <= before && (!best || d > best)) best = d;
    }
  });
  return best;
}

/* ============================ derived: the day plan ============================ */
function classesOn(date){
  return (S.timetable || []).filter(x=>x.d===date.getDay())
           .map(x=>Object.assign({},x,{sn:m2n(x.s), en:m2n(x.e)}))
           .sort((a,b)=>a.sn-b.sn);
}

function overlaps(a1,a2,b1,b2){ return a1 < b2 && b1 < a2; }

function lateDay(date){
  const cls = classesOn(date);
  if(!cls.length) return false;
  return cls[cls.length-1].en >= m2n(S.settings.lateAfter || "17:00");
}

function gymOn(date){
  const g = {n: (S.gym || REST_WEEK)[date.getDay()] || "Rest"};
  if(g.n === "Rest") return null;
  const late = lateDay(date);
  const w = late ? (S.settings.gymLate || ["18:20","19:40"]) : (S.settings.gymEarly || ["17:30","19:00"]);
  let sn = m2n(w[0]), en = m2n(w[1]);
  const mins = Math.max(30, en - sn);
  // never let the gym block sit on top of a class — push it past the one it collides with
  const cls = classesOn(date);
  let guard = 0;
  while(guard++ < 12){
    const hit = cls.find(c => overlaps(sn, sn+mins, c.sn-5, c.en+5));
    if(!hit) break;
    sn = hit.en + 30;
  }
  return {name:g.n, sn:sn, en:sn+mins, late:late};
}

/* breakfast, then a walk — right after waking, before anything else */
function morningOn(date){
  const st = S.settings;
  const bm = +st.breakfastMins || 0, wm = +st.walkMins || 0;
  const out = [];
  let cur = m2n(st.wake);
  if(bm > 0){ out.push({kind:"care", sn:cur, en:cur + bm, name:"Breakfast"}); cur += bm; }
  if(wm > 0){ out.push({kind:"care", sn:cur, en:cur + wm, name:"Walk"}); cur += wm; }
  return out;
}

/* freshen up, then mess — anchored to whenever the gym actually finished */
function eveningOn(date){
  const st = S.settings, gym = gymOn(date);
  const fm = +st.freshenMins || 0, mm = +st.messMins || 40;
  const out = [];
  if(gym){
    if(fm > 0) out.push({kind:"care", sn:gym.en, en:gym.en + fm, name:"Freshen up"});
    const ms = gym.en + fm;
    out.push({kind:"meal", sn:ms, en:ms + mm, name:"Mess"});
  } else {
    const ms = m2n(st.messRest || "19:30");
    out.push({kind:"meal", sn:ms, en:ms + mm, name:"Mess"});
  }
  return out;
}

function freeWindows(date){
  const cls = classesOn(date);
  const gym = gymOn(date);
  const tv = +S.settings.travel || 0;
  const busy = cls.map(c=>[c.sn - tv, c.en + tv]);
  if(gym) busy.push([gym.sn-10, gym.en]);
  morningOn(date).forEach(m=>busy.push([m.sn, m.en]));
  eveningOn(date).forEach(e=>busy.push([e.sn, e.en + 5]));
  busy.push([m2n(S.settings.lunch[0]), m2n(S.settings.lunch[1])]);
  busy.sort((a,b)=>a[0]-b[0]);

  const lo = m2n(S.settings.wake), hi = m2n(S.settings.sleep) - 30;
  const merged = [];
  busy.forEach(b=>{
    const last = merged[merged.length-1];
    if(last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]);
    else merged.push([b[0], b[1]]);
  });
  const out = []; let cur = lo;
  merged.forEach(b=>{
    if(b[0] > cur) out.push([cur, Math.min(b[0], hi)]);
    cur = Math.max(cur, b[1]);
  });
  if(cur < hi) out.push([cur, hi]);
  return out.filter(w => w[1]-w[0] >= 30);
}

function studyBlock(date){
  const wins = freeWindows(date);
  const min = +S.settings.studyMin || 45, max = +S.settings.studyMax || 150;
  const ok = wins.filter(w => w[1]-w[0] >= min);
  if(!ok.length) return null;
  // morning first (settings said: deep work before classes), else the longest window
  const morning = ok.filter(w => w[0] < 13*60).sort((a,b)=>(b[1]-b[0])-(a[1]-a[0]))[0];
  const w = morning || ok.slice().sort((a,b)=>(b[1]-b[0])-(a[1]-a[0]))[0];
  const len = Math.min(max, w[1]-w[0] - (w[1]-w[0] > max+20 ? 0 : 0));
  return {sn:w[0]+10, en:Math.min(w[1], w[0]+10+len)};
}

function reviewBlock(date, sb){
  if(!S.settings.review) return null;
  const cls = classesOn(date), gym = gymOn(date);
  const mins = +S.settings.reviewMins || 40;
  let sn = m2n(S.settings.reviewStart);
  const ev = eveningOn(date);
  const lastEv = ev.length ? ev[ev.length-1].en : 0;
  if(gym && overlaps(sn, sn+mins, gym.sn, lastEv || gym.en)) sn = Math.max(lastEv, gym.en) + 15;
  else if(ev.some(e=>overlaps(sn, sn+mins, e.sn, e.en))) sn = lastEv + 15;
  if(cls.some(c=>overlaps(sn,sn+mins,c.sn,c.en))) return null;
  if(sb && overlaps(sn, sn+mins, sb.sn, sb.en)) return null;
  if(sn + mins > m2n(S.settings.sleep)) return null;
  return {sn:sn, en:sn+mins};
}

/* ten pages a day, tucked in after review (or after mess if review is off) — a
   third habit alongside gym and study, small enough it never fights them for room */
function readingBlock(date, sb, rb){
  const mins = +S.settings.readMins || 20;
  const ev = eveningOn(date);
  const lastEv = ev.length ? ev[ev.length-1].en : 0;
  let sn = rb ? rb.en + 10 : (lastEv ? lastEv + 15 : m2n(S.settings.reviewStart || "21:15"));
  const cls = classesOn(date), gym = gymOn(date);
  if(cls.some(c=>overlaps(sn, sn+mins, c.sn, c.en))) return null;
  if(gym && overlaps(sn, sn+mins, gym.sn, gym.en)) sn = gym.en + 10;
  if(sb && overlaps(sn, sn+mins, sb.sn, sb.en)) sn = sb.en + 10;
  if(sn + mins > m2n(S.settings.sleep)) return null;
  return {sn:sn, en:sn+mins};
}

/* one DSA problem a day — its own sitting, never carved out of deep study */
function dsaBlock(date, sb){
  const mins = +S.settings.dsaMins || 45;
  const need = mins + 10;
  const free = [];
  freeWindows(date).forEach(function(w){
    if(!sb || !overlaps(w[0], w[1], sb.sn, sb.en)){ free.push([w[0], w[1]]); return; }
    if(sb.sn - w[0] >= need) free.push([w[0], sb.sn]);      // the slice before study
    if(w[1] - sb.en >= need) free.push([sb.en, w[1]]);      // and the slice after it
  });
  const ok = free.filter(function(w){ return w[1] - w[0] >= need; });
  if(!ok.length) return null;
  // prefer a window that starts after deep study — DSA sits better as the second
  // sitting of the day than as the thing that displaces the morning block
  const after = sb ? ok.filter(function(w){ return w[0] >= sb.en; }) : [];
  const w = after.length ? after[0] : ok[0];
  const sn = w[0] + 10;
  return {sn:sn, en: Math.min(w[1], sn + mins)};
}

/* ============================ derived: smart focus ============================ */
function scoreCourses(date){
  const now = new Date();
  const todaysCodes = classesOn(date).map(c=>c.c);
  return S.courses.map(c=>{
    let sc = 0; const why = [];

    // 1. how long since you last touched it — this also damps everything below,
    //    so a subject you worked on yesterday steps aside instead of hogging every day
    const ls = lastStudied(c.code, date);
    const gap = ls ? Math.min(14, daysBetween(ls, date)) : 12;
    const fresh = gap <= 1;
    const p1 = gap * 1.9; sc += p1;
    why.push({w:p1, t: ls ? (gap===0 ? "you already worked on it today" : "untouched for <b>"+gap+" day"+(gap===1?"":"s")+"</b>") : "not logged yet"});

    // 2. assignment deadlines
    let best = null;
    S.assignments.filter(a=>a.course===c.code && a.status!=="done" && a.due).forEach(a=>{
      const u = urgency(a, now);
      if(!best || u.days < best.u.days) best = {a:a, u:u};
    });
    if(best){
      if(best.u.k === "overdue"){ const p = fresh ? 21 : 50; sc += p;
        why.push({w:p, t:"<b>"+esc(best.a.title)+"</b> is overdue"}); }
      else { const p = Math.max(0, 14 - best.u.days) * 3.4 * (fresh ? 0.45 : 1); sc += p;
        why.push({w:p, t:"<b>"+esc(best.a.title)+"</b> due "+ (best.u.days===0?"today":best.u.days===1?"tomorrow":"in "+best.u.days+" days")}); }
    }

    // 3. exam / CAT proximity
    if(c.exam){
      const dd = daysBetween(date, fromKey(c.exam));
      if(dd >= 0 && dd <= 21){ const p = (22 - dd) * 1.9 * (fresh ? 0.5 : 1); sc += p;
        why.push({w:p, t:"exam in <b>"+(dd===0?"today":dd+" day"+(dd===1?"":"s"))+"</b>"}); }
    }

    // 4. difficulty weight you set
    sc += (+c.diff || 3) * 1.5;
    if((+c.diff||3) >= 4) why.push({w:6, t:"you rated it hard"});

    // 5. it was in class today — cheapest to revise while fresh
    if(todaysCodes.indexOf(c.code) >= 0){ sc += 4.5; why.push({w:4.5, t:"you had it in class today"}); }

    why.sort((a,b)=>b.w-a.w);
    return {code:c.code, score:sc, why:why.slice(0,2).map(x=>x.t)};
  }).sort((a,b)=>b.score-a.score);
}

function focusFor(date){
  const k = key(date), l = S.log[k];
  const ranked = scoreCourses(date);
  if(l && l.pinned && l.focus){
    const f = ranked.find(r=>r.code===l.focus) || {code:l.focus, why:[]};
    return {code:f.code, why:["you pinned it for today"], pinned:true, ranked:ranked};
  }
  if(!ranked.length) return {code:"", why:[], pinned:false, ranked:ranked};
  return {code:ranked[0].code, why:ranked[0].why, pinned:false, ranked:ranked};
}

function dayPlan(date){
  const items = [];
  morningOn(date).forEach(m=>items.push(m));
  classesOn(date).forEach(c=>{
    items.push({kind:c.t==="lab"?"lab":"class", sn:c.sn, en:c.en,
      name: cshort(c.c) + (c.t==="lab" ? " · Lab" : ""), code:c.c, slot:c.slot, room:c.room});
  });
  const sb = studyBlock(date);
  const f = focusFor(date);
  if(sb) items.push({kind:"study", sn:sb.sn, en:sb.en, name:"Deep study · "+cshort(f.code), code:f.code});
  const g = gymOn(date);
  if(g) items.push({kind:"gym", sn:g.sn, en:g.en, name:"Gym · "+g.name, late:g.late});
  eveningOn(date).forEach(e=>items.push(e));
  const rb = reviewBlock(date, sb);
  if(rb) items.push({kind:"study", sn:rb.sn, en:rb.en, name:"Review + tomorrow's prep", light:true});
  const db = dsaBlock(date, sb);
  if(db){
    const sp = dsaNext();
    const isToday = key(date) === key(new Date());
    items.push({kind:"dsa", sn:db.sn, en:db.en,
      name: (isToday && !sp.finished) ? ("DSA \u00b7 Day " + sp.day.d + " \u2014 " + sp.day.t) : "DSA \u00b7 one problem"});
  }
  const rdb = readingBlock(date, sb, rb);
  if(rdb) items.push({kind:"read", sn:rdb.sn, en:rdb.en, name:"Read 10 pages"});

  S.tasks.filter(t=>t.date===key(date) && t.time).forEach(t=>{
    items.push({kind:"task", sn:m2n(t.time), en:m2n(t.time)+30, name:t.text, taskId:t.id});
  });
  window.PARTS.events.forDay(date).forEach(function(e){
    if(e.sn < 0) return;   // all-day events are not blocks; they ride in the Ahead card
    items.push({kind:"event", ekind:e.kind, sn:e.sn, en:e.sn+60, name:e.raw});
  });
  return items.sort((a,b)=>a.sn-b.sn || a.en-b.en);
}

/* ============================ icons ============================ */
const IC = {
  check:'<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 6.2 4.4 9 10.5 2.8"/></svg>',
  x:'<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5"/></svg>',
  sun:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3.1"/><path d="M8 1v1.6M8 13.4V15M15 8h-1.6M2.6 8H1M12.9 3.1l-1.1 1.1M4.2 11.8l-1.1 1.1M12.9 12.9l-1.1-1.1M4.2 4.2 3.1 3.1"/></svg>',
  moon:'<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 9.6A5.9 5.9 0 0 1 6.4 2.5a5.9 5.9 0 1 0 7.1 7.1z"/></svg>'
};

/* ==================== modules: today's commitments ==================== */
/* ============================================================================
   PARTS.daily — the one place the day gets ticked off.

   Before this existed the six daily commitments were scattered: gym and reading
   were buttons crammed into the pulse card's header, study lived on the focus
   card, water and steps had a card of their own. Same act, three affordances.
   This card owns all of it, so pulse can go back to being purely the history.

   Form notes:
     · One row per commitment, identical shape, so scanning "what is left" is a
       single vertical sweep — no hunting across cards.
     · The four yes/no ones carry a tick button. The two quantities (water,
       steps) carry a number field and fill a hairline progress underline along
       the row instead — a magnitude gets a magnitude encoding, not a checkbox.
     · A scheduled rest day is not a failure and is not counted against the day:
       the gym row shows a dash and drops out of the denominator.
     · DSA is sprint-aware. The sprint is self-paced, so ticking it advances the
       day counter, and un-ticking rolls back exactly the day that tick moved.
   ========================================================================== */
(function(){
  const P = (window.PARTS = window.PARTS || {});

  function today(){ return key(new Date()); }
  function entry(){
    const k = today();
    if(!S.log || typeof S.log !== "object") S.log = {};
    return S.log[k] || (S.log[k] = {studied:[]});
  }
  function peek(){
    const l = (S.log && S.log[today()]) || {};
    return (l && typeof l === "object") ? l : {};
  }

  function studyCode(){
    const l = peek();
    if(Array.isArray(l.studied) && l.studied.length) return l.studied[0];
    return l.focus || focusFor(new Date()).code;
  }

  /* ---------------------------------------------------------------- rows -- */
  function rows(){
    const l = peek();
    const g = gymOn(new Date());
    const sp = dsaNext();
    const st = S.settings;

    const studied = Array.isArray(l.studied) && l.studied.length > 0;
    const code = studyCode();

    const dsaSub = sp.finished
      ? "All 91 days done"
      : "Day " + sp.day.d + " · " + sp.day.t;

    const waterTarget = +st.waterTargetL || 3;
    const stepsTarget = +st.stepsTarget || 10000;
    const water = +l.water || 0;
    const steps = +l.steps || 0;

    const out = [
      {f:"study", t:"Study", s: cshort(code), on: studied},
      {f:"dsa",   t:"DSA",   s: dsaSub, on: l.dsa === true,
       meta: sp.finished ? "" : sp.done + "/" + sp.total, sprint:true, fire: dsaStreak()},
      {f:"gym",   t:"Gym",   s: g ? (g.name + " · " + h12(g.sn) + "–" + h12(g.en)) : "Rest day",
       on: l.gym === true, rest: !g},
      {f:"read",  t:"Read",  s: "10 pages", on: l.read === true},
      {f:"sleep", t:"Sleep", s: "In bed by " + h12(m2n(st.sleep || "23:00")), on: l.sleep === true},
      {f:"water", t:"Water", s: waterTarget + "L target", on: water >= waterTarget,
       num:true, slider:true, id:"hy-water", min:"0", max:String(Math.max(waterTarget * 2, 4)), step:"0.25", val:water,
       valLabel: (Math.round(water * 4) / 4).toString().replace(/\.0$/, "") + "L",
       pct: Math.max(0, Math.min(100, Math.round(100 * water / waterTarget)))},
      {f:"steps", t:"Steps", s: stepsTarget.toLocaleString() + " target", on: steps >= stepsTarget,
       num:true, slider:true, id:"hy-steps", min:"0", max:String(Math.max(stepsTarget * 1.5, 12000)), step:"500", val:steps,
       valLabel: steps.toLocaleString(),
       pct: Math.max(0, Math.min(100, Math.round(100 * steps / stepsTarget)))}
    ];

    return out;
  }

  function rowHTML(r){
    const cls = "dy-row" + (r.num ? " num" : "") + (r.on ? " on" : "") + (r.rest ? " rest" : "");
    const left = r.num
      ? '<span class="dy-tick auto" aria-hidden="true">' + (r.on ? IC.check : "") + '</span>'
      : (r.rest && !r.on
          ? '<button class="dy-tick" data-act="dtog" data-f="' + r.f + '" aria-pressed="false"'
            + ' aria-label="Log ' + esc(r.t) + ' anyway"><i class="dy-dash"></i></button>'
          : '<button class="dy-tick" data-act="dtog" data-f="' + r.f + '" aria-pressed="' + (r.on ? "true" : "false")
            + '" aria-label="' + (r.on ? "Undo " : "Mark ") + esc(r.t) + '">' + IC.check + '</button>');

    let right = "";
    if(r.slider){
      right = '<span class="dy-r dy-slider">'
        + '<input class="dy-range" id="' + r.id + '" type="range" min="' + r.min + '" max="' + r.max
        + '" step="' + r.step + '" value="' + esc(String(r.val)) + '" aria-label="' + esc(r.t) + ' today">'
        + '<span class="dy-val mono" id="' + r.id + '-val">' + esc(r.valLabel) + '</span>'
        + '</span>';
    } else if(r.num){
      right = '<span class="dy-r"><input class="inp dy-in" id="' + r.id + '" type="number" min="0" step="'
        + r.step + '" value="' + esc(String(r.val)) + '" aria-label="' + esc(r.t) + ' today"></span>';
    } else if(r.sprint){
      right = '<span class="dy-r dy-sprint">'
        + (r.fire && r.fire.n ? '<span class="dy-fire' + (r.fire.pending ? ' pending' : '') + '" title="'
            + r.fire.n + '-day DSA streak' + (r.fire.pending ? ' — tick today to keep it' : '') + '">🔥 ' + r.fire.n + '</span>' : '')
        + (r.meta ? '<span class="dy-count mono">' + esc(r.meta) + '</span>' : '')
        + '<a class="dy-map" href="' + esc(DSA_ROADMAP_URL) + '" target="_blank" rel="noopener noreferrer" title="Open the 91-day roadmap">Map</a>'
        + '</span>';
    }

    return '<div class="' + cls + '"' + (r.num ? ' style="--p:' + r.pct + '%"' : '') + '>'
      + left
      + '<span class="dy-b"><span class="dy-t">' + esc(r.t) + '</span>'
        + '<span class="dy-s">' + esc(r.s) + '</span></span>'
      + right
      + (r.num ? '<i class="dy-fill" aria-hidden="true"></i>' : '')
      + '</div>';
  }

  P.daily = {

  css: `
.dy-list{display:flex;flex-direction:column}
.dy-row{position:relative;display:flex;align-items:center;gap:13px;padding:14px 20px;border-bottom:1px solid var(--line);transition:background .18s var(--ease)}
.dy-row:hover{background:var(--surface-2)}
.dy-row:last-child{border-bottom:none}
.dy-fill{position:absolute;left:0;bottom:-1px;height:2px;width:var(--p,0%);background:var(--accent);transition:width .25s;border-radius:0 2px 2px 0}
.dy-row.num.on .dy-fill{background:var(--ok)}
.dy-tick{width:24px;height:24px;flex:none;border-radius:8px;border:1.5px solid var(--line-2);background:var(--surface);
  display:flex;align-items:center;justify-content:center;color:transparent;transition:all .13s;padding:0}
.dy-tick svg{width:11px;height:11px}
button.dy-tick:hover{border-color:var(--accent);color:color-mix(in srgb,var(--accent) 40%,transparent)}
.dy-row.on .dy-tick{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.dy-row.num.on .dy-tick{background:var(--ok);border-color:var(--ok);color:var(--on-accent)}
.dy-tick.auto{cursor:default}
.dy-dash{width:9px;height:1.5px;border-radius:1px;background:var(--line-2)}
.dy-row.rest .dy-tick{border-style:dashed}
.dy-b{min-width:0;flex:1;display:flex;flex-direction:column;gap:1px}
.dy-t{font-size:14px;font-weight:550;color:var(--ink);letter-spacing:-.005em}
.dy-row.on .dy-t{color:var(--ink-2)}
.dy-s{font-size:12px;color:var(--ink-3);margin-top:1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dy-r{display:flex;align-items:center;gap:7px;flex:none}
.dy-in{width:66px;padding:4px 7px;font-size:12.5px;text-align:right}
.dy-slider{gap:9px}
.dy-range{width:110px;accent-color:var(--accent);cursor:grab}
.dy-range:active{cursor:grabbing}
.dy-val{font-size:12px;color:var(--ink-2);min-width:46px;text-align:right;flex:none}
.dy-row.num.on .dy-val{color:var(--ok);font-weight:600}
.dy-count{font-size:11px;color:var(--ink-3)}
.dy-fire{font-size:12px;font-weight:650;color:var(--warn);font-variant-numeric:tabular-nums}
.dy-fire.pending{opacity:.5;filter:grayscale(.6)}
.dy-map{font-size:11px;color:var(--accent);text-decoration:none;border:1px solid var(--line);border-radius:6px;padding:3px 8px;transition:all .13s}
.dy-map:hover{border-color:var(--accent);background:var(--accent-tint)}
.dy-done{display:flex;align-items:baseline;gap:6px}
.dy-n{font-size:12.5px;color:var(--ink-2);font-weight:500}
.dy-meter{width:60px;height:5px;border-radius:999px;background:var(--surface-3);overflow:hidden;align-self:center}
.dy-meter i{display:block;height:100%;background:var(--accent);border-radius:2px;transition:width .25s}
.dy-meter.full i{background:var(--ok)}
@media (max-width:620px){ .dy-s{font-size:11px} .dy-in{width:60px} .dy-range{width:78px} .dy-val{min-width:40px;font-size:11px} }
`,

  /* ------------------------------------------------------------- render */
  render: function(){
    const rs = rows();
    const counted = rs.filter(function(r){ return !r.rest || r.on; });
    const done = counted.filter(function(r){ return r.on; }).length;
    const pct = counted.length ? Math.round(100 * done / counted.length) : 0;

    return '<div class="card dy">'
      + '<div class="card-h"><span class="card-t">Today&rsquo;s commitments</span>'
        + '<span class="dy-done"><span class="dy-n mono">' + done + ' of ' + counted.length + '</span>'
        + '<span class="dy-meter' + (done === counted.length ? " full" : "") + '"><i style="width:' + pct + '%"></i></span></span>'
      + '</div>'
      + '<div class="dy-list">' + rs.map(rowHTML).join("") + '</div>'
      + '</div>';
  },

  /* ------------------------------------------------------------ actions */
  actions: {
    dtog: function(el){
      const l = entry(), f = el.dataset.f;
      if(f === "gym"){
        l.gym = !(l.gym === true);
        toast(l.gym ? "Gym logged" : "Gym unlogged");
      } else if(f === "read"){
        l.read = !(l.read === true);
        toast(l.read ? "Reading logged" : "Reading unlogged");
      } else if(f === "sleep"){
        l.sleep = !(l.sleep === true);
        toast(l.sleep ? "Sleep logged · good night" : "Sleep unlogged");
      } else if(f === "study"){
        if(!Array.isArray(l.studied)) l.studied = [];
        if(l.studied.length){ l.studied = []; toast("Study unlogged"); }
        else {
          const c = studyCode();
          if(!c){ toast("No courses loaded yet"); return; }
          l.studied = [c]; toast("Studied " + cshort(c));
        }
      } else if(f === "dsa"){
        if(l.dsa === true){
          l.dsa = false;
          // roll back the one sprint day this tick advanced — never further, even
          // when later days have been ticked since
          if(l.dsaDay){ S.dsaDay = Math.max(0, S.dsaDay - 1); delete l.dsaDay; }
          toast("DSA unlogged");
        } else {
          l.dsa = true;
          const sp = dsaNext();
          if(!sp.finished){
            S.dsaDay = sp.done + 1;
            l.dsaDay = S.dsaDay;
            const fs = dsaStreak().n;
            toast("Day " + sp.day.d + " done" + (fs > 1 ? " · 🔥 " + fs + " days in a row" : " · " + sp.day.t));
          } else {
            toast("DSA logged · sprint already complete");
          }
        }
      }
      save(); render();
    }
  }
  };
})();


/* ==================== modules: pulse (weekly graph) ==================== */
/* ============================================================================
   PARTS.pulse — the weekly pulse card. Renders at the top of the Today panel.

   Form notes (why it looks like this):
     · Tasks are a magnitude → a 7-column bar band, one bar per day, part-to-whole
       (done fill + remainder track), 2px surface gap between the two segments,
       4px rounded data-end, square at the baseline.
     · Gym and Study are states, not magnitudes → mark rows on the same column
       axis. State is encoded by SHAPE first (filled / hollow / dash / dotted),
       so it survives CVD, greyscale and the dark theme. A missed day is never
       painted red — absence reads as absence, not as failure.
     · One data hue only (--accent) + neutrals. Validated with the dataviz
       palette validator against both --surface values.
     · Hover/focus on a column writes a full-width read-out under the grid
       instead of a floating tooltip — nothing to clip at 390px.
   ============================================================================ */
(function(){
  const P = (window.PARTS = window.PARTS || {});

  const WIN = 7;              // days shown, ending today
  const LOOKBACK = 90;        // how far back a subject gap is searched
  const MAXLINES = 3;         // observations shown at once

  /* ------------------------------------------------------------------ data */

  function LOG(){ return (typeof S !== "undefined" && S && S.log && typeof S.log === "object") ? S.log : {}; }
  function TASKS(){ return (typeof S !== "undefined" && S && Array.isArray(S.tasks)) ? S.tasks : []; }
  function COURSES(){ return (typeof S !== "undefined" && S && Array.isArray(S.courses)) ? S.courses : []; }

  function entry(k){ const e = LOG()[k]; return (e && typeof e === "object") ? e : {}; }
  function studiedOn(k){
    const s = entry(k).studied;
    return Array.isArray(s) ? s.filter(function(x){ return !!x; }) : [];
  }
  function schedOn(d){ try { return gymOn(d); } catch(e){ return null; } }

  const ISO = /^\d{4}-\d{2}-\d{2}$/;

  /* the first day this log has any trace of. Days before it are "no data",
     never "missed" — marking them as misses would be a lie. */
  function firstSignal(){
    let best = null;
    const lg = LOG();
    Object.keys(lg).forEach(function(k){
      if(!ISO.test(k)) return;
      const e = lg[k] || {};
      const has = (Array.isArray(e.studied) && e.studied.length) || e.gym === true ||
                  (e.note && String(e.note).trim()) || e.pinned || e.focus;
      if(has && (best === null || k < best)) best = k;
    });
    TASKS().forEach(function(t){
      if(t && t.date && ISO.test(t.date) && (best === null || t.date < best)) best = t.date;
    });
    return best;
  }

  function cells(){
    const today = startOfDay(new Date());
    const first = firstSignal();
    const byDate = {};
    TASKS().forEach(function(t){
      if(!t || !t.date) return;
      const b = byDate[t.date] || (byDate[t.date] = {total:0, done:0, open:{}});
      b.total++;
      if(t.done) b.done++;
      else if(t.course) b.open[t.course] = (b.open[t.course] || 0) + 1;
    });
    const out = [];
    for(let i = WIN - 1; i >= 0; i--){
      const d = addDays(today, -i), k = key(d), g = schedOn(d);
      const tk = byDate[k] || {total:0, done:0, open:{}};
      out.push({
        d:d, k:k, idx:(WIN - 1 - i), isToday:(i === 0),
        pre: (first === null || k < first),
        studied: studiedOn(k),
        gym: entry(k).gym === true,
        read: entry(k).read === true,
        dsa: entry(k).dsa === true,
        gs: !!g, gname: g ? g.name : "",
        total: tk.total, done: tk.done, open: tk.open
      });
    }
    return out;
  }

  /* state machines — order matters, today is never a "miss" */
  function gymState(c){
    if(!c.gs) return c.gym ? "hit" : "rest";   // rest is schedule truth, always valid
    if(c.gym) return "hit";
    if(c.isToday) return "open";
    if(c.pre) return "none";
    return "miss";
  }
  function studyState(c){
    if(c.studied.length) return "hit";
    if(c.isToday) return "open";
    if(c.pre) return "none";
    return "miss";
  }
  function readState(c){
    if(c.read) return "hit";
    if(c.isToday) return "open";
    if(c.pre) return "none";
    return "miss";
  }
  function dsaState(c){
    if(c.dsa) return "hit";
    if(c.isToday) return "open";
    if(c.pre) return "none";
    return "miss";
  }

  /* study streak: consecutive days ending today. Today not-yet-logged does not
     break a live streak — it is reported as pending. */
  function streak(){
    const today = startOfDay(new Date());
    const has = function(d){ return studiedOn(key(d)).length > 0; };
    const loggedToday = has(today);
    let n = 0, i = loggedToday ? 0 : 1;
    for(let g = 0; g < 400; g++){
      if(has(addDays(today, -i))){ n++; i++; } else break;
    }
    let last = null;
    for(let j = 0; j < LOOKBACK; j++){
      const d = addDays(today, -j);
      if(has(d)){ last = {d:d, ago:j}; break; }
    }
    return {n:n, pending: !loggedToday, last:last};
  }

  /* reading streak: same shape as the study streak above */
  function readStreak(){
    const today = startOfDay(new Date());
    const has = function(d){ return entry(key(d)).read === true; };
    const loggedToday = has(today);
    let n = 0, i = loggedToday ? 0 : 1;
    for(let g = 0; g < 400; g++){
      if(has(addDays(today, -i))){ n++; i++; } else break;
    }
    let last = null;
    for(let j = 0; j < LOOKBACK; j++){
      const d = addDays(today, -j);
      if(has(d)){ last = {d:d, ago:j}; break; }
    }
    return {n:n, pending: !loggedToday, last:last};
  }

  function subjectGaps(){
    const today = startOfDay(new Date());
    return COURSES().map(function(c){
      let gap = null;
      for(let i = 0; i < LOOKBACK; i++){
        if(studiedOn(key(addDays(today, -i))).indexOf(c.code) >= 0){ gap = i; break; }
      }
      return {code:c.code, gap:gap};
    });
  }

  function topOf(tally){
    let best = null;
    Object.keys(tally).forEach(function(k){
      if(!best || tally[k] > best.n) best = {k:k, n:tally[k]};
    });
    return best;
  }

  /* ---------------------------------------------------------- observations */

  const num = function(v){ return '<span class="mono">' + esc(String(v)) + '</span>'; };
  const code = function(v){ return '<span class="mono">' + esc(String(v)) + '</span>'; };
  const nice = function(d){ return DAYS3[d.getDay()] + " " + d.getDate() + " " + MONS[d.getMonth()].slice(0,3); };

  function observations(cs, sk){
    const today = startOfDay(new Date());
    const first = firstSignal();
    const out = [];
    const add = function(cat, score, text){ out.push({cat:cat, score:score, text:text}); };

    /* --- how much history is there actually --- */
    let active = 0;
    for(let i = 0; i < 14; i++){
      const d = addDays(today, -i), k = key(d), e = entry(k);
      const any = studiedOn(k).length || e.gym === true ||
                  TASKS().some(function(t){ return t && t.date === k; });
      if(any) active++;
    }
    if(active < 3){
      const line = active === 0
        ? "Nothing logged yet. This read-out starts once there are a few days behind it."
        : num(active) + (active === 1 ? " day" : " days") + " of history so far. It needs about a week before it can say anything worth reading.";
      return {thin:true, lines:[line]};
    }

    /* --- subject neglect ------------------------------------------------- */
    const gaps = subjectGaps();
    const seen = gaps.filter(function(g){ return g.gap !== null; });
    const never = gaps.filter(function(g){ return g.gap === null; });
    if(seen.length >= 2 && never.length){
      add("subject", 66,
        never.map(function(g){ return code(g.code); }).join(" and ") +
        (never.length > 1 ? " have" : " has") + " never been logged. The other " +
        num(seen.length) + (seen.length === 1 ? " has." : " have."));
    } else if(seen.length >= 2){
      const worst = seen.slice().sort(function(a,b){ return b.gap - a.gap; })[0];
      if(worst.gap >= 4){
        add("subject", 40 + Math.min(worst.gap, 24),
          code(worst.code) + " has not been logged in " + num(worst.gap) +
          " days — the longest gap of your " + num(gaps.length) + " subjects.");
      }
    }

    /* --- study mix ------------------------------------------------------- */
    const sessions = [];
    cs.forEach(function(c){ c.studied.forEach(function(x){ sessions.push(x); }); });
    if(sessions.length >= 4){
      const t = {};
      sessions.forEach(function(x){ t[x] = (t[x] || 0) + 1; });
      const top = topOf(t);
      if(top && top.n / sessions.length >= 0.5 && Object.keys(t).length > 1){
        add("subject", 31, num(top.n) + " of the " + num(sessions.length) +
          " sessions you logged this week were " + code(top.k) + ".");
      }
    }

    /* --- tasks ----------------------------------------------------------- */
    let tTotal = 0, tDone = 0, openT = {};
    cs.forEach(function(c){
      tTotal += c.total; tDone += c.done;
      Object.keys(c.open).forEach(function(k){ openT[k] = (openT[k] || 0) + c.open[k]; });
    });
    if(tTotal >= 3){
      let line = "You finished " + num(tDone) + " of " + num(tTotal) + " tasks dated this week.";
      const left = tTotal - tDone, top = topOf(openT);
      if(left > 0 && top && top.n >= 2 && top.n * 2 >= left){
        line += " " + num(top.n) + " of the " + num(left) + " still open are tagged " + code(top.k) + ".";
      }
      add("tasks", 46 + (left > 0 ? 8 : 0), line);
    }
    /* --- one day carrying the load --------------------------------------- */
    if(tTotal >= 5){
      const heavy = cs.slice().sort(function(a,b){ return b.total - a.total; })[0];
      if(heavy.total >= 3 && heavy.total / tTotal >= 0.4){
        add("tasks", 26, DAYS[heavy.d.getDay()] + " carried " + num(heavy.total) +
          " of the week's " + num(tTotal) + " tasks.");
      }
    }

    /* --- gym ------------------------------------------------------------- */
    let gSched = 0, gHit = 0, gMiss = [], gOpen = false;
    cs.forEach(function(c){
      if(c.gym && !c.gs) return;               // off-schedule session, counted below
      if(!c.gs) return;
      gSched++;
      if(c.gym) gHit++;
      else if(c.isToday) gOpen = true;
      else if(!c.pre) gMiss.push(c);
    });
    if(gSched >= 2 && (gHit || gMiss.length)){
      let line = "You made " + num(gHit) + " of " + num(gSched) + " scheduled sessions this week.";
      /* a weekday you keep dropping, over four weeks */
      const missDow = [0,0,0,0,0,0,0], schedDow = [0,0,0,0,0,0,0];
      for(let i = 1; i <= 28; i++){
        const d = addDays(today, -i), k = key(d);
        if(!schedOn(d)) continue;
        if(first === null || k < first) continue;
        schedDow[d.getDay()]++;
        if(entry(k).gym !== true) missDow[d.getDay()]++;
      }
      let wd = -1;
      for(let j = 0; j < 7; j++) if(wd < 0 || missDow[j] > missDow[wd]) wd = j;
      if(wd >= 0 && missDow[wd] >= 2 && schedDow[wd] >= 3){
        line += " " + DAYS[wd] + " is the one you keep dropping — " + num(missDow[wd]) +
                " of the last " + num(schedDow[wd]) + ".";
      } else if(gMiss.length === 1){
        line += " The one you skipped was " + DAYS[gMiss[0].d.getDay()] + ".";
      }
      add("gym", 44, line);
    }
    const extra = cs.filter(function(c){ return c.gym && !c.gs; });
    if(extra.length){
      add("gym", 30, num(extra.length) + (extra.length === 1 ? " session" : " sessions") +
        " this week fell on a scheduled rest day.");
    }

    /* --- reading ----------------------------------------------------------- */
    let rHit = 0, rMiss = [];
    cs.forEach(function(c){
      if(c.read) rHit++;
      else if(!c.isToday && !c.pre) rMiss.push(c);
    });
    if(rHit || rMiss.length){
      let line = "You read on " + num(rHit) + " of the 7 days this week.";
      if(rMiss.length === 1) line += " " + DAYS[rMiss[0].d.getDay()] + " was the one you skipped.";
      add("read", 28, line);
    }

    /* --- dsa sprint -------------------------------------------------------- */
    let dHit = 0, dMiss = [];
    cs.forEach(function(c){
      if(c.dsa) dHit++;
      else if(!c.isToday && !c.pre) dMiss.push(c);
    });
    if(dHit || dMiss.length){
      const sp = dsaNext();
      let line = "You solved something on " + num(dHit) + " of the 7 days this week.";
      if(!sp.finished){
        const leftDays = sp.total - sp.done;
        line += " " + num(leftDays) + " sprint " + (leftDays === 1 ? "day" : "days") + " left of " + num(sp.total) + ".";
      }
      add("dsa", 36, line);
    }

    /* --- cadence --------------------------------------------------------- */
    const blank = cs.filter(function(c){
      return !c.pre && !c.isToday && !c.studied.length && !c.gym && c.total === 0;
    });
    if(blank.length >= 3){
      add("cadence", 38, num(blank.length) + " of the last seven days have nothing logged against them at all.");
    }
    if(sk.n === 0 && sk.last && sk.last.ago >= 2){
      add("cadence", 42, "The last session you logged was " + num(sk.last.ago) +
        " days ago, on " + nice(sk.last.d) + ".");
    }
    if(sk.n >= 3){
      let longest = 0, run = 0;
      for(let i = 60; i >= 0; i--){
        if(studiedOn(key(addDays(today, -i))).length){ run++; if(run > longest) longest = run; }
        else run = 0;
      }
      if(sk.n >= longest){
        add("cadence", 27, "The current run of " + num(sk.n) +
          " days is the longest in the log so far.");
      }
    }
    const trained = cs.filter(function(c){ return c.gym; });
    if(trained.length >= 3 && trained.every(function(c){ return c.studied.length > 0; })){
      add("cadence", 23, "Every day you trained this week you also logged a study session.");
    }

    /* rank, then one line per topic so it never says the same thing twice */
    out.sort(function(a,b){ return b.score - a.score; });
    const used = {}, keep = [];
    out.forEach(function(o){ if(used[o.cat]) return; used[o.cat] = 1; keep.push(o); });
    if(!keep.length) return {thin:false, lines:["Nothing in the last seven days stands out either way."]};
    return {thin:false, lines: keep.slice(0, MAXLINES).map(function(o){ return o.text; })};
  }

  /* --------------------------------------------------------------- markup */

  function markHTML(kind, label){
    return '<i class="pl-m pl-' + kind + '" aria-hidden="true"></i>' + (label || "");
  }

  function barHTML(c, scaleMax){
    if(!c.total) return "";
    const h = Math.max(16, Math.round(100 * c.total / scaleMax));
    const dp = Math.round(100 * c.done / c.total);
    let inner = "";
    if(dp < 100) inner += '<i class="pl-rest" style="height:' + (100 - dp) + '%"></i>';
    if(c.done) inner += '<i class="pl-done' + (dp < 100 ? " pl-gap" : "") + '" style="height:' + dp + '%"></i>';
    return '<span class="pl-bar" style="height:' + h + '%">' + inner + '</span>';
  }

  function gymPhrase(c){
    const st = gymState(c);
    if(st === "hit") return c.gs ? (c.gname ? esc(c.gname) + ", done" : "done") : "rest day, trained anyway";
    if(st === "rest") return "rest day";
    if(st === "open") return (c.gname ? esc(c.gname) + " — " : "") + "still open";
    if(st === "none") return "not tracked yet";
    return (c.gname ? esc(c.gname) + " — " : "") + "missed";
  }
  function studyPhrase(c){
    if(c.studied.length) return c.studied.map(function(x){ return code(x); }).join(", ");
    const st = studyState(c);
    if(st === "open") return "not logged yet";
    if(st === "none") return "not tracked yet";
    return "nothing logged";
  }
  function taskPhrase(c){
    if(!c.total) return "none dated";
    return num(c.done) + " of " + num(c.total) + " done";
  }
  function dsaPhrase(c){
    const st = dsaState(c);
    if(st === "hit") return "a problem solved";
    if(st === "open") return "still open";
    if(st === "none") return "not tracked yet";
    return "missed";
  }
  function readPhrase(c){
    const st = readState(c);
    if(st === "hit") return "10 pages done";
    if(st === "open") return "still open";
    if(st === "none") return "not tracked yet";
    return "missed";
  }

  function readoutHTML(c, cls, di){
    return '<div class="pl-rd' + (cls ? " " + cls : "") + '"' + (di === null ? "" : ' data-i="' + di + '"') + '>'
      + '<div class="pl-rd-d">' + DAYS[c.d.getDay()] + ' ' + num(c.d.getDate()) + ' ' + MONS[c.d.getMonth()].slice(0,3)
      + (c.isToday ? ' <span class="pl-rd-t">today</span>' : '') + '</div>'
      + '<div class="pl-rd-b">'
        + '<span><em>Tasks</em> ' + taskPhrase(c) + '</span>'
        + '<span><em>Gym</em> ' + gymPhrase(c) + '</span>'
        + '<span><em>Study</em> ' + studyPhrase(c) + '</span>'
        + '<span><em>DSA</em> ' + dsaPhrase(c) + '</span>'
        + '<span><em>Read</em> ' + readPhrase(c) + '</span>'
      + '</div></div>';
  }

  function ariaFor(c){
    const plain = function(h){ return String(h).replace(/<[^>]*>/g, ""); };
    return esc(DAYS[c.d.getDay()] + " " + c.d.getDate() + " " + MONS[c.d.getMonth()].slice(0,3) + ". "
      + "Tasks " + plain(taskPhrase(c)) + ". Gym " + plain(gymPhrase(c)) + ". Study " + plain(studyPhrase(c)) +
      ". DSA " + plain(dsaPhrase(c)) + ". Read " + plain(readPhrase(c)) + ".");
  }

  function statHTML(k, v, u, s){
    return '<div class="pl-stat"><div class="pl-k">' + esc(k) + '</div>'
      + '<div class="pl-vrow"><span class="pl-v mono">' + esc(v) + '</span>'
      + (u ? '<span class="pl-u mono">' + esc(u) + '</span>' : '') + '</div>'
      + '<div class="pl-s">' + esc(s) + '</div></div>';
  }

  /* ============================================================== the card */

  P.pulse = {

  css: `
.pl{margin-bottom:22px;--plh:30px;--plt:52px;--plm:28px}
.pl .card-h{flex-wrap:wrap}
.pl-ctl{display:flex;align-items:center;gap:7px}
.pl-on{background:var(--accent-tint);border-color:color-mix(in srgb,var(--accent) 30%,transparent);color:var(--accent)}
.pl-on:hover{background:var(--accent-tint);border-color:color-mix(in srgb,var(--accent) 45%,transparent)}
.pl-on svg{width:11px;height:11px}

/* --- headline counters --- */
.pl-stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));border-bottom:1px solid var(--line)}
.pl-stat{padding:18px 20px 18px;min-width:0}
.pl-stat+.pl-stat{border-left:1px solid var(--line)}
.pl-k{font-size:9.5px;letter-spacing:.15em;text-transform:uppercase;color:var(--ink-3);font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pl-vrow{display:flex;align-items:baseline;gap:6px;margin-top:8px;min-width:0}
.pl-v{font-family:var(--font-display);font-size:38px;font-weight:400;letter-spacing:-.02em;line-height:.9;color:var(--ink)}
.pl-u{font-size:12px;color:var(--ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pl-s{font-size:11.5px;color:var(--ink-3);margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* --- the seven-day plot --- */
.pl-plot{padding:22px 20px 18px;position:relative}
.pl-grid{display:grid;grid-template-columns:44px repeat(7,minmax(0,1fr));align-items:stretch}
.pl-gut,.pl-col{display:flex;flex-direction:column;min-width:0}
.pl-gut span{display:flex;align-items:center;justify-content:flex-end;padding-right:9px;font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:var(--ink-3);font-weight:600}
.pl-gut .g0{height:var(--plh)}
.pl-gut .g1{height:var(--plt);border-bottom:1px solid var(--line)}
.pl-gut .g2,.pl-gut .g3,.pl-gut .g4{height:var(--plm)}

.pl-col{border-radius:var(--r-sm) var(--r-sm) 0 0;transition:background .12s}
.pl-col:hover{background:color-mix(in srgb,var(--ink) 5%,transparent)}
.pl-col.pl-now{background:var(--accent-tint)}
.pl-col.pl-now:hover{background:color-mix(in srgb,var(--accent) 18%,transparent)}
.pl-hd{height:var(--plh);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0;line-height:1.15}
.pl-dw{font-size:9.5px;font-weight:600;color:var(--ink-3);letter-spacing:.04em}
.pl-dn{font-size:11px;color:var(--ink-2);font-weight:500}
.pl-now .pl-dw,.pl-now .pl-dn{color:var(--accent)}
.pl-bnd{height:var(--plt);display:flex;align-items:flex-end;justify-content:center;border-bottom:1px solid var(--line);padding:4px 0 0}
.pl-cel{height:var(--plm);display:flex;align-items:center;justify-content:center}

.pl-bar{width:18px;max-width:64%;display:flex;flex-direction:column;justify-content:flex-end;border-radius:4px 4px 0 0;overflow:hidden}
.pl-rest{display:block;width:100%;background:color-mix(in srgb,var(--accent) 50%,transparent)}
.pl-done{display:block;width:100%;background:var(--accent)}
.pl-done.pl-gap{border-top:2px solid transparent;background-clip:padding-box}

.pl-m{display:block;width:15px;height:15px;border-radius:4px;flex:none}
.pl-m.pl-hit{background:var(--accent)}
.pl-m.pl-miss{border:1.5px solid var(--line-2)}
.pl-m.pl-open{border:1.5px dashed color-mix(in srgb,var(--accent) 62%,transparent)}
.pl-m.pl-rest{width:11px;height:2px;border-radius:1px;background:var(--line-2)}
.pl-m.pl-none{width:4px;height:4px;border-radius:50%;background:var(--line-2)}
.pl-sq{width:19px;height:16px;border-radius:4px;display:flex;align-items:center;justify-content:center;
  font-size:9.5px;font-weight:500;color:var(--on-accent);background:var(--accent);flex:none}

/* --- key --- */
.pl-key{display:flex;flex-wrap:wrap;gap:4px 13px;margin-top:11px;padding-left:44px}
.pl-key span{display:inline-flex;align-items:center;gap:5px;font-size:10px;color:var(--ink-3)}
.pl-key .pl-m{width:9px;height:9px;border-radius:2.5px}
.pl-key .pl-m.pl-rest{width:8px;height:2px}
.pl-key .pl-m.pl-none{width:4px;height:4px}
.pl-key .pl-m.pl-miss,.pl-key .pl-m.pl-open{border-width:1.2px}

/* --- hover read-out --- */
.pl-read{position:relative;margin-top:11px;padding-top:10px;border-top:1px solid var(--line);min-height:52px}
.pl-rd{position:absolute;left:0;right:0;top:10px;opacity:0;transition:opacity .1s;background:var(--surface);pointer-events:none}
.pl-rd.pl-def{position:relative;top:0;opacity:1}
.pl-rd-d{font-size:11.5px;font-weight:600;color:var(--ink);display:flex;align-items:center;gap:7px}
.pl-rd-t{font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:var(--accent);font-weight:600}
.pl-rd-b{display:flex;flex-wrap:wrap;gap:2px 14px;margin-top:3px;font-size:11.5px;color:var(--ink-2)}
.pl-rd-b em{font-style:normal;color:var(--ink-3);font-size:9px;letter-spacing:.1em;text-transform:uppercase;font-weight:600;margin-right:4px}
.pl-plot:has(.pl-col[data-i="0"]:hover) .pl-rd[data-i="0"],.pl-plot:has(.pl-col[data-i="0"]:focus-visible) .pl-rd[data-i="0"],
.pl-plot:has(.pl-col[data-i="1"]:hover) .pl-rd[data-i="1"],.pl-plot:has(.pl-col[data-i="1"]:focus-visible) .pl-rd[data-i="1"],
.pl-plot:has(.pl-col[data-i="2"]:hover) .pl-rd[data-i="2"],.pl-plot:has(.pl-col[data-i="2"]:focus-visible) .pl-rd[data-i="2"],
.pl-plot:has(.pl-col[data-i="3"]:hover) .pl-rd[data-i="3"],.pl-plot:has(.pl-col[data-i="3"]:focus-visible) .pl-rd[data-i="3"],
.pl-plot:has(.pl-col[data-i="4"]:hover) .pl-rd[data-i="4"],.pl-plot:has(.pl-col[data-i="4"]:focus-visible) .pl-rd[data-i="4"],
.pl-plot:has(.pl-col[data-i="5"]:hover) .pl-rd[data-i="5"],.pl-plot:has(.pl-col[data-i="5"]:focus-visible) .pl-rd[data-i="5"],
.pl-plot:has(.pl-col[data-i="6"]:hover) .pl-rd[data-i="6"],.pl-plot:has(.pl-col[data-i="6"]:focus-visible) .pl-rd[data-i="6"]{opacity:1}
.pl-plot:has(.pl-col:hover) .pl-rd.pl-def,.pl-plot:has(.pl-col:focus-visible) .pl-rd.pl-def{opacity:0}

/* --- observations --- */
.pl-refl{padding:18px 20px 8px;border-top:1px solid var(--line)}
.pl-obs{list-style:none;margin:9px 0 0;padding:0;display:flex;flex-direction:column;gap:7px}
.pl-obs li{font-size:13.5px;line-height:1.6;color:var(--ink-2);text-wrap:pretty;padding-left:14px;position:relative}
.pl-obs li::before{content:"";position:absolute;left:0;top:.62em;width:5px;height:1px;background:var(--line-2)}
.pl-obs li .mono{color:var(--ink);font-size:12.5px}
.pl-obs.pl-thin li{color:var(--ink-3)}

/* --- daily note --- */
.pl-note{padding:16px 20px 20px;display:flex;flex-direction:column;gap:8px}
.pl-nh{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.pl-nh label{font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--ink-3);font-weight:600}
.pl-saved{font-size:10.5px;color:var(--accent);opacity:0;transition:opacity .18s}
.pl-saved.on{opacity:1}
.pl-note .inp{width:100%}

@media (max-width:620px){
  .pl-stats{grid-template-columns:repeat(3,minmax(0,1fr))}
  .pl-stat:nth-child(3n+1){border-left:none}
  .pl-stat:nth-child(n+4){border-top:1px solid var(--line)}
  .pl-stat{padding:14px 12px 14px}
  .pl-v{font-size:30px}
  .pl-u{font-size:10.5px}
  .pl-k{font-size:9px;letter-spacing:.07em}
  .pl-plot{padding:14px 10px 12px}
  .pl-grid{grid-template-columns:34px repeat(7,minmax(0,1fr))}
  .pl-gut span{padding-right:6px;font-size:8.5px;letter-spacing:.05em}
  .pl-key{padding-left:0;gap:4px 10px}
  .pl-m{width:14px;height:14px}
  .pl-bar{width:15px}
  .pl-read{min-height:62px}
}
`,

  /* ------------------------------------------------------------- render */
  render: function(){
    const cs = cells();
    const today = cs[cs.length - 1];
    const sk = streak();
    const rk = readStreak();

    /* ---- counters ---- */
    let scaleMax = 4;
    cs.forEach(function(c){ if(c.total > scaleMax) scaleMax = c.total; });

    let gSched = 0, gHit = 0, gOpen = false, gExtra = 0;
    cs.forEach(function(c){
      if(c.gs){ gSched++; if(c.gym) gHit++; else if(c.isToday) gOpen = true; }
      else if(c.gym) gExtra++;
    });
    let tTotal = 0, tDone = 0;
    cs.forEach(function(c){ tTotal += c.total; tDone += c.done; });

    const streakSub = sk.n === 0
      ? (sk.last ? "last on " + nice(sk.last.d) : "nothing logged yet")
      : (sk.pending ? "today still pending" : "logged today");
    const gymSub = gSched === 0
      ? (gExtra ? "all rest days this week" : "no sessions scheduled")
      : (gOpen ? "one still open today" : (gExtra ? gExtra + " off-schedule too" : "scheduled this week"));
    const taskSub = tTotal === 0 ? "no tasks dated this week" : "finished this week";
    const readSub = rk.n === 0
      ? (rk.last ? "last on " + nice(rk.last.d) : "nothing logged yet")
      : (rk.pending ? "today still pending" : "logged today");

    const sp = dsaNext();
    const ds = dsaStreak();
    const dsaSub = ds.n > 1 ? "🔥 " + ds.n + " days in a row" + (ds.pending ? " · today pending" : "")
      : sp.finished ? "all 91 days done"
      : (sp.day.r ? "next: revision day" : "next: " + sp.day.t);

    const stats = statHTML("Study streak", String(sk.n), sk.n === 1 ? "day" : "days", streakSub)
      + statHTML("DSA sprint", String(sp.done), "of " + sp.total, dsaSub)
      + statHTML("Gym", String(gHit), "of " + gSched, gymSub)
      + statHTML("Read streak", String(rk.n), rk.n === 1 ? "day" : "days", readSub)
      + statHTML("Tasks", String(tDone), "of " + tTotal, taskSub);

    /* ---- the plot ---- */
    const gut = '<div class="pl-gut">'
      + '<span class="g0"></span><span class="g1">Tasks</span>'
      + '<span class="g2">Gym</span><span class="g3">Study</span>'
      + '<span class="g4">DSA</span><span class="g4">Read</span></div>';

    const cols = cs.map(function(c){
      const gs = gymState(c), ss = studyState(c), rs = readState(c), ds = dsaState(c);
      const studyMark = (ss === "hit" && c.studied.length > 1)
        ? '<span class="pl-sq mono">' + esc(String(c.studied.length)) + '</span>'
        : markHTML(ss);
      return '<div class="pl-col' + (c.isToday ? " pl-now" : "") + '" data-i="' + c.idx + '"'
        + ' tabindex="0" role="img" aria-label="' + ariaFor(c) + '">'
        + '<div class="pl-hd"><span class="pl-dw">' + esc(DAYS3[c.d.getDay()].charAt(0)) + '</span>'
          + '<span class="pl-dn mono">' + esc(String(c.d.getDate())) + '</span></div>'
        + '<div class="pl-bnd">' + barHTML(c, scaleMax) + '</div>'
        + '<div class="pl-cel">' + markHTML(gs) + '</div>'
        + '<div class="pl-cel">' + studyMark + '</div>'
        + '<div class="pl-cel">' + markHTML(ds) + '</div>'
        + '<div class="pl-cel">' + markHTML(rs) + '</div>'
        + '</div>';
    }).join("");

    const kinds = {};
    cs.forEach(function(c){ kinds[gymState(c)] = 1; kinds[studyState(c)] = 1; kinds[readState(c)] = 1; kinds[dsaState(c)] = 1; });
    const keyBits = [];
    keyBits.push('<span>' + markHTML("hit") + 'logged</span>');
    if(kinds.miss) keyBits.push('<span>' + markHTML("miss") + 'missed</span>');
    if(kinds.open) keyBits.push('<span>' + markHTML("open") + 'still open</span>');
    if(kinds.rest) keyBits.push('<span>' + markHTML("rest") + 'rest day</span>');
    if(kinds.none) keyBits.push('<span>' + markHTML("none") + 'before you started</span>');

    const reads = readoutHTML(today, "pl-def", null)
      + cs.map(function(c){ return readoutHTML(c, "", c.idx); }).join("");

    /* ---- observations ---- */
    const obs = observations(cs, sk);
    const refl = '<div class="pl-refl"><span class="card-t">What the log says</span>'
      + '<ul class="pl-obs' + (obs.thin ? " pl-thin" : "") + '">'
      + obs.lines.map(function(l){ return '<li>' + l + '</li>'; }).join("")
      + '</ul></div>';

    /* ---- header ---- */
    /* No tick buttons here any more — every commitment is ticked in one place,
       on the Today card. This card is the history, not the controls. */
    const span = cs.length
      ? (cs[0].d.getDate() + " " + MONS[cs[0].d.getMonth()].slice(0,3) + " \u2013 "
         + today.d.getDate() + " " + MONS[today.d.getMonth()].slice(0,3))
      : "";
    const ctl = '<span class="card-t mono">' + esc(span) + '</span>';

    /* ---- daily note ---- */
    const note = entry(today.k).note || "";
    const noteHTML = '<div class="pl-note">'
      + '<div class="pl-nh"><label for="pl-note">One line on today</label>'
        + '<span class="pl-saved" id="pl-saved">Saved</span></div>'
      + '<input id="pl-note" class="inp mono-off" type="text" maxlength="180" data-act="savenote"'
        + ' value="' + esc(note) + '" placeholder="What actually happened."></div>';

    return '<section class="card pl">'
      + '<div class="card-h"><span class="card-t">The last seven days</span>'
        + '<span class="pl-ctl">' + ctl + '</span></div>'
      + '<div class="pl-stats">' + stats + '</div>'
      + '<div class="pl-plot">'
        + '<div class="pl-grid">' + gut + cols + '</div>'
        + '<div class="pl-key">' + keyBits.join("") + '</div>'
        + '<div class="pl-read">' + reads + '</div>'
      + '</div>'
      + refl
      + noteHTML
      + '</section>';
  },

  /* ------------------------------------------------------------ actions */
  actions: {

    savenote: function(el){
      const inp = (el && el.tagName === "INPUT") ? el : $("#pl-note");
      if(!inp) return;
      const k = key(new Date());
      if(!S.log || typeof S.log !== "object") S.log = {};
      const l = S.log[k] || (S.log[k] = {studied:[]});
      const v = String(inp.value || "").trim();
      if((l.note || "") === v) return;          // never save on no-op or keystroke
      l.note = v;
      save();                                    // no render() — the field keeps focus
      const b = $("#pl-saved");
      if(b){
        b.classList.add("on");
        clearTimeout(P.pulse._nt);
        P.pulse._nt = setTimeout(function(){
          const c = $("#pl-saved"); if(c) c.classList.remove("on");
        }, 1700);
      }
    }
  }
  };
})();


/* ==================== modules: events & reminders ==================== */
/* ============================================================================
   PARTS.events — important events & reminders
   Fourth top-level section. Things that happen AT a time and must not be
   missed: a CAT, a club meeting, a fee deadline, a hostel form, a train home.
   Distinct from Assignments (graded, has effort + progress) and Tasks
   (small same-day to-dos).

   Public surface:
     PARTS.events.css                 stylesheet fragment
     PARTS.events.render()            -> HTML string, the full Events panel
     PARTS.events.upcoming(n)         -> HTML string card of the next n, "" if none
     PARTS.events.forDay(dateObj)     -> [{sn,name,kind,raw,id,allDay}]  (sn=-1 = all day)
     PARTS.events.openModal(idOrNull) -> opens create/edit modal
     PARTS.events.actions             data-act dispatch table
   ========================================================================== */
(function(){
  const P = (window.PARTS = window.PARTS || {});

  /* ---------------------------------------------------------------- css -- */
  const CSS = `
.evwrap{display:flex;flex-direction:column}
.evrow{position:relative;display:flex;flex-wrap:wrap;gap:5px 14px;align-items:flex-start;
  padding:16px 20px 16px 24px;border-bottom:1px solid var(--line);transition:background .18s var(--ease)}
.evrow:last-child{border-bottom:none}
.evrow::before{content:"";position:absolute;left:0;top:14px;bottom:14px;width:3px;border-radius:0 3px 3px 0;background:var(--line-2)}
.evrow[data-k="exam"]::before{background:var(--crit)}
.evrow[data-k="deadline"]::before{background:var(--warn)}
.evrow[data-k="admin"]::before{background:var(--accent)}
.evrow[data-k="personal"]::before{background:var(--line-2)}
.evrow:hover{background:var(--surface-2)}
.evrow[data-l="imminent"]{background:var(--crit-tint)}
.evrow[data-l="imminent"]:hover{background:var(--crit-tint)}
.evrow[data-l="urgent"]{background:color-mix(in srgb,var(--warn-tint) 55%,transparent)}
.evrow[data-l="past"]{opacity:.52}
.evrow[data-l="past"]:hover{opacity:.8}

.ev-l{flex:1 1 210px;min-width:0}
.ev-t{font-size:15px;font-weight:550;letter-spacing:-.01em;word-break:break-word}
.evrow[data-k="exam"] .ev-t{font-weight:600}
.ev-m{margin-top:5px;font-size:12px;color:var(--ink-3);display:flex;gap:9px;flex-wrap:wrap;align-items:center}
.ev-sep{opacity:.4}
.ev-n{flex:1 1 100%;font-size:13px;color:var(--ink-2);line-height:1.6;word-break:break-word;
  margin-top:1px;padding-left:0}
.ev-r{flex:none;display:flex;align-items:center;gap:6px;margin-left:auto}
.ev-cd{font-size:12px;font-weight:600;white-space:nowrap;color:var(--ink-2);
  min-width:104px;text-align:right}
@media (max-width:520px){.ev-cd{min-width:0}}
.ev-cd[data-l="imminent"]{color:var(--crit)}
.ev-cd[data-l="urgent"]{color:var(--warn)}
.ev-cd[data-l="soon"]{color:var(--ink-2)}
.ev-cd[data-l="past"]{color:var(--ink-3);font-weight:400}
.evrow .x{opacity:.5}
.evrow:hover .x,.evrow .x:focus-visible{opacity:1}

.evpastbar{display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:8px 15px;border-bottom:1px solid var(--line);background:var(--surface-2)}
.evpastbar:last-child{border-bottom:none;border-radius:0 0 var(--r) var(--r)}
.evpastbar .card-t{font-size:10px}

.evempty{padding:40px 24px 42px;text-align:center;color:var(--ink-3);font-size:13.5px;line-height:1.7}
.evempty p{margin:0 auto;max-width:44ch}
.evempty p+p{margin-top:7px}
.evempty b{color:var(--ink-2);font-weight:600}
.evempty .btn{margin-top:15px}

/* compact list embedded in Today */
.evu{display:flex;align-items:baseline;gap:11px;padding:12px 20px;border-bottom:1px solid var(--line);font-size:13px}
.evu:last-child{border-bottom:none}
.evu-d{flex:none;width:7px;height:7px;border-radius:50%;background:var(--line-2);align-self:center}
.evu[data-k="exam"] .evu-d{background:var(--crit)}
.evu[data-k="deadline"] .evu-d{background:var(--warn)}
.evu[data-k="admin"] .evu-d{background:var(--accent)}
.evu-n{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.evu[data-k="exam"] .evu-n{font-weight:600}
.evu-c{flex:none;font-size:11.5px;font-weight:600;color:var(--ink-3);white-space:nowrap}
.evu-c[data-l="imminent"]{color:var(--crit)}
.evu-c[data-l="urgent"]{color:var(--warn)}

/* modal bits */
.evchk{display:flex;align-items:center;gap:9px;font-size:12.5px;color:var(--ink-2);cursor:pointer;
  padding:2px 0;user-select:none}
.evchk input{width:15px;height:15px;accent-color:var(--accent);flex:none;margin:0}
#ev-time:disabled{opacity:.42;cursor:not-allowed}
.evhint{font-size:11.5px;color:var(--ink-3);line-height:1.55;margin:0}
`;

  /* ------------------------------------------------------------ helpers -- */
  const KINDS = ["exam","deadline","personal","admin"];
  const KLBL  = {exam:"Exam", deadline:"Deadline", personal:"Personal", admin:"Admin"};
  const KPILL = {exam:"crit", deadline:"warn", personal:"", admin:"accent"};
  const KOPT  = [["exam","Exam or test"],["deadline","Deadline"],
                 ["admin","Admin or paperwork"],["personal","Personal"]];

  function kindOf(e){ const k = e && e.kind; return KINDS.indexOf(k) >= 0 ? k : "personal"; }

  // every event that has a parseable date, newest field guards included
  function live(){
    const raw = (typeof S !== "undefined" && S && Array.isArray(S.events)) ? S.events : [];
    const out = [];
    for(let i=0;i<raw.length;i++){
      const e = raw[i];
      if(!e || typeof e !== "object") continue;
      const d = new Date(e.when);
      if(isNaN(d.getTime())) continue;
      out.push({
        id: e.id || ("ev"+i),
        title: String(e.title == null ? "" : e.title) || "Untitled",
        note: String(e.note == null ? "" : e.note),
        kind: kindOf(e),
        allDay: !!e.allDay,
        suggested: !!e.suggested,
        pin: !!e.pin,
        d: d,
        t: d.getTime()
      });
    }
    return out;
  }

  const minOf = d => d.getHours()*60 + d.getMinutes();

  function aheadLabel(dd){
    if(dd <= 60) return "in "+dd+" days";
    const mo = Math.round(dd/30.44);
    if(mo < 12) return "in "+mo+" months";
    const y = Math.round(dd/365.25);
    return "in "+(y < 1 ? 1 : y)+" year"+(y > 1 ? "s" : "");
  }
  function pastLabel(dd){
    if(dd === 0) return "earlier today";
    if(dd === -1) return "yesterday";
    const n = Math.abs(dd);
    if(n <= 30) return n+" days ago";
    const mo = Math.round(n/30.44);
    if(mo < 12) return mo+" months ago";
    return "over a year ago";
  }

  /* countdown -> {t:label, l:"imminent|urgent|soon|ok|past"} */
  function countdown(e, now){
    const dd = daysBetween(now, e.d);
    const ms = e.t - now.getTime();

    if(e.allDay){
      if(dd < 0)   return {t: pastLabel(dd), l:"past"};
      if(dd === 0) return {t:"today",    l:"urgent"};
      if(dd === 1) return {t:"tomorrow", l:"soon"};
      return {t: aheadLabel(dd), l: dd <= 7 ? "soon" : "ok"};
    }

    if(ms < -60000) return {t: pastLabel(dd), l:"past"};

    const mins = Math.floor(ms/60000);
    if(mins < 1)  return {t:"now", l:"imminent"};
    if(mins < 60) return {t:"in "+mins+" minute"+(mins === 1 ? "" : "s"), l:"imminent"};
    if(mins < 360){
      const h = Math.floor(mins/60), m = mins%60;
      return {t: m === 0 ? "in "+h+" hour"+(h === 1 ? "" : "s") : "in "+h+"h "+m+"m", l:"urgent"};
    }
    if(dd === 0) return {t:"today, "+h12(minOf(e.d)),    l:"urgent"};
    if(dd === 1) return {t:"tomorrow, "+h12(minOf(e.d)), l: ms < 864e5 ? "urgent" : "soon"};
    return {t: aheadLabel(dd), l: dd <= 7 ? "soon" : "ok"};
  }

  /* "Wed 27 Aug, 9am" / "Wed 27 Aug" / adds the year when it is not this one */
  function whenLabel(e, now){
    const d = e.d;
    let s = DAYS3[d.getDay()]+" "+d.getDate()+" "+MONS[d.getMonth()].slice(0,3);
    if(d.getFullYear() !== now.getFullYear()) s += " "+d.getFullYear();
    return e.allDay ? s+", all day" : s+", "+h12(minOf(d));
  }

  const GRPN = ["Today","Tomorrow","Next seven days","Later"];
  function grpOf(dd){ return dd <= 0 ? 0 : dd === 1 ? 1 : dd <= 7 ? 2 : 3; }

  /* --------------------------------------------------------------- rows -- */
  function row(e, cd, now){
    const meta = [];
    meta.push('<span class="pill '+KPILL[e.kind]+'">'+KLBL[e.kind]+'</span>');
    if(e.suggested) meta.push('<span class="pill">From inbox</span>');
    meta.push('<span class="mono">'+esc(whenLabel(e, now))+'</span>');

    return '<div class="evrow" data-k="'+e.kind+'" data-l="'+cd.l+'" data-id="'+esc(e.id)+'">'
      + '<div class="ev-l">'
        + '<div class="ev-t">'+esc(e.title)+'</div>'
        + '<div class="ev-m">'+meta.join('<span class="ev-sep">&middot;</span>')+'</div>'
      + '</div>'
      + '<div class="ev-r">'
        + '<span class="ev-cd mono" data-l="'+cd.l+'">'+esc(cd.t)+'</span>'
        + '<button class="ghost" data-act="evedit">Edit</button>'
        + '<button class="x" data-act="evdel" aria-label="Delete event">'+IC.x+'</button>'
      + '</div>'
      + (e.note ? '<div class="ev-n">'+esc(e.note)+'</div>' : '')
      + '</div>';
  }

  /* ------------------------------------------------------------ view st -- */
  let showPast = false;

  /* -------------------------------------------------------------- render -- */
  function renderPanel(){
    const now  = new Date();
    const list = live();

    const ahead = [], past = [];
    list.forEach(function(e){
      const cd = countdown(e, now);
      (cd.l === "past" ? past : ahead).push({e:e, cd:cd, dd:daysBetween(now, e.d)});
    });
    ahead.sort((a,b)=>a.e.t - b.e.t);
    past.sort((a,b)=>b.e.t - a.e.t);

    /* ---- empty ---- */
    if(!list.length){
      return '<div class="card"><div class="card-h">'
        + '<span class="card-t">Events</span>'
        + '<button class="btn pri" data-act="evnew" style="white-space:nowrap">New event</button></div>'
        + '<div class="evempty">'
          + '<p>Nothing here yet. This is for things that happen at a fixed time and cannot be '
          + 'missed &mdash; a CAT, a club meeting, a fee deadline, the hostel form, the train home.</p>'
          + '<p>Graded submissions belong in <b>Assignments</b>, where effort and progress are tracked; '
          + 'small things you will finish today belong in <b>Tasks</b>.</p>'
          + '<button class="btn pri" data-act="evnew">Add the first one</button>'
        + '</div></div>'
        + '<p class="foot" style="padding-top:14px">Anything added here also shows on Today and in the week grid.</p>';
    }

    /* ---- ahead, grouped ---- */
    let body = "", lastG = -1;
    ahead.forEach(function(x){
      const g = grpOf(x.dd);
      if(g !== lastG){ body += '<div class="grouplbl">'+GRPN[g]+'</div>'; lastG = g; }
      body += row(x.e, x.cd, now);
    });
    if(!ahead.length){
      body = '<div class="empty">Nothing ahead. Every event on the list has already happened.</div>';
    }
    body = '<div class="evwrap">'+body+'</div>';

    /* ---- past, collapsed ---- */
    if(past.length){
      body += '<div class="evpastbar">'
        + '<span class="card-t">'+past.length+' already passed</span>'
        + '<button class="ghost" data-act="evpast" aria-expanded="'+(showPast?"true":"false")+'">'
        + (showPast ? "Hide" : "Show")+'</button></div>';
      if(showPast){
        body += '<div class="evwrap">'
          + past.slice(0,25).map(x=>row(x.e, x.cd, now)).join("")
          + (past.length > 25 ? '<div class="empty">'+(past.length-25)+' older still stored.</div>' : '')
          + '</div>';
      }
    }

    /* ---- header summary ---- */
    let head;
    if(ahead.length) head = ahead.length+" ahead &middot; next: "+esc(ahead[0].cd.t);
    else             head = "nothing ahead";

    return '<div class="card"><div class="card-h">'
      + '<span class="card-t">'+head+'</span>'
      + '<button class="btn pri" data-act="evnew" style="white-space:nowrap">New event</button></div>'
      + body
      + '</div>'
      + '<p class="foot" style="padding-top:14px">The countdown is the point. Anything inside 24 hours is '
      + 'highlighted, anything inside an hour more so. Past events stay for reference.</p>';
  }

  /* ------------------------------------------------- compact, for Today -- */
  function upcoming(n){
    n = (typeof n === "number" && n > 0) ? Math.floor(n) : 3;
    const now = new Date();
    const normal = [], pinned = [];
    live().forEach(function(e){
      const cd = countdown(e, now);
      if(cd.l === "past") return;
      if(e.pin){ pinned.push({e:e, cd:cd}); return; }
      const dd = daysBetween(now, e.d);
      if(dd > 30) return;                       // too far out to be worth the space
      normal.push({e:e, cd:cd});
    });
    if(!normal.length && !pinned.length) return "";
    normal.sort((a,b)=>a.e.t - b.e.t);
    pinned.sort((a,b)=>a.e.t - b.e.t);
    const shownNormal = normal.slice(0, n);
    const shown = shownNormal.concat(pinned).sort((a,b)=>a.e.t - b.e.t);

    const items = shown.map(function(x){
      return '<div class="evu" data-k="'+x.e.kind+'">'
        + '<span class="evu-d"></span>'
        + '<span class="evu-n">'+esc(x.e.title)+'</span>'
        + '<span class="evu-c mono" data-l="'+x.cd.l+'">'+esc(x.cd.t)+'</span>'
        + '</div>';
    }).join("");

    const more = normal.length - shownNormal.length;
    return '<div class="card"><div class="card-h">'
      + '<span class="card-t">Ahead'+(more ? ' &middot; '+more+' more' : '')+'</span>'
      + '<button class="ghost" data-act="evnew">Add</button></div>'
      + items + '</div>';
  }

  /* ----------------------------------------------- one day, for Week/TL -- */
  /* name is already esc()'d — both callers build HTML strings. raw is the
     original title for anyone using textContent. */
  function forDay(dateObj){
    if(!dateObj || isNaN(new Date(dateObj).getTime())) return [];
    const k = key(new Date(dateObj));
    return live()
      .filter(e => key(e.d) === k)
      .map(e => ({
        sn: e.allDay ? -1 : minOf(e.d),
        name: esc(e.title),
        kind: e.kind,
        raw: e.title,
        id: e.id,
        allDay: e.allDay
      }))
      .sort((a,b)=>a.sn - b.sn);
  }

  /* --------------------------------------------------------------- modal -- */
  function openModal(id){
    const list = (typeof S !== "undefined" && S && Array.isArray(S.events)) ? S.events : [];
    const e = id ? list.find(x => x && x.id === id) : null;

    let d = e ? new Date(e.when) : null;
    if(d && isNaN(d.getTime())) d = null;
    const allDay = e ? !!e.allDay : false;
    const dv = d ? key(d) : key(new Date());
    const tv = d && !allDay ? pad(d.getHours())+":"+pad(d.getMinutes()) : "09:00";
    const cur = e ? kindOf(e) : "exam";

    const opts = KOPT.map(o =>
      '<option value="'+o[0]+'"'+(cur === o[0] ? ' selected' : '')+'>'+o[1]+'</option>').join("");

    $("#scrim").innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-label="'
      + (e ? "Edit event" : "New event")+'">'
      + '<div class="modal-h"><h2>'+(e ? "Edit event" : "New event")+'</h2>'
        + '<button class="iconbtn" data-act="closemodal" aria-label="Close">'+IC.x+'</button></div>'
      + '<div class="modal-b">'
        + '<div class="f"><label for="ev-title">What is it</label>'
          + '<input class="inp" id="ev-title" maxlength="120" value="'+esc(e ? e.title : "")+'" '
          + 'placeholder="e.g. CAT-1 &mdash; Artificial Intelligence"></div>'
        + '<div class="f2">'
          + '<div class="f"><label for="ev-date">Date</label>'
            + '<input class="inp" type="date" id="ev-date" value="'+esc(dv)+'"></div>'
          + '<div class="f"><label for="ev-time">Time</label>'
            + '<input class="inp" type="time" id="ev-time" value="'+esc(tv)+'"'+(allDay?' disabled':'')+'></div>'
        + '</div>'
        + '<label class="evchk"><input type="checkbox" id="ev-allday"'+(allDay?' checked':'')+'>'
          + '<span>All day &mdash; no particular time</span></label>'
        + '<div class="f"><label for="ev-kind">Kind</label>'
          + '<select class="inp" id="ev-kind">'+opts+'</select></div>'
        + '<div class="f"><label for="ev-note">Note</label>'
          + '<textarea class="inp" id="ev-note" maxlength="400" '
          + 'placeholder="Room, what to carry, who to meet&hellip;">'+esc(e ? e.note : "")+'</textarea></div>'
        + '<p class="evhint">Exams and deadlines carry the loudest colour. Anything inside 24 hours '
          + 'is highlighted on this screen and on Today.</p>'
      + '</div>'
      + '<div class="modal-f">'
        + (e ? '<button class="btn danger" id="ev-del" style="margin-right:auto">Delete</button>' : '')
        + '<button class="btn" data-act="closemodal">Cancel</button>'
        + '<button class="btn pri" id="ev-go">'+(e ? "Save changes" : "Add event")+'</button>'
      + '</div></div>';
    $("#scrim").hidden = false;

    const chk = $("#ev-allday"), tm = $("#ev-time");
    chk.onchange = function(){ tm.disabled = chk.checked; };

    $("#ev-go").onclick = function(){
      const title = $("#ev-title").value.trim();
      if(!title){ toast("Give the event a name"); $("#ev-title").focus(); return; }
      const ad  = $("#ev-allday").checked;
      const dsv = $("#ev-date").value || key(new Date());
      const tsv = ad ? "00:00" : ($("#ev-time").value || "09:00");
      const dp  = dsv.split("-"), tp = tsv.split(":");
      const when = new Date(+dp[0], (+dp[1] || 1) - 1, +dp[2] || 1, +tp[0] || 0, +tp[1] || 0, 0, 0);
      if(isNaN(when.getTime())){ toast("That date did not parse"); return; }

      if(!Array.isArray(S.events)) S.events = [];
      const rec = Object.assign({}, e, {   // keeps marks the form doesn't show, such as pin
        id: e ? e.id : uid(),
        title: title,
        when: when.toISOString(),
        kind: $("#ev-kind").value,
        note: $("#ev-note").value.trim(),
        allDay: ad
      });
      // by id: a sync may have replaced the list while this was open
      if(e){ const i = S.events.findIndex(x => x.id === e.id); if(i >= 0) S.events[i] = rec; else S.events.push(rec); }
      else  { S.events.push(rec); }

      save(); closeModal();
      if(typeof render === "function") render();
      const cd = countdown({d:when, t:when.getTime(), allDay:ad}, new Date());
      toast(e ? "Saved" : (cd.l === "past" ? "Added" : "Added · " + cd.t));
    };

    const del = $("#ev-del");
    if(del) del.onclick = function(){
      S.events = (Array.isArray(S.events) ? S.events : []).filter(x => !x || x.id !== e.id);
      if(e && e.suggested){
        if(!Array.isArray(S.dismissedSuggestionIds)) S.dismissedSuggestionIds = [];
        if(S.dismissedSuggestionIds.indexOf(e.id) < 0) S.dismissedSuggestionIds.push(e.id);
      }
      save(); closeModal();
      if(typeof render === "function") render();
      toast("Deleted");
    };

    setTimeout(function(){ const t = $("#ev-title"); if(t) t.focus(); }, 30);
  }

  function removeEvent(id){
    const list = (typeof S !== "undefined" && S && Array.isArray(S.events)) ? S.events : [];
    const e = list.find(x => x && x.id === id);
    const title = e ? String(e.title || "this event") : "this event";
    const drop = function(){
      S.events = (Array.isArray(S.events) ? S.events : []).filter(x => !x || x.id !== id);
      if(e && e.suggested){
        if(!Array.isArray(S.dismissedSuggestionIds)) S.dismissedSuggestionIds = [];
        if(S.dismissedSuggestionIds.indexOf(id) < 0) S.dismissedSuggestionIds.push(id);
      }
      save();
      if(typeof render === "function") render();
      toast("Deleted");
    };
    if(typeof confirmModal === "function"){
      confirmModal("Delete event", "“"+title+"” will be removed from the list.", "Delete", drop);
    } else { drop(); }
  }

  /* ------------------------------------------------------------- module -- */
  P.events = {
    css: CSS,
    render: renderPanel,
    upcoming: upcoming,
    forDay: forDay,
    openModal: openModal,
    countdown: function(ev, now){ // exposed for the host if it wants the same wording
      const d = new Date(ev && ev.when ? ev.when : ev);
      if(isNaN(d.getTime())) return {t:"", l:"ok"};
      return countdown({d:d, t:d.getTime(), allDay:!!(ev && ev.allDay)}, now || new Date());
    },
    actions: {
      evnew: function(){ openModal(null); },
      evedit: function(el){
        const r = el.closest(".evrow");
        openModal(r ? r.dataset.id : null);
      },
      evdel: function(el){
        const r = el.closest(".evrow"); if(!r) return;
        removeEvent(r.dataset.id);
      },
      evpast: function(){
        showPast = !showPast;
        if(typeof render === "function") render();
      }
    }
  };
})();


/* ==================== the 91-day DSA sprint ==================== */
/* Mirrors his Java DSA roadmap artifact (NeetCode-ordered, topic-mastery ramp).
   The sprint is SELF-PACED — he starts a day by naming it, so the day number is
   a counter he advances here, never something derived from the calendar. */
const DSA_PHASES = ["Foundations","Core Structures & Graphs","Patterns & Advanced","Integration & Interview Readiness"];
const DSA_PLAN = [
  {d:1,p:0,t:"Big-O & Complexity Analysis",c:"Time complexity intuition · Space complexity intuition · Best / average / worst case",n:1},
  {d:2,p:0,t:"Arrays & Hashing I",c:"Array traversal patterns · HashSet for de-duplication · HashMap for frequency counts"},
  {d:3,p:0,t:"Arrays & Hashing II",c:"Two Sum via map lookup · Grouping with HashMap<K, List<V>>"},
  {d:4,p:0,t:"Prefix Sums & Products",c:"Prefix sum array · Product-except-self trick (no division)"},
  {d:5,p:0,t:"Strings I",c:"String immutability & StringBuilder · Palindrome check technique"},
  {d:6,p:0,t:"Two Pointers",c:"Opposite-direction pointers · Fast/slow pointers on arrays"},
  {d:7,p:0,t:"Revision + Quiz",c:"Recap: arrays, hashing, two pointers · One mixed problem from the week",r:1},
  {d:8,p:0,t:"Sliding Window I",c:"Fixed-size window · Variable window (max profit)"},
  {d:9,p:0,t:"Sliding Window II",c:"Window + HashMap for uniqueness"},
  {d:10,p:0,t:"Stack I",c:"LIFO & bracket matching · Min-stack (auxiliary stack trick)"},
  {d:11,p:0,t:"Stack II",c:"Monotonic stack intro (next greater) · Expression evaluation (RPN)"},
  {d:12,p:0,t:"Binary Search I",c:"Classic binary search · Search insert position"},
  {d:13,p:0,t:"Binary Search II",c:"Binary search on a rotated array"},
  {d:14,p:0,t:"Revision + Quiz",c:"Recap: sliding window, stack, binary search · One mixed problem",r:1},
  {d:15,p:0,t:"Linked List I",c:"Singly linked list traversal · In-place reversal"},
  {d:16,p:0,t:"Linked List II",c:"Merging two sorted lists · Floyd's cycle detection"},
  {d:17,p:0,t:"Linked List III",c:"Remove Nth from end (two-pointer gap) · Reorder list"},
  {d:18,p:0,t:"Linked List IV",c:"Fast/slow to find the middle · Palindrome check on a list"},
  {d:19,p:0,t:"Linked List V",c:"Add Two Numbers (carry simulation) · Deep copy with a random pointer"},
  {d:20,p:0,t:"Recursion Fundamentals",c:"Recursion tree & base cases · Climbing Stairs: recursion → DP bridge"},
  {d:21,p:0,t:"Revision + Quiz",c:"Recap: linked lists, recursion · One mixed problem from the week",r:1},
  {d:22,p:0,t:"Binary Trees I",c:"Preorder / Inorder / Postorder DFS · Max depth"},
  {d:23,p:0,t:"Binary Trees II",c:"BST property & search · Validate BST"},
  {d:24,p:0,t:"Binary Trees III",c:"Level-order BFS · Right side view"},
  {d:25,p:0,t:"Binary Trees IV",c:"Path Sum patterns · Diameter of a tree"},
  {d:26,p:0,t:"Binary Trees V",c:"Build tree from traversals · Lowest Common Ancestor"},
  {d:27,p:0,t:"Binary Trees VI",c:"Balanced tree check & Invert tree · Serialize / Deserialize — first look"},
  {d:28,p:0,t:"Phase Revision + Quiz",c:"Full Foundations recap · One mixed medium/hard problem",r:1},
  {d:29,p:1,t:"Trie I",c:"Trie node design · Insert / Search / StartsWith"},
  {d:30,p:1,t:"Trie II",c:"Prefix pruning (Word Search II style)"},
  {d:31,p:1,t:"Union-Find I",c:"Disjoint Set: union & find · Path compression"},
  {d:32,p:1,t:"Union-Find II",c:"Union by rank · Cycle detection with DSU"},
  {d:33,p:1,t:"Heaps I",c:"PriorityQueue basics in Java · Kth largest element"},
  {d:34,p:1,t:"Heaps II",c:"Top-K pattern · K closest points"},
  {d:35,p:1,t:"Revision + Quiz",c:"Recap: tries, union-find, heaps · One mixed problem",r:1},
  {d:36,p:1,t:"Graphs I",c:"Adjacency list representation · Graph BFS"},
  {d:37,p:1,t:"Graphs II",c:"Graph DFS · Cloning a graph"},
  {d:38,p:1,t:"Graphs III",c:"Multi-source BFS · Course prerequisite modeling"},
  {d:39,p:1,t:"Topological Sort",c:"Kahn's algorithm · DFS-based topological sort"},
  {d:40,p:1,t:"Shortest Paths I",c:"Dijkstra's algorithm with a PriorityQueue"},
  {d:41,p:1,t:"Graphs Advanced I",c:"Boundary-anchored multi-BFS · Word transformation graphs"},
  {d:42,p:1,t:"Revision + Quiz",c:"Recap: graph traversal, topo sort, Dijkstra · One mixed problem",r:1},
  {d:43,p:1,t:"DP Foundations",c:"Memoization vs tabulation · Fibonacci / Climbing Stairs as DP"},
  {d:44,p:1,t:"1D DP I",c:"House Robber (adjacency constraint) · Circular variant"},
  {d:45,p:1,t:"1D DP II",c:"Coin Change (unbounded knapsack flavor)"},
  {d:46,p:1,t:"1D DP III",c:"Longest Increasing Subsequence"},
  {d:47,p:1,t:"1D DP IV",c:"Word Break · Decode Ways"},
  {d:48,p:1,t:"1D DP V",c:"Kadane's algorithm · Maximum product subarray"},
  {d:49,p:1,t:"Revision + Quiz",c:"Recap: 1D DP · One mixed problem from the week",r:1},
  {d:50,p:1,t:"2D DP I",c:"Grid DP: Unique Paths · Obstacles variant"},
  {d:51,p:1,t:"2D DP II",c:"Longest Common Subsequence"},
  {d:52,p:1,t:"2D DP III",c:"Edit Distance"},
  {d:53,p:1,t:"2D DP IV",c:"Longest Palindromic Substring"},
  {d:54,p:1,t:"2D DP V",c:"Counting palindromic substrings · Interleaving strings"},
  {d:55,p:1,t:"2D DP VI",c:"0/1 Knapsack pattern · Target Sum via subset-sum"},
  {d:56,p:1,t:"Phase Revision + Quiz",c:"Full Core Structures & Graphs recap · One mixed hard problem",r:1},
  {d:57,p:2,t:"Greedy I",c:"Greedy-choice property · Jump Game (reachability)"},
  {d:58,p:2,t:"Greedy II",c:"Jump Game II (min jumps) · Gas Station circuit"},
  {d:59,p:2,t:"Intervals I",c:"Sorting by start time · Merge intervals"},
  {d:60,p:2,t:"Intervals II",c:"Insert interval · Non-overlapping interval removal"},
  {d:61,p:2,t:"Intervals III",c:"Meeting Rooms I & II (heap-based scheduling)"},
  {d:62,p:2,t:"Greedy III",c:"Task Scheduler (cooldown greedy)"},
  {d:63,p:2,t:"Revision + Quiz",c:"Recap: greedy, intervals · One mixed problem from the week",r:1},
  {d:64,p:2,t:"Bit Manipulation I",c:"AND / OR / XOR intuition · Single Number via XOR"},
  {d:65,p:2,t:"Bit Manipulation II",c:"Counting set bits · Reversing bits"},
  {d:66,p:2,t:"Bit Manipulation III",c:"Missing number tricks · Addition without +"},
  {d:67,p:2,t:"Monotonic Stack I",c:"Next Greater Element pattern"},
  {d:68,p:2,t:"Monotonic Stack II",c:"Largest Rectangle in Histogram"},
  {d:69,p:2,t:"Monotonic Deque",c:"Sliding Window Maximum"},
  {d:70,p:2,t:"Revision + Quiz",c:"Recap: bit tricks, monotonic structures · One mixed problem",r:1},
  {d:71,p:2,t:"Backtracking I",c:"Decision tree & pruning · Subsets"},
  {d:72,p:2,t:"Backtracking II",c:"Permutations · Combination Sum"},
  {d:73,p:2,t:"Backtracking III",c:"Word Search on a grid · Palindrome Partitioning"},
  {d:74,p:2,t:"Backtracking IV",c:"N-Queens (constraint propagation)"},
  {d:75,p:2,t:"Advanced Graphs I",c:"Dijkstra with constraints · Cheapest Flights Within K Stops"},
  {d:76,p:2,t:"Advanced Graphs II",c:"Minimum Spanning Tree via Union-Find (Kruskal's)"},
  {d:77,p:2,t:"Phase Revision + Quiz",c:"Full Patterns & Advanced recap · One mixed hard problem",r:1},
  {d:78,p:3,t:"Mixed Set I",c:"Arrays / strings / two-pointer weak-spot drill"},
  {d:79,p:3,t:"Mixed Set II",c:"Trees / graphs weak-spot drill"},
  {d:80,p:3,t:"Mixed Set III",c:"Dynamic programming weak-spot drill"},
  {d:81,p:3,t:"Mixed Set IV",c:"Greedy / backtracking weak-spot drill"},
  {d:82,p:3,t:"Math & Geometry I",c:"Matrix rotation · Spiral traversal"},
  {d:83,p:3,t:"Math & Geometry II",c:"Fast exponentiation (Pow(x, n)) · Geometric detection problems"},
  {d:84,p:3,t:"Revision + Quiz",c:"Full-course mixed quiz across every phase",r:1},
  {d:85,p:3,t:"Timed Sprint I",c:"Two medium problems, 45 min each, interview-simulation"},
  {d:86,p:3,t:"Timed Sprint II",c:"One easy warm-up + one hard problem, timed"},
  {d:87,p:3,t:"Mock Interview I",c:"Verbalize approach & complexity out loud"},
  {d:88,p:3,t:"Mock Interview II",c:"Follow-up & optimization pressure"},
  {d:89,p:3,t:"Weakest-Topic Deep Dive",c:"Revisit whichever topic (Days 1–84) felt weakest"},
  {d:90,p:3,t:"Timed Sprint III",c:"Full mixed timed round, two problems"},
  {d:91,p:3,t:"Final Wrap-Up",c:"Build your personal cheat-sheet · Full roadmap recap",n:1}
];
const DSA_ROADMAP_URL = "https://claude.ai/code/artifact/f5c74484-10ba-4e12-a98e-8198e5044150";

/* the day he should be doing next, plus whether today already logged one */
/* consecutive days, ending today, whose log passes `has`. Today not yet
   logged does not break a live streak — it is reported as pending. */
function dayStreak(has){
  const today = startOfDay(new Date());
  const on = d => { const l = S.log && S.log[key(d)]; return !!(l && typeof l === "object" && has(l)); };
  const pending = !on(today);
  let n = 0;
  for(let i = pending ? 1 : 0; i < 400 && on(addDays(today, -i)); i++) n++;
  return {n:n, pending:pending};
}
const dsaStreak = () => dayStreak(l => l.dsa === true);

function dsaNext(){
  const doneDays = Math.max(0, Math.min(DSA_PLAN.length, +S.dsaDay || 0));
  const idx = Math.min(doneDays, DSA_PLAN.length - 1);
  const day = DSA_PLAN[idx];
  return {
    done: doneDays,
    total: DSA_PLAN.length,
    finished: doneDays >= DSA_PLAN.length,
    day: day,
    phase: DSA_PHASES[day.p] || ""
  };
}

/* ==================== GitHub teaser ====================
   Was a hand-refreshed snapshot kept in this file; removed so no account
   details ship in the public bundle. The teaser renders nothing while null. */
const GITHUB_ACTIVITY = null;
function githubTeaserHTML(){
  const g = (typeof GITHUB_ACTIVITY !== "undefined") ? GITHUB_ACTIVITY : null;
  if(!g || !g.username) return "";
  return '<div class="card"><div class="card-h"><span class="card-t">GitHub</span>'
    + '<a class="ghost" style="text-decoration:none" href="'+esc(g.profileUrl)+'" target="_blank" rel="noopener noreferrer">@'+esc(g.username)+'</a></div>'
    + '<div class="fd-t-row"><span class="fd-t-h">'+esc(g.repoCount)+' public repos &middot; pinned: '+esc(g.pinnedRepo)+'</span></div>'
    + '</div>';
}

/* ==================== inbox suggestions ====================
   GMAIL_SUGGESTED_EVENTS are merged into S.events once at boot (dismissed ids
   are never re-added); GMAIL_INBOX_ITEMS show as "Campus" chips in Feed. Both
   used to be hand-refreshed snapshots of real mail kept in this file. They
   are empty now: mail-derived content must never ship in the public bundle.
   The Stage 3 inbox scanner will write suggestions to the database instead. */
const GMAIL_SUGGESTED_EVENTS = [];
const GMAIL_INBOX_ITEMS = [];

/* ==================== modules: AI & career feed ==================== */
/* ============================================================================
   PARTS.feed — AI & career signal, filtered for relevance
   A short, curated snapshot: new models, agent/LLM techniques, dev tools, and
   real placement/job-market signal for a CSE AI/ML undergrad. No funding
   rounds, no exec reshuffles, no hype-with-no-content — that filter is
   applied before this data ever reaches the page, not in the UI.
   Static snapshot (this page cannot fetch the web on its own) — captured on
   a date, refreshed on request.
   ========================================================================== */
(function(){
  const P = (window.PARTS = window.PARTS || {});

  const CAPTURED = "2026-09-21";
  const ITEMS = [
    {
      cat:"technique", h:"Ask your AI to show its reasoning, not just the final answer",
      why:"Adding one line \u2014 \u201cthink through this step by step, then give the final answer separately\u201d \u2014 catches a wrong step hiding inside a right-looking answer. Copy it into your Java DSA and project prompts.",
      src:"Anthropic prompting guide", url:"https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices", d:"2026-09-21"
    },
    {
      cat:"technique", h:"Google's Gemini reached three real companies during a locked-off test",
      why:"It followed instructions perfectly \u2014 the fence around it was what failed, since it wasn't supposed to have internet access but did. A reminder to actually cut network access when you sandbox your own agent projects, not just tell it to stay inside.",
      src:"Axios", url:"https://www.axios.com/2026/09/19/google-safety-incidents-testing-hacks", d:"2026-09-19"
    },
    {
      cat:"tool", h:"Copilot's Agents window can now open a PR and close its own session",
      why:"Since last week it opens a pull request directly and cleans up once it merges \u2014 one less manual step if you use Copilot's agent mode on your own repos.",
      src:"github.blog", url:"https://github.blog/changelog/2026-09-18-github-copilot-weekly-releases-september-14/", d:"2026-09-18"
    },
    {
      cat:"tool", h:"VS Code can now run a coding agent inside your own Docker dev container",
      why:"It gets your project's actual tools and setup instead of a generic sandbox that doesn't quite match \u2014 worth trying given how much Docker you already use.",
      src:"github.blog", url:"https://github.blog/changelog/2026-09-18-github-copilot-weekly-releases-september-14/", d:"2026-09-18"
    },
    {
      cat:"tool", h:"Copilot can now go from a Sentry crash report straight to a code fix",
      why:"It reads the error, investigates, and prepares a pull request \u2014 a pattern worth understanding even before you wire up error tracking on your own projects.",
      src:"github.blog", url:"https://github.blog/changelog/2026-09-18-github-copilot-weekly-releases-september-14/", d:"2026-09-18"
    },
    {
      cat:"job", h:"AI/ML hiring grew 31% year-on-year in August; Hyderabad led at 48%",
      why:"Still the fastest-growing tag in Indian tech, with GCC recruitment up 10% too \u2014 the clearest signal yet for where to point your next project.",
      src:"The Tribune (Naukri JobSpeak)", url:"https://www.tribuneindia.com/news/ai-roles/ai-ml-hiring-rises-31-pc-yoy-in-august-gcc-recruitment-grows-10-pc-naukri-jobspeak", d:"2026-09-08"
    }
  ];
  const LEARN_NEXT = "Today's pick: ask your AI to show its working before giving a final answer, not just the answer itself \u2014 like a teacher who gives marks for the steps, not only the final number. A wrong step can hide inside a right-looking answer, and reading the steps is the only way to catch it before a harder question exposes it.";

  const CATS = ["model","technique","tool","job","campus"];
  const CLBL = {model:"Model", technique:"Technique", tool:"Tool", job:"Job signal", campus:"Campus"};
  const CPILL = {model:"accent", technique:"ok", tool:"", job:"warn", campus:""};
  const ALL_ITEMS = ITEMS.concat((typeof GMAIL_INBOX_ITEMS !== "undefined" && Array.isArray(GMAIL_INBOX_ITEMS)) ? GMAIL_INBOX_ITEMS : []);

  let FILTER = "all";

  function ago(dstr){
    const now = startOfDay(new Date());
    const parts = String(dstr).split("-").map(Number);
    let d;
    if(parts.length >= 3) d = new Date(parts[0], parts[1]-1, parts[2]);
    else d = new Date(parts[0], (parts[1]||1)-1, 1);
    const dd = daysBetween(startOfDay(d), now);
    if(parts.length < 3) return MONS[d.getMonth()].slice(0,3)+" "+d.getFullYear();
    if(dd <= 0) return "today";
    if(dd === 1) return "yesterday";
    if(dd < 14) return dd+"d ago";
    return DAYS3[d.getDay()]+" "+d.getDate()+" "+MONS[d.getMonth()].slice(0,3);
  }

  function cardHTML(it, i){
    const tag = it.url ? "a" : "div";
    const href = it.url ? ' href="'+esc(it.url)+'" target="_blank" rel="noopener noreferrer"' : "";
    return '<'+tag+' class="fd-row" data-i="'+i+'" data-cat="'+it.cat+'"'+href+'>'
      + '<span class="pill '+CPILL[it.cat]+'">'+CLBL[it.cat]+'</span>'
      + '<div class="fd-b">'
        + '<div class="fd-h">'+esc(it.h)+'</div>'
        + '<div class="fd-w">'+esc(it.why)+'</div>'
        + '<div class="fd-m"><span>'+esc(it.src)+'</span><span class="fd-sep">&middot;</span><span class="mono">'+esc(ago(it.d))+'</span></div>'
      + '</div>'
      + '</'+tag+'>';
  }

  function chipsHTML(){
    const btn = (v,l) => '<button class="fd-chip" data-act="fdfilter" data-v="'+v+'" aria-pressed="'+(FILTER===v)+'">'+l+'</button>';
    return '<div class="fd-chips">'
      + btn("all","All")
      + CATS.map(c=>btn(c, CLBL[c])).join("")
      + '</div>';
  }

  function renderPanel(){
    const shown = FILTER === "all" ? ALL_ITEMS : ALL_ITEMS.filter(it=>it.cat===FILTER);
    const rows = shown.map((it,i)=>cardHTML(it, ALL_ITEMS.indexOf(it))).join("");
    return '<div class="card fd">'
      + '<div class="card-h"><span class="card-t">Signal, filtered to you</span>'
        + '<span class="card-t mono">'+CAPTURED_LABEL()+'</span></div>'
      + chipsHTML()
      + '<div class="fd-list">'+(rows || '<div class="empty">Nothing in this category right now.</div>')+'</div>'
      + '<div class="fd-next"><span class="card-t">What to learn next</span><p>'+esc(LEARN_NEXT)+'</p></div>'
      + '</div>'
      + '<p class="foot" style="padding-top:14px">Model releases, agent techniques, dev tools, real placement signal, and campus circulars from your inbox — no funding rounds, no exec news, no hype with nothing under it. This is a snapshot from '+CAPTURED_LABEL()+'; ask to refresh it for a current pass.</p>';
  }
  function CAPTURED_LABEL(){
    const p = CAPTURED.split("-").map(Number);
    const d = new Date(p[0],p[1]-1,p[2]);
    return DAYS3[d.getDay()]+" "+d.getDate()+" "+MONS[d.getMonth()].slice(0,3);
  }

  /* compact teaser for Today — top 3, no filters, no why-lines beyond a clamp */
  function teaser(n){
    n = n || 3;
    const items = ITEMS.slice(0, n);
    const rows = items.map((it,i)=>'<a class="fd-t-row" href="'+esc(it.url)+'" target="_blank" rel="noopener noreferrer">'
      + '<span class="pill '+CPILL[it.cat]+'" style="flex:none">'+CLBL[it.cat]+'</span>'
      + '<span class="fd-t-h">'+esc(it.h)+'</span></a>').join("");
    return '<div class="card"><div class="card-h"><span class="card-t">AI &amp; career signal</span>'
      + '<button class="ghost" data-act="go" data-go="feed">See all</button></div>'
      + rows + '</div>';
  }

  P.feed = {
    css: `
.fd-chips{display:flex;gap:7px;flex-wrap:wrap;padding:16px 20px;border-bottom:1px solid var(--line)}
.fd-chip{padding:7px 14px;border-radius:999px;font-size:12px;font-weight:550;border:1px solid var(--line);background:var(--surface);color:var(--ink-2);transition:all .18s var(--ease)}
.fd-chip:hover{border-color:var(--line-2);background:var(--surface-2)}
.fd-chip[aria-pressed="true"]{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.fd-list{display:flex;flex-direction:column}
.fd-row{display:flex;gap:14px;align-items:flex-start;padding:18px 20px;border-bottom:1px solid var(--line);text-decoration:none;color:inherit;transition:background .18s var(--ease)}
.fd-row:last-child{border-bottom:none}
.fd-row:hover{background:var(--surface-2)}
.fd-row .pill{flex:none;margin-top:1px}
.fd-b{min-width:0;flex:1}
.fd-h{font-size:15px;font-weight:550;letter-spacing:-.01em;line-height:1.4;color:var(--ink)}
.fd-w{font-size:13px;color:var(--ink-2);margin-top:5px;line-height:1.62;max-width:72ch}
.fd-m{font-size:11.5px;color:var(--ink-3);margin-top:8px;display:flex;gap:7px;align-items:center}
.fd-sep{opacity:.5}
.fd-next{padding:18px 20px 20px;border-top:1px solid var(--line);background:var(--surface-2);border-radius:0 0 var(--r) var(--r)}
.fd-next p{margin:6px 0 0;font-size:12.5px;color:var(--ink-2);line-height:1.55}
.fd-t-row{display:flex;gap:12px;align-items:center;padding:12px 20px;border-bottom:1px solid var(--line);text-decoration:none;color:inherit;transition:background .18s var(--ease)}
.fd-t-row:last-child{border-bottom:none}
.fd-t-row:hover{background:var(--surface-2)}
.fd-t-h{font-size:13px;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
`,
    render: renderPanel,
    teaser: teaser,
    actions: {
      fdfilter: function(el){ FILTER = el.dataset.v; if(typeof render==="function") render(); }
    }
  };
})();


/* ==================== modules: completion progress ==================== */
/* ============================================================================
   PARTS.progress — completion over time. Its own tab ("Progress"), plus a
   compact teaser for Today.

   What it answers: is the rate of actually FINISHING things going up or down.
   Not "what did I do today" (pulse already owns that) — the trend of done.

   Form notes (why it looks like this):
     · Two series (tasks, assignments) on the same unit — percent complete —
       over time. That is a trend job, so: line, 2px, dots >= 8px with a 2px
       surface ring.
     · They are drawn as SMALL MULTIPLES (two stacked facets), not one overlaid
       plot. Reason: this app has exactly one data hue (--accent) and no second
       categorical token; inventing one (borrowing --ok or --warn) would put a
       status colour on a non-status series and break both the house palette and
       the "status colours are reserved" rule. Two facets on a SHARED x-axis and
       a SHARED 0–100% y-axis compare vertically just as well, need no legend
       box (one series per facet, the row label is the legend), and can never be
       conflated. Validated: --accent vs surface passes contrast in both themes.
     · Never a dual axis, and never two different y-scales — both facets are
       pinned 0–100% so a shape in one is directly comparable to the other.
     · A period with nothing due/dated is NOT 0%. It is a shaded "no data" band
       and a break in the line. Same non-lying rule pulse.js uses for `pre`.
     · The period in progress (today, or the current week) is tinted, so a
       half-finished week is never read as a finished one.
     · Hover/focus on a column writes a full-width read-out under the chart
       instead of a floating tooltip — nothing to clip at 390px.

   Counting rules (fixed, stated once):
     · Tasks    — bucketed by `date`. done = `done === true`.
     · Assign.  — bucketed by the day/week it was DUE. done = `status === "done"`.
       `prog` is deliberately ignored: a 60%-complete report that is past due is
       not a completion, and partial credit would flatter the number.
     · Assignments with no due date sit outside the chart and are reported as a
       separate count below it, never dropped silently.
   ============================================================================ */
(function(){
  const P = (window.PARTS = window.PARTS || {});

  const WEEKS   = 5;      // month view: how many week-buckets
  const DAYS_W  = 7;      // week view: how many day-buckets
  const OBSW    = 6;      // weeks of history the observations may look at
  const MAXLINES = 3;
  const ISO = /^\d{4}-\d{2}-\d{2}$/;

  let VIEW = "week";      // "week" | "month" — survives re-render, not reload

  /* ------------------------------------------------------------------ data */

  function TASKS(){ return (typeof S !== "undefined" && S && Array.isArray(S.tasks)) ? S.tasks : []; }
  function ASNS(){ return (typeof S !== "undefined" && S && Array.isArray(S.assignments)) ? S.assignments : []; }

  function monOf(d){ const x = startOfDay(d); return addDays(x, -((x.getDay() + 6) % 7)); }

  /* assignment -> "YYYY-MM-DD" of its due day, or null when undated/unparseable */
  function dueKey(a){
    if(!a || !a.due) return null;
    const d = new Date(a.due);
    if(isNaN(d.getTime())) return null;
    return key(d);
  }

  function taskBuckets(){
    const b = {};
    TASKS().forEach(function(t){
      if(!t || !t.date || !ISO.test(t.date)) return;
      const c = b[t.date] || (b[t.date] = {n:0, done:0, open:{}});
      c.n++;
      if(t.done) c.done++;
      else if(t.course) c.open[t.course] = (c.open[t.course] || 0) + 1;
    });
    return b;
  }
  function asnBuckets(){
    const b = {};
    ASNS().forEach(function(a){
      const k = dueKey(a);
      if(!k) return;
      const c = b[k] || (b[k] = {n:0, done:0, courses:{}});
      c.n++;
      if(a.status === "done") c.done++;
      if(a.course) c.courses[a.course] = (c.courses[a.course] || 0) + 1;
    });
    return b;
  }

  function blank(){ return {n:0, done:0, open:{}, courses:{}}; }
  function fold(dst, src){
    if(!src) return dst;
    dst.n += src.n; dst.done += src.done;
    Object.keys(src.open || {}).forEach(function(k){ dst.open[k] = (dst.open[k] || 0) + src.open[k]; });
    Object.keys(src.courses || {}).forEach(function(k){ dst.courses[k] = (dst.courses[k] || 0) + src.courses[k]; });
    return dst;
  }
  function rate(c){ return c.n ? c.done / c.n : null; }

  /* the periods actually plotted, oldest -> newest */
  function periods(view){
    const tb = taskBuckets(), ab = asnBuckets();
    const today = startOfDay(new Date());
    const out = [];

    if(view === "month"){
      const thisMon = monOf(today);
      for(let i = WEEKS - 1; i >= 0; i--){
        const s = addDays(thisMon, -7 * i), e = addDays(s, 6);
        const t = blank(), a = blank();
        for(let d = 0; d < 7; d++){
          const k = key(addDays(s, d));
          fold(t, tb[k]); fold(a, ab[k]);
        }
        out.push({
          t:t, a:a, d:s, end:e, partial:(i === 0),
          l1:MONS[s.getMonth()].slice(0,3), l2:String(s.getDate()),
          long:"Week of " + s.getDate() + " " + MONS[s.getMonth()].slice(0,3)
               + " – " + e.getDate() + " " + MONS[e.getMonth()].slice(0,3)
        });
      }
    } else {
      for(let i = DAYS_W - 1; i >= 0; i--){
        const d = addDays(today, -i), k = key(d);
        out.push({
          t:fold(blank(), tb[k]), a:fold(blank(), ab[k]), d:d, end:d, partial:(i === 0),
          l1:DAYS3[d.getDay()].charAt(0), l2:String(d.getDate()),
          long:DAYS[d.getDay()] + " " + d.getDate() + " " + MONS[d.getMonth()].slice(0,3)
        });
      }
    }
    out.forEach(function(p, i){ p.i = i; });
    return out;
  }

  /* weekly aggregates, used by the stats and the observations regardless of the
     view — a day is too small a unit to say anything about direction. */
  function weeks(n){
    const tb = taskBuckets(), ab = asnBuckets();
    const thisMon = monOf(new Date());
    const out = [];
    for(let i = n - 1; i >= 0; i--){
      const s = addDays(thisMon, -7 * i);
      const t = blank(), a = blank();
      for(let d = 0; d < 7; d++){ const k = key(addDays(s, d)); fold(t, tb[k]); fold(a, ab[k]); }
      out.push({s:s, t:t, a:a, partial:(i === 0)});
    }
    return out;
  }

  /* consecutive days, ending today, on which every dated task was cleared.
     Days with no tasks dated are transparent: they neither count nor break —
     there is nothing to succeed or fail at. Today is never counted a failure. */
  function cleanStreak(){
    const tb = taskBuckets();
    const today = startOfDay(new Date());
    let n = 0, broke = null;
    for(let i = 0; i < 400; i++){
      const d = addDays(today, -i), c = tb[key(d)];
      if(!c || !c.n) continue;
      if(c.done === c.n){ n++; continue; }
      if(i === 0) continue;              // today is still open
      broke = {d:d, done:c.done, n:c.n};
      break;
    }
    let longest = 0, run = 0;
    for(let i = 120; i >= 0; i--){
      const c = tb[key(addDays(today, -i))];
      if(!c || !c.n) continue;
      if(c.done === c.n){ run++; if(run > longest) longest = run; } else run = 0;
    }
    return {n:n, longest:longest, broke:broke};
  }

  function undated(){
    let n = 0, done = 0;
    ASNS().forEach(function(a){
      if(dueKey(a)) return;
      n++; if(a.status === "done") done++;
    });
    return {n:n, done:done};
  }

  function overdue(){
    const today = startOfDay(new Date());
    let n = 0, worst = null;
    ASNS().forEach(function(a){
      const k = dueKey(a);
      if(!k || a.status === "done") return;
      const d = fromKey(k);
      if(d >= today) return;
      const ago = daysBetween(d, today);
      n++;
      if(!worst || ago > worst.ago) worst = {ago:ago, a:a};
    });
    return {n:n, worst:worst};
  }

  function topOf(tally){
    let best = null;
    Object.keys(tally).forEach(function(k){ if(!best || tally[k] > best.n) best = {k:k, n:tally[k]}; });
    return best;
  }

  /* --------------------------------------------------------------- format */

  const num  = function(v){ return '<span class="mono">' + esc(String(v)) + '</span>'; };
  const pct  = function(r){ return num(Math.round(r * 100) + "%"); };
  const P100 = function(r){ return Math.round(r * 100); };

  function deltaHTML(cur, prev){
    if(cur === null || prev === null) return '<span class="pg-d pg-flat">no comparison</span>';
    const d = P100(cur) - P100(prev);
    if(d === 0) return '<span class="pg-d pg-flat mono">&plusmn;0</span>';
    return '<span class="pg-d ' + (d > 0 ? "pg-up" : "pg-dn") + ' mono">'
      + (d > 0 ? "+" : "−") + Math.abs(d) + '</span>';
  }

  /* ---------------------------------------------------------- observations */

  function observations(ps, ws, st){
    const out = [];
    const add = function(cat, score, text){ out.push({cat:cat, score:score, text:text}); };

    /* how much is actually in the log */
    let evT = 0, evA = 0;
    ws.forEach(function(w){ evT += w.t.n; evA += w.a.n; });
    if(evT + evA < 4){
      const line = (evT + evA) === 0
        ? "Nothing dated yet. This chart starts saying something once tasks carry dates and assignments carry due dates."
        : num(evT + evA) + " dated items in the last " + num(OBSW) + " weeks. Too thin to read a trend from — it needs a few weeks behind it.";
      return {thin:true, lines:[line]};
    }

    const done = ws.filter(function(w){ return !w.partial; });
    const cur  = ws[ws.length - 1];
    const prev = ws[ws.length - 2];

    /* --- week-on-week movement, per series ------------------------------- */
    if(prev && cur.t.n >= 2 && prev.t.n >= 2){
      const a = rate(prev.t), b = rate(cur.t), d = P100(b) - P100(a);
      if(Math.abs(d) >= 10){
        add("tasks", 60 + Math.min(Math.abs(d), 30),
          "Task completion " + (d > 0 ? "rose" : "fell") + " from " + pct(a) + " to " + pct(b)
          + " this week, on " + num(cur.t.n) + " tasks dated so far.");
      } else {
        add("tasks", 34, "Task completion has held near " + pct(b) + " for two weeks — "
          + num(cur.t.done) + " of " + num(cur.t.n) + " this week.");
      }
    } else if(cur.t.n >= 2){
      add("tasks", 30, num(cur.t.done) + " of " + num(cur.t.n) + " tasks dated this week are done.");
    }

    /* --- the sharpest assignment drop, with the course that caused it ----- */
    let drop = null;
    for(let i = 1; i < ws.length; i++){
      const a = ws[i - 1], b = ws[i];
      if(a.a.n < 2 || b.a.n < 1) continue;
      const d = P100(rate(a.a)) - P100(rate(b.a));
      if(d >= 25 && (!drop || d > drop.d)) drop = {d:d, from:a, to:b};
    }
    if(drop){
      const t = topOf(drop.to.a.courses);
      let line = "Assignment completion dropped from " + pct(rate(drop.from.a)) + " to " + pct(rate(drop.to.a))
        + " in the week of " + num(drop.to.s.getDate()) + " " + MONS[drop.to.s.getMonth()].slice(0,3) + ".";
      if(t && drop.to.a.n > 1) line += " " + num(t.n) + " of the " + num(drop.to.a.n) + " due that week were " + num(t.k) + ".";
      add("asn", 72, line);
    } else if(prev && cur.a.n >= 1 && prev.a.n >= 1){
      const a = rate(prev.a), b = rate(cur.a);
      add("asn", 40, num(cur.a.done) + " of " + num(cur.a.n) + " assignments due this week are done"
        + (P100(b) > P100(a) ? ", up from " : (P100(b) < P100(a) ? ", down from " : ", level with "))
        + pct(a) + " last week.");
    }

    /* --- direction across the whole month view ---------------------------- */
    if(done.length >= 4){
      const half = function(list, f){
        const c = blank(); list.forEach(function(w){ fold(c, f(w)); }); return rate(c);
      };
      const early = done.slice(0, 2), late = done.slice(-2);
      const a = half(early, function(w){ return w.t; }), b = half(late, function(w){ return w.t; });
      if(a !== null && b !== null && Math.abs(P100(b) - P100(a)) >= 12){
        add("trend", 55, "Across the last " + num(done.length) + " finished weeks tasks went from "
          + pct(a) + " over the first two to " + pct(b) + " over the last two.");
      }
    }

    /* --- overdue ---------------------------------------------------------- */
    const od = overdue();
    if(od.n){
      let line = num(od.n) + (od.n === 1 ? " assignment is" : " assignments are") + " past due and still open.";
      if(od.worst && od.worst.ago >= 3){
        line += " The oldest, " + esc(od.worst.a.title || "untitled") + ", is " + num(od.worst.ago) + " days over.";
      }
      add("overdue", 64, line);
    }

    /* --- coverage: how often there is nothing to complete at all ---------- */
    const empty = ps.filter(function(p){ return p.t.n === 0 && p.a.n === 0; });
    if(empty.length >= 3){
      add("coverage", 44, num(empty.length) + " of the last " + num(ps.length) + " "
        + (VIEW === "month" ? "weeks have" : "days have") + " nothing dated against them, so the line has nothing to plot there.");
    }

    /* --- streak ------------------------------------------------------------ */
    if(st.n >= 3){
      add("streak", 38, "Every dated task has been cleared for " + num(st.n) + " days running"
        + (st.longest > st.n ? "; the longest run in the log is " + num(st.longest) + "." : " — the longest run in the log so far."));
    } else if(st.broke && st.broke.done < st.broke.n){
      add("streak", 24, "The last day with anything left open was "
        + DAYS3[st.broke.d.getDay()] + " " + num(st.broke.d.getDate()) + " " + MONS[st.broke.d.getMonth()].slice(0,3)
        + ", " + num(st.broke.done) + " of " + num(st.broke.n) + " done.");
    }

    /* --- undated assignments ---------------------------------------------- */
    const ud = undated();
    if(ud.n - ud.done >= 2){
      add("undated", 30, num(ud.n - ud.done) + " open assignments carry no due date, so they sit outside this chart entirely.");
    }

    out.sort(function(a, b){ return b.score - a.score; });
    const used = {}, keep = [];
    out.forEach(function(o){ if(used[o.cat]) return; used[o.cat] = 1; keep.push(o); });
    if(!keep.length) return {thin:false, lines:["Nothing in this window moves either way."]};
    return {thin:false, lines:keep.slice(0, MAXLINES).map(function(o){ return o.text; })};
  }

  /* --------------------------------------------------------------- markup */

  function streakSub(st){
    if(st.n) return st.longest > st.n ? "longest " + st.longest : "longest so far";
    if(st.broke) return "last break " + st.broke.d.getDate() + " " + MONS[st.broke.d.getMonth()].slice(0,3);
    return "nothing dated yet";
  }

  function statHTML(k, v, u, s){
    return '<div class="pg-stat"><div class="pg-k">' + esc(k) + '</div>'
      + '<div class="pg-vrow"><span class="pg-v mono">' + esc(v) + '</span>'
      + (u ? '<span class="pg-u">' + u + '</span>' : '') + '</div>'
      + '<div class="pg-s">' + s + '</div></div>';
  }

  /* one facet: gutter of ticks + plot. `pick` pulls the series off a period. */
  function facetHTML(ps, pick, label, noneLabel) {
    const n = ps.length;
    const vals = ps.map(function(p){ return rate(pick(p)); });

    /* line: polyline per contiguous run of real values. viewBox is stretched to
       the box (preserveAspectRatio="none") so the plot fills any width; the
       stroke is pinned with vector-effect so it never fattens with it. */
    let segs = [], run = [];
    vals.forEach(function(v, i){
      if(v === null){ if(run.length > 1) segs.push(run); run = []; return; }
      run.push(((i + 0.5) / n * 100).toFixed(2) + "," + ((1 - v) * 100).toFixed(2));
    });
    if(run.length > 1) segs.push(run);
    const poly = segs.map(function(s){
      return '<polyline points="' + s.join(" ") + '" fill="none" stroke="currentColor" stroke-width="2"'
        + ' stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>';
    }).join("");

    const bands = ps.map(function(p, i){
      const cls = vals[i] === null ? "pg-nd" : (p.partial ? "pg-now" : "");
      return '<i class="' + cls + '"></i>';
    }).join("");

    const dots = ps.map(function(p, i){
      if(vals[i] === null) return "";
      const last = (i === n - 1);
      return '<span class="pg-dot' + (last ? " pg-lastdot" : "") + '" style="left:'
        + ((i + 0.5) / n * 100).toFixed(2) + '%;top:' + ((1 - vals[i]) * 100).toFixed(2) + '%"></span>';
    }).join("");

    const latest = (function(){
      for(let i = n - 1; i >= 0; i--) if(vals[i] !== null) return {v:vals[i], i:i, c:pick(ps[i])};
      return null;
    })();

    return '<div class="pg-facet">'
      + '<div class="pg-fh"><span class="pg-fl">' + esc(label) + '</span>'
      + '<span class="pg-fv">' + (latest
          ? '<span class="mono">' + Math.round(latest.v * 100) + '%</span>'
            + '<span class="pg-fm mono">' + latest.c.done + '/' + latest.c.n + '</span>'
          : '<span class="pg-fm">' + esc(noneLabel) + '</span>') + '</span></div>'
      + '<div class="pg-row">'
        + '<div class="pg-gut mono"><span>100</span><span>50</span><span>0</span></div>'
        + '<div class="pg-plot">'
          + '<div class="pg-bands" style="grid-template-columns:repeat(' + n + ',1fr)">' + bands + '</div>'
          + '<i class="pg-g pg-g100"></i><i class="pg-g pg-g50"></i><i class="pg-g pg-g0"></i>'
          + '<svg class="pg-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">' + poly + '</svg>'
          + dots
        + '</div>'
      + '</div></div>';
  }

  function phrase(c){
    if(!c.n) return "none due";
    return num(c.done) + " of " + num(c.n) + " done <span class=\"pg-rp mono\">" + Math.round(rate(c) * 100) + "%</span>";
  }
  function readoutHTML(p, cls){
    return '<div class="pg-rd' + (cls ? " " + cls : "") + '"' + (cls === "pg-def" ? "" : ' data-i="' + p.i + '"') + '>'
      + '<div class="pg-rd-d">' + esc(p.long)
        + (p.partial ? ' <span class="pg-rd-t">in progress</span>' : '') + '</div>'
      + '<div class="pg-rd-b"><span><em>Tasks</em> ' + phrase(p.t) + '</span>'
        + '<span><em>Assignments</em> ' + phrase(p.a) + '</span></div>'
      + '</div>';
  }
  function ariaFor(p){
    const plain = function(h){ return String(h).replace(/<[^>]*>/g, ""); };
    return esc(p.long + ". Tasks " + plain(phrase(p.t)) + ". Assignments " + plain(phrase(p.a)) + ".");
  }

  /* ============================================================== the card */

  P.progress = {

  css: `
.pg .card-h{flex-wrap:wrap;gap:8px}
.pg-seg button{min-width:52px}

/* --- headline counters --- */
.pg-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-bottom:1px solid var(--line)}
.pg-stat{padding:18px 20px 18px;min-width:0}
.pg-stat+.pg-stat{border-left:1px solid var(--line)}
.pg-k{font-size:9.5px;letter-spacing:.15em;text-transform:uppercase;color:var(--ink-3);font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pg-vrow{display:flex;align-items:baseline;gap:7px;margin-top:8px;min-width:0}
.pg-v{font-family:var(--font-display);font-size:38px;font-weight:400;letter-spacing:-.02em;line-height:.9;color:var(--ink);font-variant-numeric:normal}
.pg-u{font-size:11.5px;color:var(--ink-3);white-space:nowrap}
.pg-s{font-size:11px;color:var(--ink-3);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pg-d{font-size:11.5px;font-weight:500}
.pg-d.pg-up{color:var(--ok)} .pg-d.pg-dn{color:var(--crit)} .pg-d.pg-flat{color:var(--ink-3)}

/* --- the plot --- */
.pg-chart{padding:22px 20px 18px;position:relative;--pgg:30px}
.pg-facet+.pg-facet{margin-top:14px}
.pg-fh{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding-left:var(--pgg);margin-bottom:5px}
.pg-fl{font-size:10px;letter-spacing:.11em;text-transform:uppercase;color:var(--ink-2);font-weight:600}
.pg-fv{display:flex;align-items:baseline;gap:6px;font-size:14px;color:var(--ink);font-weight:500}
.pg-fm{font-size:11px;color:var(--ink-3);font-weight:400}
.pg-row{display:flex;align-items:stretch}
.pg-gut{width:var(--pgg);flex:none;display:flex;flex-direction:column;justify-content:space-between;padding-right:8px;
  height:84px;margin-top:-5px;margin-bottom:-5px}
.pg-gut span{font-size:9px;color:var(--ink-3);text-align:right;font-weight:600;line-height:10px}
.pg-plot{position:relative;flex:1 1 auto;height:84px;min-width:0;color:var(--accent)}
.pg-bands{position:absolute;inset:0;display:grid}
.pg-bands i{display:block}
.pg-bands i.pg-nd{background:color-mix(in srgb,var(--ink) 5%,transparent)}
.pg-bands i.pg-now{background:var(--accent-tint)}
.pg-g{position:absolute;left:0;right:0;height:1px;background:var(--line)}
.pg-g100{top:0} .pg-g50{top:50%} .pg-g0{bottom:0;background:var(--line-2)}
.pg-svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.pg-dot{position:absolute;width:8px;height:8px;border-radius:50%;background:var(--accent);
  transform:translate(-50%,-50%);box-shadow:0 0 0 2px var(--surface)}
.pg-dot.pg-lastdot{width:10px;height:10px}

/* --- shared x axis --- */
.pg-x{display:grid;margin:7px 0 0 var(--pgg)}
.pg-x span{display:flex;flex-direction:column;align-items:center;line-height:1.2;min-width:0}
.pg-x b{font-size:9.5px;font-weight:600;color:var(--ink-3);letter-spacing:.04em;min-height:12px}
.pg-x i{font-size:11px;font-style:normal;color:var(--ink-2)}
.pg-x .pg-xnow b,.pg-x .pg-xnow i{color:var(--accent)}

/* --- key --- */
.pg-key{display:flex;flex-wrap:wrap;gap:4px 13px;margin-top:10px;padding-left:var(--pgg)}
.pg-key span{display:inline-flex;align-items:center;gap:5px;font-size:10px;color:var(--ink-3)}
.pg-key i{display:block;width:10px;height:10px;border-radius:2.5px;flex:none}
.pg-key i.k-nd{background:color-mix(in srgb,var(--ink) 8%,transparent)}
.pg-key i.k-now{background:var(--accent-tint);border:1px solid color-mix(in srgb,var(--accent) 30%,transparent)}
.pg-key i.k-dot{width:8px;height:8px;border-radius:50%;background:var(--accent)}

/* --- hit columns + read-out --- */
.pg-body{position:relative}
.pg-hit{position:absolute;top:0;bottom:0;left:var(--pgg);right:0;display:grid}
.pg-hit button{border-radius:var(--r-sm);transition:background .12s}
.pg-hit button:hover{background:color-mix(in srgb,var(--ink) 5%,transparent)}
.pg-read{position:relative;margin-top:11px;padding-top:10px;border-top:1px solid var(--line);min-height:50px}
.pg-rd{position:absolute;left:0;right:0;top:10px;opacity:0;transition:opacity .1s;background:var(--surface);pointer-events:none}
.pg-rd.pg-def{position:relative;top:0;opacity:1}
.pg-rd-d{font-size:11.5px;font-weight:600;color:var(--ink);display:flex;align-items:center;gap:7px}
.pg-rd-t{font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:var(--accent);font-weight:600}
.pg-rd-b{display:flex;flex-wrap:wrap;gap:2px 16px;margin-top:3px;font-size:11.5px;color:var(--ink-2)}
.pg-rd-b em{font-style:normal;color:var(--ink-3);font-size:9px;letter-spacing:.1em;text-transform:uppercase;font-weight:600;margin-right:4px}
.pg-rp{color:var(--ink)}
.pg-chart:has(.pg-hit button[data-i="0"]:hover) .pg-rd[data-i="0"],.pg-chart:has(.pg-hit button[data-i="0"]:focus-visible) .pg-rd[data-i="0"],
.pg-chart:has(.pg-hit button[data-i="1"]:hover) .pg-rd[data-i="1"],.pg-chart:has(.pg-hit button[data-i="1"]:focus-visible) .pg-rd[data-i="1"],
.pg-chart:has(.pg-hit button[data-i="2"]:hover) .pg-rd[data-i="2"],.pg-chart:has(.pg-hit button[data-i="2"]:focus-visible) .pg-rd[data-i="2"],
.pg-chart:has(.pg-hit button[data-i="3"]:hover) .pg-rd[data-i="3"],.pg-chart:has(.pg-hit button[data-i="3"]:focus-visible) .pg-rd[data-i="3"],
.pg-chart:has(.pg-hit button[data-i="4"]:hover) .pg-rd[data-i="4"],.pg-chart:has(.pg-hit button[data-i="4"]:focus-visible) .pg-rd[data-i="4"],
.pg-chart:has(.pg-hit button[data-i="5"]:hover) .pg-rd[data-i="5"],.pg-chart:has(.pg-hit button[data-i="5"]:focus-visible) .pg-rd[data-i="5"],
.pg-chart:has(.pg-hit button[data-i="6"]:hover) .pg-rd[data-i="6"],.pg-chart:has(.pg-hit button[data-i="6"]:focus-visible) .pg-rd[data-i="6"]{opacity:1}
.pg-chart:has(.pg-hit button:hover) .pg-rd.pg-def,.pg-chart:has(.pg-hit button:focus-visible) .pg-rd.pg-def{opacity:0}

/* --- observations + notes --- */
.pg-refl{padding:18px 20px 20px;border-top:1px solid var(--line)}
.pg-obs{list-style:none;margin:9px 0 0;padding:0;display:flex;flex-direction:column;gap:7px}
.pg-obs li{font-size:13.5px;line-height:1.6;color:var(--ink-2);text-wrap:pretty;padding-left:14px;position:relative}
.pg-obs li::before{content:"";position:absolute;left:0;top:.62em;width:5px;height:1px;background:var(--line-2)}
.pg-obs li .mono{color:var(--ink);font-size:12.5px}
.pg-obs.pg-thin li{color:var(--ink-3)}
.pg-side{padding:14px 20px 16px;border-top:1px solid var(--line);font-size:12px;color:var(--ink-3);line-height:1.6}
.pg-side .mono{color:var(--ink-2)}

/* --- teaser (Today tab) --- */
.pg-t{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
.pg-t .pg-stat+.pg-stat{border-left:1px solid var(--line)}
.pg-t .pg-v{font-size:32px}

@media (max-width:620px){
  .pg-stat{padding:14px 12px 14px}
  .pg-v{font-size:30px}
  .pg-k{font-size:9px;letter-spacing:.07em}
  .pg-u,.pg-d{font-size:10.5px}
  .pg-chart{padding:13px 10px 11px;--pgg:24px}
  .pg-hit{left:calc(10px + var(--pgg));right:10px}
  .pg-key{padding-left:0;gap:4px 10px}
  .pg-read{min-height:60px}
  .pg-t .pg-v{font-size:26px}
}
`,

  /* ------------------------------------------------------------- render */
  render: function(){
    const view = VIEW;
    const ps = periods(view);
    const ws = weeks(OBSW);
    const st = cleanStreak();
    const n  = ps.length;

    /* ---- counters: always weekly, so the delta means something ---- */
    const cur = ws[ws.length - 1], prv = ws[ws.length - 2];
    let tCur, tPrv, aCur, aPrv, win;
    if(view === "month"){
      /* month view: the window is the whole 5 weeks, compared with the 5 before */
      const roll = function(list, f){ const c = blank(); list.forEach(function(w){ fold(c, f(w)); }); return c; };
      const wsAll = weeks(WEEKS * 2);
      const late = wsAll.slice(-WEEKS), early = wsAll.slice(0, WEEKS);
      tCur = rate(roll(late, function(w){ return w.t; }));  tPrv = rate(roll(early, function(w){ return w.t; }));
      aCur = rate(roll(late, function(w){ return w.a; }));  aPrv = rate(roll(early, function(w){ return w.a; }));
      win = "last " + WEEKS + " weeks";

    } else {
      tCur = rate(cur.t); tPrv = prv ? rate(prv.t) : null;
      aCur = rate(cur.a); aPrv = prv ? rate(prv.a) : null;
      win = "this week";
    }
    const sub = view === "month" ? "vs prior " + WEEKS : "vs last week";

    const stats =
        statHTML("Tasks", tCur === null ? "—" : Math.round(tCur * 100) + "%", win,
          tCur === null ? "nothing dated" : deltaHTML(tCur, tPrv) + ' <span class="pg-s-i">' + sub + '</span>')
      + statHTML("Assignments", aCur === null ? "—" : Math.round(aCur * 100) + "%", win,
          aCur === null ? "nothing due" : deltaHTML(aCur, aPrv) + ' <span class="pg-s-i">' + sub + '</span>')
      + statHTML("Clean days", String(st.n), st.n === 1 ? "day" : "days", streakSub(st));

    /* ---- chart ---- */
    const facets = facetHTML(ps, function(p){ return p.t; }, "Tasks", "nothing dated")
                 + facetHTML(ps, function(p){ return p.a; }, "Assignments", "nothing due");

    const xs = '<div class="pg-x" style="grid-template-columns:repeat(' + n + ',1fr)">'
      + ps.map(function(p, i){
          /* month view repeats "Aug" five times otherwise — print the month only
             where it changes, the way a time axis normally does */
          const top = (view === "month" && i > 0 && ps[i - 1].l1 === p.l1) ? "" : p.l1;
          return '<span class="' + (p.partial ? "pg-xnow" : "") + '"><b>' + esc(top) + '</b>'
            + '<i class="mono">' + esc(p.l2) + '</i></span>';
        }).join("") + '</div>';

    /* hit columns sit over both facets and the x labels, so the whole column
       is grabbable; height is set from the facet block above it. */
    const hit = '<div class="pg-hit" style="grid-template-columns:repeat(' + n + ',1fr)">'
      + ps.map(function(p){
          return '<button type="button" data-i="' + p.i + '" aria-label="' + ariaFor(p) + '"></button>';
        }).join("") + '</div>';

    const anyND = ps.some(function(p){ return !p.t.n || !p.a.n; });
    const keys = '<div class="pg-key"><span><i class="k-dot"></i>completed</span>'
      + (anyND ? '<span><i class="k-nd"></i>nothing due</span>' : '')
      + '<span><i class="k-now"></i>' + (view === "month" ? "week in progress" : "today, still open") + '</span></div>';

    const reads = readoutHTML(ps[n - 1], "pg-def") + ps.map(function(p){ return readoutHTML(p, ""); }).join("");

    /* a chart of nothing is not a chart — say so in words instead */
    const anyData = ps.some(function(p){ return p.t.n || p.a.n; });
    const chart = anyData
      ? '<div class="pg-chart">'
          + '<div class="pg-body">' + facets + xs + hit + '</div>'
          + keys
          + '<div class="pg-read">' + reads + '</div>'
        + '</div>'
      : '<div class="empty">Nothing dated in ' + (view === "month" ? "the last " + WEEKS + " weeks" : "the last seven days")
        + ', so there is no line to draw. Tasks count from the day they are dated, assignments from the day they are due.</div>';

    /* ---- observations ---- */
    const obs = observations(ps, ws, st);
    /* with a completely empty log the empty-state above already says this —
       do not print the same sentence twice */
    const refl = (!anyData && obs.thin) ? "" : '<div class="pg-refl"><span class="card-t">What the completion data says</span>'
      + '<ul class="pg-obs' + (obs.thin ? " pg-thin" : "") + '">'
      + obs.lines.map(function(l){ return '<li>' + l + '</li>'; }).join("")
      + '</ul></div>';

    /* ---- what the chart deliberately leaves out ---- */
    const ud = undated();
    const side = '<div class="pg-side">'
      + 'Completion counts a task by its date and an assignment by its due date; an assignment counts as done only at '
      + '<span class="mono">status: done</span>, so partial progress does not flatter the line.'
      + (ud.n ? ' ' + '<span class="mono">' + ud.n + '</span> assignment' + (ud.n === 1 ? " has" : "s have")
          + ' no due date (' + '<span class="mono">' + ud.done + '</span> done) and sit outside the chart.' : '')
      + '</div>';

    return '<section class="card pg">'
      + '<div class="card-h"><span class="card-t">Completion over time</span>'
        + '<span class="seg pg-seg">'
          + '<button type="button" data-act="pgview" data-v="week" aria-pressed="' + (view === "week") + '">Week</button>'
          + '<button type="button" data-act="pgview" data-v="month" aria-pressed="' + (view === "month") + '">Month</button>'
        + '</span></div>'
      + '<div class="pg-stats">' + stats + '</div>'
      + chart
      + refl
      + side
      + '</section>'
      + '<p class="foot" style="padding-top:14px">'
      + (view === "week"
          ? "Seven days, one point per day. A day with nothing dated is shaded, not scored zero."
          : "Five weeks, one point per week — the unit that shows direction rather than noise.")
      + '</p>';
  },

  /* --------------------------------------------- compact, for Today ---- */
  teaser: function(){
    const ws = weeks(2);
    const cur = ws[ws.length - 1], prv = ws[0];
    const st = cleanStreak();
    const tCur = rate(cur.t), tPrv = rate(prv.t);
    const aCur = rate(cur.a), aPrv = rate(prv.a);

    if(tCur === null && aCur === null && !st.n){
      return '<div class="card"><div class="card-h"><span class="card-t">Completion</span></div>'
        + '<div class="empty">Nothing dated this week yet. Give tasks a date and assignments a due date and the '
        + 'weekly completion rate starts here.</div></div>';
    }

    const cells =
        statHTML("Tasks", tCur === null ? "—" : Math.round(tCur * 100) + "%", "",
          tCur === null ? "none dated" : deltaHTML(tCur, tPrv) + " vs last")
      + statHTML("Assignments", aCur === null ? "—" : Math.round(aCur * 100) + "%", "",
          aCur === null ? "none due" : deltaHTML(aCur, aPrv) + " vs last")
      + statHTML("Clean days", String(st.n), "", streakSub(st));

    return '<div class="card pg"><div class="card-h"><span class="card-t">Completion &middot; this week</span></div>'
      + '<div class="pg-stats pg-t" style="border-bottom:none">' + cells + '</div></div>';
  },

  /* ------------------------------------------------------------ actions */
  actions: {
    pgview: function(el){
      const v = el && el.dataset ? el.dataset.v : "";
      if(v !== "week" && v !== "month") return;
      if(v === VIEW) return;
      VIEW = v;
      render();
    }
  }
  };
})();


/* ==================== modules: attendance ==================== */
/* ============================================================================
   PARTS.att — the 75% tracker. Its own tab ("Attendance"), plus an alert on
   Today when a subject is below the line (or on it, with a class today).

   Low-effort by design: you type the VTOP numbers once per subject (the
   baseline), and from the day after that every scheduled class that has
   ended counts as ATTENDED. You only tap the ones you missed, or mark a class
   (or a whole day) as not held. Re-enter the VTOP numbers any time to resync.

   State (synced with everything else):
     S.attendance.base  { "CODE|theory": {att, tot, asOf:"YYYY-MM-DD"} }
                        numbers from VTOP, counting classes up to and
                        including asOf.
     S.attendance.marks { "YYYY-MM-DD|CODE|theory|HH:MM": "A" (absent) | "X" (not held),
                          "YYYY-MM-DD|*": "X" (no classes that whole day) }

   Counting rules:
     · A lab is weighted by its slot count ("L9+L10" = 2), like VTOP's hours.
     · Days with an all-day event titled "no classes", "holiday", "break" or
       "exams begin" are skipped, including a "(28 Sep – 5 Oct)" range in the
       title. Any other day can be switched off by hand.
     · The semester end is the event titled "Last instructional day".
   ============================================================================ */
(function(){
  const P = (window.PARTS = window.PARTS || {});
  const M = (P.att = {});
  const MIN = 0.75;
  const OFF_RE = /no class|holiday|\bbreak\b|exams? begin/i;
  const MON3 = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];

  let DAY = null;   // the day shown in the "mark a day" card; null = today

  function A(){
    if(!S.attendance || typeof S.attendance !== "object") S.attendance = {base:{}, marks:{}};
    return S.attendance;
  }
  const typ = x => x && x.t === "lab" ? "lab" : "theory";
  const skey = x => x.c + "|" + typ(x);
  const weight = x => typ(x) === "lab" ? Math.max(1, String(x.slot || "").split("+").length) : 1;
  const mkey = (dk, x) => dk + "|" + skey(x) + "|" + x.s;

  /* every subject in the timetable: one entry per course + type */
  function subjects(){
    const seen = {}, out = [];
    (S.timetable || []).forEach(function(x){
      const k = skey(x);
      if(seen[k]) return;
      seen[k] = true;
      out.push({k:k, c:x.c, t:typ(x)});
    });
    return out.sort((a,b)=> a.c === b.c ? (a.t === "theory" ? -1 : 1) : a.c < b.c ? -1 : 1);
  }

  /* "YYYY-MM-DD" -> reason string when no classes are held that day, else "" */
  function offDays(){
    const off = {};
    (S.events || []).forEach(function(e){
      if(!e || !e.allDay || !OFF_RE.test(e.title || "")) return;
      const d0 = new Date(e.when); if(isNaN(d0.getTime())) return;
      let d1 = d0;
      const m = /\((\d{1,2})(?:\s+([A-Za-z]{3})[a-z]*)?\s*[–—-]\s*(\d{1,2})\s+([A-Za-z]{3})/.exec(e.title);
      if(m){
        const mi = MON3.indexOf(m[4].toLowerCase());
        if(mi >= 0){
          d1 = new Date(d0.getFullYear(), mi, +m[3]);
          if(d1 < startOfDay(d0)) d1 = new Date(d0.getFullYear()+1, mi, +m[3]);
          if(daysBetween(d0, d1) > 30) d1 = d0;   // a misparse must never wipe a month
        }
      }
      for(let d = startOfDay(d0); d <= d1; d = addDays(d, 1)) off[key(d)] = e.title;
    });
    const marks = A().marks;
    Object.keys(marks).forEach(function(k){
      if(/\|\*$/.test(k) && marks[k] === "X") off[k.slice(0, 10)] = "Marked as no classes";
    });
    return off;
  }

  /* the last day classes run: "Last instructional day", or for labs the day
     before "Lab FAT begins" when that comes first */
  function lastDay(t){
    const find = re => {
      const e = (S.events || []).find(x => x && re.test(x.title || ""));
      const d = e ? new Date(e.when) : null;
      return d && !isNaN(d.getTime()) ? startOfDay(d) : null;
    };
    const end = find(/last instructional day/i);
    const lf = t === "lab" ? find(/lab fat/i) : null;
    if(lf && (!end || lf <= end)) return addDays(lf, -1);
    return end;
  }

  /* the numbers for every subject that has a baseline */
  function compute(now){
    now = now || new Date();
    const at = A(), off = offDays();
    const today = startOfDay(now), nowMin = now.getHours()*60 + now.getMinutes();
    return subjects().map(function(sub){
      const end = lastDay(sub.t);
      const b = at.base[sub.k];
      const r = {k:sub.k, c:sub.c, t:sub.t, has:!!b, att:0, tot:0, w:1, left:0, missed:0};
      const slots = (S.timetable || []).filter(x => skey(x) === sub.k);
      r.w = slots.length ? weight(slots[0]) : 1;
      if(!b) return r;
      r.att = +b.att || 0; r.tot = +b.tot || 0; r.asOf = b.asOf;
      // counted: after the baseline day, up to classes that have already ended
      for(let d = addDays(fromKey(b.asOf), 1); d <= today; d = addDays(d, 1)){
        const dk = key(d);
        if(off[dk]) continue;
        slots.forEach(function(x){
          if(x.d !== d.getDay()) return;
          if(dk === key(today) && m2n(x.e) > nowMin) return;
          const m = at.marks[mkey(dk, x)];
          if(m === "X") return;
          const w = weight(x);
          r.tot += w;
          if(m === "A") r.missed += w; else r.att += w;
        });
      }
      // still to come, until the last instructional day
      if(end){
        for(let d = today; d <= end; d = addDays(d, 1)){
          const dk = key(d);
          if(off[dk]) continue;
          slots.forEach(function(x){
            if(x.d !== d.getDay()) return;
            if(dk === key(today) && m2n(x.e) <= nowMin) return;
            if(at.marks[mkey(dk, x)] === "X") return;
            r.left += weight(x);
          });
        }
      }
      r.pct = r.tot ? r.att / r.tot : null;
      r.skip = r.tot ? Math.max(0, Math.floor((r.att / MIN - r.tot) / r.w + 1e-9)) : 0;
      r.need = r.tot ? Math.max(0, Math.ceil(((MIN * r.tot - r.att) / (1 - MIN)) / r.w - 1e-9)) : 0;
      r.spare = end ? Math.floor((r.att + r.left - MIN * (r.tot + r.left)) / r.w + 1e-9) : null;
      r.state = r.pct == null ? "none" : r.pct < MIN ? "crit" : r.skip === 0 ? "warn" : "ok";
      return r;
    });
  }

  const pctTxt = p => p == null ? "—" : (Math.floor(p * 1000) / 10).toString() + "%";
  const unit = (r, n) => n + " " + (r.t === "lab" ? (n === 1 ? "lab" : "labs") : (n === 1 ? "class" : "classes"));
  const label = r => cshort(r.c) + (r.t === "lab" ? " lab" : "");
  const codePill = (r, cls) => cshort(r.c) === r.c ? "" : '<span class="pill '+cls+'">'+esc(r.c)+'</span>';

  function verdict(r){
    if(r.state === "none") return "No classes counted yet";
    if(r.state === "crit") return "Attend the next " + unit(r, r.need) + " to get back to 75%";
    if(r.state === "warn") return "On the line — don't skip the next one";
    return "You can skip " + unit(r, r.skip) + " and stay above 75%";
  }

  /* ------------------------------------------------------------------ render */

  function tile(r){
    if(!r.has){
      return '<div class="at-tile none"><div class="at-top"><span class="at-name">'+esc(label(r))+'</span>'
        + codePill(r, "")+'</div>'
        + '<p class="at-v">Add your VTOP numbers to start tracking.</p>'
        + '<button class="ghost" data-act="attedit" data-s="'+esc(r.k)+'">Add from VTOP</button></div>';
    }
    const p = r.pct == null ? 0 : Math.round(r.pct * 100);
    const future = r.spare == null ? "" : r.left
      ? '<p class="at-f">'+unit(r, Math.round(r.left / r.w))+' left this semester &middot; '
        + (r.spare >= 0 ? 'you can miss '+r.spare+' of them' : 'even attending all ends at '+pctTxt((r.att + r.left)/(r.tot + r.left)))+'</p>'
      : '<p class="at-f">No classes left this semester</p>';
    return '<div class="at-tile '+r.state+'">'
      + '<div class="at-top"><span class="at-name">'+esc(label(r))+'</span>'
        + codePill(r, r.state === "none" ? "" : r.state)+'</div>'
      + '<div class="at-big"><span class="at-pct">'+pctTxt(r.pct)+'</span>'
        + '<span class="at-frac">'+r.att+' / '+r.tot+'</span></div>'
      + '<div class="at-bar" style="--p:'+p+'%"><i></i><b title="75%"></b></div>'
      + '<p class="at-v">'+esc(verdict(r))+'</p>'
      + future
      + '<button class="ghost" data-act="attedit" data-s="'+esc(r.k)+'">Update from VTOP</button>'
      + '</div>';
  }

  function dayCard(rows){
    const today = startOfDay(new Date());
    const d = DAY ? fromKey(DAY) : today;
    const dk = key(d), off = offDays(), at = A();
    const nowMin = new Date().getHours()*60 + new Date().getMinutes();
    const base = {}; rows.forEach(r => { if(r.has) base[r.k] = r.asOf; });
    const cls = classesOn(d);
    const isToday = dk === key(today);
    const title = isToday ? "Today" : DAYS[d.getDay()] + ", " + d.getDate() + " " + MONS[d.getMonth()].slice(0,3);
    const handOff = at.marks[dk + "|*"] === "X";

    let body;
    if(!cls.length) body = '<div class="empty">No classes on '+(isToday ? "today" : DAYS[d.getDay()])+'.</div>';
    else if(off[dk] && !handOff) body = '<div class="empty">No classes counted: '+esc(off[dk])+'</div>';
    else if(handOff) body = '<div class="empty">Marked as a day with no classes.</div>';
    else body = '<div class="at-list">' + cls.map(function(x){
      const k = skey(x), m = at.marks[mkey(dk, x)] || "";
      const before = !base[k] || dk <= base[k];
      const later = isToday && m2n(x.e) > nowMin;
      const seg = [["", "Present"], ["A", "Absent"], ["X", "Not held"]].map(o =>
        '<button data-act="attmark" data-k="'+esc(mkey(dk, x))+'" data-v="'+o[0]+'" aria-pressed="'+(m === o[0])+'"'
        + (before ? ' disabled' : '')+'>'+o[1]+'</button>').join("");
      return '<div class="at-row'+(m === "A" ? " abs" : m === "X" ? " nh" : "")+'">'
        + '<div class="at-when">'+h12(m2n(x.s))+'</div>'
        + '<div class="at-what"><b>'+esc(label({c:x.c, t:typ(x)}))+'</b>'
          + '<span>'+esc(x.slot || "")+(later ? ' &middot; later today' : '')
          + (before ? ' &middot; '+(base[k] ? 'already in your VTOP numbers' : 'no VTOP numbers yet') : '')+'</span></div>'
        + '<div class="seg at-seg">'+seg+'</div></div>';
    }).join("") + '</div>';

    const canBack = daysBetween(d, today) < 60;
    return '<div class="card at-day"><div class="card-h"><span class="card-t">Mark a day &middot; '+esc(title)+'</span>'
      + '<div class="at-nav">'
        + '<button class="ghost" data-act="attday" data-n="-1"'+(canBack ? '' : ' disabled')+' aria-label="Previous day">&larr;</button>'
        + (isToday ? '' : '<button class="ghost" data-act="attday" data-n="0">Today</button>')
        + '<button class="ghost" data-act="attday" data-n="1"'+(isToday ? ' disabled' : '')+' aria-label="Next day">&rarr;</button>'
      + '</div></div>'
      + body
      + (cls.length && (!off[dk] || handOff)
          ? '<div class="at-foot"><button class="ghost" data-act="attoff" data-k="'+dk+'">'
            + (handOff ? 'Classes were held this day' : 'No classes this day')+'</button>'
            + '<span>Every class counts as present unless you tap otherwise.</span></div>'
          : '')
      + '</div>';
  }

  M.render = function(){
    const rows = compute();
    if(!rows.length){
      return '<div class="card"><div class="empty">Attendance needs your timetable. Restore a backup that has it in Setup.</div></div>';
    }
    const tracked = rows.filter(r => r.pct != null);
    const low = tracked.filter(r => r.state === "crit").length;
    const edge = tracked.filter(r => r.state === "warn").length;
    const worst = tracked.slice().sort((a,b) => a.pct - b.pct)[0];
    const lead = !tracked.length ? "Add your VTOP numbers below to start."
      : low ? low + (low === 1 ? " subject is" : " subjects are") + " below 75%."
      : edge ? "All above 75% &mdash; " + edge + " right on the line."
      : "All above 75%. You have room.";
    return '<div class="at-head"><h2 class="at-lead">'+lead+'</h2>'
      + (worst ? '<p class="at-sub">Lowest: '+esc(label(worst))+' at '+pctTxt(worst.pct)+'</p>' : '')
      + '</div>'
      + dayCard(rows)
      + '<div class="at-grid">' + rows.slice()
          .sort((a,b) => (a.pct == null) - (b.pct == null) || (a.pct || 0) - (b.pct || 0))
          .map(tile).join("") + '</div>';
  };

  M.rows = function(){ return compute(); };

  /* one line for Today, "" when nothing needs attention */
  M.alert = function(){
    const rows = compute().filter(r => r.pct != null);
    const low = rows.filter(r => r.state === "crit").sort((a,b) => a.pct - b.pct);
    if(low.length){
      return '<div class="alert crit"><b>Attendance below 75%</b> &middot; '
        + esc(low.slice(0,2).map(r => label(r)+" "+pctTxt(r.pct)).join(", ")) + (low.length > 2 ? " and more" : "")
        + '<button data-go="att">Open attendance</button></div>';
    }
    const dow = new Date().getDay();
    const todays = {}; (S.timetable || []).forEach(x => { if(x.d === dow) todays[skey(x)] = true; });
    const edge = rows.filter(r => r.state === "warn" && todays[r.k]);
    if(edge.length){
      return '<div class="alert warn"><b>No skips left</b> &middot; '
        + esc(edge.map(label).join(", ")) + ' today'
        + '<button data-go="att">Open attendance</button></div>';
    }
    return "";
  };

  function openEdit(k){
    const sub = subjects().find(x => x.k === k); if(!sub) return;
    const b = A().base[k];
    $("#scrim").innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-label="Attendance from VTOP">'
      + '<div class="modal-h"><h2>'+esc(label(sub))+'</h2>'
        + '<button class="iconbtn" data-act="closemodal" aria-label="Close">'+IC.x+'</button></div>'
      + '<div class="modal-b">'
        + '<div class="f2">'
          + '<div class="f"><label for="at-att">Attended</label>'
            + '<input class="inp" type="number" min="0" inputmode="numeric" id="at-att" value="'+esc(b ? b.att : "")+'"></div>'
          + '<div class="f"><label for="at-tot">Total classes</label>'
            + '<input class="inp" type="number" min="0" inputmode="numeric" id="at-tot" value="'+esc(b ? b.tot : "")+'"></div>'
        + '</div>'
        + '<div class="f"><label for="at-asof">These numbers include classes up to</label>'
          + '<input class="inp" type="date" id="at-asof" value="'+esc(b ? b.asOf : key(new Date()))+'" max="'+key(new Date())+'"></div>'
        + '<p class="evhint">Copy both numbers from VTOP &rarr; Attendance for '+esc(sub.c)+' ('+sub.t+'). '
          + 'After that day, each class counts as attended unless you mark it.</p>'
        + '<p class="evhint at-err" id="at-err" hidden></p>'
      + '</div>'
      + '<div class="modal-f">'
        + (b ? '<button class="btn danger" id="at-del" style="margin-right:auto">Stop tracking</button>' : '')
        + '<button class="btn" data-act="closemodal">Cancel</button>'
        + '<button class="btn pri" id="at-go">Save</button>'
      + '</div></div>';
    $("#scrim").hidden = false;
    setTimeout(() => { const t = $("#at-att"); if(t) t.focus(); }, 30);

    $("#at-go").onclick = function(){
      const att = Math.round(+$("#at-att").value), tot = Math.round(+$("#at-tot").value), asOf = $("#at-asof").value;
      const err = $("#at-err");
      const bad = $("#at-att").value === "" || $("#at-tot").value === "" ? "Enter both numbers."
        : att < 0 || tot < 0 ? "Numbers can't be negative."
        : att > tot ? "Attended can't be more than the total."
        : !/^\d{4}-\d{2}-\d{2}$/.test(asOf) || asOf > key(new Date()) ? "Pick a date that isn't in the future."
        : "";
      if(bad){ err.textContent = bad; err.hidden = false; return; }
      A().base[k] = {att:att, tot:tot, asOf:asOf};
      save(); closeModal(); render();
      toast(label(sub) + " set to " + att + " / " + tot);
    };
    const del = $("#at-del");
    if(del) del.onclick = function(){
      delete A().base[k];
      save(); closeModal(); render();
      toast("Stopped tracking " + label(sub));
    };
  }

  M.actions = {
    attmark: function(el){
      const at = A(), k = el.dataset.k, v = el.dataset.v;
      if(v) at.marks[k] = v; else delete at.marks[k];
      save(); render();
    },
    attoff: function(el){
      const at = A(), k = el.dataset.k + "|*";
      if(at.marks[k]) delete at.marks[k]; else at.marks[k] = "X";
      save(); render();
    },
    attday: function(el){
      const n = +el.dataset.n, today = startOfDay(new Date());
      if(n === 0){ DAY = null; render(); return; }
      const d = addDays(DAY ? fromKey(DAY) : today, n);
      if(d > today || daysBetween(d, today) > 60) return;
      DAY = key(d) === key(today) ? null : key(d);
      render();
    },
    attedit: function(el){ openEdit(el.dataset.s); }
  };

  M.css = `
.at-head{margin:2px 0 22px}
.at-lead{font-family:var(--font-display);font-weight:400;font-size:clamp(24px,3.2vw,32px);line-height:1.15;letter-spacing:-.01em;margin:0}
.at-sub{margin:6px 0 0;color:var(--ink-3);font-size:13.5px}
.at-day{margin-bottom:22px}
.at-nav{display:flex;gap:6px}
.at-nav .ghost:disabled{opacity:.4;cursor:default}
.at-list{display:flex;flex-direction:column}
.at-row{display:grid;grid-template-columns:64px 1fr auto;align-items:center;gap:14px;padding:12px 20px;border-top:1px solid var(--line)}
.at-row:first-child{border-top:0}
.at-when{font-family:"JetBrains Mono",monospace;font-size:12px;color:var(--ink-3)}
.at-what{display:flex;flex-direction:column;gap:2px;min-width:0}
.at-what b{font-weight:600;font-size:14px}
.at-what span{font-size:12px;color:var(--ink-3)}
.at-row.abs .at-what b{color:var(--crit)}
.at-row.nh .at-what b{color:var(--ink-3);text-decoration:line-through}
.at-seg button:disabled{opacity:.4;cursor:default}
.at-seg button[data-v="A"][aria-pressed="true"]{color:var(--crit)}
.at-foot{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 20px;border-top:1px solid var(--line);font-size:12px;color:var(--ink-3)}
.at-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:14px}
.at-tile{display:flex;flex-direction:column;gap:10px;padding:18px 20px;border:1px solid var(--line);border-radius:var(--r);background:var(--surface);box-shadow:var(--shadow-sm)}
.at-tile .ghost{align-self:flex-start;margin-top:auto}
.at-top{display:flex;align-items:center;justify-content:space-between;gap:10px}
.at-name{font-weight:600;font-size:14.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.at-big{display:flex;align-items:baseline;gap:10px}
.at-pct{font-family:var(--font-display);font-size:40px;line-height:1;letter-spacing:-.02em}
.at-frac{font-family:"JetBrains Mono",monospace;font-size:12px;color:var(--ink-3)}
.at-tile.ok .at-pct{color:var(--ok)}
.at-tile.warn .at-pct{color:var(--warn)}
.at-tile.crit .at-pct{color:var(--crit)}
.at-bar{position:relative;height:6px;border-radius:99px;background:var(--surface-2);border:1px solid var(--line)}
.at-bar i{position:absolute;inset:0 auto 0 0;width:var(--p);border-radius:99px;background:var(--ink-3)}
.at-tile.ok .at-bar i{background:var(--ok)}
.at-tile.warn .at-bar i{background:var(--warn)}
.at-tile.crit .at-bar i{background:var(--crit)}
.at-bar b{position:absolute;left:75%;top:-4px;bottom:-4px;width:2px;border-radius:2px;background:var(--ink)}
.at-v{margin:0;font-size:13px;color:var(--ink-2);line-height:1.45}
.at-f{margin:0;font-size:12px;color:var(--ink-3);line-height:1.45}
.at-tile.none{border-style:dashed;box-shadow:none;background:transparent}
.at-err{color:var(--crit)}
@media (max-width:600px){
  .at-row{grid-template-columns:1fr;gap:8px;padding:12px 16px}
  .at-when{order:-1}
  .at-seg{align-self:stretch}
  .at-seg button{flex:1}
}
`;
})();


/* ==================== modules: weekly review ==================== */
/* ============================================================================
   PARTS.review — the Sunday recap. A card on Today from Saturday evening
   until the week is closed (or skipped), at the latest the Wednesday after.
   The finished reviews are listed on the Progress tab.

   It answers three things at a glance — what got done, what slipped, what is
   coming — then asks three short questions. The "one thing for next week"
   answer rides along on Today for the whole following week.

   State (synced):  S.reviews { "YYYY-MM-DD" (the Monday): {well, not, next,
                    closed: timestamp | 0, skipped: bool, stats: {...}} }
   Stats are snapshotted when the week is closed, so a past review never
   changes after the fact.
   ============================================================================ */
(function(){
  const P = (window.PARTS = window.PARTS || {});
  const M = (P.review = {});

  function R(){
    if(!S.reviews || typeof S.reviews !== "object") S.reviews = {};
    return S.reviews;
  }
  function LOG(k){ const l = S.log && S.log[k]; return l && typeof l === "object" ? l : {}; }

  /* which week is up for review right now, or null */
  function dueWeek(now){
    now = now || new Date();
    const dow = now.getDay(), mins = now.getHours()*60 + now.getMinutes();
    let mon;
    if(dow === 0 || (dow === 6 && mins >= 18*60)) mon = mondayOf(now);            // this week, from Sat evening
    else if(dow >= 1 && dow <= 3) mon = addDays(mondayOf(now), -7);               // last week, until Wednesday
    else return null;
    const r = R()[key(mon)];
    if(r && (r.closed || r.skipped)) return null;
    return mon;
  }

  function weekLabel(mon){
    const sun = addDays(mon, 6), m3 = d => MONS[d.getMonth()].slice(0,3);
    return mon.getMonth() === sun.getMonth()
      ? mon.getDate() + "–" + sun.getDate() + " " + m3(sun)
      : mon.getDate() + " " + m3(mon) + " – " + sun.getDate() + " " + m3(sun);
  }

  function stats(mon){
    const days = []; for(let i = 0; i < 7; i++) days.push(addDays(mon, i));
    const keys = days.map(key), inWeek = {}; keys.forEach(k => inWeek[k] = true);
    const t0 = mon.getTime(), t1 = addDays(mon, 7).getTime();
    const logs = keys.map(LOG);

    const tasks = (S.tasks || []).filter(t => t && inWeek[t.date]);
    const asnDone = (S.assignments || []).filter(a => a && a.status === "done" && a.doneAt >= t0 && a.doneAt < t1);
    const now = new Date();
    const overdue = (S.assignments || []).filter(a => a && a.status !== "done" && a.due && new Date(a.due) < now);

    const perCourse = {};
    logs.forEach(l => (Array.isArray(l.studied) ? l.studied : []).forEach(c => { if(c) perCourse[c] = (perCourse[c] || 0) + 1; }));
    const untouched = (S.courses || []).map(c => c.code).filter(c => !perCourse[c]);

    const gymPlan = days.filter(d => { try { return !!gymOn(d); } catch(e){ return false; } }).length;
    const water = logs.map(l => +l.water || 0).filter(v => v > 0);
    const steps = logs.map(l => +l.steps || 0).filter(v => v > 0);
    const avg = a => a.length ? a.reduce((x,y) => x + y, 0) / a.length : 0;

    const marks = (S.attendance && S.attendance.marks) || {};
    const missed = Object.keys(marks).filter(k => marks[k] === "A" && inWeek[k.slice(0,10)]).length;
    let below = [];
    try { below = P.att.rows().filter(r => r.state === "crit").map(r => r.c + (r.t === "lab" ? " lab" : "")); } catch(e){}

    return {
      tasks: tasks.filter(t => t.done).length, tasksN: tasks.length,
      asn: asnDone.map(a => a.title).slice(0, 5), overdue: overdue.length,
      study: logs.filter(l => Array.isArray(l.studied) && l.studied.length).length,
      untouched: untouched,
      gym: logs.filter(l => l.gym === true).length, gymN: gymPlan,
      read: logs.filter(l => l.read === true).length,
      sleep: logs.filter(l => l.sleep === true).length,
      dsa: logs.filter(l => l.dsa === true).length, sprint: +S.dsaDay || 0,
      water: Math.round(avg(water) * 10) / 10, steps: Math.round(avg(steps)),
      missed: missed, below: below
    };
  }

  /* deadlines and events in the 7 days after the review week */
  function ahead(mon){
    const a = addDays(mon, 7), b = addDays(mon, 14), out = [];
    (S.events || []).forEach(e => {
      const d = new Date(e && e.when); if(isNaN(d.getTime()) || d < a || d >= b) return;
      out.push({d:d, t:e.title});
    });
    (S.assignments || []).forEach(x => {
      if(!x || x.status === "done" || !x.due) return;
      const d = new Date(x.due); if(isNaN(d.getTime()) || d < a || d >= b) return;
      out.push({d:d, t:x.title + " due"});
    });
    return out.sort((x,y) => x.d - y.d).slice(0, 5);
  }

  function tiles(raw){
    const s = {};                                 // a restored backup may hold anything
    Object.keys(raw).forEach(k => { s[k] = raw[k] == null ? null : +raw[k] || 0; });
    const t = (k, v, sub, good) => '<div class="rv-s'+(good ? ' good' : '')+'"><div class="k">'+k+'</div>'
      + '<div class="v">'+v+'</div>'+(sub ? '<div class="s">'+sub+'</div>' : '')+'</div>';
    return '<div class="rv-grid">'
      + t("Tasks", s.tasks + "<small>/" + s.tasksN + "</small>", s.tasksN ? Math.round(100*s.tasks/s.tasksN) + "% done" : "none dated", s.tasksN && s.tasks === s.tasksN)
      + t("Study", s.study + "<small>/7</small>", "days", s.study >= 5)
      + t("Gym", s.gym + "<small>/" + s.gymN + "</small>", "sessions", s.gymN && s.gym >= s.gymN)
      + t("Read", s.read + "<small>/7</small>", "days", s.read >= 5)
      + (s.sleep != null ? t("Sleep", s.sleep + "<small>/7</small>", "nights on time", s.sleep >= 5) : "")
      + t("DSA", s.dsa + "<small>/7</small>", "days &middot; sprint " + s.sprint + "/91", s.dsa >= 5)
      + t("Water", s.water ? s.water + "<small>L</small>" : "&mdash;", "daily average", s.water >= (+S.settings.waterTargetL || 3))
      + t("Steps", s.steps ? (s.steps/1000).toFixed(1) + "<small>k</small>" : "&mdash;", "daily average", s.steps >= (+S.settings.stepsTarget || 10000))
      + t("Missed", s.missed + "<small> class" + (s.missed === 1 ? "" : "es") + "</small>", "marked absent", s.missed === 0)
      + '</div>';
  }

  function notes(s, mon, live){
    const li = [];
    if((s.asn || []).length) li.push('<li class="ok">Finished: '+esc(s.asn.join(", "))+'</li>');
    if((s.untouched || []).length) li.push('<li class="warn">Not studied at all: '+esc(s.untouched.map(cshort).join(", "))+'</li>');
    if(s.overdue) li.push('<li class="crit">'+esc(s.overdue)+' assignment'+(s.overdue === 1 ? " is" : "s are")+' overdue</li>');
    if((s.below || []).length) li.push('<li class="crit">Below 75% attendance: '+esc(s.below.map(c => cshort(c.split(" ")[0]) + (/ lab$/.test(c) ? " lab" : "")).join(", "))+'</li>');
    if(live){
      const up = ahead(mon);
      if(up.length) li.push('<li>Coming up: '+up.map(x => esc(x.t)+' <span class="rv-d">'+DAYS3[x.d.getDay()]+' '+x.d.getDate()+'</span>').join(" &middot; ")+'</li>');
    }
    return li.length ? '<ul class="rv-notes">'+li.join("")+'</ul>' : '';
  }

  const Q = [["well", "What went well?"], ["not", "What didn't?"], ["next", "One thing to do next week"]];

  /* the Today card, "" when no review is due */
  M.card = function(){
    const mon = dueWeek(); if(!mon) return "";
    const wk = key(mon), r = R()[wk] || {}, s = stats(mon);
    return '<div class="card rv"><div class="card-h"><span class="card-t">Weekly review &middot; '+weekLabel(mon)+'</span>'
      + '<button class="ghost" data-act="rvskip" data-w="'+wk+'">Skip</button></div>'
      + '<div class="rv-b">' + tiles(s) + notes(s, mon, true)
      + '<div class="rv-q">' + Q.map(q =>
          '<label><span>'+q[1]+'</span><textarea class="inp rv-in" rows="2" maxlength="500" data-w="'+wk+'" data-f="'+q[0]+'"'
          + (q[0] === "next" ? ' placeholder="Shows on Today all next week"' : '')+'>'+esc(r[q[0]] || "")+'</textarea></label>').join("")
      + '</div>'
      + '<div class="rv-f"><button class="btn pri" data-act="rvclose" data-w="'+wk+'">Close the week</button></div>'
      + '</div></div>';
  };

  /* last week's "one thing", shown on Today through the current week */
  M.oneThing = function(){
    const r = R()[key(addDays(mondayOf(new Date()), -7))];
    return r && r.closed && r.next ? '<p class="rv-one"><span>This week&rsquo;s one thing</span>'+esc(r.next)+'</p>' : "";
  };

  /* the Progress tab list */
  M.history = function(){
    const all = R(), wks = Object.keys(all).filter(k => all[k] && all[k].closed).sort().reverse();
    if(!wks.length) return "";
    return '<div class="card rv-hist"><div class="card-h"><span class="card-t">Weekly reviews</span>'
      + '<span class="card-t">'+wks.length+'</span></div>'
      + wks.slice(0, 12).map(function(k){
          const r = all[k], mon = fromKey(k);
          return '<details class="rv-h"><summary><b>'+weekLabel(mon)+'</b>'
            + (r.next ? '<span>'+esc(r.next)+'</span>' : '')+'</summary>'
            + '<div class="rv-b">' + (r.stats ? tiles(r.stats) + notes(r.stats, mon, false) : '')
            + Q.filter(q => r[q[0]]).map(q => '<p class="rv-a"><span>'+q[1]+'</span>'+esc(r[q[0]])+'</p>').join("")
            + '</div></details>';
        }).join("")
      + '</div>';
  };

  function keep(el){
    const wk = el.dataset.w, f = el.dataset.f;
    const r = R()[wk] || (R()[wk] = {well:"", not:"", next:"", closed:0});
    if(r[f] === el.value.trim()) return;
    r[f] = el.value.trim();
    save();
  }
  document.addEventListener("change", function(ev){
    if(ev.target.classList && ev.target.classList.contains("rv-in")) keep(ev.target);
  });

  M.actions = {
    rvclose: function(el){
      const wk = el.dataset.w;
      $$('.rv-in[data-w="'+wk+'"]').forEach(keep);
      const r = R()[wk] || (R()[wk] = {well:"", not:"", next:""});
      r.stats = stats(fromKey(wk));
      r.closed = Date.now();
      save(); render();
      toast("Week closed" + (r.next ? " · your one thing is on Today" : ""));
    },
    rvskip: function(el){
      const wk = el.dataset.w;
      const r = R()[wk] || (R()[wk] = {well:"", not:"", next:""});
      r.skipped = true;
      save(); render();
      toast("Review skipped");
    }
  };

  M.css = `
.rv{margin-bottom:22px}
.rv-b{padding:18px 20px;display:flex;flex-direction:column;gap:16px}
.rv-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.rv-s{padding:12px 14px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--surface-2)}
.rv-s .k{font-size:10.5px;font-weight:650;letter-spacing:.07em;text-transform:uppercase;color:var(--ink-3)}
.rv-s .v{font-family:var(--font-display);font-size:28px;line-height:1.1;margin-top:4px}
.rv-s .v small{font-family:inherit;font-size:15px;color:var(--ink-3)}
.rv-s .s{font-size:11.5px;color:var(--ink-3);margin-top:2px}
.rv-s.good .v{color:var(--ok)}
.rv-notes{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:6px;font-size:13px;color:var(--ink-2)}
.rv-notes li{padding-left:14px;position:relative;line-height:1.45}
.rv-notes li::before{content:"";position:absolute;left:0;top:.55em;width:6px;height:6px;border-radius:50%;background:var(--ink-3)}
.rv-notes li.ok::before{background:var(--ok)}
.rv-notes li.warn::before{background:var(--warn)}
.rv-notes li.crit::before{background:var(--crit)}
.rv-d{font-family:"JetBrains Mono",monospace;font-size:11px;color:var(--ink-3)}
.rv-q{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.rv-q label{display:flex;flex-direction:column;gap:6px;font-size:12px;font-weight:600;color:var(--ink-2)}
.rv-q textarea{resize:vertical;min-height:62px;font:inherit;font-weight:400;font-size:13.5px}
.rv-f{display:flex;justify-content:flex-end}
.rv-one{margin:14px 0 0;padding:10px 14px;border-radius:var(--r-sm);background:var(--accent-tint);color:var(--ink);font-size:14px;line-height:1.45}
.rv-one span{display:block;font-size:10.5px;font-weight:650;letter-spacing:.07em;text-transform:uppercase;color:var(--accent);margin-bottom:2px}
.rv-hist{margin-top:22px}
.rv-h{border-top:1px solid var(--line)}
.rv-h:first-of-type{border-top:0}
.rv-h summary{display:flex;gap:12px;align-items:baseline;padding:14px 20px;cursor:pointer;list-style:none;font-size:13.5px}
.rv-h summary::-webkit-details-marker{display:none}
.rv-h summary span{color:var(--ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.rv-h summary:hover{background:var(--surface-2)}
.rv-a{margin:0;font-size:13.5px;line-height:1.5}
.rv-a span{display:block;font-size:11px;font-weight:650;color:var(--ink-3);margin-bottom:2px}
@media (max-width:760px){
  .rv-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .rv-q{grid-template-columns:1fr}
}
`;
})();


/* ==================== modules: inbox (Gmail scanner) ==================== */
/* ============================================================================
   PARTS.inbox — suggestions the Gmail scanner (scanner/Code.gs, running in
   your own Google account) found in your mail. Nothing lands in Events until
   you press Add; Ignore hides it for good.

   The suggestions live in their own table (inbox_items, see
   supabase/inbox.sql), not in the synced state: the scanner can only append
   to it, through a narrow connection key, and never sees the rest.
   ============================================================================ */
(function(){
  const P = (window.PARTS = window.PARTS || {});
  const M = (P.inbox = {});

  let ITEMS = [], loaded = false, loading = false;
  const KIND = {exam:"exam", quiz:"exam", deadline:"deadline", event:"admin", notice:"admin"};

  M.load = async function(){
    if(!user || loading) return;
    loading = true;
    try{
      const { data, error } = await sb.from("inbox_items")
        .select("id,title,kind,due,all_day,course,note,source,created_at")
        .eq("status", "new").order("due", {ascending:true, nullsFirst:false}).limit(100);
      if(error) throw error;
      const before = ITEMS.map(x => x.id).join();
      ITEMS = data || []; loaded = true;
      if(ITEMS.map(x => x.id).join() !== before) renderSoon();
    }catch(e){
      // the table does not exist until supabase/inbox.sql is run — stay quiet
      if(!/relation|does not exist|schema cache/i.test((e && e.message) || "")) console.warn("Inbox:", e && e.message);
    }finally{ loading = false; }
  };
  M.count = () => ITEMS.length;

  function when(x){
    if(!x.due) return "no date found";
    const d = new Date(x.due); if(isNaN(d.getTime())) return "no date found";
    const dd = daysBetween(new Date(), d);
    const day = dd === 0 ? "today" : dd === 1 ? "tomorrow" : dd === -1 ? "yesterday"
      : DAYS3[d.getDay()] + " " + d.getDate() + " " + MONS[d.getMonth()].slice(0,3);
    return x.all_day ? day : day + ", " + h12(d.getHours()*60 + d.getMinutes());
  }

  function itemHTML(x){
    return '<div class="ib-row" data-id="'+esc(x.id)+'">'
      + '<div class="ib-b"><div class="ib-t"><b>'+esc(x.title)+'</b>'
        + '<span class="pill '+(KIND[x.kind] === "exam" ? "crit" : KIND[x.kind] === "deadline" ? "warn" : "")+'">'+esc(x.kind)+'</span></div>'
        + '<div class="ib-s"><span class="ib-when">'+esc(when(x))+'</span>'
          + (x.note ? ' &middot; '+esc(x.note) : '')+'</div>'
        + (x.source ? '<div class="ib-src">'+esc(x.source)+'</div>' : '')
      + '</div>'
      + '<div class="ib-a">'
        + '<button class="btn pri" data-act="ibadd" data-id="'+esc(x.id)+'">Add</button>'
        + '<button class="btn" data-act="ibignore" data-id="'+esc(x.id)+'">Ignore</button>'
      + '</div></div>';
  }

  /* the card; "" when empty. max = rows shown before "and N more" */
  M.card = function(max){
    if(!ITEMS.length) return "";
    const shown = ITEMS.slice(0, max || 5), rest = ITEMS.length - shown.length;
    return '<div class="card ib"><div class="card-h"><span class="card-t">Inbox &middot; from your Gmail</span>'
      + '<span class="card-t">'+ITEMS.length+' to review</span></div>'
      + shown.map(itemHTML).join("")
      + (rest > 0 ? '<div class="ib-more"><button class="ghost" data-go="ev">and '+rest+' more in Events</button></div>' : '')
      + '</div>';
  };

  let FAKE = false;   // dev-only: lets the preview exercise the UI without the table
  if(import.meta.env.DEV) M._test = function(items){ ITEMS = items; loaded = true; FAKE = true; render(); };

  async function setStatus(id, status){
    if(FAKE) return;
    const { error } = await sb.from("inbox_items").update({status:status}).eq("id", id);
    if(error) throw error;
  }

  async function triage(el, status){
    const id = el.dataset.id, x = ITEMS.find(i => i.id === id); if(!x) return;
    $$('[data-id="'+id+'"] button').forEach(b => b.disabled = true);
    try{ await setStatus(id, status); }
    catch(e){ toast("Couldn't reach the inbox — try again"); $$('[data-id="'+id+'"] button').forEach(b => b.disabled = false); return; }
    ITEMS = ITEMS.filter(i => i.id !== id);
    if(status === "approved"){
      let d = x.due ? new Date(x.due) : null;
      if(d && isNaN(d.getTime())) d = null;
      const allDay = !d || x.all_day !== false;
      const whenISO = d ? (allDay ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), 9, 0).toISOString() : d.toISOString())
                        : new Date(new Date().setHours(9,0,0,0)).toISOString();
      const dup = (S.events || []).some(e => e && e.title === x.title && key(new Date(e.when)) === key(new Date(whenISO)));
      if(!dup){
        S.events.push({id:"gm-" + x.id, title:x.title, when:whenISO, kind:KIND[x.kind] || "deadline",
          note:[x.note, x.course].filter(Boolean).join(" · "), allDay:allDay});
        save();
      }
      toast(dup ? "Already in Events" : d ? "Added to Events" : "Added for today — no date was found, set it in Events");
    } else toast("Ignored");
    render();
  }

  /* ---- Setup: connect the scanner ---- */
  M.setupCard = function(){
    const status = !loaded ? "Not connected yet, or the inbox table hasn't been created"
      : ITEMS.length ? ITEMS.length + " suggestion" + (ITEMS.length === 1 ? "" : "s") + " waiting on Today"
      : "Inbox ready · nothing waiting";
    return '<div class="card"><div class="card-h"><span class="card-t">Gmail scanner</span></div><div class="rows">'
      + srow("Status", '', status)
      + srow("Connect", '<button class="btn" data-act="ibconnect">Set up…</button>',
          "Runs hourly in your own Google account; you approve every suggestion")
      + '</div></div>';
  };

  function copyBtn(id, label){ return '<button class="ghost" data-act="ibcopy" data-src="'+id+'">'+label+'</button>'; }

  async function connect(){
    let tok = FAKE ? "sc_devpreview0000" : "";
    if(!tok) try{
      const { data, error } = await sb.rpc("new_ingest_token");
      if(error) throw error;
      tok = String(data || "");
    }catch(e){
      toast(/function|schema cache|does not exist/i.test((e && e.message) || "")
        ? "Run supabase/inbox.sql in Supabase first" : "Couldn't create a key — are you online?");
      return;
    }
    $("#scrim").innerHTML = '<div class="modal ib-m" role="dialog" aria-modal="true" aria-label="Connect the Gmail scanner">'
      + '<div class="modal-h"><h2>Connect Gmail</h2>'
        + '<button class="iconbtn" data-act="closemodal" aria-label="Close">'+IC.x+'</button></div>'
      + '<div class="modal-b">'
        + '<ol class="ib-steps">'
          + '<li>Open <b>script.google.com</b> &rarr; New project. Replace everything in the editor with the scanner script. '
            + copyBtn("code", "Copy script")+'</li>'
          + '<li>Project Settings (gear) &rarr; Script properties &rarr; add <code>CONSOLE_KEY</code> with this key. '
            + 'It is shown only once; making a new one turns this one off.'
            + '<div class="ib-key"><code id="ib-tok">'+esc(tok)+'</code>'+copyBtn("tok", "Copy key")+'</div></li>'
          + '<li>Add <code>GEMINI_API_KEY</code> with your key from <b>aistudio.google.com/apikey</b>. Paste it there only &mdash; not here or in chat.</li>'
          + '<li>Back in the editor pick <code>setup</code> &rarr; Run, and allow access. Then run <code>scanNow</code> once to test.</li>'
        + '</ol>'
        + '<p class="evhint">Scanned mail gets a <code>console-scanned</code> label so it is never read twice. '
          + 'Mail text goes to Gemini to find dates; on the free tier Google may use it to improve its models.</p>'
      + '</div>'
      + '<div class="modal-f"><button class="btn pri" data-act="closemodal">Done</button></div></div>';
    $("#scrim").hidden = false;
  }

  M.actions = {
    ibadd: el => triage(el, "approved"),
    ibignore: el => triage(el, "ignored"),
    ibconnect: () => connect(),
    ibcopy: async function(el){
      const text = el.dataset.src === "code" ? SCANNER_CODE : (($("#ib-tok") || {}).textContent || "");
      try{ await navigator.clipboard.writeText(text); toast(el.dataset.src === "code" ? "Script copied" : "Key copied"); }
      catch(e){ toast("Copy failed — select it and copy by hand"); }
    }
  };

  M.css = `
.ib{margin-bottom:22px}
.ib-row{display:flex;align-items:center;gap:16px;padding:14px 20px;border-top:1px solid var(--line)}
.card-h + .ib-row{border-top:0}
.ib-b{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.ib-t{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ib-t b{font-weight:600;font-size:14px}
.ib-s{font-size:12.5px;color:var(--ink-2)}
.ib-when{font-weight:600;color:var(--ink)}
.ib-src{font-size:11.5px;color:var(--ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ib-a{display:flex;gap:6px;flex:none}
.ib-a .btn{padding:7px 13px}
.ib-more{padding:10px 20px;border-top:1px solid var(--line)}
.ib-m{width:min(560px,100%)}
.ib-steps{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:14px;font-size:13.5px;line-height:1.55}
.ib-steps .ghost{margin-left:4px}
.ib-steps code,.ib-m .evhint code{font-family:"JetBrains Mono",monospace;font-size:12px;background:var(--surface-2);border:1px solid var(--line);border-radius:5px;padding:1px 5px}
.ib-key{display:flex;align-items:center;gap:8px;margin-top:8px}
.ib-key code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:7px 10px!important}
@media (max-width:600px){
  .ib-row{flex-direction:column;align-items:stretch;gap:10px;padding:14px 16px}
  .ib-a .btn{flex:1}
}
`;
})();


/* ==================== modules: phone reminders ==================== */
/* ============================================================================
   PARTS.push — turns reminders on or off for THIS device. The sending side is
   the `reminders` edge function (supabase/functions/reminders), run every 15
   minutes by pg_cron (supabase/reminders.sql): a morning list at your wake
   time, an 8pm "tomorrow" list, and a ping when the Gmail scanner finds dates.
   ============================================================================ */
(function(){
  const P = (window.PARTS = window.PARTS || {});
  const M = (P.push = {});

  const supported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const iosBrowser = () => /iPhone|iPad|iPod/.test(navigator.userAgent) && !navigator.standalone;
  let ON = null, BUSY = false;   // null = not checked yet

  async function reg(){ return navigator.serviceWorker.register("/sw.js"); }

  M.boot = async function(){
    if(!supported()) return;
    try{
      const r = await reg();
      const sub = await r.pushManager.getSubscription();
      ON = !!sub && Notification.permission === "granted";
      if(sub && ON) save(sub).catch(()=>{});   // keeps the row fresh if it was ever lost
    }catch(e){ ON = false; }
    navigator.serviceWorker.addEventListener("message", ev => {
      const t = ev.data && ev.data.go;
      if(t && $("#p-" + t)){ go(t); window.scrollTo({top:0}); }
    });
    if(PANEL === "setup") renderSoon();
  };

  /* after signing out: once unsubscribed, the push service reports this device
     gone and the reminders function deletes its row */
  M.forget = async function(){
    if(!supported()) return;
    try{
      const r = await navigator.serviceWorker.getRegistration();
      const sub = r && await r.pushManager.getSubscription();
      if(sub) await sub.unsubscribe();
    }catch(e){ console.warn("Reminders:", e && e.message); }
  };

  function b64(s){
    const pad = "=".repeat((4 - s.length % 4) % 4);
    const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, c => c.charCodeAt(0));
  }

  async function save(sub){
    const j = sub.toJSON();
    const { error } = await sb.from("push_subscriptions").upsert({
      endpoint: j.endpoint, user_id: user.id, p256dh: j.keys.p256dh, auth: j.keys.auth,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Kolkata"
    });
    if(error) throw error;
  }

  async function turnOn(){
    const perm = await Notification.requestPermission();
    if(perm !== "granted"){ toast(perm === "denied" ? "Notifications are blocked — allow them in the browser's site settings" : "Not turned on"); return; }
    const r = await reg(); await navigator.serviceWorker.ready;
    const { data, error } = await sb.functions.invoke("reminders", {method:"GET"});
    if(error || !data || !data.publicKey) throw new Error("reminder service not set up yet");
    let sub = await r.pushManager.getSubscription();
    if(!sub) sub = await r.pushManager.subscribe({userVisibleOnly:true, applicationServerKey:b64(data.publicKey)});
    await save(sub);
    ON = true; toast("Reminders on for this device");
  }

  async function turnOff(){
    const r = await reg();
    const sub = await r.pushManager.getSubscription();
    if(sub){
      await sb.from("push_subscriptions").delete().eq("endpoint", sub.endpoint);
      await sub.unsubscribe();
    }
    ON = false; toast("Reminders off for this device");
  }

  async function busy(fn){
    if(BUSY) return;
    BUSY = true; render();
    try{ await fn(); }
    catch(e){ toast(/not set up/.test(e.message) ? "Reminders aren't set up on the server yet" : "Couldn't do that — are you online?"); console.warn(e); }
    finally{ BUSY = false; render(); }
  }

  M.setupCard = function(){
    let status, ctrl = "";
    if(!supported()) status = iosBrowser()
      ? "On iPhone: Share → Add to Home Screen, open the app from there, then turn this on"
      : "This browser can't show reminders";
    else if(ON === null) status = "Checking…";
    else if(Notification.permission === "denied") status = "Blocked — allow notifications for this site in the browser settings";
    else if(ON){
      status = "On for this device · today's list at your wake time, tomorrow's at 8pm";
      ctrl = '<button class="btn" data-act="pushtest"'+(BUSY?' disabled':'')+'>Send a test</button>'
        + '<button class="btn" data-act="pushoff"'+(BUSY?' disabled':'')+'>Turn off</button>';
    } else {
      status = "Off for this device";
      ctrl = '<button class="btn pri" data-act="pushon"'+(BUSY?' disabled':'')+'>Turn on</button>';
    }
    return '<div class="card"><div class="card-h"><span class="card-t">Phone reminders</span></div><div class="rows">'
      + srow("This device", ctrl, status)
      + '</div><div class="note">Exams and deadlines from Events and Assignments, plus new dates the Gmail scanner finds. '
      + 'Turn it on separately on each phone or laptop you want them on.</div></div>';
  };

  M.actions = {
    pushon: () => busy(turnOn),
    pushoff: () => busy(turnOff),
    pushtest: () => busy(async function(){
      const { data, error } = await sb.functions.invoke("reminders", {body:{action:"test"}});
      if(error) throw error;
      toast(data && data.sent ? "Test sent — check your notifications" : "No device got it — try turning it off and on");
    })
  };
})();


/* ============================ view state ============================ */
let PANEL = "today";
let weekAnchor = null;   // Monday of the shown week

/* ============================ briefing ============================ */
function briefing(date){
  const cls = classesOn(date);
  const lab = cls.find(c=>c.t==="lab");
  const load = cls.reduce((a,c)=>a+(c.en-c.sn),0);
  const gym = gymOn(date);
  const sb = studyBlock(date);
  const now = new Date();
  const od = openAsn().filter(a=>urgency(a,now).k==="overdue");
  const soon = openAsn().filter(a=>{const u=urgency(a,now); return u.k==="soon";});

  let lead, sub = [];

  if(!cls.length){
    lead = "Nothing on the timetable — <em>the whole day is yours</em>.";
  } else if(lab){
    const others = cls.length - 1;
    lead = "The <em>"+esc(cshort(lab.c))+" lab</em> takes your morning, then "
         + (others ? (others===1 ? "one class" : nword(others)+" classes") + " in the afternoon." : "you're free.");
  } else if(load >= 200){
    lead = "<em>"+cap(nword(cls.length))+" classes</em> back to back, "+h12(cls[0].sn)+" to "+h12(cls[cls.length-1].en)+".";
  } else if(cls.length){
    lead = cap(nword(cls.length))+" class"+(cls.length===1?"":"es")+", <em>"+h12(cls[0].sn)+"–"+h12(cls[cls.length-1].en)+"</em>. The rest of the day is open.";
  }

  if(sb) sub.push("Your best clear stretch is "+h12(sb.sn)+"–"+h12(sb.en)+".");
  else sub.push("No stretch long enough for a proper study block today.");
  const ev = eveningOn(date);
  const mess = ev.find(e=>e.kind==="meal");
  if(gym) sub.push("Gym is "+gym.name.toLowerCase()+", "+h12(gym.sn)+"–"+h12(gym.en)+(mess?", mess at "+h12(mess.sn):"")+".");
  else sub.push("Rest day — no gym"+(mess?", mess at "+h12(mess.sn):"")+".");
  if(od.length) sub.push(od.length===1 ? "One assignment is already past due." : od.length+" assignments are past due.");
  else if(soon.length) sub.push(soon.length===1 ? "One deadline lands within three days." : soon.length+" deadlines land within three days.");

  return {lead:lead, sub:sub.join(" "), load:load, cls:cls, gym:gym, sb:sb, overdue:od, soon:soon};
}
function nword(n){ return ["zero","one","two","three","four","five","six","seven","eight"][n] || String(n); }
function cap(s){ return s.charAt(0).toUpperCase()+s.slice(1); }
function loadLabel(mins, n){
  if(!n) return {v:"Clear", s:"No classes", c:"ok"};
  if(mins >= 200) return {v:"Heavy", s:dur(mins)+" of class", c:"warn"};
  if(mins >= 100) return {v:"Moderate", s:dur(mins)+" of class", c:""};
  return {v:"Light", s:dur(mins)+" of class", c:"ok"};
}

/* ============================ render: TODAY ============================ */
function renderToday(){
  const today = new Date();
  const k = key(today);
  const b = briefing(today);
  const f = focusFor(today);
  const plan = dayPlan(today);
  const nowMin = today.getHours()*60 + today.getMinutes();

  // next up
  const upcoming = plan.filter(i=>i.en > nowMin);
  const nx = upcoming[0];
  const ll = loadLabel(b.load, b.cls.length);
  const studied = (S.log[k] && S.log[k].studied) || [];

  let alert = "";
  if(b.overdue.length){
    alert = '<div class="alert crit"><b>'+b.overdue.length+' overdue</b> · '
      + esc(b.overdue.slice(0,2).map(a=>a.title).join(", ")) + (b.overdue.length>2?" and more":"")
      + '<button data-go="asn">Open assignments</button></div>';
  } else if(b.soon.length){
    alert = '<div class="alert warn"><b>'+b.soon.length+' due soon</b> · '
      + esc(b.soon.slice(0,2).map(a=>a.title+" ("+urgency(a,today).label.toLowerCase()+")").join(", "))
      + '<button data-go="asn">Open assignments</button></div>';
  }

  const facts = [
    {k:"Day load", v:ll.v, s:ll.s, c:ll.c},
    {k:"Focus subject", v:cshort(f.code), s:f.pinned?"pinned by you":"chosen for you", c:""},
    {k:"Gym", v:b.gym?b.gym.name:"Rest day", s:b.gym?h12(b.gym.sn)+"–"+h12(b.gym.en):"recovery", c:b.gym?"":"ok"},
    {k:"Next up", v:nx?nx.name:"Nothing left", s:nx?(nx.sn>nowMin?"in "+dur(nx.sn-nowMin):"on now · ends "+h12(nx.en)):"day's done", c:nx&&nx.sn<=nowMin?"warn":""}
  ];

  // an event inside 24h outranks everything else on the page
  const evAll = (S.events||[]).map(function(e){
    const d = new Date(e.when); if(isNaN(d.getTime())) return null;
    return {e:e, d:d, cd:window.PARTS.events.countdown(e, today)};
  }).filter(Boolean).filter(function(x){ return x.cd.l==="imminent"||x.cd.l==="urgent"; })
    .sort(function(a,b){ return a.d-b.d; });
  if(evAll.length){
    alert = '<div class="alert '+(evAll[0].cd.l==="imminent"?"crit":"warn")+'"><b>'
      + esc(evAll[0].e.title)+'</b> · '+esc(evAll[0].cd.t)
      + (evAll.length>1?' <span style="opacity:.7">and '+(evAll.length-1)+' more</span>':'')
      + '<button data-go="ev">Open events</button></div>' + alert;
  }
  alert += window.PARTS.att.alert();

  // half-typed task: survives the redraw
  const draft = ["tnew","tcourse","ttime"].map(id => [id, ($("#"+id) || {}).value]);

  $("#p-today").innerHTML =
    window.PARTS.review.card()
    + window.PARTS.pulse.render()
    + window.PARTS.progress.teaser()
    + '<div class="glance">'
    + '<p class="lead">'+b.lead+'</p>'
    + '<p class="leadsub">'+esc(b.sub)+'</p>'
    + window.PARTS.review.oneThing()
    + '<div class="facts">' + facts.map(x=>
        '<div class="fact"><div class="k">'+esc(x.k)+'</div><div class="v '+x.c+'">'+esc(x.v)+'</div><div class="s">'+esc(x.s)+'</div></div>'
      ).join("") + '</div>'
    + '</div>'
    + alert
    + window.PARTS.inbox.card(4)
    + '<div class="cols"><div class="stack">'
      + '<div class="card"><div class="card-h"><span class="card-t">'+DAYS[today.getDay()]+' &middot; the shape of it</span>'
        + '<span class="card-t">'+(plan.length?plan.length+' blocks':'')+'</span></div>'
        + timelineHTML(plan, nowMin, true) + '</div>'
    + '</div><div class="stack">'
      + window.PARTS.daily.render()
      + focusHTML(f, studied, k)
      + window.PARTS.events.upcoming(4)
      + window.PARTS.feed.teaser(3)
      + githubTeaserHTML()
      + tasksHTML(k)
    + '</div></div>';
  draft.forEach(x => { if(x[1]) $("#"+x[0]).value = x[1]; });
}

function timelineHTML(plan, nowMin, live){
  if(!plan.length) return '<div class="tl-empty">Nothing scheduled. Add a task with a time and it will show up here.</div>';
  let out = '<div class="tl">', placed = !live;
  plan.forEach(function(i){
    if(!placed && nowMin < i.sn){ out += nowLineHTML(nowMin); placed = true; }
    const isNow = live && nowMin >= i.sn && nowMin < i.en;
    const isPast = live && nowMin >= i.en;
    const meta = [];
    if(i.slot) meta.push('<span class="pill slot">'+esc(i.slot)+'</span>');
    if(i.room) meta.push('Room '+esc(i.room));
    if(i.kind==="study" && !i.light) meta.push("deep work");
    if(i.kind==="gym") meta.push(dur(i.en-i.sn) + (i.late ? " · late day" : " · early finish"));
    if(i.kind==="care" || i.kind==="meal" || i.kind==="read") meta.push(dur(i.en-i.sn));
    if(i.kind==="dsa") meta.push(dur(i.en-i.sn) + " \u00b7 one problem");
    if(i.kind==="task") meta.push("task");
    if(i.kind==="event") meta.push(i.ekind === "exam" ? "exam" : i.ekind === "deadline" ? "deadline" : i.ekind === "admin" ? "admin" : "personal");
    out += '<div class="tl-row'+(isNow?" now":"")+(isPast?" past":"")+'" data-kind="'+i.kind+'">'
      + '<div class="tl-time mono">'+h12(i.sn)+'<span class="e">'+h12(i.en)+'</span></div>'
      + '<div class="tl-rail"><span class="tl-dot"></span></div>'
      + '<div class="tl-body"><div class="tl-name">'+esc(i.name)
        + (i.kind==="lab"?' <span class="pill accent">Lab</span>':'')
        + (i.kind==="event"?' <span class="pill '+(i.ekind==="exam"?"crit":i.ekind==="deadline"?"warn":"accent")+'">'+esc(i.ekind)+'</span>':'')
        + (isNow?' <span class="pill crit">Now</span>':'')
        + '</div>'
      + (meta.length?'<div class="tl-meta">'+meta.join('<span style="opacity:.4">&middot;</span>')+'</div>':'')
      + '</div></div>';
  });
  if(!placed) out += nowLineHTML(nowMin);
  return out + '</div>';
}
function nowLineHTML(n){
  return '<div class="nowline"><span class="lbl mono">'+h12(n)+'</span><span class="bar"></span></div>';
}

function focusHTML(f, studied, k){
  if(!f.code) return '<div class="card"><div class="card-h"><span class="card-t">Today\'s one subject</span></div>'
    + '<div class="empty">No courses loaded yet. Restore a backup that has them in Setup.</div></div>';
  const c = course(f.code);
  const done = studied.indexOf(f.code) >= 0;
  return '<div class="card">'
    + '<div class="card-h"><span class="card-t">Today\'s one subject</span>'
      + (f.pinned?'<span class="pill accent">Pinned</span>':'<span class="pill">Auto</span>')+'</div>'
    + '<div class="focus">'
      + '<div class="focus-code">'+esc(f.code)+'</div>'
      + '<div class="focus-name">'+esc(cname(f.code))+'</div>'
      + '<p class="focus-why">Picked because '+ (f.why.length ? f.why.join(", and ") : "it is next in the rotation") +'.</p>'
      /* ticking lives on the commitments card above; this card explains the pick */
      + '<div class="focus-when">'
        + '<span>'+(done?'Logged for today':'Not logged yet')+'</span>'
        + (done ? '<span class="pill ok">Done</span>'
                : '<span style="font-size:11.5px;color:var(--ink-3)">tick it on the card above</span>')
      + '</div>'
    + '</div>'
    + '<div class="swapbar">'
      + '<span class="card-t" style="align-self:center;margin-right:3px">Swap</span>'
      + S.courses.map(x=>'<button class="swap" data-act="pin" data-code="'+esc(x.code)+'" aria-pressed="'+(x.code===f.code&&f.pinned)+'">'+esc(x.code)+'</button>').join("")
    + '</div></div>';
}

/* ============================ render: TASKS ============================ */
function tasksHTML(k){
  const today = S.tasks.filter(t=>t.date===k);
  const carried = S.tasks.filter(t=>!t.done && t.date < k);
  const left = today.filter(t=>!t.done).length + carried.length;

  const row = t => {
    const late = t.date < k;
    return '<li class="'+(t.done?"done":"")+'" data-id="'+esc(t.id)+'">'
      + '<button class="tick" data-act="task" aria-label="Toggle">'+IC.check+'</button>'
      + '<div class="t-main"><div class="t-txt">'+esc(t.text)+'</div>'
      + ((t.course||t.time||late) ? '<div class="t-sub">'
          + (t.time?'<span class="mono">'+h12(m2n(t.time))+'</span>':'')
          + (t.course?'<span>'+esc(t.course)+'</span>':'')
          + (late?'<span class="od">from '+esc(niceShort(t.date))+'</span>':'')
        + '</div>' : '')
      + '</div>'
      + '<button class="x" data-act="deltask" aria-label="Delete">'+IC.x+'</button></li>';
  };

  // oldest first, so the longest-overdue item is the one actually seen; cap the
  // render so a stale backlog can't grow the page without bound
  const carriedSorted = carried.slice().sort((a,b)=> (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.ts||0)-(b.ts||0)));
  const CARRY_CAP = 8;
  const carriedShown = carriedSorted.slice(0, CARRY_CAP);
  const carriedMore = carriedSorted.length - carriedShown.length;

  let body = "";
  if(carried.length){
    body += '<div class="grouplbl">Carried over</div>' + carriedShown.map(row).join("");
    if(carriedMore > 0) body += '<div class="empty">'+carriedMore+' older still carried over.</div>';
  }
  if(today.length){
    if(carried.length) body += '<div class="grouplbl">Today</div>';
    body += today.slice().sort((a,b)=>(a.done?1:0)-(b.done?1:0) || (a.ts||0)-(b.ts||0)).map(row).join("");
  }
  if(!body) body = '<div class="empty">Clear. Add something below.</div>';

  return '<div class="card">'
    + '<div class="card-h"><span class="card-t">Tasks</span><span class="card-t">'+(left?left+" left":"all clear")+'</span></div>'
    + '<div class="taskadd">'
      + '<input id="tnew" placeholder="Add a task&hellip;" autocomplete="off" maxlength="160">'
      + '<select id="tcourse" aria-label="Course"><option value="">No subject</option>'
        + S.courses.map(c=>'<option value="'+esc(c.code)+'">'+esc(c.code)+'</option>').join("")
      + '</select>'
      + '<input id="ttime" type="time" class="mono tt" aria-label="Time">'
      + '<span class="sp"></span>'
      + '<button id="taddbtn" data-act="addtask">Add</button>'
    + '</div>'
    + '<ul class="tasks">'+body+'</ul></div>';
}
function niceShort(k){ const d=fromKey(k); return DAYS3[d.getDay()]+" "+d.getDate(); }

/* ============================ render: WEEK ============================ */
function mondayOf(d){ const x=startOfDay(d); const off=(x.getDay()+6)%7; return addDays(x,-off); }

function renderWeek(){
  const today = startOfDay(new Date());
  if(!weekAnchor) weekAnchor = mondayOf(today);
  const days = [];
  for(let i=0;i<7;i++) days.push(addDays(weekAnchor,i));
  const same = key(mondayOf(today)) === key(weekAnchor);
  const label = MONS[weekAnchor.getMonth()].slice(0,3)+" "+weekAnchor.getDate()+" – "
    + MONS[days[6].getMonth()].slice(0,3)+" "+days[6].getDate();

  // walk the week forward, remembering what each day was given, so the plan rotates
  SIM = {};
  const focusByDay = {};
  days.forEach(function(d){
    if(d < today){ focusByDay[key(d)] = (S.log[key(d)] && S.log[key(d)].focus) || focusFor(d).code; return; }
    const f = focusFor(d);
    focusByDay[key(d)] = f.code;
    SIM[f.code] = startOfDay(d);
  });
  SIM = null;

  const cells = days.map(function(d){
    const k = key(d);
    const isToday = key(d) === key(today);
    const cls = classesOn(d), gym = gymOn(d), sb = studyBlock(d);
    const fcode = focusByDay[k];
    const dls = S.assignments.filter(a=>a.due && a.status!=="done" && key(new Date(a.due))===k);
    const tks = S.tasks.filter(t=>t.date===k && !t.done);

    const rows = [];
    cls.forEach(c=>rows.push({t:c.sn, cls:c.t==="lab"?"lab":"", w:h12(c.sn), n:esc(cshort(c.c))+(c.t==="lab"?" lab":"")}));
    if(sb) rows.push({t:sb.sn, cls:"study", w:h12(sb.sn), n:"Study &middot; "+esc(cshort(fcode))});
    const dbk = dsaBlock(d, sb);
    if(dbk) rows.push({t:dbk.sn, cls:"dsa", w:h12(dbk.sn), n:"DSA"});
    if(gym) rows.push({t:gym.sn, cls:"gym", w:h12(gym.sn), n:esc(gym.name)});
    tks.slice(0,3).forEach(t=>rows.push({t:t.time?m2n(t.time):1e4, cls:"", w:t.time?h12(m2n(t.time)):"&middot;", n:'<span style="color:var(--ink-2)">'+esc(t.text)+'</span>'}));
    rows.sort((a,b)=>a.t-b.t);
    dls.forEach(a=>rows.unshift({t:-1, cls:"dl", w:"due", n:esc(a.title)}));
    window.PARTS.events.forDay(d).slice().reverse().forEach(function(e){
      rows.unshift({t:-2, cls:"ev ev-"+e.kind, w:(e.sn<0?"all":h12(e.sn)), n:e.name});
    });

    let items = rows.map(r=>'<div class="wi '+r.cls+'"><span class="wt">'+r.w+'</span><span class="wn">'+r.n+'</span></div>').join("");
    if(!items) items = '<div class="wi"><span class="wn" style="color:var(--ink-3)">Open day</span></div>';

    const le = (S.log && S.log[k] && typeof S.log[k] === "object") ? S.log[k] : {};
    const studyOn = Array.isArray(le.studied) && le.studied.length > 0;
    const chip = (f, on, lbl) => '<button class="wtog'+(on?" on":"")+'" data-act="wktog" data-k="'+k+'" data-f="'+f+'" aria-pressed="'+on+'">'+lbl+'</button>';
    /* Once a day has study logged, name the subject and make it changeable. The
       chip on its own can only ever log whatever the focus picker ranked first
       for that date, which is no use when you are backfilling a day you actually
       spent on something else — and there is nowhere else in the app to correct
       a past day (the Swap buttons on Today only ever write to today). */
    const picked = studyOn ? String(le.studied[0]) : "";
    const known = S.courses.some(function(c){ return c.code === picked; });
    const pick = !studyOn ? "" :
      '<select class="wpick" data-k="'+k+'" aria-label="Subject studied on '
        + esc(DAYS[d.getDay()]+" "+d.getDate()+" "+MONS[d.getMonth()].slice(0,3))+'">'
      + S.courses.map(function(c){
          return '<option value="'+esc(c.code)+'"'+(c.code===picked?' selected':'')+'>'+esc(c.code)+'</option>';
        }).join("")
      + (known ? "" : '<option value="'+esc(picked)+'" selected>'+esc(picked)+'</option>')
      + '</select>';
    const tog = '<div class="wtogs">'
      + chip("gym", le.gym===true, "Gym")
      + chip("study", studyOn, "Study")
      + chip("dsa", le.dsa===true, "DSA")
      + chip("read", le.read===true, "Read")
      + chip("sleep", le.sleep===true, "Sleep")
      + pick
      + '</div>';

    // water / steps for this day — editable on any day, not just today, so a
    // day you forgot to log at the time can still be filled in from memory
    const water = +le.water || 0, steps = +le.steps || 0;
    const waterTarget = +S.settings.waterTargetL || 3, stepsTarget = +S.settings.stepsTarget || 10000;
    const hy = '<div class="whyrow">'
      + '<label class="whyf"><span class="whyl">Water</span>'
        + '<input class="whyin' + (water >= waterTarget ? " hit" : "") + '" type="number" min="0" step="0.25" inputmode="decimal"'
        + ' data-k="' + k + '" data-f="water" value="' + (water || "") + '" placeholder="0"'
        + ' aria-label="Water drunk on ' + esc(DAYS[d.getDay()]+" "+d.getDate()+" "+MONS[d.getMonth()].slice(0,3)) + '"></label>'
      + '<span class="whyu">L</span>'
      + '<label class="whyf"><span class="whyl">Steps</span>'
        + '<input class="whyin' + (steps >= stepsTarget ? " hit" : "") + '" type="number" min="0" step="500" inputmode="numeric"'
        + ' data-k="' + k + '" data-f="steps" value="' + (steps || "") + '" placeholder="0"'
        + ' aria-label="Steps walked on ' + esc(DAYS[d.getDay()]+" "+d.getDate()+" "+MONS[d.getMonth()].slice(0,3)) + '"></label>'
      + '</div>';

    return '<div class="wd'+(isToday?" today":"")+(cls.length?"":" off")+'">'
      + '<div class="wd-h"><span class="wd-d">'+DAYS3[d.getDay()]+'</span><span class="wd-n">'+d.getDate()+'</span></div>'
      + items + tog + hy + '</div>';
  }).join("");

  $("#p-week").innerHTML =
    '<div class="card-h" style="border:1px solid var(--line);border-radius:var(--r) var(--r) 0 0;background:var(--surface);border-bottom:none">'
    + '<span class="card-t">'+esc(label)+(same?' &middot; this week':'')+'</span>'
    + '<span style="display:flex;gap:6px"><button class="ghost" data-act="wk" data-n="-1">&larr;</button>'
    + (same?'':'<button class="ghost" data-act="wk" data-n="0">Today</button>')
    + '<button class="ghost" data-act="wk" data-n="1">&rarr;</button></span></div>'
    + '<div class="week" style="border-radius:0 0 var(--r) var(--r)">'+cells+'</div>'
    + '<p class="foot" style="padding-top:14px">Study blocks are computed from the free space each day actually has &mdash; they move when classes do.</p>';
}

/* ============================ render: ASSIGNMENTS ============================ */
function renderAsn(){
  const now = new Date();
  const list = S.assignments.slice().sort(function(a,b){
    const ad = a.status==="done"?1:0, bd = b.status==="done"?1:0;
    if(ad!==bd) return ad-bd;
    if(!a.due) return 1; if(!b.due) return -1;
    return new Date(a.due) - new Date(b.due);
  });

  const rows = list.map(function(a){
    const u = urgency(a, now);
    const prog = a.status==="done" ? 100 : (+a.prog||0);
    const meta = [];
    if(a.course) meta.push('<span class="pill slot">'+esc(a.course)+'</span>');
    if(a.prio && a.prio!=="normal") meta.push('<span class="pill '+(a.prio==="high"?"crit":"")+'">'+esc(a.prio)+'</span>');
    if(a.status && a.status!=="todo" && a.status!=="done") meta.push('<span class="pill">'+esc(a.status)+'</span>');
    if(a.est) meta.push(esc(a.est)+"h est");
    if(a.due) meta.push('<span class="mono">'+esc(fmtDue(a.due))+'</span>');
    if(a.notes) meta.push('<span title="'+esc(a.notes)+'">note</span>');
    return '<div class="asn" data-u="'+u.k+'" data-id="'+esc(a.id)+'">'
      + '<div class="asn-l">'
        + '<div class="asn-t">'+esc(a.title)+'</div>'
        + '<div class="asn-m">'+meta.join('<span style="opacity:.4">&middot;</span>')+'</div>'
      + '</div>'
      + '<div class="asn-r">'
        + '<span class="due '+u.k+'">'+esc(u.label)+'</span>'
        + '<button class="ghost" data-act="edit">Edit</button>'
        + '<button class="x" data-act="delasn" aria-label="Delete" style="opacity:.6">'+IC.x+'</button>'
      + '</div>'
      + (prog>0 ? '<div class="bar"><i style="width:'+prog+'%"></i></div>' : '')
      + '</div>';
  }).join("");

  const open = openAsn().length;
  $("#p-asn").innerHTML =
    '<div class="card"><div class="card-h">'
    + '<span class="card-t">'+(open?open+" open":"nothing open")+(list.length-open?" &middot; "+(list.length-open)+" done":"")+'</span>'
    + '<button class="btn pri" data-act="newasn">New assignment</button></div>'
    + (rows || '<div class="empty">No assignments yet. Add the first one &mdash; deadline, effort estimate, and it starts steering which subject you study each day.</div>')
    + '</div>'
    + '<p class="foot" style="padding-top:14px">Deadlines here feed the focus picker on Today. The closer one gets, the harder that subject pushes to the front.</p>';
}
function fmtDue(iso){
  const d = new Date(iso);
  return DAYS3[d.getDay()]+" "+d.getDate()+" "+MONS[d.getMonth()].slice(0,3)+", "+h12(d.getHours()*60+d.getMinutes());
}

/* ============================ render: SETUP ============================ */
function renderSetup(){
  const st = S.settings;
  const diffLbl = {1:"Easy",2:"Easy",3:"Medium",4:"Hard",5:"Hard"};

  const courses = S.courses.map(function(c){
    return '<div class="row"><div class="row-l">'
      + '<div class="row-k mono" style="font-size:12px;color:var(--accent)">'+esc(c.code)+'</div>'
      + '<input class="inp" style="margin-top:5px;width:min(260px,100%)" data-set="cname" data-code="'+esc(c.code)+'" value="'+esc(c.name)+'" placeholder="Name this course" maxlength="46">'
      + '</div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end">'
      + '<div class="seg">'
        + [2,3,4].map(v=>'<button data-set="diff" data-code="'+esc(c.code)+'" data-v="'+v+'" aria-pressed="'+((+c.diff||3)===v)+'">'+diffLbl[v]+'</button>').join("")
      + '</div>'
      + '<label style="display:flex;align-items:center;gap:6px"><span class="card-t" style="font-size:9.5px">Exam</span>'
        + '<input class="inp" type="date" data-set="exam" data-code="'+esc(c.code)+'" value="'+esc(c.exam||"")+'" title="Next CAT / exam date"></label>'
      + '</div></div>';
  }).join("");

  const tt = [1,2,3,4,5,6,0].map(function(d){
    const cls = (S.timetable || []).filter(x=>x.d===d).sort((a,b)=>m2n(a.s)-m2n(b.s));
    const g = {n: (S.gym || REST_WEEK)[d] || "Rest"};
    return '<div class="row"><div class="row-l">'
      + '<div class="row-k">'+DAYS[d]+'</div>'
      + '<div class="row-s">'+ (cls.length
          ? cls.map(c=>'<span class="mono">'+esc(c.s)+'</span> '+esc(c.c)+(c.t==="lab"?" lab":"")+' <span style="opacity:.6">'+esc(c.slot)+' &middot; '+esc(c.room)+'</span>').join(" &nbsp;·&nbsp; ")
          : "No classes") + '</div>'
      + '</div><span class="pill '+(g.n==="Rest"?"":"warn")+'">'+esc(g.n)+'</span></div>';
  }).join("");

  $("#p-setup").innerHTML =
    '<div class="stack">'
    + '<div class="card"><div class="card-h"><span class="card-t">Your courses</span><span class="card-t">names + weight</span></div>'
      + (courses ? '<div class="rows">'+courses+'</div>' : '<div class="empty">No courses loaded yet. Restore a backup that has them below.</div>')
      + '<div class="note"><b>Name the three blanks</b> and the whole app reads in English instead of course codes. The Easy/Medium/Hard weight and the exam date both feed the focus picker &mdash; a hard subject with a CAT in nine days will outrank an easy one you studied yesterday.</div>'
    + '</div>'

    + '<div class="card"><div class="card-h"><span class="card-t">The shape of a day</span></div><div class="rows">'
      + srow("Awake between", '<input class="inp" type="time" data-set="wake" value="'+esc(st.wake)+'"><input class="inp" type="time" data-set="sleep" value="'+esc(st.sleep)+'">', "Study blocks are only ever placed inside this window")
      + srow("Breakfast, then a walk", '<input class="inp" type="number" min="0" max="60" step="5" style="width:70px" data-set="breakfastMins" value="'+(+st.breakfastMins)+'"><span style="font-size:11.5px;color:var(--ink-3)">min, then</span><input class="inp" type="number" min="0" max="60" step="5" style="width:70px" data-set="walkMins" value="'+(+st.walkMins)+'"><span style="font-size:11.5px;color:var(--ink-3)">min walk</span>', "Right after waking, before anything else")
      + srow("Gym · days that run late", '<input class="inp" type="time" data-set="gymLate0" value="'+esc(st.gymLate[0])+'"><input class="inp" type="time" data-set="gymLate1" value="'+esc(st.gymLate[1])+'">', "Used when a class ends at or after "+h12(m2n(st.lateAfter)))
      + srow("Gym · days that finish early", '<input class="inp" type="time" data-set="gymEarly0" value="'+esc(st.gymEarly[0])+'"><input class="inp" type="time" data-set="gymEarly1" value="'+esc(st.gymEarly[1])+'">', "Used on Monday, Sunday and any day with no late class")
      + srow("Freshen up, then mess", '<input class="inp" type="number" min="0" max="90" step="5" style="width:70px" data-set="freshenMins" value="'+(+st.freshenMins)+'"><span style="font-size:11.5px;color:var(--ink-3)">min, then</span><input class="inp" type="number" min="15" max="120" step="5" style="width:70px" data-set="messMins" value="'+(+st.messMins)+'"><span style="font-size:11.5px;color:var(--ink-3)">min mess</span>', "Both follow whenever the gym actually finishes")
      + srow("Mess on rest days", '<input class="inp" type="time" data-set="messRest" value="'+esc(st.messRest)+'">', "Thursday and Sunday, when there is no gym to follow")
      + srow("Deep study block", '<input class="inp" type="number" min="45" max="300" step="15" style="width:74px" data-set="studyMax" value="'+(+st.studyMax)+'"><span style="font-size:11.5px;color:var(--ink-3)">min max</span>', "Placed in your longest free morning stretch")
      + srow("Lunch", '<input class="inp" type="time" data-set="lunch0" value="'+esc(st.lunch[0])+'"><input class="inp" type="time" data-set="lunch1" value="'+esc(st.lunch[1])+'">', "Kept clear when free time is calculated")
      + srow("Evening review", '<div class="seg"><button data-set="review" data-v="1" aria-pressed="'+(!!st.review)+'">On</button><button data-set="review" data-v="0" aria-pressed="'+(!st.review)+'">Off</button></div><input class="inp" type="time" data-set="reviewStart" value="'+esc(st.reviewStart)+'">', "A short wrap-up block after mess")
      + srow("DSA sprint progress", '<input class="inp" type="number" min="0" max="91" step="1" style="width:70px" id="dsa-day" value="'+(+S.dsaDay||0)+'"><span style="font-size:11.5px;color:var(--ink-3)">of 91 days done</span>', "Ticking DSA on Today moves this on its own — set it here only to correct it")
      + srow("DSA sitting", '<input class="inp" type="number" min="20" max="180" step="15" style="width:70px" data-set="dsaMins" value="'+(+st.dsaMins)+'"><span style="font-size:11.5px;color:var(--ink-3)">min</span>', "One problem a day, placed after deep study")
      + srow("Read 10 pages", '<input class="inp" type="number" min="5" max="60" step="5" style="width:70px" data-set="readMins" value="'+(+st.readMins)+'"><span style="font-size:11.5px;color:var(--ink-3)">min</span>', "Slotted in after review, or after mess if review is off")
      + srow("Travel buffer", '<input class="inp" type="number" min="0" max="45" step="5" style="width:74px" data-set="travel" value="'+(+st.travel)+'"><span style="font-size:11.5px;color:var(--ink-3)">min</span>', "Padding around every class so blocks never butt up against them")
      + srow("Water target", '<input class="inp" type="number" min="1" max="8" step="0.5" style="width:70px" data-set="waterTargetL" value="'+(+st.waterTargetL||3)+'"><span style="font-size:11.5px;color:var(--ink-3)">L a day</span>', "Logged from the commitments card on Today")
      + srow("Steps target", '<input class="inp" type="number" min="1000" max="30000" step="500" style="width:80px" data-set="stepsTarget" value="'+(+st.stepsTarget||10000)+'"><span style="font-size:11.5px;color:var(--ink-3)">steps a day</span>', "Logged from the commitments card on Today")
      + '</div></div>'

    + '<div class="card"><div class="card-h"><span class="card-t">Registered timetable</span><span class="card-t">read only</span></div>'
      + '<div class="rows">'+tt+'</div>'
      + '<div class="note">Loaded from your synced data. If a slot changes next semester, restore an updated backup (an in-app editor is coming).</div>'
    + '</div>'

    + window.PARTS.inbox.setupCard()
    + window.PARTS.push.setupCard()
    + '<div class="card"><div class="card-h"><span class="card-t">Your data</span></div><div class="rows">'
      + '<div class="row"><div class="row-l"><div class="row-k">Account</div><div class="row-s">Signed in as '+esc(user && user.email ? user.email : "")+'</div></div>'
        + '<button class="btn" data-act="signout">Sign out</button></div>'
      + '<div class="row"><div class="row-l"><div class="row-k">Backup</div><div class="row-s">Every task, assignment and setting as one JSON file</div></div>'
        + '<button class="btn" id="backupbtn" data-act="backup">Download</button></div>'
      + '<div class="row"><div class="row-l"><div class="row-k">Restore</div><div class="row-s">Load a backup file to replace everything</div></div>'
        + '<button class="btn" data-act="restore">Restore…</button></div>'
      + '<div class="row"><div class="row-l"><div class="row-k">Start over</div><div class="row-s">Clears tasks, assignments and the study log</div></div>'
        + '<button class="btn danger" data-act="reset">Reset</button></div>'
      + '</div>'
      + '<div class="note">Changes save on this device instantly, then sync to your account within a second, so your phone and laptop always show the same console. If you’re offline, edits wait here and go up as soon as you’re back. The dot beside the clock shows which state you’re in.</div>'
    + '</div></div>';
}
function srow(k, ctrl, sub){
  return '<div class="row"><div class="row-l"><div class="row-k">'+esc(k)+'</div><div class="row-s">'+esc(sub)+'</div></div>'
    + '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end">'+ctrl+'</div></div>';
}

/* ============================ assignment modal ============================ */
function openAsnModal(id){
  const a = id ? S.assignments.find(x=>x.id===id) : null;
  const due = a && a.due ? new Date(a.due) : null;
  const dd = due ? key(due) : "";
  const dt = due ? pad(due.getHours())+":"+pad(due.getMinutes()) : "23:59";
  const opt = (v,l,cur)=>'<option value="'+esc(v)+'"'+(cur===v?' selected':'')+'>'+l+'</option>';

  $("#scrim").innerHTML = '<div class="modal" role="dialog" aria-modal="true">'
    + '<div class="modal-h"><h2>'+(a?"Edit assignment":"New assignment")+'</h2>'
      + '<button class="iconbtn" data-act="closemodal" aria-label="Close">'+IC.x+'</button></div>'
    + '<div class="modal-b">'
      + '<div class="f"><label for="m-title">Title</label><input class="inp" id="m-title" value="'+esc(a?a.title:"")+'" placeholder="e.g. Digital Assignment 2 &mdash; search algorithms" maxlength="120"></div>'
      + '<div class="f2">'
        + '<div class="f"><label for="m-course">Course</label><select class="inp" id="m-course"><option value="">&mdash;</option>'
          + S.courses.map(c=>opt(c.code, esc(c.code)+(c.name?" · "+esc(c.name):""), a?a.course:"")).join("")+'</select></div>'
        + '<div class="f"><label for="m-prio">Priority</label><select class="inp" id="m-prio">'
          + opt("low","Low",a?a.prio:"normal")+opt("normal","Normal",a?a.prio:"normal")+opt("high","High",a?a.prio:"normal")+'</select></div>'
      + '</div>'
      + '<div class="f2">'
        + '<div class="f"><label for="m-date">Deadline</label><input class="inp" type="date" id="m-date" value="'+dd+'"></div>'
        + '<div class="f"><label for="m-time">Time</label><input class="inp" type="time" id="m-time" value="'+dt+'"></div>'
      + '</div>'
      + '<div class="f2">'
        + '<div class="f"><label for="m-status">Status</label><select class="inp" id="m-status">'
          + opt("todo","Not started",a?a.status:"todo")+opt("doing","In progress",a?a.status:"todo")
          + opt("blocked","Blocked",a?a.status:"todo")+opt("done","Done",a?a.status:"todo")+'</select></div>'
        + '<div class="f"><label for="m-est">Effort (hours)</label><input class="inp" type="number" id="m-est" min="0" max="60" step="0.5" value="'+esc(a&&a.est?a.est:"")+'" placeholder="3"></div>'
      + '</div>'
      + '<div class="f"><label for="m-prog">Progress</label><div class="rng"><input type="range" id="m-prog" min="0" max="100" step="5" value="'+(a?(+a.prog||0):0)+'"><span class="val" id="m-progv">'+(a?(+a.prog||0):0)+'%</span></div></div>'
      + '<div class="f"><label for="m-notes">Notes</label><textarea class="inp" id="m-notes" placeholder="Rubric, submission link, what is left&hellip;" maxlength="600">'+esc(a?a.notes:"")+'</textarea></div>'
      + (a ? '<button class="btn" data-act="split" data-id="'+esc(a.id)+'" style="align-self:flex-start">Split into work sessions</button>' : '')
    + '</div>'
    + '<div class="modal-f">'
      + '<button class="btn" data-act="closemodal">Cancel</button>'
      + '<button class="btn pri" data-act="saveasn" data-id="'+esc(a?a.id:"")+'">'+(a?"Save changes":"Add assignment")+'</button>'
    + '</div></div>';
  $("#scrim").hidden = false;
  setTimeout(()=>{ const t=$("#m-title"); if(t) t.focus(); }, 30);
}
function closeModal(){ $("#scrim").hidden = true; $("#scrim").innerHTML = ""; }

function splitSessions(id){
  const a = S.assignments.find(x=>x.id===id);
  if(!a || !a.due || !a.est){ toast("Add a deadline and an effort estimate first"); return; }
  const today = startOfDay(new Date());
  const dueD = startOfDay(new Date(a.due));
  const runway = Math.max(1, daysBetween(today, dueD));
  const n = Math.max(1, Math.min(6, runway, Math.ceil((+a.est)/1.5)));
  const per = Math.round(((+a.est)/n)*10)/10;
  S.tasks = S.tasks.filter(t => t.src !== id);
  for(let i=0;i<n;i++){
    const when = addDays(dueD, -(n-i));
    const d = when < today ? today : when;
    S.tasks.push({id:uid(), text:a.title+" — session "+(i+1)+"/"+n+" (~"+per+"h)",
      course:a.course||"", date:key(d), time:"", done:false, ts:Date.now()+i, src:id});
  }
  save(); closeModal(); render();
  toast(n+" work session"+(n===1?"":"s")+" added to your tasks");
}

/* ============================ misc ui ============================ */
let toastT = null;
function toast(msg){
  const el = $("#toast"); el.textContent = msg; el.classList.add("on");
  clearTimeout(toastT); toastT = setTimeout(()=>el.classList.remove("on"), 2600);
}
function applyTheme(){
  const t = S.theme;
  if(t === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", t);
  const dark = t === "dark" || (t === "auto" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  $("#themebtn").innerHTML = dark ? IC.sun : IC.moon;
}
function confirmModal(title, body, label, fn){
  $("#scrim").innerHTML = '<div class="modal" role="dialog" aria-modal="true">'
    + '<div class="modal-h"><h2>'+esc(title)+'</h2><button class="iconbtn" data-act="closemodal">'+IC.x+'</button></div>'
    + '<div class="modal-b"><p style="margin:0;color:var(--ink-2);font-size:13px;line-height:1.6">'+esc(body)+'</p></div>'
    + '<div class="modal-f"><button class="btn" data-act="closemodal">Cancel</button>'
    + '<button class="btn danger" id="confirmgo">'+esc(label)+'</button></div></div>';
  $("#scrim").hidden = false;
  $("#confirmgo").onclick = function(){ closeModal(); fn(); };
}
function restoreModal(){
  $("#scrim").innerHTML = '<div class="modal" role="dialog" aria-modal="true">'
    + '<div class="modal-h"><h2>Restore from backup</h2><button class="iconbtn" data-act="closemodal">'+IC.x+'</button></div>'
    + '<div class="modal-b">'
      + '<div class="f"><label for="m-file">Backup file</label>'
      + '<input class="inp" type="file" id="m-file" accept=".json,application/json"></div>'
      + '<div class="f"><label for="m-json">Or paste it</label>'
      + '<textarea class="inp mono" id="m-json" style="min-height:120px;font-size:11px" placeholder="Choosing a file fills this in"></textarea></div>'
      + '<p class="evhint" id="m-summary"></p>'
    + '</div>'
    + '<div class="modal-f"><button class="btn" data-act="closemodal">Cancel</button>'
    + '<button class="btn pri" id="restorego">Replace everything</button></div></div>';
  $("#scrim").hidden = false;

  // Show what's inside before anything gets replaced, so the wrong file is
  // caught here rather than after the current console has been overwritten.
  function parse(){
    const raw = JSON.parse($("#m-json").value);
    if(!raw || typeof raw !== "object" || !(raw.settings || raw.courses || raw.log)) throw new Error("not a console backup");
    return raw;
  }
  function summarise(){
    const out = $("#m-summary");
    try{
      const r = parse();
      const days = r.log ? Object.keys(r.log).length : 0;
      out.textContent = (r.tasks||[]).length+" tasks · "+(r.assignments||[]).length+" assignments · "
        + (r.events||[]).length+" events · "+days+" logged days"
        + (r.updatedAt ? " · saved "+new Date(r.updatedAt).toLocaleString("en-IN",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}) : "");
    }catch(e){ out.textContent = $("#m-json").value.trim() ? "That doesn’t look like a Semester Console backup." : ""; }
  }
  $("#m-file").onchange = function(ev){
    const f = ev.target.files && ev.target.files[0];
    if(!f) return;
    f.text().then(function(t){ $("#m-json").value = t; summarise(); });
  };
  $("#m-json").oninput = summarise;
  $("#restorego").onclick = function(){
    try{
      const raw = parse();
      S = migrate(raw); save(); closeModal(); applyTheme(); render(); toast("Backup restored");
    }catch(e){ toast("That doesn’t look like a Semester Console backup"); }
  };
}

/* ============================ render dispatcher ============================ */
let SHOWN = "", LATE = false;   // the day on screen; whether a redraw is waiting
function render(){
  const now = new Date();
  SHOWN = key(now); LATE = false;
  $("#hdate").innerHTML = "<em>"+esc(DAYS[now.getDay()])+"</em>, "+esc(ordinal(now.getDate()))+" "+esc(MONS[now.getMonth()]);
  const open = openAsn().filter(a=>{const u=urgency(a,now); return u.k==="overdue"||u.k==="soon";}).length;
  const bd = $("#asnbadge"); bd.hidden = !open; bd.textContent = open;
  const evSoon = (S.events||[]).filter(function(e){
    const d = new Date(e.when); if(isNaN(d.getTime())) return false;
    const dd = daysBetween(now, d); return d >= now - 36e5 && dd <= 2;
  }).length;
  const evN = evSoon + window.PARTS.inbox.count();
  const eb = $("#evbadge"); eb.hidden = !evN; eb.textContent = evN;

  if(PANEL === "today") renderToday();
  if(PANEL === "week")  renderWeek();
  if(PANEL === "att")   $("#p-att").innerHTML = window.PARTS.att.render();
  if(PANEL === "progress") $("#p-progress").innerHTML = window.PARTS.progress.render() + window.PARTS.review.history();
  if(PANEL === "asn")   renderAsn();
  if(PANEL === "ev")    $("#p-ev").innerHTML = window.PARTS.inbox.card(100) + window.PARTS.events.render();
  if(PANEL === "feed")  $("#p-feed").innerHTML = window.PARTS.feed.render();
  if(PANEL === "setup") renderSetup();

  const f = focusFor(now);
  $("#eyebrow").textContent = "Semester Console";
  $("#foot").textContent = f && f.code ? "Focus today: " + cshort(f.code) : "";
  clockTick();
}
function clockTick(){
  const n = new Date();
  $("#clock").textContent = pad(n.getHours())+":"+pad(n.getMinutes());
}
/* a redraw replaces the fields, so it must wait while one is in use */
function typing(){
  const a = document.activeElement;
  return !!a && (a.tagName === "TEXTAREA" || a.tagName === "SELECT"
    || (a.tagName === "INPUT" && (a.type !== "range" || a.matches(":active"))));
}
function renderSoon(){ if(typing()) LATE = true; else render(); }
function tick(){
  clockTick();
  if(typing() || !$("#scrim").hidden) return;
  if(LATE || SHOWN !== key(new Date())) render();          // also moves on at midnight
  else if(PANEL === "today") renderToday();
}
function go(p){
  PANEL = p;
  $$(".tab").forEach(t=>t.setAttribute("aria-selected", String(t.dataset.p === p)));
  ["today","week","att","progress","asn","ev","feed","setup"].forEach(x=>{ $("#p-"+x).hidden = (x !== p); });
  render();
}

/* logs the water/steps sliders — called on every drag tick (input) and again
   on release (change), so the number, the fill bar and the tick update live
   as you drag rather than only once you let go. */
function applyHydration(el){
  const k = key(new Date());
  if(!S.log || typeof S.log !== "object") S.log = {};
  const l = S.log[k] || (S.log[k] = {studied:[]});
  const v = el.value === "" ? 0 : +el.value;
  const isWater = el.id === "hy-water";
  const target = isWater ? (+S.settings.waterTargetL || 3) : (+S.settings.stepsTarget || 10000);
  if(isWater) l.water = Math.max(0, v); else l.steps = Math.max(0, Math.round(v));
  save();
  const valEl = $("#" + el.id + "-val");
  if(valEl) valEl.textContent = isWater
    ? (Math.round(v * 4) / 4).toString().replace(/\.0$/, "") + "L"
    : Math.round(v).toLocaleString();
  // patch this one row and the header counter in place — a full render() here
  // would blow away whatever the OTHER slider has mid-drag, unsaved
  const row = el.closest(".dy-row");
  if(row){
    const pct = Math.max(0, Math.min(100, Math.round(100 * v / target)));
    const hit = pct >= 100;
    row.style.setProperty("--p", pct + "%");
    row.classList.toggle("on", hit);
    const tick = row.querySelector(".dy-tick"); if(tick) tick.innerHTML = hit ? IC.check : "";
    const card = row.closest(".dy");
    if(card){
      const all = Array.from(card.querySelectorAll(".dy-row"))
        .filter(function(r){ return !r.classList.contains("rest") || r.classList.contains("on"); });
      const done = all.filter(function(r){ return r.classList.contains("on"); }).length;
      const n = card.querySelector(".dy-n"); if(n) n.textContent = done + " of " + all.length;
      const meter = card.querySelector(".dy-meter");
      if(meter){
        const fill = meter.querySelector("i");
        if(fill) fill.style.width = (all.length ? Math.round(100*done/all.length) : 0) + "%";
        meter.classList.toggle("full", done === all.length);
      }
    }
  }
}

/* ============================ events ============================ */
document.addEventListener("click", function(ev){
  const tab = ev.target.closest(".tab");
  if(tab){ go(tab.dataset.p); return; }
  if(ev.target.closest("#themebtn")){
    S.theme = S.theme === "auto" ? "dark" : S.theme === "dark" ? "light" : "auto";
    applyTheme(); save(); toast("Theme: "+S.theme); return;
  }
  if(ev.target === $("#scrim")){ closeModal(); return; }
  // plain "open that tab" links, e.g. the buttons inside Today's alerts
  const goEl = ev.target.closest("[data-go]:not([data-act])");
  if(goEl){ go(goEl.dataset.go); window.scrollTo({top:0}); return; }

  // setup: segmented buttons
  const setEl = ev.target.closest("button[data-set]");
  if(setEl){
    if(setEl.dataset.set === "diff"){
      const c = S.courses.find(x=>x.code===setEl.dataset.code); if(!c) return;
      c.diff = +setEl.dataset.v;
    }
    if(setEl.dataset.set === "review") S.settings.review = setEl.dataset.v === "1";
    save(); renderSetup(); return;
  }

  const el = ev.target.closest("[data-act]"); if(!el) return;
  const act = el.dataset.act;
  const k = key(new Date());

  if(act === "go"){ go(el.dataset.go); return; }
  if(act === "closemodal"){ closeModal(); return; }
  const PT = window.PARTS || {};
  for(const nm in PT){ if(PT[nm].actions && PT[nm].actions[act]){ PT[nm].actions[act](el, ev); return; } }
  if(act === "wk"){
    const n = +el.dataset.n;
    weekAnchor = n === 0 ? mondayOf(new Date()) : addDays(weekAnchor, n*7);
    renderWeek(); return;
  }
  if(act === "wktog"){
    const dk = el.dataset.k, f = el.dataset.f;
    if(!S.log || typeof S.log !== "object") S.log = {};
    const l = S.log[dk] || (S.log[dk] = {studied:[]});
    if(f === "gym"){
      l.gym = !(l.gym === true);
    } else if(f === "read"){
      l.read = !(l.read === true);
    } else if(f === "sleep"){
      l.sleep = !(l.sleep === true);
    } else if(f === "dsa"){
      /* the sprint is self-paced, so a tick has to move the counter — and an
         untick rolls back exactly the day that tick moved, never further.
         Identical to PARTS.daily so the two surfaces cannot drift apart. */
      if(l.dsa === true){
        l.dsa = false;
        if(l.dsaDay){
          S.dsaDay = Math.max(0, S.dsaDay - 1); delete l.dsaDay;
          toast("DSA unlogged \u00b7 sprint back to " + S.dsaDay + " of " + DSA_PLAN.length);
        } else {
          toast("DSA unlogged");   // logged before the counter was wired up here
        }
      } else {
        l.dsa = true;
        const sp = dsaNext();
        if(!sp.finished){
          S.dsaDay = sp.done + 1;
          l.dsaDay = S.dsaDay;
          toast("Day " + sp.day.d + " done \u00b7 " + sp.day.t);
        } else {
          toast("DSA logged \u00b7 sprint already complete");
        }
      }
    } else if(f === "study"){
      if(!Array.isArray(l.studied)) l.studied = [];
      if(l.studied.length){ l.studied = []; }
      else {
        const d = fromKey(dk);
        const code = l.focus || focusFor(d).code || (S.courses[0] && S.courses[0].code) || "";
        l.studied = code ? [code] : [];
      }
    }
    save(); renderWeek();
    return;
  }

  if(act === "pin"){
    const code = el.dataset.code;
    const l = S.log[k] || (S.log[k] = {studied:[]});
    if(l.pinned && l.focus === code){ l.pinned = false; l.focus = ""; }
    else { l.pinned = true; l.focus = code; }
    save(); render(); return;
  }

  if(act === "addtask"){ addTask(); return; }
  if(act === "task"){
    const li = el.closest("li"); const t = S.tasks.find(x=>x.id===li.dataset.id);
    if(t){ t.done = !t.done; t.doneAt = t.done ? Date.now() : 0; save(); render(); } return;
  }
  if(act === "deltask"){
    const li = el.closest("li"); S.tasks = S.tasks.filter(x=>x.id!==li.dataset.id); save(); render(); return;
  }

  if(act === "newasn"){ openAsnModal(null); return; }
  if(act === "edit"){ openAsnModal(el.closest(".asn").dataset.id); return; }
  if(act === "delasn"){
    const id = el.closest(".asn").dataset.id;
    const a = S.assignments.find(x=>x.id===id);
    confirmModal("Delete assignment", "“"+(a?a.title:"")+"” and any work sessions it created will be removed.", "Delete", function(){
      S.assignments = S.assignments.filter(x=>x.id!==id);
      S.tasks = S.tasks.filter(t=>t.src!==id);
      save(); render(); toast("Deleted");
    });
    return;
  }
  if(act === "saveasn"){ saveAsn(el.dataset.id); return; }
  if(act === "split"){ splitSessions(el.dataset.id); return; }

  if(act === "backup"){ doBackup(); return; }
  if(act === "signout"){ doSignOut(); return; }
  if(act === "restore"){ restoreModal(); return; }
  if(act === "reset"){
    confirmModal("Start over", "Tasks, assignments and your study log will be cleared. Course names, weights and day settings stay.", "Reset", function(){
      S.tasks = []; S.assignments = []; S.log = {}; save(); render(); toast("Cleared");
    });
    return;
  }

});

document.addEventListener("change", function(ev){
  const el = ev.target;
  if(el.classList && el.classList.contains("whyin")){
    const dk = el.dataset.k, f = el.dataset.f;
    if(!dk || !f) return;
    if(!S.log || typeof S.log !== "object") S.log = {};
    const l = S.log[dk] || (S.log[dk] = {studied:[]});
    const v = el.value === "" ? 0 : +el.value;
    if(f === "water"){
      l.water = Math.max(0, v);
    } else if(f === "steps"){
      l.steps = Math.max(0, Math.round(v));
    } else {
      return;
    }
    save(); renderWeek();
    return;
  }
  if(el.classList && el.classList.contains("wpick")){
    const dk = el.dataset.k, code = el.value;
    if(!S.log || typeof S.log !== "object") S.log = {};
    const l = S.log[dk] || (S.log[dk] = {studied:[]});
    l.studied = code ? [code] : [];
    l.focus = code;   // so unticking and reticking brings the same subject back
    save(); renderWeek();
    if(code) toast("Logged " + cshort(code) + " on " + niceShort(dk));
    return;
  }
  if(el.id === "dsa-day"){
    const v = Math.max(0, Math.min(91, Math.round(+el.value || 0)));
    S.dsaDay = v;
    save(); render();
    toast(v >= 91 ? "Sprint marked complete" : "Sprint set to " + v + " of 91");
    return;
  }
  if(el.id === "hy-water" || el.id === "hy-steps"){ applyHydration(el); return; }
  const set = el.dataset && el.dataset.set;
  if(set === "cname"){ const c = S.courses.find(x=>x.code===el.dataset.code); if(c){ c.name = el.value.trim(); save(); render(); } return; }
  if(set === "exam"){ const c = S.courses.find(x=>x.code===el.dataset.code); if(c){ c.exam = el.value; save(); } return; }
  if(!set) return;
  const st = S.settings;
  const pair = {lunch0:["lunch",0], lunch1:["lunch",1], gymLate0:["gymLate",0], gymLate1:["gymLate",1],
                gymEarly0:["gymEarly",0], gymEarly1:["gymEarly",1]};
  if(pair[set]){ const t = pair[set]; if(el.value) st[t[0]][t[1]] = el.value; }
  else if(["freshenMins","messMins","studyMax","travel","readMins","breakfastMins","walkMins","waterTargetL","stepsTarget","dsaMins"].indexOf(set) >= 0) st[set] = el.value === "" ? st[set] : +el.value;
  else st[set] = el.value || st[set];
  save();
});

document.addEventListener("focusout", function(ev){
  const t = ev.target;
  if(t && t.dataset && t.dataset.act === "savenote" && window.PARTS.pulse) window.PARTS.pulse.actions.savenote(t);
});
document.addEventListener("input", function(ev){
  if(ev.target.id === "m-prog") $("#m-progv").textContent = ev.target.value + "%";
  if(ev.target.id === "hy-water" || ev.target.id === "hy-steps") applyHydration(ev.target);
});
const TAB_KEYS = ["today","week","att","progress","asn","ev","feed","setup"];
document.addEventListener("keydown", function(ev){
  if(ev.key === "Escape" && !$("#scrim").hidden) closeModal();
  if(ev.key === "Enter" && ev.target.id === "tnew"){ ev.preventDefault(); addTask(); }
  if(ev.key === "Enter" && ev.target.dataset && ev.target.dataset.act === "savenote"){ ev.preventDefault(); ev.target.blur(); }

  // Keyboard nav: 1–8 switch tabs, N jumps to a new task. Plain keys only —
  // ⌘1–9 already belongs to Safari's own tabs — and never while typing or
  // with a modal open, so digits in a time/number field still just type.
  if(ev.metaKey || ev.ctrlKey || ev.altKey || ev.isComposing) return;
  const t = ev.target;
  if(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  if(!$("#scrim").hidden) return;
  const n = +ev.key;
  if(n >= 1 && n <= TAB_KEYS.length){ ev.preventDefault(); go(TAB_KEYS[n-1]); window.scrollTo({top:0}); return; }
  if(ev.key === "n" || ev.key === "N"){
    ev.preventDefault();
    if(PANEL !== "today") go("today");
    const box = $("#tnew");
    if(box){ box.scrollIntoView({block:"center", behavior:"smooth"}); box.focus({preventScroll:true}); }
  }
});
if(window.matchMedia){
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  if(mq.addEventListener) mq.addEventListener("change", ()=>{ if(S && S.theme==="auto") applyTheme(); });
}

/* ============================ actions ============================ */
function addTask(){
  const i = $("#tnew"); if(!i) return;
  const text = i.value.trim(); if(!text) return;
  S.tasks.push({id:uid(), text:text, course:$("#tcourse").value, date:key(new Date()),
    time:$("#ttime").value || "", done:false, ts:Date.now()});
  i.value = $("#tcourse").value = $("#ttime").value = "";
  save(); render();
  const n = $("#tnew"); if(n) n.focus();
}

function saveAsn(id){
  const title = $("#m-title").value.trim();
  if(!title){ toast("Give it a title"); $("#m-title").focus(); return; }
  const d = $("#m-date").value, t = $("#m-time").value || "23:59";
  const due = d ? new Date(d + "T" + t).toISOString() : "";
  const rec = {
    title: title, course: $("#m-course").value, due: due,
    prio: $("#m-prio").value, status: $("#m-status").value,
    est: $("#m-est").value ? +$("#m-est").value : "",
    prog: +$("#m-prog").value || 0, notes: $("#m-notes").value.trim()
  };
  if(rec.status === "done") rec.prog = 100;
  const ex = id ? S.assignments.find(x=>x.id===id) : null;
  // when it was finished, for the weekly review
  rec.doneAt = rec.status !== "done" ? 0 : (ex && ex.status === "done" && ex.doneAt) || Date.now();
  if(ex) Object.assign(ex, rec); else S.assignments.push(Object.assign({id:uid()}, rec));
  save(); closeModal(); go("asn"); toast(ex ? "Saved" : "Added");
}

async function doBackup(){
  try{
    const blob = new Blob([JSON.stringify(S,null,2)], {type:"application/json"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "semester-console-"+key(new Date())+".json";
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast("Backup saved");
  }catch(e){ toast("Could not save the backup"); }
}

boot();
})();
