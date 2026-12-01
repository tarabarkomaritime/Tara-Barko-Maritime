/* tests/unbacked-holds.js — a seat is tied to its voucher both ways.

   The payables screen warns when a seat is marked as sent with no voucher
   behind it, and offers to put it back on the list. That is the right warning
   to have: the deletion bug really did leave seats marked as settled against
   documents that had gone, and a seat in that state is owed to the centre with
   nothing on any screen to say so.

   It is also the most dangerous button in the system. Putting a seat back means
   the office raises a second voucher for it, and the money leaves twice; and
   because the rebate report reads remitNo to decide whether a seat was settled,
   clearing it turns a collected rebate back into one still to collect. So the
   question it rests on — does a document stand behind this seat — has to be
   asked both ways round.

   A voucher names its seats in `bookings`. A seat names its voucher in
   `remitNo`. The second link is the older one, and every screen that hands a
   seat back still matches on it. Asked only the first way, a seat remitted
   under the older scheme reports no voucher at all.

   Run:  node tests/unbacked-holds.js        (exit code 0 = all green)
*/
const fs = require('fs'), path = require('path'), vm = require('vm');
const ASSETS = path.join(__dirname, '..', 'assets');

/* ---------- a browser, in the smallest form app.js needs to finish ---------- */
const store = {};
const el = () => {
  const n = {
    style:{}, dataset:{}, classList:{ add(){}, remove(){}, contains(){ return false; } },
    children:[], appendChild(c){ n.children.push(c); return c; }, append(){}, remove(){},
    addEventListener(){}, removeEventListener(){}, setAttribute(){}, removeAttribute(){},
    getAttribute(){ return null; }, closest(){ return null; },
    querySelector(){ return null; }, querySelectorAll(){ return []; },
    insertAdjacentHTML(){}, focus(){}, click(){},
    getBoundingClientRect(){ return { width:0, height:0, top:0, left:0 }; },
    set innerHTML(v){ n._html = v; }, get innerHTML(){ return n._html || ''; },
    textContent:'', value:'', checked:false,
  };
  return n;
};
const doc = {
  addEventListener(){}, removeEventListener(){},
  getElementById(){ return null; }, querySelector(){ return null; }, querySelectorAll(){ return []; },
  createElement:el, createTextNode:() => el(), createDocumentFragment:el,
  body:el(), head:el(), documentElement:el(), title:'', readyState:'complete',
};

const ctx = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, JSON, URL,
  document:doc, navigator:{ userAgent:'node' }, history:{ replaceState(){}, pushState(){} },
  location:{ hash:'', href:'http://localhost/', search:'', pathname:'/' },
  matchMedia:() => ({ matches:false, addEventListener(){}, addListener(){} }),
  requestAnimationFrame:f => setTimeout(f, 0),
  fetch: async () => ({ ok:true, status:200, json:async () => [], text:async () => '[]' }),
  localStorage:{
    getItem:k => (k in store ? store[k] : null),
    setItem:(k,v) => { store[k] = String(v); },
    removeItem:k => { delete store[k]; },
    key:i => Object.keys(store)[i] ?? null,
    get length(){ return Object.keys(store).length; },
  },
  alert(){}, confirm(){ return true; }, print(){},
};
ctx.window = ctx; ctx.globalThis = ctx; ctx.self = ctx;
vm.createContext(ctx);

const FILES = ['courses.js','terms.js','db.js','accounting.js','applications.js',
               'sync.js','cloud.js','ui.js','app.js'];
for(const f of FILES){
  try { vm.runInContext(fs.readFileSync(path.join(ASSETS, f), 'utf8'), ctx, { filename:f }); }
  catch(e){ console.log(`  (${f} stopped: ${e.message})`); }
}

const run = code => vm.runInContext(code, ctx);
let pass = 0, fail = 0;
const check = (label, fn) => {
  try { const r = fn();
    if(r === true){ console.log('  ok   ' + label); pass++; }
    else { console.log('  FAIL ' + label + ' -> ' + r); fail++; } }
  catch(e){ console.log('  FAIL ' + label + ' -> threw: ' + e.message); fail++; }
};

if(run('typeof unbackedHolds') !== 'function'){
  console.log('\nunbackedHolds did not load — app.js stopped before defining it.');
  process.exit(1);
}

/* One seat per case, each worth 1,600 to its centre and each marked as fully
   sent. What differs is only the document behind it. */
run(`
  DB.reset(true);
  const d = DB.get();
  d.enrollments = []; d.expenses = []; d.journal = []; d.removed = [];

  globalThis.seat = (tag, paid) => {
    const e = { id:'e-' + tag, no:'ENR-' + tag, traineeId:'t1', courseId:'c1',
      center:'MARIANA', date:'2026-09-01', start:'2026-09-02', end:'2026-09-02',
      status:'Enrolled', fee:1600, discount:0, rebate:600, deduct:true,
      centerPayable:1600, centerPaid:paid };
    d.enrollments.push(e); return e;
  };
  globalThis.voucher = (tag, over) => {
    const v = { id:'exp-' + tag, no:'DV-2026-' + tag, kind:'remittance', state:'Approved',
      date:'2026-09-10', payee:'MARIANA', account:'2000', particulars:'x',
      method:'Bank', ref:'', amount:1600, bookings:[], lines:[] };
    Object.assign(v, over || {});
    d.expenses.push(v); return v;
  };

  /* The ordinary case: the voucher lists the seat. */
  globalThis.NOW  = seat('now', 1600);
  voucher('0101', { bookings:['e-now'], lines:[{ id:'e-now', amount:1600 }] });

  /* The older scheme: the seat names the voucher and the voucher lists nothing. */
  globalThis.OLD  = seat('old', 1600);  OLD.remitNo = 'DV-2026-0102';
  voucher('0102');

  /* A voucher still in draft has no number yet, so the seat holds its id. */
  globalThis.DRAFT = seat('draft', 1600); DRAFT.remitNo = 'exp-0103';
  voucher('0103', { state:'Draft', no:'' });

  /* Marked as sent against a document that is not on file at all. */
  globalThis.LOOSE = seat('loose', 1600); LOOSE.remitNo = 'DV-2026-9999';

  /* Both links at once, which is what generating a voucher writes today. */
  globalThis.BOTH = seat('both', 1600);  BOTH.remitNo = 'DV-2026-0104';
  voucher('0104', { bookings:['e-both'], lines:[{ id:'e-both', amount:1600 }] });

  /* Rejected before approval: nothing stands and the seat is owed again. */
  globalThis.GONE = seat('gone', 1600);  GONE.remitNo = 'DV-2026-0105';
  voucher('0105', { state:'Rejected' });
`);

const flagged = () => run(`unbackedHolds().map(r => r.e.no).sort()`);
const covered = who => run(`coveredByVouchers(${who})`);

console.log('\n- what counts as a document behind a seat -');

check('a seat the voucher lists is covered', () => covered('NOW') === 1600 || covered('NOW'));
check('a seat that names its voucher is covered too', () =>
  covered('OLD') === 1600 || 'read as ' + covered('OLD'));
check('an unnumbered draft is found by its id', () =>
  covered('DRAFT') === 1600 || 'read as ' + covered('DRAFT'));
check('a seat marked sent against nothing is covered by nothing', () =>
  covered('LOOSE') === 0 || 'read as ' + covered('LOOSE'));
check('both links on one voucher still only cover the seat once', () =>
  covered('BOTH') === 1600 || 'counted ' + covered('BOTH'));
check('a rejected voucher covers nothing', () =>
  covered('GONE') === 0 || 'read as ' + covered('GONE'));

console.log('\n- what the payables screen warns about -');

check('only the two seats with no standing document are flagged', () => {
  const f = flagged();
  return (f.length === 2 && f.includes('ENR-loose') && f.includes('ENR-gone'))
    || JSON.stringify(f);
});
check('the seat remitted under the older scheme is not offered back', () =>
  !flagged().includes('ENR-old') || 'ENR-old would be put back on the list');
check('what is flagged is flagged for the whole seat', () => {
  const r = run(`unbackedHolds().find(r => r.e.no === 'ENR-loose')`);
  return (r.held === 1600 && r.backed === 0 && r.loose === 1600)
    || `held ${r.held} backed ${r.backed} loose ${r.loose}`;
});

console.log('\n- a seat only part-sent -');
run(`
  globalThis.HALF = seat('half', 1600);
  voucher('0106', { bookings:['e-half'], lines:[{ id:'e-half', amount:900 }], amount:900 });
`);
check('a part-paid seat is covered for the part on the voucher', () =>
  covered('HALF') === 900 || 'read as ' + covered('HALF'));
check('and the rest of it is reported as held against nothing', () => {
  const r = run(`unbackedHolds().find(r => r.e.no === 'ENR-half')`);
  return (r && r.loose === 700) || 'loose ' + (r ? r.loose : 'not flagged');
});

/* The point of the whole file: what the button would do. */
console.log('\n- what putting them back would cost -');
check('the seats handed back are only the ones with no document', () => {
  const before = run(`DB.get().enrollments.filter(e => e.centerPaid > 0).length`);
  /* The dialog needs a screen. What it asks is not what is under test here —
     what it then does to the bookings is — so it answers itself. */
  run(`window.SESSION = { id:'u1', name:'Tester', role:'owner', initials:'TT' };
       UI.confirm = (q, cb) => cb({ reason:'test' });
       UI.toast = () => {};
       /* It redraws the screen on its way out, and there is no screen. The
          bookings are already changed by then. */
       try { releaseUnbackedHolds(); } catch(err){}`);
  const old = run(`DB.get().enrollments.find(e => e.no === 'ENR-old')`);
  const now = run(`DB.get().enrollments.find(e => e.no === 'ENR-now')`);
  return (before === 7 && old.centerPaid === 1600 && old.remitNo === 'DV-2026-0102'
          && now.centerPaid === 1600)
    || `${before} held · old ${old.centerPaid}/${old.remitNo} · now ${now.centerPaid}`;
});

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
