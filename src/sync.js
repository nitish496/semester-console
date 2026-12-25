/* How two copies of the console become one. Pure: no network, no storage, so
   it can be tested on its own (see sync.test.mjs).

   `base` is the cloud copy this device last agreed on. Comparing both sides
   with it tells an edit from something merely old, so a phone and a laptop
   can both have changes and neither loses any. */

const isObj = x => !!x && typeof x === "object" && !Array.isArray(x);

/* equal by value. Key order is ignored: Postgres jsonb does not keep it. */
export function same(a, b){
  if(a === b) return true;
  if(Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if(!isObj(a) || !isObj(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every(k => k in b && same(a[k], b[k]));
}

/* tasks, events and assignments have an id, courses have a code */
const idOf = x => isObj(x) ? x.id || x.code : undefined;
function byId(list){
  const m = new Map();
  for(const x of list){ const id = idOf(x); if(!id || m.has(id)) return null; m.set(id, x); }
  return m;
}

/* An edit beats no edit, and beats a deletion. When both sides changed the
   same single value, the newer copy wins. */
export function merge(base, mine, theirs, mineNewer){
  if(same(mine, theirs) || same(mine, base)) return theirs;
  if(same(theirs, base)) return mine;
  if(mine === undefined) return theirs;
  if(theirs === undefined) return mine;

  if(isObj(mine) && isObj(theirs)){
    const b = isObj(base) ? base : {}, out = {};
    new Set([...Object.keys(theirs), ...Object.keys(mine)]).forEach(k => {
      const v = merge(b[k], mine[k], theirs[k], mineNewer);
      if(v !== undefined) out[k] = v;
    });
    return out;
  }
  if(Array.isArray(mine) && Array.isArray(theirs)){
    const b = byId(Array.isArray(base) ? base : []), m = byId(mine), t = byId(theirs);
    if(b && m && t){
      return [...new Set([...t.keys(), ...m.keys()])]
        .map(id => merge(b.get(id), m.get(id), t.get(id), mineNewer))
        .filter(x => x !== undefined);
    }
  }
  return mineNewer ? mine : theirs;
}
