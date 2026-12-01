/* tests/voucher-visibility.js — a voucher the office raised stays findable.

   Twice now the office has reported that vouchers were deleted, and twice
   nothing had been: a filter had taken them off the screen. A posted voucher
   cannot in fact be removed — removeVoucher refuses anything with a journal
   entry, and the server's delete policy refuses it again — so "the voucher is
   gone" always means "no screen is showing it". That is indistinguishable from
   deletion to the person looking, and it costs a day of searching each time.

   The dangerous shape is a filter that hides *some* states. The payables
   screen narrowed the voucher list by a date box labelled "Training from",
   exempting only drafts and pendings, so typing a date swept away precisely
   the vouchers already paid and approved and left the unfinished ones behind.

   These are view tests. app.js is loaded into a Node VM with enough of a
   browser under it to reach the end of the file, and the view functions are
   called as the router calls them — they return HTML strings, so what the
   office would see can be asserted on directly.

   Run:  node tests/voucher-visibility.js        (exit code 0 = all green)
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

if(typeof run('VIEWS.payables') !== 'function'){
  console.log('\nVIEWS.payables did not load — app.js stopped before defining it.');
  process.exit(1);
}

/* Four vouchers to one centre, spread across two years and three states, and
   one booking still owed so the payables half of the screen has something on
   it to be narrowed. */
run(`
  DB.reset(true);
  window.SESSION = { id:'u1', name:'Tester', role:'owner', initials:'TT' };
  const d = DB.get();
  d.enrollments = []; d.expenses = []; d.journal = []; d.removed = []; d.trainees = [];

  d.trainees.push({ id:'t1', no:'TR-1', last:'SANTOS', first:'JUAN' });
  d.enrollments.push({ id:'e1', no:'ENR-1', traineeId:'t1', courseId:'c1', center:'MARIANA',
    date:'2026-11-20', start:'2026-11-21', end:'2026-11-21', status:'Enrolled',
    fee:1600, discount:0, rebate:600, deduct:true, centerPayable:1600, centerPaid:0 });

  globalThis.voucher = (no, date, state) => {
    const v = { id:'exp-' + (no || 'draft'), no, kind:'remittance', state, date,
      payee:'MARIANA', account:'2000', particulars:'August endorsements',
      method:'Bank', ref:'', amount:1600, bookings:[], lines:[] };
    d.expenses.push(v); return v;
  };

  voucher('DV-2025-0001', '2025-06-01', 'Approved');   // last year, posted
  voucher('DV-2026-0002', '2026-02-10', 'Approved');   // this year, posted
  voucher('DV-2026-0003', '2026-11-25', 'Pending');    // waiting on approval
  voucher('',             '2026-11-26', 'Draft');      // unnumbered draft

  globalThis.payables = () => { state.q = {}; return VIEWS.payables(); };
  globalThis.payablesFrom = from => { state.q = { payaFrom:from }; return VIEWS.payables(); };
  globalThis.expenses = () => { state.q = {}; return VIEWS.expenses(); };
  globalThis.expensesFrom = from => { state.q = { expFrom:from }; return VIEWS.expenses(); };
`);

console.log('\n- the payables screen -');

check('with no dates set, both posted vouchers are listed', () => {
  const h = run('payables()');
  return (h.includes('DV-2025-0001') && h.includes('DV-2026-0002'))
    || 'missing from the list';
});

check('a training date set does not take the posted vouchers away', () => {
  const h = run(`payablesFrom('2026-11-01')`);
  return (h.includes('DV-2025-0001') && h.includes('DV-2026-0002'))
    || 'a voucher dated before the filter was hidden';
});

check('the waiting ones stay too, as they always did', () => {
  const h = run(`payablesFrom('2026-11-01')`);
  return h.includes('DV-2026-0003') || 'the pending voucher was hidden';
});

/* A centre's bookings stay folded away until it is opened, so the count in the
   toolbar is where the narrowing shows. */
check('the date still narrows the bookings, which is what it is for', () => {
  const wide = run('payables()'), narrow = run(`payablesFrom('2026-12-25')`);
  return (wide.includes('1 booking(s)') && narrow.includes('0 booking(s)'))
    || `wide ${(wide.match(/\d+ booking\(s\)/) || [])[0]} · narrow ${(narrow.match(/\d+ booking\(s\)/) || [])[0]}`;
});

check('the list no longer describes itself as a window', () => {
  const h = run(`payablesFrom('2026-11-01')`);
  return (!h.includes('No voucher was issued in this window')
       && !h.includes('whatever the dates say')) || 'still talks about a window';
});

check('the count it reports is every voucher, not the ones in range', () => {
  const h = run(`payablesFrom('2026-12-25')`);
  return h.includes('4 voucher(s)') || 'did not say 4 voucher(s)';
});

console.log('\n- the disbursements screen -');

check('it opens on every date it holds, including last year', () => {
  const h = run('expenses()');
  return (h.includes('DV-2025-0001') && h.includes('DV-2026-0002'))
    || "last year's voucher is off the screen on load";
});

check('setting From still narrows it', () => {
  const h = run(`expensesFrom('2026-01-01')`);
  return (!h.includes('DV-2025-0001') && h.includes('DV-2026-0002'))
    || 'the From box stopped working';
});

console.log('\n- the search bar at the top -');

check('a voucher number typed into the search finds the voucher', () => {
  let body = '';
  run(`UI.modal = o => { globalThis.__body = o.body; };
       globalSearch('DV-2025-0001');`);
  body = run('__body');
  return (body.includes('Vouchers') && body.includes('DV-2025-0001')
          && body.includes('view-voucher')) || 'got: ' + String(body).slice(0, 160);
});

check('the centre name finds them too, and names the payee back', () => {
  run(`globalSearch('mariana');`);
  const body = run('__body');
  return (body.includes('Vouchers') && body.includes('MARIANA')) || 'got: ' + String(body).slice(0, 160);
});

check('a search that matches nothing still says so', () => {
  run(`globalSearch('zzzznothing');`);
  return run('__body').includes('Nothing matched that search') || 'unexpected result';
});

check('searching for a person has not changed', () => {
  run(`globalSearch('SANTOS');`);
  const body = run('__body');
  return (body.includes('Trainees') && body.includes('TR-1')) || 'got: ' + String(body).slice(0, 160);
});

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
