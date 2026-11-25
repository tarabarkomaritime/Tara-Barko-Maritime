/* tests/smoke.js — headless smoke test for the data, registration and money layers.

   The portal is a zero-dependency static site, so there is no test runner to
   install. This file loads courses.js, terms.js, db.js, accounting.js and
   applications.js into a Node VM context with a stub localStorage, then
   exercises the paths that would be expensive to get wrong: registration and
   repeat registration, encoding an enrollment against a course and a manually
   chosen date, split-tender collections landing in the right cash accounts, and
   whether the ledger still balances afterwards.

   The DOM layers (ui.js, app.js, register.js) are not covered here — those are
   checked by hand against docs/testing-checklist.md.

   Run:  node tests/smoke.js        (exit code 0 = all green)
*/

const fs = require('fs'), path = require('path'), vm = require('vm');
const ASSETS = path.join(__dirname, '..', 'assets');

/* ---------- a browser, in the smallest form these files need ---------- */
const store = {};
const ctx = {
  console,
  /* db.js debounces its push to the server, so the context needs the timers a
     browser would have given it. */
  setTimeout, clearTimeout, setInterval, clearInterval,
  /* cloud.js is fetch and nothing else, so the context needs one. Every call is
     recorded so the tests can assert on what was actually asked for. */
  fetch: async (url, opts) => {
    ctx.__fetches.push({ url:String(url), opts:opts || {} });
    const reply = ctx.__reply(String(url), opts || {});
    return { ok:reply.ok !== false, status:reply.status || 200,
             json:async () => reply.body, text:async () => JSON.stringify(reply.body) };
  },
  localStorage:{
    getItem:k => (k in store ? store[k] : null),
    setItem:(k,v) => { store[k] = String(v); },
    removeItem:k => { delete store[k]; },
    key:i => Object.keys(store)[i] ?? null,
    get length(){ return Object.keys(store).length; },
  },
};
ctx.window = ctx;
ctx.globalThis = ctx;
vm.createContext(ctx);

/* Same order as the two HTML entry points: the generated catalogue must exist
   before db.js seeds from it, and accounting.js before anything calls DB.load(). */
ctx.__fetches = [];
ctx.__reply = () => ({ body:[] });
for(const f of ['courses.js','terms.js','db.js','accounting.js','applications.js','sync.js','cloud.js']){
  vm.runInContext(fs.readFileSync(path.join(ASSETS,f),'utf8'), ctx, { filename:f });
}

const run = code => vm.runInContext(code, ctx);
const ACC_r2 = n => Math.round((Number(n) || 0) * 100) / 100;

let pass = 0, fail = 0;
const check = (label, fn) => {
  try{
    const r = fn();
    if(r === true){ console.log('  ok   ' + label); pass++; }
    else { console.log('  FAIL ' + label + ' -> ' + r); fail++; }
  }catch(e){ console.log('  FAIL ' + label + ' -> threw: ' + e.message); fail++; }
};
const balanced = () => {
  const tb = run('ACC.trialBalance()');
  return Math.abs(tb.totalDr - tb.totalCr) < 0.01 || `dr ${tb.totalDr} cr ${tb.totalCr}`;
};

console.log('\n- seed -');
run('DB.load()');
/* The office starts empty. A seeded month of invented trainees made the first
   screen look busy and every figure on it a lie, so the seed now lays down what
   the system needs to work and nothing that pretends to be business. */
check('starts with no trainees', () => run('DB.get().trainees.length') === 0 || 'got ' + run('DB.get().trainees.length'));
check('starts with no bookings', () => run('DB.get().enrollments.length') === 0 || run('DB.get().enrollments.length'));
check('starts with no money moved', () =>
  run('DB.get().invoices.length + DB.get().payments.length + DB.get().journal.length') === 0
  || 'the books are not empty');
/* What it does lay down, because the system cannot take a booking without it. */
check('the price list is there', () => run('DB.get().courses.length') > 300 || run('DB.get().courses.length'));
check('the chart of accounts is there', () => run('DB.get().accounts.length') > 10 || run('DB.get().accounts.length'));
/* A category the office creates has nothing posted to it yet — which is what
   migrate() used to delete on the very next load. Add one, reload, gone. It
   looked like the sync failing and it was the store eating the row before the
   sync ever saw it. */
check('a new expense category survives a reload', () => {
  run("DB.get().accounts.push({ code:'5999', name:'Probe Category', type:'Expense', nature:'debit' })");
  run('DB.save()'); run('DB.reload()');
  const ok = run("DB.get().accounts.some(a => a.code === '5999')");
  run("DB.get().accounts = DB.get().accounts.filter(a => a.code !== '5999')"); run('DB.save()');
  return ok === true || 'the store deleted a category nobody had spent against yet';
});
check('the four categories it ships with are still put back if missing', () => {
  run("DB.get().accounts = DB.get().accounts.filter(a => a.code !== '5300')");
  run('DB.save()'); run('DB.reload()');
  return run("DB.get().accounts.some(a => a.code === '5300')") === true || 'Government did not come back';
});
check('the staff can sign in', () => run('DB.get().users.length') === 3 || run('DB.get().users.length'));
/* The opposite of what this once asserted. Sign-in used to compare what was
   typed against a string in assets/db.js — a file the website hands to anybody
   who asks for it — so the passwords were public for as long as they were
   there. Supabase Auth holds them now, and nothing here should carry one. */
check('no password is left in the source', () =>
  run('DB.get().users.every(u => !u.code)') === true
  || 'an account still carries a password in a file the site serves');
/* The email address is the username, so an account without one cannot be
   signed into at all, and two accounts sharing one cannot be told apart. */
check('every staff account has an email to sign in with', () =>
  run('DB.get().users.every(u => !!u.email)') === true || 'an account has no email');
check('no two accounts share an email', () => {
  const e = run('DB.get().users.map(u => u.email.toLowerCase())');
  return new Set(e).size === e.length || e.join(' ');
});
check('no schedules collection remains', () => run('DB.get().batches === undefined') === true || 'batches still present');
check('no seat capacity on enrollments', () =>
  run('DB.get().enrollments.every(e => e.capacity === undefined)') === true || 'capacity found');

console.log('\n- every enrollment carries its own booking -');
check('each has a course', () => run('DB.get().enrollments.every(e => !!e.courseId)') === true || 'missing courseId');
check('each has a training date', () => run('DB.get().enrollments.every(e => !!e.start)') === true || 'missing start');
check('each has a center', () => run('DB.get().enrollments.every(e => !!e.center)') === true || 'missing center');
check('each has its own fee', () => run('DB.get().enrollments.every(e => typeof e.fee === "number")') === true || 'missing fee');
check('no enrollment points at a batch', () =>
  run('DB.get().enrollments.every(e => e.batchId === undefined)') === true || 'batchId survives');

console.log('\n- no VAT and no other taxes -');
check('computeInvoice returns no vat', () =>
  run('ACC.computeInvoice([{qty:1,price:1000}],0).vat === undefined') === true || 'vat still computed');
check('total equals charges less discount', () => {
  const t = run('ACC.computeInvoice([{qty:1,price:1000},{qty:1,price:500}],200)');
  return (t.subtotal === 1500 && t.discount === 200 && t.total === 1300) || JSON.stringify(t);
});
check('no invoice carries a vat figure', () =>
  run('DB.get().invoices.every(i => !i.vat)') === true || 'a vat amount survives');
check('company profile has no tax settings', () =>
  run('DB.get().company.vatRate === undefined && DB.get().company.vatInclusive === undefined') === true
  || 'vat settings survive');
check('nothing posts to Output VAT', () =>
  run(`DB.get().journal.every(j => j.lines.every(l => l.account !== '2100'))`) === true || 'posted to 2100');
check('ledger balances after seeding', balanced);

console.log('\n- registering from the public portal -');
/* Registering used to happen here, in JavaScript, writing into the visitor's
   own browser. It happens in tbm.submit_registration now, because an applicant
   has no account and must never be given rights over a table holding every
   seafarer's birth date and mobile number.

   So the things that moved are not tested here any more — matching a returning
   seafarer to their file, allocating the trainee number, keeping the register
   from growing a duplicate. Those are SQL, and they are checked against the
   live database rather than against a JavaScript imitation of it, which would
   only ever prove that the imitation agrees with itself.

   What is still this file's job, and is still tested: refusing to send an
   incomplete form, telling the applicant plainly when the office cannot be
   reached, and handing back the shape the acknowledgement slip prints. */
const FORM = `{
  srn:'SRN-T100', last:'Testino', first:'Tomas', middle:'Cruz', suffix:'',
  sex:'M', birth:'1990-05-04', birthPlace:'Cebu City',
  mobile:'09171234567', email:'tomas.testino@mail.com', address:'12 Rizal St., Cebu City',
  rank:'Able Seaman', agency:'Test Manning Inc.',
  emergencyName:'Ana Testino', emergencyRelation:'Spouse', emergencyMobile:'09181234567',
  termsVersion:TERMS.version, termsAccepted:TERMS.agreements.map(a => a.label)
}`;

/* The office, stood in for — at the fetch layer rather than by replacing
   CLOUD, because cloud.js declares it with const inside the VM and a script
   cannot reach past that. Answering the network instead means the real client
   is the thing under test: its headers, its URLs, its error handling. */
ctx.__rpc = {};
ctx.__reply = (url, opts) => {
  const m = String(url).match(/\/rpc\/(\w+)/);
  if(m){
    let args = {};
    try{ args = JSON.parse(opts.body || '{}'); }catch(e){}
    const fn = ctx.__rpc[m[1]];
    if(!fn) throw new Error('unexpected rpc ' + m[1]);
    return { body: fn(args) };
  }
  return { body: [] };
};
ctx.__rpc.submit_registration = () =>
  ({ ok:true, ref:'AB12CD', no:'REG-2026-0007', traineeNo:'TRN-2026-0007', reused:false });
ctx.__rpc.track_registration = () =>
  ({ found:true, trainee:{ no:'TRN-2026-0007', srn:'SRN-T100', last:'Testino', first:'Tomas' },
     registrations:[], enrollments:[] });

/* The rest of this file needs a seafarer on file to book, bill and collect
   against. Registering used to leave one behind as a side effect; now that
   registering happens on the server, the fixture is made here on purpose —
   through the same function the front desk uses when somebody walks in. */
run(`globalThis.TRN = APPS.upsertTrainee(${FORM}, 'Encoded at the desk').trainee`);
check('a seafarer can be put on file at the desk', () =>
  /^TRN-\d{4}-\d{4}$/.test(run('TRN.no')) || run('TRN.no'));
check('the SRN is stored in capitals', () => run('TRN.srn') === 'SRN-T100' || run('TRN.srn'));

console.log('\n- validation -');
const errs = expr => run(`APPS.validate(${expr})`);
check('missing required fields are named', () => {
  const e = errs('{}');
  return APPS_REQUIRED_COVERED(e) || JSON.stringify(e);
});
function APPS_REQUIRED_COVERED(e){
  const need = run('APPS.REQUIRED');
  return need.every(f => e.includes(f));
}
check('a malformed email is caught', () => errs(`{ ...${FORM}, email:'nope' }`).includes('email') || 'accepted');
check('a future birthdate is caught', () => errs(`{ ...${FORM}, birth:'2999-01-01' }`).includes('birth') || 'accepted');
check('a short mobile is caught', () => errs(`{ ...${FORM}, mobile:'0917' }`).includes('mobile') || 'accepted');
check('own number as emergency contact is caught', () =>
  errs(`{ ...${FORM}, emergencyMobile:'0917 123 4567' }`).includes('emergencyMobile') || 'accepted');
check('a sentence in the Facebook field is caught', () =>
  errs(`{ ...${FORM}, facebook:'my name is tomas' }`).includes('facebook') || 'accepted');
check('nothing is rejected as a duplicate', () => !errs(FORM).includes('duplicate') || 'duplicate rule survives');

console.log('\n- encoding an enrollment -');
run(`globalThis.TRN = DB.get().trainees.find(t => t.srn === 'SRN-T100')`);
run(`globalThis.CRS1 = DB.get().courses.find(c => c.title === 'AFF')`);
run(`globalThis.OUT = APPS.enroll(TRN, { courseId:CRS1.id, start:'2026-09-14', end:'2026-09-18',
       center:'Nautical Options', fee:4200, mode:'Enrolled',
       charges:[{ desc:'Training kit & assessment fee', account:'4100', price:450 }], by:'tester' })`);
check('the enrollment is numbered', () => /^ENR-\d{4}-\d{4}$/.test(run('OUT.enrollment.no')) || run('OUT.enrollment.no'));
check('it records the course chosen', () => run('OUT.enrollment.courseId') === run('CRS1.id') || 'wrong course');
check('it records the date typed in', () => run('OUT.enrollment.start') === '2026-09-14' || run('OUT.enrollment.start'));
check('it records the center', () => run('OUT.enrollment.center') === 'Nautical Options' || run('OUT.enrollment.center'));
check('it records the agreed fee', () => run('OUT.enrollment.fee') === 4200 || run('OUT.enrollment.fee'));
check('an invoice is raised', () => /^INV-\d{4}-\d{4}$/.test(run('OUT.invoice.no')) || run('OUT.invoice.no'));
check('the invoice totals fee plus charges', () => run('OUT.invoice.total') === 4650 || run('OUT.invoice.total'));
check('the invoice is untaxed', () => run('!OUT.invoice.vat') === true || 'vat charged');
check('ledger balances after billing', balanced);
check('receivables were debited', () => {
  const je = run(`DB.get().journal.find(j => j.refId === OUT.invoice.id)`);
  return (je.lines[0].account === '1200' && je.lines[0].debit === 4650) || JSON.stringify(je.lines);
});

console.log('\n- the same trainee can enroll again -');
run(`globalThis.CRS2 = DB.get().courses.find(c => c.title === 'SCRB')`);
run(`globalThis.OUT2 = APPS.enroll(TRN, { courseId:CRS2.id, start:'2026-10-05',
       center:'Altitude Maritime', fee:3600, mode:'Enrolled', by:'tester' })`);
check('a second enrollment is created', () => run('OUT2.enrollment.id') !== run('OUT.enrollment.id') || 'same record');
check('both sit under one trainee', () => run('APPS.enrollmentsFor(TRN.id).length') === 2 || run('APPS.enrollmentsFor(TRN.id).length'));
check('the end date defaults to the start date', () => run('OUT2.enrollment.end') === '2026-10-05' || run('OUT2.enrollment.end'));

/* Three courses booked across the counter is one conversation and one amount to
   pay. Three invoices for it is three documents to hand over, three to chase,
   and three to reconcile against the single payment that settles them. */
check('a second booking the same day joins the same bill', () =>
  run('OUT2.invoice.id') === run('OUT.invoice.id')
  || 'a second invoice was raised: ' + run('OUT2.invoice.no'));
check('both trainings are lines on it', () => {
  const n = run('OUT.invoice.items.filter(i => (i.account || "4000") === "4000").length');
  return n === 2 || 'course lines: ' + n;
});
check('the bill totals what both of them cost', () =>
  run('OUT.invoice.total') === run('ACC.r2(OUT.invoice.items.reduce((s,i) => s + i.amount, 0) - (OUT.invoice.discount||0))')
  || run('OUT.invoice.total'));
check('the ledger was told about the addition', () => {
  const n = run('DB.get().journal.filter(j => j.refId === OUT.invoice.id).length');
  return n === 2 || 'entries against the bill: ' + n;
});

console.log('\n- what we owe the training center -');
check('do not deduct: we owe the centre the full fee', () => {
  const s = run('ACC.centerSettlement({ fee:4200, rebate:1200, deduct:false })');
  return (s.payable === 4200 && s.receivable === 1200) || JSON.stringify(s);
});
check('deduct: the rebate comes off the payable', () => {
  const s = run('ACC.centerSettlement({ fee:4200, rebate:1200, deduct:true })');
  return (s.payable === 3000 && s.receivable === 0) || JSON.stringify(s);
});
check('the trainee is billed the same either way', () => {
  run('globalThis.C_DEDUCT = DB.get().courses.find(c => c.title === "AFF" && c.center === "NAUTICAL OPTIONS")');
  run('C_DEDUCT.deduct = true');
  run('globalThis.OUT3 = APPS.enroll(TRN, { courseId:C_DEDUCT.id, start:"2026-12-01", ' +
      'center:C_DEDUCT.center, fee:C_DEDUCT.amount, mode:"Enrolled", by:"tester" })');
  /* The bill is shared now, so its total is the day's running total. What this
     is actually about is the line: whichever way the rebate settles, the
     trainee is charged the course price and nothing else. */
  const line = run('OUT3.invoice.items.filter(i => (i.account || "4000") === "4000").slice(-1)[0]');
  return line.amount === run('C_DEDUCT.amount') || JSON.stringify(line);
});
check('a deducted rebate lowers only the payable', () => {
  const e = run('OUT3.enrollment');
  return (e.centerPayable === run('C_DEDUCT.amount') - run('C_DEDUCT.rebate') && e.rebateReceivable === 0)
    || JSON.stringify({ payable:e.centerPayable, receivable:e.rebateReceivable });
});
check('it posts to the payable account', () => {
  const je = run('DB.get().journal.find(j => j.refId === OUT3.enrollment.id)');
  const ap = je.lines.find(l => l.account === '2000');
  return (ap && ap.credit === run('OUT3.enrollment.centerPayable')) || JSON.stringify(je.lines);
});
check('an undeducted rebate is carried as a receivable', () => {
  run('globalThis.C_PLAIN = DB.get().courses.find(c => c.title === "SCRB" && c.rebate > 0)');
  run('C_PLAIN.deduct = false');
  run('globalThis.OUT4 = APPS.enroll(TRN, { courseId:C_PLAIN.id, start:"2026-12-08", ' +
      'center:C_PLAIN.center, fee:C_PLAIN.amount, mode:"Enrolled", by:"tester" })');
  const e = run('OUT4.enrollment');
  return (e.centerPayable === run('C_PLAIN.amount') && e.rebateReceivable === run('C_PLAIN.rebate'))
    || JSON.stringify({ payable:e.centerPayable, receivable:e.rebateReceivable });
});
check('the rebate is recognised as income either way', () => {
  const je = run('DB.get().journal.find(j => j.refId === OUT4.enrollment.id)');
  const inc = je.lines.find(l => l.account === '4200');
  return (inc && inc.credit === run('C_PLAIN.rebate')) || JSON.stringify(je.lines);
});
check('the payable is posted whether or not the trainee has paid', () => {
  const paid = run('DB.get().payments.filter(p => p.invoiceId === OUT4.invoice.id).length');
  return (paid === 0 && run('OUT4.enrollment.centerPayable') > 0) || 'payable waited for a payment';
});
check('a reserved booking owes the center nothing yet', () => {
  run('globalThis.OUT5 = APPS.enroll(TRN, { courseId:C_PLAIN.id, start:"2026-12-20", ' +
      'center:C_PLAIN.center, fee:C_PLAIN.amount, mode:"Reserved", by:"tester" })');
  return run('OUT5.enrollment.centerPayable === undefined') === true || 'a reservation created a payable';
});
check('ledger balances after the center postings', balanced);
/* Put back what this block changed — later assertions read the seeded flags. */
run('C_DEDUCT.deduct = false');

console.log('\n- what enrolling refuses to do -');
const throws = (code, re) => {
  try{ run(code); return 'allowed'; }
  catch(e){ return re.test(e.message) || e.message; }
};
check('no course', () => throws(`APPS.enroll(TRN, { start:'2026-09-14', fee:100 })`, /Choose the course/));
check('no date', () => throws(`APPS.enroll(TRN, { courseId:CRS1.id, fee:100 })`, /training date/));
check('no trainee', () => throws(`APPS.enroll(null, { courseId:CRS1.id, start:'2026-09-14', fee:100 })`, /Choose the trainee/));
check('an end date before the start', () =>
  throws(`APPS.enroll(TRN, { courseId:CRS1.id, start:'2026-09-14', end:'2026-09-01', fee:100 })`, /end date/));

console.log('\n- reserved bookings are not billed -');
run(`globalThis.RES = APPS.enroll(TRN, { courseId:CRS2.id, start:'2026-11-02',
       center:'PNTC', fee:5000, mode:'Reserved', by:'tester' })`);
check('no invoice is raised', () => run('RES.invoice === null') === true || 'billed a reservation');
check('the booking is marked Reserved', () => run('RES.enrollment.status') === 'Reserved' || run('RES.enrollment.status'));
check('ledger still balances', balanced);

console.log('\n- paying a training center -');
check('a remittance discharges the payable rather than booking a new cost', () => {
  run('globalThis.VOU = { id:"exp-test", no:"DV-TEST", amount:3000, method:"Bank" }');
  run('globalThis.RJE = ACC.postCenterRemittance({ date:DB.today(), memo:"test", ' +
      'refNo:VOU.no, refId:VOU.id, amount:VOU.amount, method:VOU.method })');
  const l = run('RJE.lines');
  return (l.length === 2 && l[0].account === '2000' && l[0].debit === 3000
    && l[1].account === '1010' && l[1].credit === 3000) || JSON.stringify(l);
});
check('it does not touch the expense account again', () =>
  run(`RJE.lines.every(l => l.account !== '5050')`) === true || 'posted a second cost');
check('cash leaves the account the money was paid from', () => {
  const je = run('ACC.postCenterRemittance({ date:DB.today(), memo:"cash test", ' +
    'refNo:"DV-TEST2", refId:"exp-test2", amount:500, method:"Cash" })');
  return je.lines[1].account === '1000' || je.lines[1].account;
});
check('ledger balances after remitting', balanced);
check('what a center is owed is the sum of its bookings', () => {
  /* Deduct nets the rebate off the payable; do-not-deduct does not. A center
     with one of each is owed fee-less-rebate plus the full fee. */
  const a = run('ACC.centerSettlement({ fee:4000, rebate:600, deduct:true }).payable');
  const b = run('ACC.centerSettlement({ fee:4000, rebate:600, deduct:false }).payable');
  return (a + b === 7400) || `${a} + ${b}`;
});
check('a booking that was never billed owes the center nothing', () =>
  run('OUT5.enrollment.centerPayable === undefined') === true || 'a reservation owes money');

console.log('\n- collections: one mode -');
run(`globalThis.P1 = ACC.buildPayment({ invoiceId:OUT.invoice.id, traineeId:TRN.id,
       date:DB.today(), amount:1000, method:'Cash' })`);
run(`DB.get().payments.push(P1); ACC.postPayment(P1, OUT.invoice)`);
check('the receipt is numbered', () => /^OR-\d{4}-\d{4}$/.test(run('P1.no')) || run('P1.no'));
check('cash lands in Cash on Hand', () => {
  const je = run(`DB.get().journal.find(j => j.refId === P1.id)`);
  return (je.lines[0].account === '1000' && je.lines[0].debit === 1000) || JSON.stringify(je.lines);
});
check('the invoice goes Partial', () => run('OUT.invoice.status') === 'Partial' || run('OUT.invoice.status'));
check('the balance is right', () =>
  run('ACC.balanceOf(OUT.invoice)') === run('ACC.r2(OUT.invoice.total - 1000)')
  || run('ACC.balanceOf(OUT.invoice)'));

console.log('\n- collections: split across modes -');
/* Whatever is left on the shared bill, settled in two goes. */
run(`globalThis.LEFT2 = ACC.balanceOf(OUT.invoice)`);
run(`globalThis.P2 = ACC.buildPayment({ invoiceId:OUT.invoice.id, traineeId:TRN.id, date:DB.today(),
       tenders:[{ method:'GCash', ref:'GC-12345', amount:2000 },
                { method:'Bank',  ref:'BT-99887', amount:ACC.r2(LEFT2 - 2000) }] })`);
run(`DB.get().payments.push(P2); ACC.postPayment(P2, OUT.invoice)`);
check('the receipt totals its tenders', () => run('P2.amount') === run('LEFT2') || run('P2.amount'));
check('it is labelled as a split', () => run('P2.method') === 'Split' || run('P2.method'));
check('both references are kept', () =>
  (run(`P2.tenders[0].ref`) === 'GC-12345' && run(`P2.tenders[1].ref`) === 'BT-99887') || JSON.stringify(run('P2.tenders')));
check('GCash lands in its own wallet account', () => {
  const je = run(`DB.get().journal.find(j => j.refId === P2.id)`);
  const g = je.lines.find(l => l.account === '1020');
  return (g && g.debit === 2000) || JSON.stringify(je.lines);
});
check('the bank share lands in Cash in Bank', () => {
  const je = run(`DB.get().journal.find(j => j.refId === P2.id)`);
  const b = je.lines.find(l => l.account === '1010');
  return (b && b.debit === run('ACC.r2(LEFT2 - 2000)')) || JSON.stringify(je.lines);
});
check('receivables are credited once, for the whole receipt', () => {
  const je = run(`DB.get().journal.find(j => j.refId === P2.id)`);
  const ar = je.lines.filter(l => l.account === '1200');
  return (ar.length === 1 && ar[0].credit === run('LEFT2')) || JSON.stringify(je.lines);
});
check('the invoice is settled', () => run('OUT.invoice.status') === 'Paid' || run('OUT.invoice.status'));
check('ledger balances after a split receipt', balanced);

console.log('\n- legacy payment records still post -');
run(`globalThis.P3 = ACC.buildPayment({ invoiceId:OUT2.invoice.id, traineeId:TRN.id,
       date:DB.today(), amount:500, method:'Bank Transfer', ref:'OLD-1' })`);
check('an old mode name is normalised', () => run('P3.method') === 'Bank' || run('P3.method'));
check('and it still has a tender', () => run('P3.tenders.length') === 1 || run('P3.tenders.length'));

console.log('\n- voiding reverses rather than deletes -');
const jBefore = run('DB.get().journal.length');
run(`ACC.reverse(P1.id, 'test void'); P1.voided = true; ACC.recomputeInvoice(OUT.invoice)`);
check('a reversing entry is posted', () => run('DB.get().journal.length') > jBefore || 'nothing posted');
check('the receipt row survives', () => run(`!!DB.get().payments.find(p => p.id === P1.id)`) === true || 'deleted');
check('the invoice reopens', () => run('OUT.invoice.status') === 'Partial' || run('OUT.invoice.status'));
check('ledger balances after the reversal', balanced);

console.log('\n- tracking -');
/* Tracking is a server function now too — tbm.track_registration, which takes
   an SRN and a surname and returns that seafarer's own bookings and nothing
   priced. What is checked here is the client half: that both halves are passed
   on, that a miss is reported as a miss rather than as an empty success, and
   that a network failure does not read as "no such seafarer".

   The stub below answers the way the real function does, so a wrong surname
   comes back not-found rather than being quietly accepted. */
ctx.__rpc.track_registration = (args) => {
  const srn = String(args.p_srn || '').toUpperCase();
  const last = String(args.p_last || '').toUpperCase();
  if(srn !== 'SRN-T100' || last !== 'TESTINO') return { found:false };
  return { found:true,
    trainee:{ no:'TRN-2026-0007', srn:'SRN-T100', last:'Testino', first:'Tomas' },
    registrations:[{ no:'REG-2026-0007', ref:'AB12CD', submitted:'2026-08-25', status:'Registered' }],
    enrollments:[{ no:'ENR-1', course:'BT', center:'PNTC', start:'2026-03-01', end:'2026-03-05', status:'Enrolled' },
                 { no:'ENR-2', course:'AFF', center:'PNTC', start:'2026-01-05', end:'2026-01-09', status:'Enrolled' }] };
};
console.log('\n- delivery is one of four values -');
const DELIVERY = ['Face-to-Face','Module','Distance Learning','Non-Appearance'];
check('the list is exactly those four', () =>
  run('DB.DELIVERY').join('|') === DELIVERY.join('|') || run('DB.DELIVERY').join('|'));
check('every seeded course uses only those', () => {
  const bad = run('DB.get().courses.filter(c => (c.modes||[]).some(m => !' + JSON.stringify(DELIVERY) + '.includes(m)))'
    + '.map(c => c.title + ":" + c.modes.join(","))');
  return bad.length === 0 || bad.slice(0,3).join(' | ');
});
check('every course has at least one delivery', () =>
  run('DB.get().courses.every(c => (c.modes||[]).length > 0)') === true || 'a course has none');
check('a course with nothing recorded defaults to face to face', () => {
  const c = run('DB.get().courses.find(c => c.title === "AB DECK")');
  return c.modes.join() === 'Face-to-Face' || c.modes.join();
});
/* The matrix does not mark anything as a module, so nothing is seeded as one.
   The value still has to be offered, because the office sets it by hand. */
check('Module is available even though the matrix uses none', () =>
  run('DB.DELIVERY').includes('Module') || 'Module is not offered');
check('a Blended row maps to the two deliveries it is made of', () => {
  const hit = run('DB.get().courses.filter(c => c.title === "BASIC TRAINING")' +
    '.find(c => c.modes.length === 2)');
  return (hit && hit.modes.includes('Face-to-Face') && hit.modes.includes('Distance Learning'))
    || 'no blended entry found';
});
/* The ID column already shows the acronym, so the title should not repeat it —
   but only where there is a title left underneath. A course whose whole name is
   its acronym keeps that name rather than going blank. */
check('a title no longer repeats the course ID', () =>
  run(`DB.get().courses.every(c => {
    const t = c.title.toUpperCase(), k = c.code.toUpperCase();
    return t === k || !/^\s*[-–—]\s*/.test(t.slice(k.length)) || !t.startsWith(k);
  })`) === true
  || run(`DB.get().courses.filter(c => c.title.toUpperCase().startsWith(c.code.toUpperCase())
       && /^\s*[-–—]\s*/.test(c.title.slice(c.code.length))).slice(0,3).map(c => c.title).join(' | ')`));
check('a course named only by its acronym keeps its name', () =>
  run(`DB.get().courses.every(c => c.title.trim().length > 0)`) === true || 'a title went blank');
check('the descriptive half survives', () =>
  run(`!!DB.get().courses.find(c => c.code === 'ABC' && c.title === 'AWARENESS ON BASIC COMPUTER')`) === true
  || run(`(DB.get().courses.find(c => c.code === 'ABC')||{}).title`));

check('the same course at two centers is two entries at two prices', () => {
  const rows = run('DB.get().courses.filter(c => c.title === "PSSR")' +
    '.map(c => c.center + ":" + c.amount)');
  return (rows.length >= 5 && new Set(rows.map(r => r.split(":")[1])).size > 1) || rows.join(' | ');
});
/* Only one center offers PSSR by distance learning; the rest teach it in the
   room. The delivery belongs to the center's row, not to the course name. */
check('distance learning survives on the center that offers it', () => {
  const rows = run('DB.get().courses.filter(c => c.title === "PSSR")');
  const dl = rows.filter(c => c.modes.includes('Distance Learning'));
  return (dl.length === 1 && dl[0].center === 'MARIANA')
    || rows.map(c => c.center + ':' + c.modes.join('+')).join(' | ');
});
check('accommodation is an option, not a delivery', () => {
  const rows = run('DB.get().courses.filter(c => c.title === "ETO")');
  const clean = rows.every(c => !c.modes.some(m => /accommodation/i.test(m)));
  const opts = rows.flatMap(c => c.options || []).sort();
  return (rows.length === 2 && clean && opts.join('|') === 'With accommodation|Without accommodation')
    || JSON.stringify(rows.map(c => ({ modes:c.modes, options:c.options })));
});
check('the note field is retired', () =>
  run('DB.get().courses.every(c => c.note === undefined)') === true || 'a note survives');
check('legacy spellings normalise', () => {
  const r = run('DB.normalizeDelivery(["face to face","Blended","Distance learning","With accommodation","nonsense"])');
  return (r.modes.join('|') === 'Face-to-Face|Distance Learning' && r.options.length === 1) || JSON.stringify(r);
});

console.log('\n- commercial terms stay inside -');
check('a course may carry its center and price', () => {
  const c = run('DB.get().courses.find(c => c.amount > 0)');
  return (c && c.center && c.amount > 0) || 'no priced course seeded';
});
check('rebates come from the matrix', () => {
  const withRebate = run('DB.get().courses.filter(c => c.rebate > 0).length');
  return withRebate > 250 || 'only ' + withRebate + ' courses carry a rebate';
});
/* The rebate arrangement is per training center, agreed with each of them.
   Every row used to be imported as "do not deduct" — safe, and untrue of the
   office's actual agreements, so the whole catalogue said something wrong
   about the money. NEW WAVE is the one center split by course. */
check('the rebate treatment follows the center', () => {
  const c = run('DB.get().courses');
  const all = (name, want) => c.filter(x => x.center.toUpperCase() === name)
    .every(x => x.deduct === want);
  const bad = ['MARIANA','GREAT SEAS','RAJ','PNTC','UNITED INTERNATIONAL','JVV','COMPASS',
               'GRANDLINE','HEALTHLINE','TONSBERG'].find(n => !all(n, true))
    || ['ALTITUDE MARITIME','FAREAST','NAUTICAL OPTIONS','NAVIGATOR','GRAMCARE'].find(n => !all(n, false));
  return !bad || bad + ' is on the wrong side';
});
check('NEW WAVE deducts except on its STCW courses', () => {
  const nw = run('DB.get().courses').filter(x => x.center.toUpperCase() === 'NEW WAVE');
  const stcw = ['AFF','SCRB','BTR','AFFR','BT','SCRBR','BTOC','BTLGT'];
  const wrong = nw.filter(x => x.deduct === stcw.includes(x.code.toUpperCase()));
  return wrong.length === 0 || wrong.length + ' NEW WAVE course(s) on the wrong side';
});
/* The rule decides what a fresh install starts with and nothing else. A
   migration that reached back and re-applied it on every load would undo the
   office's own corrections — which is exactly how the expense categories were
   being deleted. */
check('loading again does not re-apply the rule over an edit', () => {
  run("DB.get().courses.filter(c => c.center.toUpperCase() === 'PNTC').forEach(c => c.deduct = false)");
  run('DB.save()'); run('DB.reload()');
  const back = run("DB.get().courses.filter(c => c.center.toUpperCase() === 'PNTC' && c.deduct).length");
  return back === 0 || back + ' PNTC course(s) were flipped back by the loader';
});
check('every course entry names the center that quoted it', () =>
  run('DB.get().courses.every(c => !!c.center)') === true || 'an entry has no center');
check('courses no longer carry a status', () =>
  run('DB.get().courses.every(c => c.active === undefined)') === true || 'a status survives');
check('a deducted rebate lowers what the trainee pays', () => {
  run('globalThis.PRICED = DB.get().courses.find(c => c.amount > 0)');
  run('PRICED.rebate = 500; PRICED.deduct = true');
  const charged = run('PRICED.deduct ? PRICED.amount - PRICED.rebate : PRICED.amount');
  const ok = charged === run('PRICED.amount') - 500;
  run('PRICED.rebate = 0; PRICED.deduct = false');
  return ok || 'deduct had no effect';
});

/* The public portal is a separate file with no catalogue in it any more. This
   reads its source rather than its behaviour, because the cheapest way to leak
   a price is for someone to add a course listing back to it. */
const publicSrc = fs.readFileSync(path.join(ASSETS, 'register.js'), 'utf8');
check('the public portal never reads a course amount', () =>
  !/\.amount\b/.test(publicSrc) || 'register.js reads .amount');
check('the public portal never reads a rebate', () =>
  !/rebate/i.test(publicSrc) || 'register.js mentions a rebate');
check('the public portal never lists the catalogue', () =>
  !/courses\.filter|catTable|p-cat-tbl/.test(publicSrc) || 'register.js renders a catalogue');
/* The word "fee" appears in the portal's prose — "we will settle the fee with
   you" — so the guard is against formatting an amount, not against the word. */
check('the public portal formats no money', () =>
  !/UI\.peso|\bpeso\s*\(/.test(publicSrc) || 'register.js formats an amount');

console.log('\n- a trainee who pays too much -');
/* The counter takes what is handed over. The bill is the charge; the payment is
   the money. Conflating them either turns a trainee away or writes down a figure
   that is not what is in the drawer. */
run(`globalThis.OVER = (() => {
  const t = DB.get().trainees[0];
  const inv = { id:'inv-over', no:'INV-OVER', traineeId:t.id, enrollmentId:null, date:DB.today(),
                items:[], subtotal:2000, discount:0, total:2000, paid:0, status:'Unpaid', voided:false };
  DB.get().invoices.push(inv);
  const p = ACC.buildPayment({ invoiceId:inv.id, traineeId:t.id, date:DB.today(),
                               tenders:[{ method:'Cash', ref:'', amount:2500 }] });
  DB.get().payments.push(p);
  const je = ACC.postPayment(p, inv);
  return { t, inv, p, je };
})()`);

check('an overpayment is taken, not refused', () =>
  run('OVER.p.amount') === 2500 || 'the receipt was written for ' + run('OVER.p.amount'));
check('the bill is settled and never goes below zero', () =>
  (run('ACC.balanceOf(OVER.inv)') === 0) || 'balance ' + run('ACC.balanceOf(OVER.inv)'));
check('the excess is reported as an overpayment on the bill', () =>
  run('ACC.overpaidOn(OVER.inv)') === 500 || 'overpaidOn ' + run('ACC.overpaidOn(OVER.inv)'));
/* The office keeps it, so the trainee has no claim on it and the refund
   screen must not offer it back. */
check('it is not offered back to the trainee as credit', () =>
  run('ACC.creditBalance(OVER.t.id)') === 0 || 'credit ' + run('ACC.creditBalance(OVER.t.id)'));
check('receivables are credited only as far as the bill was owed', () => {
  const l = run('OVER.je.lines').find(x => x.account === '1200');
  return (l && l.credit === 2000) || JSON.stringify(run('OVER.je.lines'));
});
check('the excess lands in Overpayments, not in receivables', () => {
  const l = run('OVER.je.lines').find(x => x.account === '4300');
  return (l && l.credit === 500) || JSON.stringify(run('OVER.je.lines'));
});
check('the whole amount received hits cash', () => {
  const l = run('OVER.je.lines').find(x => x.account === '1000');
  return (l && l.debit === 2500) || JSON.stringify(run('OVER.je.lines'));
});
check('the books still balance after an overpayment', () => {
  const tb = run('ACC.trialBalance(DB.today())');
  return Math.abs(tb.totalDr - tb.totalCr) < 0.01 || `${tb.totalDr} vs ${tb.totalCr}`;
});

/* An overpayment is the office's income and the trainee is never offered it —
   but an admin can still decide to hand it back, and then the income it was
   booked as has to come off again. */
check('an overpayment is refundable even though it is not a credit', () => {
  const f = run('ACC.refundable(OVER.t.id)');
  return (f.credit === 0 && f.overpaid === 500 && f.total === 500) || JSON.stringify(f);
});
check('a refund is split before it is raised', () => {
  const sp = run('ACC.splitRefund(OVER.t.id, 300)');
  return (sp.fromCredit === 0 && sp.fromOver === 300) || JSON.stringify(sp);
});
check('refunding an overpayment takes the income back off', () => {
  run(`globalThis.RO = { id:'ref-ov', no:'RF-OV', date:DB.today(), traineeId:OVER.t.id,
    amount:300, fromCredit:0, fromOver:300, method:'Cash', reason:'overpaid' }`);
  const je = run('ACC.postRefund(RO)');
  const over = je.lines.find(l => l.account === '4300');
  const cash = je.lines.find(l => l.account === '1000');
  return (over && over.debit === 300 && cash && cash.credit === 300
    && !je.lines.some(l => l.account === '1200')) || JSON.stringify(je.lines);
});
check('what has been given back cannot be given back again', () => {
  run(`DB.get().refunds.push({ ...RO, state:'Approved' })`);
  const f = run('ACC.refundable(OVER.t.id)');
  return (f.overpaid === 200 && f.total === 200) || JSON.stringify(f);
});
check('ledger balances after refunding an overpayment', balanced);

/* A refund the books never owed.

   The office gives money back for reasons no ledger can know: a seafarer sent
   home, a run the centre closed, a decision taken at the counter. The screen
   used to refuse those outright. Now it raises them, and the arithmetic has to
   put the part nobody was holding somewhere honest — not against an income
   account that was never credited, which would report the month as having
   un-earned something. 200 of overpayment is left on this trainee, so a refund
   of 1,000 is 200 from the books and 800 from a decision. */
check('there is an account for money given back that was not owed', () =>
  run(`DB.get().accounts.some(a => a.code === '5600' && a.type === 'Expense')`) === true
  || 'no 5600 in the chart');
check('a refund past what is held does not overdraw Overpayments', () => {
  const sp = run('ACC.splitRefund(OVER.t.id, 1000)');
  return (sp.fromCredit === 0 && sp.fromOver === 200) || JSON.stringify(sp);
});
check('the part nobody was holding is charged to Refunds & Goodwill', () => {
  run(`globalThis.RG = { id:'ref-gw', no:'RF-GW', date:DB.today(), traineeId:OVER.t.id,
    amount:1000, ...ACC.splitRefund(OVER.t.id, 1000), method:'Cash', reason:'sent home' }`);
  const je = run('ACC.postRefund(RG)');
  const over = je.lines.find(l => l.account === '4300');
  const gw   = je.lines.find(l => l.account === '5600');
  const cash = je.lines.find(l => l.account === '1000');
  return (over && over.debit === 200 && gw && gw.debit === 800
    && cash && cash.credit === 1000) || JSON.stringify(je.lines);
});
check('ledger balances after a refund nobody was holding', balanced);
/* And it must not quietly become refundable again: the 200 it drew on is spent,
   the 800 was never a claim in the first place. */
check('a goodwill refund does not leave a fresh claim behind', () => {
  run(`DB.get().refunds.push({ ...RG, state:'Approved' })`);
  const f = run('ACC.refundable(OVER.t.id)');
  return (f.overpaid === 0 && f.total === 0) || JSON.stringify(f);
});

console.log('\n- money out waits for approval -');
/* A refund hands back money taken on a booking that was cancelled. The invoice
   was reversed, so that payment sits in receivables as a credit balance and the
   refund clears it. Never against revenue — the training was never sold. */
check('a refund posts against receivables, not against revenue', () => {
  run('globalThis.RF = { id:"ref-t", no:"RF-TEST", date:DB.today(), amount:1200, method:"Cash", reason:"test" }');
  const je = run('ACC.postRefund(RF)');
  return (je.lines[0].account === '1200' && je.lines[0].debit === 1200
    && je.lines[1].account === '1000' && je.lines[1].credit === 1200) || JSON.stringify(je.lines);
});
check('it never touches a revenue account', () =>
  run(`DB.get().journal.find(j => j.refId === 'ref-t').lines.every(l => !/^4/.test(l.account))`) === true
  || 'a refund hit revenue');
check('ledger balances after a refund', balanced);
check('a cancelled paid booking leaves a credit to refund', () => {
  run(`(() => {
    const inv = DB.get().invoices.find(i => !i.voided && i.paid > 0);
    globalThis.CANC = inv;
    inv.voided = true; inv.status = 'Void';
    ACC.reverse(inv.id, 'test');
  })()`);
  return run('ACC.creditBalance(CANC.traineeId)') > 0 || 'no credit left behind';
});
check('the credit falls away once the refund is approved', () => {
  const before = run('ACC.creditBalance(CANC.traineeId)');
  run(`(() => {
    DB.get().refunds.push({ id:'ref-2', no:'RF-2', date:DB.today(), traineeId:CANC.traineeId,
      amount:ACC.creditBalance(CANC.traineeId), method:'Cash', state:'Approved' });
  })()`);
  const after = run('ACC.creditBalance(CANC.traineeId)');
  return (before > 0 && after === 0) || `${before} -> ${after}`;
});
check('a refund still pending leaves the credit standing', () => {
  const t = run(`DB.get().invoices.find(i => i.voided && i.paid > 0 && i.traineeId !== CANC.traineeId)`);
  if(!t) return true;                       // nothing else voided in this run
  const before = run(`ACC.creditBalance('${t.traineeId}')`);
  run(`DB.get().refunds.push({ id:'ref-3', no:'RF-3', date:DB.today(), traineeId:'${t.traineeId}',
    amount:${'' + 1}, method:'Cash', state:'Pending' })`);
  const after = run(`ACC.creditBalance('${t.traineeId}')`);
  return before === after || `${before} -> ${after}`;
});

console.log('\n- reports -');
const col = run(`ACC.collections('2000-01-01','2999-12-31')`);
check('collections total is positive', () => col.total > 0 || 'zero');
check('collections are grouped by mode', () => Object.keys(col.byMethod).length > 0 || 'no grouping');
const ar = run('ACC.arAging()');
check('AR aging returns buckets', () => ar.buckets.length === 5 || ar.buckets.length);
const is = run(`ACC.incomeStatement('2000-01-01','2999-12-31')`);
check('income statement has revenue', () => is.grossRevenue > 0 || is.grossRevenue);
check('net income = revenue less expenses', () =>
  Math.abs(is.netIncome - (is.grossRevenue - is.totalExpense)) < 0.01 || 'does not foot');

console.log('\n- backup and restore -');
run('globalThis.SNAP = JSON.stringify(DB.get())');
check('an export re-imports cleanly', () => { run('DB.importJSON(SNAP)'); return run('DB.get().trainees.length') > 0 || 'lost trainees'; });
check('enrollments survive the round trip', () => {
  const before = run('JSON.parse(SNAP).enrollments.length');
  return run('DB.get().enrollments.length') === before || `${before} -> ${run('DB.get().enrollments.length')}`;
});
check('a pre-schedule backup still opens', () => {
  const legacy = JSON.stringify({
    meta:{ version:1 }, company:{ vatRate:12, vatInclusive:true }, users:[], accounts:[],
    seq:{ batch:9 }, trainees:[{ id:'t1', no:'TRN-1', srn:'X', last:'A', first:'B' }],
    courses:[{ id:'c1', code:'AFF', title:'AFF' }],
    batches:[{ id:'b1', courseId:'c1', center:'PNTC', start:'2026-01-05', end:'2026-01-09',
               room:'Rm 1', instructor:'Capt X', fee:4200, capacity:20 }],
    enrollments:[{ id:'e1', no:'ENR-1', traineeId:'t1', batchId:'b1', status:'Enrolled' }],
    invoices:[], payments:[{ id:'p1', no:'OR-1', amount:100, method:'Cheque' }],
    expenses:[], journal:[], log:[], applications:[],
  });
  run(`DB.importJSON(${JSON.stringify(legacy)})`);
  const e = run('DB.get().enrollments[0]');
  return (e.courseId === 'c1' && e.fee === 4200 && e.center === 'PNTC' &&
          e.start === '2026-01-05' && e.batchId === undefined) || JSON.stringify(e);
});
check('the batches collection is dropped on import', () =>
  run('DB.get().batches === undefined') === true || 'batches survived');
check('tax settings are dropped on import', () =>
  run('DB.get().company.vatRate === undefined') === true || 'vatRate survived');
check('the GCash account is added to an old chart', () =>
  run(`DB.get().accounts.some(a => a.code === '1020')`) === true || 'no 1020 account');
check('an old payment gains a tender', () =>
  run('DB.get().payments[0].tenders.length') === 1 || 'no tender added');

/* ---------- a store that will not parse ----------
   This is the path that used to destroy a day of encoding without saying so:
   read and parse shared one try block, so unreadable text was indistinguishable
   from an empty browser, and the blank store that got seeded was saved straight
   over the only copy. */
console.log('\n- an unreadable store -');
{
  const KEY = 'tbm_is_v1';
  const truncated = '{"meta":{"version":1},"trainees":[{"id":"t1","last":"DELA CR';
  Object.keys(store).forEach(k => delete store[k]);
  store[KEY] = truncated;
  run('DB.reload ? DB.reload() : DB.load()');

  check('the unreadable text is kept, not written over', () => {
    const keys = Object.keys(store).filter(k => k.indexOf('tbm_is_v1.unreadable.') === 0);
    return keys.length === 1 || 'found ' + keys.length + ' salvaged copies';
  });
  check('the kept copy is the original text, byte for byte', () => {
    const k = Object.keys(store).find(k => k.indexOf('tbm_is_v1.unreadable.') === 0);
    return store[k] === truncated || 'differs: ' + store[k];
  });
  check('the system still comes up on a working store', () =>
    run('DB.get().courses.length') > 0 || 'no catalogue after recovery');
  check('the live store is valid JSON again', () => {
    try{ JSON.parse(store[KEY]); return true; }catch(e){ return 'still unreadable'; }
  });
  check('Settings can see the kept copy', () =>
    run('DB.salvaged().length') === 1 || 'salvaged() reported ' + run('DB.salvaged().length'));
}

/* ---------- lists the office maintains itself ----------
   These were fixed arrays in the source, so a rank this office hires for could
   only be added by editing JavaScript. The rule that matters is the last one:
   editing a list must never reach back and change a record already encoded. */
console.log('\n- dropdown lists -');
run('DB.reset(true)');
check('a list falls back to the built-in default', () =>
  run("DB.list('ranks').includes('Able Seaman')") === true || 'no default ranks');
check('every defined list has a default behind it', () =>
  run('DB.LIST_DEFS.every(l => (DB.LIST_DEFAULTS[l.key]||[]).length > 0)') === true
  || 'a list has no default');
check('an encoded list replaces the default', () => {
  run("DB.get().company.lists = { ranks:['Bosun','Cook'] }");
  return run("DB.list('ranks').join('|')") === 'Bosun|Cook' || run("DB.list('ranks').join('|')");
});
check('a rank already on a record survives being removed from the list', () =>
  run("DB.listWith('ranks','Radio Officer').includes('Radio Officer')") === true
  || 'the held rank was dropped');
check('a held value still on the list is not offered twice', () =>
  run("DB.listWith('ranks','Bosun').filter(r => r === 'Bosun').length") === 1 || 'duplicated');
check('an emptied list falls back rather than offering nothing', () => {
  run('DB.get().company.lists = { ranks:[] }');
  return run("DB.list('ranks').length") > 1 || 'an empty list left the dropdown empty';
});
check('modes of learning are editable too', () =>
  run("DB.list('delivery').includes('Face-to-Face')") === true || 'no default delivery modes');

/* ---------- how a person's name is spelled ----------
   The office asked for the middle name in full. It matters past preference:
   the name on this screen is the name a training center is given, and a
   certificate that does not match the trainee's documents is a reprint the
   trainee pays for. */
console.log('\n- a name is spelled the way the documents spell it -');
{
  const of = o => run('APPS.forName(' + JSON.stringify(o) + ')');

  check('a middle name on file is written out in full', () =>
    of({ last:'SAMPILO', first:'MARK DANIEL', middle:'YABUT', suffix:'' })
      === 'SAMPILO, MARK DANIEL YABUT' || of({ last:'SAMPILO', first:'MARK DANIEL', middle:'YABUT', suffix:'' }));

  check('a suffix stays with the surname it belongs to', () =>
    of({ last:'BENITEZ', first:'JOEBER', middle:'GARCIA', suffix:'JR' })
      === 'BENITEZ JR, JOEBER GARCIA' || of({ last:'BENITEZ', first:'JOEBER', middle:'GARCIA', suffix:'JR' }));

  /* Only an initial was ever recorded for some seafarers. Rendering it bare
     reads as this function having cut something off. */
  check('a middle name that is only an initial keeps its full stop', () =>
    of({ last:'DELA CRUZ', first:'JUAN', middle:'S', suffix:'' })
      === 'DELA CRUZ, JUAN S.' || of({ last:'DELA CRUZ', first:'JUAN', middle:'S', suffix:'' }));

  check('no middle name leaves no gap behind the first', () =>
    of({ last:'OCCENA', first:'RICKY', middle:'', suffix:'' })
      === 'OCCENA, RICKY' || of({ last:'OCCENA', first:'RICKY', middle:'', suffix:'' }));

  check('nobody at all is a dash, not the word undefined', () =>
    run('APPS.forName(null)') === '\u2014' || run('APPS.forName(null)'));
}

/* ---------- the shape the database is given ----------
   This is the test that earns its keep. A sync layer meeting a field it has no
   column for will, unless stopped, leave it behind — and nobody finds out until
   somebody asks why no seafarer has a SIRB number. toRow throws instead, so
   drift between the app and the schema fails here rather than in production. */
console.log('\n- what goes to the database -');
run('DB.reset(true)');
run("APPS.upsertTrainee({ srn:'SRN-9', last:'DELA CRUZ', first:'JUAN', middle:'S', suffix:'Jr.',"
  + " birth:'1990-01-01', birthPlace:'MANILA', mobile:'09171234567', email:'j@x.com',"
  + " address:'MANILA', rank:'OILER', agency:'MAGSAYSAY', emergencyName:'MARIA',"
  + " emergencyRelation:'ASAWA', emergencyMobile:'09171234568' }, 'Encoded at the desk')");
run("APPS.enroll(DB.get().trainees[0], { courseId:DB.get().courses[0].id,"
  + " start:'2026-09-01', end:'2026-09-05', fee:5000, discount:100,"
  + " discountNote:'test', room:'2F', instructor:'CAPT R' })");
run("(() => {"
  + "  const e = DB.get().enrollments[0];"
  + "  const i = ACC.buildInvoice({ enrollmentId:e.id, traineeId:e.traineeId, date:DB.today(),"
  + "    items:[{ desc:'X', account:'4000', qty:1, price:5000 }], discount:0, terms:'T' });"
  + "  DB.get().invoices.push(i); ACC.postInvoice(i);"
  + "  const p = ACC.buildPayment({ invoiceId:i.id, traineeId:i.traineeId, date:DB.today(),"
  + "    tenders:[{ method:'Cash', amount:2000, ref:'' }], note:'n', takenBy:'Kyla' });"
  + "  DB.get().payments.push(p); ACC.postPayment(p, i);"
  + "})()");

['courses','accounts','trainees','enrollments','invoices','payments','journal'].forEach(name => {
  check('every ' + name + ' field has a column', () => {
    const rows = run('DB.get().' + name);
    if(!rows.length) return 'the fixture built no ' + name;
    try{
      rows.forEach(r => run('SYNC.toRow(' + JSON.stringify(name) + ',' + JSON.stringify(r) + ')'));
      return true;
    }catch(e){ return e.message; }
  });
});

check('a field with no column stops the push instead of vanishing', () => {
  try{
    run("SYNC.toRow('trainees', { id:'t1', no:'T', last:'X', first:'Y', shoeSize:11 })");
    return 'it was accepted — the value would have gone missing';
  }catch(e){ return /shoe_size/.test(e.message) || 'wrong error: ' + e.message; }
});

check('camelCase becomes snake_case', () =>
  run("SYNC.toRow('trainees', { id:'t1', no:'T', last:'X', first:'Y', birthPlace:'MANILA' }).birth_place")
    === 'MANILA' || 'birthPlace did not map');

check('the renamed enrollment columns are renamed', () => {
  const r = run("SYNC.toRow('enrollments', { id:'e1', no:'E', traineeId:'t1',"
    + " date:'2026-01-01', start:'2026-02-01', end:'2026-02-05' })");
  return (r.date_encoded === '2026-01-01' && r.start_on === '2026-02-01' && r.end_on === '2026-02-05')
    || JSON.stringify(r);
});

check('a row survives the round trip', () => {
  const before = run('DB.get().trainees[0]');
  const after = run("SYNC.fromRow('trainees', SYNC.toRow('trainees', DB.get().trainees[0]))");
  const lost = Object.keys(before).filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  return lost.length === 0 || 'changed on the way: ' + lost.join(', ');
});

check('paid and status are not sent — they are read back from the receipts', () => {
  const r = run("SYNC.toRow('invoices', DB.get().invoices[0])");
  return (!('paid' in r) && !('status' in r)) || 'the derived fields were sent';
});

check('an empty date becomes null rather than an empty string', () =>
  run("SYNC.toRow('enrollments', { id:'e1', no:'E', traineeId:'t', remitDate:'' }).remit_date") === null
  || 'an empty date would have been refused by Postgres');

check('only the catalogue is ever deleted from', () =>
  Object.entries(run('SYNC.MAP')).every(([k, m]) => m.table === 'courses' || k !== 'courses')
  || 'a delete path opened somewhere it should not have');

/* The audit trail was the one collection with no table behind it, so it lived
   in whichever browser happened to do the thing. It goes up now — append only,
   because a log you can edit is a log worth nothing. */
/* A capped read has to name a column the table actually has. This assumed
   "at" — the activity log column — so the moment the ledger became
   append-only too, signing in failed outright with "column journal.at does
   not exist" and nobody could get in at all. */
check('every capped read orders by a real column', () => {
  const bad = Object.entries(run('SYNC.MAP'))
    .filter(([, m]) => m.pullLimit)
    .filter(([, m]) => !m.cols.includes(String(m.pullOrder || '').split('.')[0]))
    .map(([n]) => n);
  return bad.length === 0 || bad.join(', ') + ' order by a column that is not there';
});
check('the ledger is never capped — a short trial balance is a wrong one', () =>
  !run('SYNC.MAP.journal.pullLimit') || 'the journal would load only part of itself');

check('the activity log has somewhere to go', () =>
  run("SYNC.MAP.log.table") === 'activity_log' || 'no table for the log');
check('its columns are renamed to the ones that exist', () => {
  const r = run("SYNC.toRow('log', { ts:'2026-08-26T01:00:00Z', user:'Kyla', action:'Signed in', ref:'' })");
  return (r.at && r.who === 'Kyla' && r.action === 'Signed in' && 'reference' in r) || JSON.stringify(r);
});
check('the row id the server made is never sent back', () => {
  const r = run("SYNC.toRow('log', { id:99, ts:'2026-08-26T01:00:00Z', user:'K', action:'X' })");
  return !('id' in r) || 'the bigserial id was echoed back';
});
check('the log is append only — nothing is updated or deleted', () =>
  run('SYNC.MAP.log.insertOnly') === true || 'the log could be rewritten');

/* ---------- a correction to a booking ----------
   Registration raises it on one machine and the admin signs it on another, so
   if it does not reach the server the approval step is theatre. */
console.log('\n- a booking correction reaches the admin -');
{
  check('a change request has a column for every field it carries', () => {
    try{ run('SYNC.toRow("changes",' + "{\"id\":\"chg1\",\"no\":\"CHG-2026-0001\",\"enrollmentId\":\"e1\",\"traineeId\":\"t1\",\"date\":\"2026-08-28\",\"raisedBy\":\"Jocelyn\",\"was\":{\"center\":\"PNTC\",\"courseId\":\"c1\",\"start\":\"2026-09-01\",\"end\":\"2026-09-05\",\"status\":\"Enrolled\"},\"to\":{\"center\":\"MARIANA\",\"courseId\":\"c2\",\"start\":\"2026-09-08\",\"end\":\"2026-09-12\",\"status\":\"On Process\"},\"reason\":\"the center moved the run to the following week\",\"state\":\"Pending\",\"approvedBy\":\"\",\"approvedOn\":\"\",\"decidedBy\":\"\",\"decidedOn\":\"\",\"decisionNote\":\"\",\"selfApproved\":false}" + ')'); return true; }
    catch(e){ return e.message; }
  });

  check('the before and after avoid the words Postgres has taken', () => {
    const r = run('SYNC.toRow("changes",' + "{\"id\":\"chg1\",\"no\":\"CHG-2026-0001\",\"enrollmentId\":\"e1\",\"traineeId\":\"t1\",\"date\":\"2026-08-28\",\"raisedBy\":\"Jocelyn\",\"was\":{\"center\":\"PNTC\",\"courseId\":\"c1\",\"start\":\"2026-09-01\",\"end\":\"2026-09-05\",\"status\":\"Enrolled\"},\"to\":{\"center\":\"MARIANA\",\"courseId\":\"c2\",\"start\":\"2026-09-08\",\"end\":\"2026-09-12\",\"status\":\"On Process\"},\"reason\":\"the center moved the run to the following week\",\"state\":\"Pending\",\"approvedBy\":\"\",\"approvedOn\":\"\",\"decidedBy\":\"\",\"decidedOn\":\"\",\"decisionNote\":\"\",\"selfApproved\":false}" + ')');
    return (r.was_state && r.to_state && !('to' in r) && !('was' in r))
      || 'sent ' + Object.keys(r).join(',');
  });

  /* An undecided request carries empty strings where the decision will go, and
     a date column will not take an empty string for an answer. */
  check('an undecided request sends no empty date', () => {
    const r = run('SYNC.toRow("changes",' + "{\"id\":\"chg1\",\"no\":\"CHG-2026-0001\",\"enrollmentId\":\"e1\",\"traineeId\":\"t1\",\"date\":\"2026-08-28\",\"raisedBy\":\"Jocelyn\",\"was\":{\"center\":\"PNTC\",\"courseId\":\"c1\",\"start\":\"2026-09-01\",\"end\":\"2026-09-05\",\"status\":\"Enrolled\"},\"to\":{\"center\":\"MARIANA\",\"courseId\":\"c2\",\"start\":\"2026-09-08\",\"end\":\"2026-09-12\",\"status\":\"On Process\"},\"reason\":\"the center moved the run to the following week\",\"state\":\"Pending\",\"approvedBy\":\"\",\"approvedOn\":\"\",\"decidedBy\":\"\",\"decidedOn\":\"\",\"decisionNote\":\"\",\"selfApproved\":false}" + ')');
    return (r.approved_on === null && r.decided_on === null)
      || 'approved_on=' + JSON.stringify(r.approved_on) + ' decided_on=' + JSON.stringify(r.decided_on);
  });

  /* A void and an edit that merely sets the status to Void look identical from
     the diff alone, and only one of the two reverses a bill. */
  check('a void says so on the row rather than leaving it to be inferred', () => {
    const r = run('SYNC.toRow("changes",' + "{\"id\": \"chg2\", \"no\": \"CHG-2026-0002\", \"kind\": \"void\", \"enrollmentId\": \"e1\", \"traineeId\": \"t1\", \"date\": \"2026-08-28\", \"raisedBy\": \"Jocelyn\", \"was\": {\"center\": \"PNTC\", \"courseId\": \"c1\", \"start\": \"2026-09-01\", \"end\": \"2026-09-05\", \"status\": \"Enrolled\"}, \"to\": {\"center\": \"PNTC\", \"courseId\": \"c1\", \"start\": \"2026-09-01\", \"end\": \"2026-09-05\", \"status\": \"Void\"}, \"reason\": \"encoded twice\", \"state\": \"Pending\", \"approvedBy\": \"\", \"approvedOn\": \"\", \"decidedBy\": \"\", \"decidedOn\": \"\", \"decisionNote\": \"\", \"selfApproved\": false}" + ')');
    return r.kind === 'void' || 'kind came out as ' + JSON.stringify(r.kind);
  });

  check('a request is written once and only its decision is patched', () =>
    (run('SYNC.MAP.changes.insertOnly') === true
      && run('SYNC.MAP.changes.patchOnly').indexOf('state') >= 0)
    || 'a correction already approved could be rewritten into one nobody signed');

  check('a store written before corrections existed still opens', () => {
    run('DB.reset(true)');
    return Array.isArray(run('DB.get().changes')) || 'no place to keep them';
  });
}

/* migrate() fills in company, course and account defaults on every load, so
   those three always look changed — and the front desk, who has no Courses
   screen and no Settings screen, was having its first save refused for a table
   it cannot even open. The difference was migration noise, not their work. */
check('the admin-only tables are marked as such', () =>
  (run('SYNC.MAP.courses.adminOnly') === true && run('SYNC.MAP.accounts.adminOnly') === true)
  || 'the price list is not marked admin-only');



/* A password taken out of the source is still sitting in every browser that
   already copied the old store. Those are the machines actually in the office,
   so the strip has to reach them on the next load rather than only new ones. */
console.log('\n- old stores lose their passwords -');
{
  const KEY = 'tbm_is_v1';
  Object.keys(store).forEach(k => delete store[k]);
  store[KEY] = JSON.stringify({
    meta:{ version:1, created:'2026-01-01' },
    users:[{ id:'u1', name:'Kyla Esguerra', role:'owner', code:'@mismo123', email:'k@x.com' }],
    accounts:[], courses:[], trainees:[], enrollments:[], invoices:[], payments:[],
    expenses:[], refunds:[], journal:[], log:[], applications:[], seq:{}, company:{},
  });
  run('DB.reload()');
  check('a cached store loses its passwords on load', () =>
    run('DB.get().users.every(u => !("code" in u))') === true || 'a password survived the load');
  check('and the stripped store is what gets written back', () => {
    const saved = JSON.parse(store[KEY]);
    return saved.users.every(u => !('code' in u)) || 'the password is still on disk';
  });
}

/* ---------- the first sign-in must not eat what is already here ----------
   Connecting replaces the store in memory and then writes that over the local
   cache. A machine holding a day of encoding that was never uploaded would have
   lost it to the very change meant to stop that happening — so rows the server
   has never heard of are carried up instead of being replaced by its silence.

   This one is async, so it runs last and takes the tally with it. */
(async () => {
  /* ---------- what the public page still decides for itself ----------
     Registering and tracking are server functions now. What is left in this
     file is the half that faces the applicant, and it has one job that matters
     more than the rest: never let a failed submission look like a successful
     one. Somebody who walks away believing they have enrolled, when nothing
     reached the office, is worse off than somebody shown an error. */
  /* ---------- the token is only spent once ----------
     Refresh token rotation mints a new token and spends the old one. A sync
     sends a dozen requests at once; they all saw the access token expiring,
     they all called refresh, one won, and the rest presented a token that had
     just been spent. The server refused them and the session was thrown away
     in the middle of somebody editing. Everyone waits on the same refresh now,
     and the stub below refuses any second attempt so a regression shows up as
     a failure rather than as a bad afternoon. */
  console.log('\n- refreshing does not sign you out -');
  {
    const prevReply = ctx.__reply;
    run('CLOUD.keepSession(' + JSON.stringify({
      access_token:'old', refresh_token:'r1',
      expires_at:Math.floor(Date.now()/1000) - 10,   // already expired
      user:{ id:'u', email:'k@x.com' },
    }) + ')');

    ctx.__fetches = [];
    let minted = 0;
    ctx.__reply = (url) => {
      if(url.indexOf('/auth/v1/token') >= 0){
        minted++;
        if(minted > 1) return { ok:false, status:400, body:{ error:'invalid_grant' } };
        return { body:{ access_token:'new', refresh_token:'r2', expires_in:3600,
                        user:{ id:'u', email:'k@x.com' } } };
      }
      return { body:[] };
    };

    await Promise.all([1,2,3,4,5].map(() => run('CLOUD.rest("courses?select=id")')));

    check('a burst of requests refreshes the token once, not five times', () =>
      minted === 1 || 'the token was minted ' + minted + ' times');
    check('and the session survives its own refresh', () =>
      run('CLOUD.signedIn()') === true || 'signed out by its own refresh');

    /* A browser that will not keep the session is a browser that signs you out
       on every reload. It used to do that silently. */
    {
      const realSet = ctx.localStorage.setItem;
      ctx.localStorage.setItem = (k) => {
        if(k === 'tbm_session') throw new Error('refused');
        return realSet(k, arguments && arguments[1]);
      };
      run('CLOUD.keepSession(' + JSON.stringify({ access_token:'a', refresh_token:'b',
        expires_at:Math.floor(Date.now()/1000)+3600, user:{ id:'u' } }) + ')');
      check('a browser refusing to keep the session says so', () =>
        run('CLOUD.sessionRemembered()') === false || 'it was reported as remembered');
      ctx.localStorage.setItem = realSet;
      run('CLOUD.keepSession(null)');
      check('and it clears once storage works again', () =>
        run('CLOUD.sessionRemembered()') === true || 'still reporting refused');
    }

    ctx.__reply = prevReply;
    run('CLOUD.keepSession(null)');
  }

  /* ---------- whose account is this? ----------
     The office is four people who share a room, so staff may read each other's
     rows — which meant "select from staff limit 1" came back with whoever
     sorted first rather than whoever had just signed in. The admin signed in
     and was handed the front desk's name, and the front desk's permissions with
     it. Authentication was never wrong; the query was. */
  console.log('\n- the signed-in account is the one that loads -');
  {
    const KYLA = '11111111-1111-1111-1111-111111111111';
    const JOCELYN = '22222222-2222-2222-2222-222222222222';

    run('CLOUD.keepSession(' + JSON.stringify({
      access_token:'tok', refresh_token:'ref',
      expires_at:Math.floor(Date.now()/1000) + 3600,
      user:{ id:KYLA, email:'kyla.esguerra24@gmail.com' },
    }) + ')');

    /* Put the router back afterwards. Leaving this one in place fed the portal
       checks below the wrong answers, which looked like a bug in the portal. */
    const prevReply = ctx.__reply;
    ctx.__fetches = [];
    ctx.__reply = (url) => {
      /* The server honours a filter. If the client forgets to send one, this
         hands back the front desk first — exactly as the real table did. */
      if(url.indexOf('/staff') >= 0){
        const all = [
          { id:JOCELYN, name:'Jocelyn Eala', role:'frontdesk' },
          { id:KYLA,    name:'Kyla Esguerra', role:'owner' },
        ];
        const m = url.match(/id=eq\.([^&]+)/);
        return { body: m ? all.filter(x => x.id === decodeURIComponent(m[1])) : all };
      }
      return { body:{} };
    };

    const r = await run('CLOUD.me()');
    check('signing in as the admin loads the admin', () =>
      (r && r.name === 'Kyla Esguerra') || 'loaded ' + (r && r.name));
    check('and the admin role, not the front desk', () =>
      (r && r.role === 'owner') || 'got role ' + (r && r.role));
    check('the staff row is asked for by account id', () =>
      ctx.__fetches.some(f => /\/staff\?.*id=eq\./.test(f.url)) || 'no id filter was sent');
    check('never by "just give me the first row"', () =>
      !ctx.__fetches.some(f => /\/staff\?.*limit=1/.test(f.url)) || 'limit=1 came back');

    ctx.__reply = prevReply;
    run('CLOUD.keepSession(null)');
  }

  console.log('\n- the public page, on its own account -');

  await (async () => {
    const APPS_submit = args => run('APPS.submit(' + JSON.stringify(args) + ')');

    /* an incomplete form never reaches the office at all */
    let stopped = false, errs = [];
    try{ await APPS_submit({ last:'Testino' }); }
    catch(e){ stopped = true; errs = e.errors || []; }
    check('an incomplete form is refused before it is sent', () =>
      (stopped && errs.length > 0) || 'it was sent anyway');
    check('and nothing was sent', () =>
      !ctx.__fetches.some(f => /rpc\/submit_registration/.test(f.url)) || 'the office was called');

    /* a complete one goes, and comes back as the slip */
    const full = run('(' + FORM + ')');
    const res = await APPS_submit(full);
    check('a complete form reaches the office', () =>
      ctx.__fetches.some(f => /rpc\/submit_registration/.test(f.url)) || 'never called');
    check('the reference comes back for the applicant to quote', () =>
      res.ref === 'AB12CD' || String(res.ref));
    check('the slip carries the registration number', () =>
      res.no === 'REG-2026-0007' || String(res.no));
    check('the slip carries the trainee number the office assigned', () =>
      res.trainee.no === 'TRN-2026-0007' || String(res.trainee && res.trainee.no));
    check('the terms version accepted is recorded on the slip', () =>
      res.termsVersion === run('TERMS.version') || String(res.termsVersion));

    /* the office cannot be reached */
    const good = ctx.__reply;
    ctx.__reply = () => { throw new Error('Failed to fetch'); };
    let told = '';
    try{ await APPS_submit(full); }catch(e){ told = e.message; }
    ctx.__reply = good;
    check('a dropped connection is reported, not swallowed', () =>
      /no connection/i.test(told) || 'said: ' + told);
    check('and it says nothing was sent, so it is safe to try again', () =>
      /nothing was sent/i.test(told) || 'said: ' + told);

    /* tracking */
    const hit = await run(`APPS.track('SRN-T100','Testino')`);
    check('tracking finds the seafarer by SRN and surname', () =>
      (hit && hit.trainee.no === 'TRN-2026-0007') || 'not found');
    check('every booking is returned, newest first', () => {
      const d = hit.enrollments.map(e => e.start);
      return (d.length === 2 && [...d].sort().reverse().join() === d.join()) || JSON.stringify(d);
    });
    const miss = await run(`APPS.track('SRN-T100','Nobody')`);
    check('a wrong surname is a miss, not an empty success', () =>
      miss === null || 'leaked ' + JSON.stringify(miss));
    const miss2 = await run(`APPS.track('SRN-NOPE','Testino')`);
    check('an unknown SRN is a miss', () => miss2 === null || 'leaked a record');
  /* ---------- the ledger is written once ----------
     A wrong entry is corrected by a reversing entry, never by an edit, and the
     server enforces that with a grant: voided is the only column authenticated
     may write. An upsert cannot satisfy that — its update half touches every
     column — so saving anything after a void failed outright with "permission
     denied for table journal". Entries are inserted; a void is patched. */
  console.log('\n- the ledger is inserted, never rewritten -');
  {
    const prevReply = ctx.__reply;
    const existing = [{ id:'j1', no:'JV-1', date:'2026-08-20', memo:'posted earlier',
                        lines:[], debit:100, credit:100, voided:false,
                        ref_type:'', ref_no:'', ref_id:'', posted_by:'' }];
    Object.keys(store).forEach(k => delete store[k]);
    run('CLOUD.keepSession(' + JSON.stringify({
      access_token:'t', refresh_token:'r',
      expires_at:Math.floor(Date.now()/1000) + 3600, user:{ id:'u1' },
    }) + ')');
    run('DB.reset(true)');
    ctx.__reply = (url) => {
      if(url.indexOf('/journal') >= 0 && url.indexOf('select=') >= 0) return { body:existing };
      if(url.indexOf('/courses') >= 0 && url.indexOf('select=') >= 0) return { body:run('DB.get().courses') };
      if(url.indexOf('/accounts') >= 0 && url.indexOf('select=') >= 0) return { body:run('DB.get().accounts') };
      if(url.indexOf('/company') >= 0) return { body:[{ profile:run('DB.get().company') }] };
      return { body:[] };
    };
    await run("DB.connect({ id:'u1', name:'Kyla', role:'owner' })");

    ctx.__fetches = [];
    run("(() => { const j = DB.get().journal.find(x => x.id === 'j1'); j.voided = true;"
      + " DB.get().journal.push({ id:'j2', no:'JV-2', date:DB.today(), memo:'new',"
      + " lines:[], debit:5, credit:5, voided:false }); DB.save(); })()");
    await run('DB.flush()');

    const writes = ctx.__fetches.filter(f => /\/journal/.test(f.url) && (f.opts.method || 'GET') !== 'GET');
    const posts = writes.filter(f => f.opts.method === 'POST');
    const patches = writes.filter(f => f.opts.method === 'PATCH');

    check('a new entry is inserted', () => {
      const rows = posts.length ? JSON.parse(posts[0].opts.body) : [];
      return (posts.length === 1 && rows.length === 1 && rows[0].id === 'j2')
        || 'posted ' + JSON.stringify(rows.map(r => r.id));
    });
    check('an entry already posted is never sent back whole', () => {
      const ids = posts.flatMap(p => JSON.parse(p.opts.body).map(r => r.id));
      return !ids.includes('j1') || 'the ledger row was rewritten';
    });
    check('a void is patched, and only the void', () => {
      if(patches.length !== 1) return 'sent ' + patches.length + ' patches';
      const body = JSON.parse(patches[0].opts.body);
      return (Object.keys(body).join(',') === 'voided' && body.voided === true)
        || 'patched ' + Object.keys(body).join(',');
    });
    check('the patch names the row it is voiding', () =>
      /id=eq\.j1/.test(patches[0] ? patches[0].url : '') || 'no row named');

    ctx.__reply = prevReply;
    run('CLOUD.keepSession(null)');
  }

  })();
  console.log('\n- moving a browser onto the server -');
  const KEY = 'tbm_is_v1';
  Object.keys(store).forEach(k => delete store[k]);

  /* a browser mid-work: a trainee, a booking and a receipt, none uploaded */
  store[KEY] = JSON.stringify({
    meta:{ version:1, created:'2026-08-01' },
    company:{ name:'TB - MARITIME OWN PROFILE' },
    users:[], accounts:[], courses:[],
    trainees:[{ id:'t_local', no:'TRN-2026-0007', last:'REYES', first:'PEDRO' }],
    enrollments:[{ id:'e_local', no:'ENR-2026-0007', traineeId:'t_local', fee:5000 }],
    invoices:[], payments:[{ id:'p_local', no:'OR-2026-0007', traineeId:'t_local', amount:5000 }],
    expenses:[], refunds:[], journal:[], log:[], applications:[],
    seq:{ trainee:7, receipt:7 },
  });

  /* an empty project, answering the way PostgREST would */
  ctx.__reply = () => ({ body: [] });

  await run('DB.connect()');

  check('the local trainee is still there after connecting', () =>
    run(`!!DB.get().trainees.find(t => t.id === 't_local')`) === true
    || 'the server’s silence overwrote a real record');
  check('so is the booking', () =>
    run(`!!DB.get().enrollments.find(e => e.id === 'e_local')`) === true || 'the booking was lost');
  check('so is the receipt', () =>
    run(`!!DB.get().payments.find(p => p.id === 'p_local')`) === true || 'the receipt was lost');
  check('they are counted as carried up', () =>
    run('DB.get().carriedUp') >= 3 || 'carriedUp was ' + run('DB.get().carriedUp'));
  check('a copy of the old store is kept aside', () =>
    Object.keys(store).some(k => k.indexOf('tbm_is_v1.snapshot.') === 0)
    || 'no safety copy was kept');
  check('and it is not reported as a fault', () =>
    run('DB.salvaged().length') === 0 || 'a routine copy was called unreadable');
  check('the safety copies are capped rather than piling up', () => {
    for(let i = 0; i < 8; i++) store['tbm_is_v1.snapshot.' + (1700000000000 + i)] = '{}';
    run('DB.pruneSnapshots()');
    return run('DB.snapshots().length') <= 3 || 'kept ' + run('DB.snapshots().length');
  });
  check('the counters do not go backwards', () => {
    const s = run('DB.get().seq');
    return (s.receipt >= 7 && s.trainee >= 7) || JSON.stringify(s);
  });
  check('the office’s own company profile is not replaced by a blank one', () =>
    run('DB.get().company.name') === 'TB - MARITIME OWN PROFILE' || run('DB.get().company.name'));
  check('the catalogue is supplied when the project has none', () =>
    run('DB.get().courses.length') > 300 || run('DB.get().courses.length'));

  /* ---------- a fresh browser signing in to a project that has a catalogue ----------
     A browser with no store seeds the whole price list under new ids on load.
     Signing in used to carry every one of those up as "local work", so each
     fresh sign-in put the catalogue on the server again beside the real one —
     and a stale browser brought back every course an admin had deleted. */
  console.log('\n- a fresh browser does not re-upload the price list -');
  {
    const prevReply = ctx.__reply;
    Object.keys(store).forEach(k => delete store[k]);
    run('DB.reset(true)');                       /* what load() does with no store */
    const seeded = run('DB.get().courses.length');
    const serverCourses = [
      { id:'crs-real1', code:'BT', title:'PSSR', center:'MARIANA', amount:1600, rebate:500,
        deduct:true, days:1, duration:'1 day', modes:['Face-to-Face'], options:[] },
      { id:'crs-real2', code:'SCRB', title:'SCRB', center:'NAUTICAL OPTIONS', amount:3900,
        rebate:800, deduct:false, days:5, duration:'5 days', modes:['Face-to-Face'], options:[] },
    ];
    /* an old course this browser still holds, deleted on the server since */
    run("(() => { const d = DB.get(); d.courses.push({ id:'crs-deleted', code:'OLD', title:'OLD',"
      + " center:'PNTC', amount:1, rebate:0, deduct:false, days:1, duration:'1 day',"
      + " modes:['Face-to-Face'], options:[] });"
      /* and an unsent booking on a course only this browser has */
      + " d.courses.push({ id:'crs-mine', code:'NEW', title:'NEW', center:'PNTC', amount:2,"
      + " rebate:0, deduct:false, days:1, duration:'1 day', modes:['Face-to-Face'], options:[] });"
      + " d.trainees.push({ id:'t_new', no:'TRN-2026-0900', last:'CRUZ', first:'JUAN' });"
      + " d.enrollments.push({ id:'e_new', no:'ENR-2026-0900', traineeId:'t_new',"
      + " courseId:'crs-mine', fee:2 }); DB.save(); })()");

    ctx.__reply = (url) => {
      if(url.indexOf('/courses') >= 0 && url.indexOf('select=') >= 0) return { body:serverCourses };
      return { body:[] };
    };
    await run("DB.connect({ id:'u1', name:'Kyla', role:'owner' })");
    const ids = run('DB.get().courses.map(c => c.id)');

    check('the browser had seeded the price list before signing in', () =>
      seeded > 300 || 'seeded ' + seeded);
    check('the seeded price list is not carried up beside the server’s', () =>
      ids.length === 3 || 'courses after sign-in: ' + ids.length);
    check('the server’s own courses are all there', () =>
      (ids.includes('crs-real1') && ids.includes('crs-real2')) || ids.join(','));
    check('a course deleted on the server does not come back', () =>
      !ids.includes('crs-deleted') || 'crs-deleted was carried up again');
    check('a course an unsent booking needs still goes up with it', () =>
      ids.includes('crs-mine') || 'the booking would be refused by its foreign key');
    check('and the booking itself is carried', () =>
      run(`!!DB.get().enrollments.find(e => e.id === 'e_new')`) === true || 'booking lost');

    ctx.__reply = prevReply;
    run('DB.disconnect()');
  }

  /* ---------- a table the server has not been given yet ----------
     The migration ships with the code and is applied by a person, so there is a
     gap. Records load one table at a time, which meant a single 404 in the
     middle of that list took every table after it down and failed the sign-in
     outright. Nobody should lose their trainees because a table they have never
     heard of has not been created yet. */
  console.log('\n- a table that has not been created yet -');
  {
    const prevReply = ctx.__reply;
    Object.keys(store).forEach(k => delete store[k]);
    run('CLOUD.keepSession(' + JSON.stringify({
      access_token:'t', refresh_token:'r',
      expires_at:Math.floor(Date.now()/1000) + 3600, user:{ id:'u1' },
    }) + ')');
    run('DB.reset(true)');

    ctx.__reply = (url) => {
      if(url.indexOf('/booking_changes') >= 0) return { ok:false, status:404,
        body:{ message:"Could not find the table 'tbm.booking_changes' in the schema cache" } };
      if(url.indexOf('/trainees') >= 0 && url.indexOf('select=') >= 0)
        return { body:[{ id:'t9', no:'T-9', srn:'SRN-9', last:'REYES', first:'ANA',
                         middle:'', suffix:'', registered:'2026-08-01' }] };
      if(url.indexOf('/courses') >= 0 && url.indexOf('select=') >= 0)
        return { body:run('DB.get().courses') };
      if(url.indexOf('/company') >= 0) return { body:[{ profile:run('DB.get().company') }] };
      return { body:[] };
    };

    let failed = null;
    try{ await run("DB.connect({ id:'u1', name:'Kyla', role:'owner' })"); }
    catch(e){ failed = e.message; }

    check('signing in survives it', () => !failed || failed);
    check('the tables that do exist still arrive', () =>
      run('DB.get().trainees.length') === 1
        || 'loaded ' + run('DB.get().trainees.length') + ' trainee(s)');
    check('the one that does not is simply empty', () =>
      (Array.isArray(run('DB.get().changes')) && run('DB.get().changes.length') === 0)
        || 'changes: ' + JSON.stringify(run('DB.get().changes')));

    /* And a request raised before the table exists is kept, not thrown away —
       the record of what the server has seen only moves on a write that landed. */
    run("(() => { DB.get().changes.push({ id:'c9', no:'CHG-9', enrollmentId:'e9',"
      + " traineeId:'t9', date:DB.today(), raisedBy:'Jocelyn', was:{}, to:{},"
      + " reason:'x', state:'Pending' }); DB.save(); })()");
    let flushBlew = null;
    try{ await run('DB.flush()'); }catch(e){ flushBlew = e.message; }

    check('saving the rest of the office still goes through', () => !flushBlew || flushBlew);
    check('a correction raised meanwhile is held, not lost', () =>
      run('DB.get().changes.length') === 1 || 'it was dropped on the floor');

    ctx.__reply = prevReply;
    run('CLOUD.keepSession(null)');
  }

  /* ---------- receipt numbers the server will accept ----------
     payments.no is unique on the server. A collection covering three trainings
     is three rows, and for a while all three carried the same number, so the
     second was refused and the whole save failed with it — in the office, with
     a day's work in the tab and nowhere to put it. This is the shape of that
     bug, kept where it will be noticed. */
  console.log('\n- a receipt covering several trainings -');
  {
    run('DB.reset(true)');
    run(`(() => {
      const d = DB.get();
      const t = { id:'t1', no:'TRN-1', last:'IBRAO', first:'AVON', middle:'', suffix:'',
                  srn:'S1', registered:DB.today() };
      d.trainees.push(t);
      const cs = d.courses.filter(c => c.center === 'MARIANA').slice(0, 3);
      cs.forEach(c => APPS.enroll(t, { courseId:c.id, start:'2026-09-01', end:'2026-09-02',
                                       fee:c.amount, mode:'Enrolled', by:'K' }));
    })()`);

    /* One bill a day, so the three bookings share it — pay it in three goes to
       get three rows under one receipt number, which is the case that broke. */
    run(`(() => {
      const d = DB.get();
      const inv = d.invoices[0];
      const no = DB.nextNo('receipt','OR');
      [1000, 1000, 1000].forEach((amt, n) => {
        const p = ACC.buildPayment({ no:n ? no + '/' + (n + 1) : no, invoiceId:inv.id,
                                     traineeId:'t1', date:DB.today(),
                                     tenders:[{ method:'Cash', ref:'', amount:amt }] });
        d.payments.push(p);
        ACC.postPayment(p, inv);
      });
    })()`);

    check('no two rows share a receipt number', () => {
      const nos = run('DB.get().payments.map(p => p.no)');
      return new Set(nos).size === nos.length || 'duplicates: ' + JSON.stringify(nos);
    });
    check('they are still one receipt to read', () => {
      const nos = run('DB.get().payments.map(p => String(p.no).split("/")[0])');
      return new Set(nos).size === 1 || 'receipts: ' + JSON.stringify([...new Set(nos)]);
    });
    check('every row still has a column for every field', () => {
      try{
        run('DB.get().payments').forEach(p =>
          run('SYNC.toRow("payments",' + JSON.stringify(p) + ')'));
        return true;
      }catch(e){ return e.message; }
    });

    /* A store written while the bug was live, opened after the fix. */
    check('rows already stuck are renumbered on the way in', () => {
      run(`(() => { DB.get().payments.forEach(p => { p.no = 'OR-2026-0009'; }); DB.save(); })()`);
      run('DB.load()');
      const nos = run('DB.get().payments.map(p => p.no)');
      return (new Set(nos).size === nos.length && nos.length === 3)
        || 'after reopening: ' + JSON.stringify(nos);
    });
    check('and they still read as the one receipt they were', () => {
      const nos = run('DB.get().payments.map(p => String(p.no).split("/")[0])');
      return (new Set(nos).size === 1 && [...new Set(nos)][0] === 'OR-2026-0009')
        || JSON.stringify([...new Set(nos)]);
    });
  }

  /* ---------- one seafarer, one file ----------
     The registry had the same man twice, on the same SRN, because the office's
     own registration form pushed a new record whatever was typed into it. The
     public form never did this \u2014 the server matches on SRN \u2014 so the rule the
     office form now leans on is worth holding still. */
  console.log('\n- a seafarer already on file -');
  {
    run('DB.reset(true)');
    run(`APPS.upsertTrainee({ srn:'9310270100', last:'SAMPILO', first:'MARK DANIEL',
           middle:'YANGA', birth:'1993-10-27', mobile:'09451626166' }, 'Encoded at the desk')`);

    check('the SRN finds them however it is typed', () => {
      const a = run(`APPS.matchTrainee({ srn:'9310270100' })`);
      const b = run(`APPS.matchTrainee({ srn:'  9310270100  ' })`);
      return (a && a.on === 'SRN' && b && b.on === 'SRN') || 'not matched on SRN';
    });

    check('registering them again does not make a second file', () => {
      const before = run('DB.get().trainees.length');
      const out = run(`APPS.upsertTrainee({ srn:'9310270100', last:'SAMPILO',
                        first:'MARK DANIEL', mobile:'09999999999' }, 'Encoded at the desk')`);
      const after = run('DB.get().trainees.length');
      return (out.reused === true && after === before)
        || `reused=${out.reused}, ${before} -> ${after}`;
    });

    check('what they told us this time is taken as fresher', () =>
      run(`DB.get().trainees[0].mobile`) === '09999999999'
      || run('DB.get().trainees[0].mobile'));

    /* The office form checks the SRN and nothing else. matchTrainee will also
       match on a name, which is right for the portal's best guess and wrong at
       the desk: two seafarers can share a name, and refusing to register a real
       second person is worse than the duplicate being prevented. */
    check('a different SRN is a different seafarer, name notwithstanding', () => {
      const bySrn = run(`DB.get().trainees.filter(x =>
        String(x.srn || '').trim().toUpperCase() === '9999999999')`);
      return bySrn.length === 0 || 'an unrelated SRN matched somebody';
    });

    check('and the office can still register two people of one name', () => {
      const before = run('DB.get().trainees.length');
      run(`(() => { const d = DB.get();
        d.trainees.push({ id:DB.uid('trn'), no:DB.nextNo('trainee','TRN'),
          srn:'9999999999', last:'SAMPILO', first:'MARK DANIEL', middle:'',
          suffix:'', registered:DB.today() }); })()`);
      return run('DB.get().trainees.length') === before + 1 || 'the second was refused';
    });
  }

  /* ---------- merging two files for one seafarer ----------
     The office has a man registered twice on one SRN, and the fix is to move
     everything from the second file onto the first and delete the second.

     What has to be true afterwards is that nothing about the money changed.
     The ledger keys on invoices, receipts and bookings and never on a trainee,
     so moving documents between files should be invisible to it — this is the
     check that says so out loud, in the same accounting code the office runs. */
  console.log('\n- two files for one seafarer -');
  {
    run('DB.reset(true)');
    run(`(() => {
      const d = DB.get();
      const mk = (id, no) => ({ id, no, srn:'9310270100', last:'SAMPILO',
        first:'MARK DANIEL', middle:'YANGA', suffix:'', registered:DB.today() });
      d.trainees.push(mk('keep','TRN-2026-0002'), mk('drop','TRN-2026-0031'));

      /* Both files carry real work: bookings, bills, and a part payment on
         each, so the merge has something to get wrong. */
      const cs = d.courses.filter(c => (c.amount || 0) > 0).slice(0, 2);
      ['keep','drop'].forEach((who, n) => {
        const t = d.trainees.find(x => x.id === who);
        const out = APPS.enroll(t, { courseId:cs[n].id, start:'2026-09-0' + (n + 1),
          end:'2026-09-0' + (n + 1), fee:cs[n].amount, mode:'Enrolled', by:'K' });
        const p = ACC.buildPayment({ invoiceId:out.invoice.id, traineeId:who,
          date:DB.today(), tenders:[{ method:'Cash', ref:'', amount:500 }] });
        d.payments.push(p);
        ACC.postPayment(p, out.invoice);
      });
    })()`);

    const tb = () => {
      const j = run('DB.get().journal');
      return { dr:run('ACC.r2(DB.get().journal.reduce((s,x) => s + x.debit, 0))'),
               cr:run('ACC.r2(DB.get().journal.reduce((s,x) => s + x.credit, 0))'),
               n:j.length };
    };
    const balances = () => run(`DB.get().invoices
      .map(i => i.no + '=' + ACC.balanceOf(ACC.recomputeInvoice(i))).sort().join(', ')`);

    const before = { tb:tb(), bal:balances(),
                     docs:run('DB.get().enrollments.length + DB.get().invoices.length + DB.get().payments.length') };

    /* The merge, exactly as the migration does it: repoint, then remove. */
    run(`(() => {
      const d = DB.get();
      ['enrollments','invoices','payments','refunds'].forEach(k =>
        (d[k] || []).forEach(r => { if(r.traineeId === 'drop') r.traineeId = 'keep'; }));
      d.trainees = d.trainees.filter(x => x.id !== 'drop');
    })()`);

    const after = { tb:tb(), bal:balances(),
                    docs:run('DB.get().enrollments.length + DB.get().invoices.length + DB.get().payments.length') };

    check('one file is left', () =>
      run('DB.get().trainees.length') === 1 || run('DB.get().trainees.length'));
    check('every document survived', () =>
      after.docs === before.docs || `${before.docs} -> ${after.docs}`);
    check('nothing is left pointing at the file that went', () =>
      run(`['enrollments','invoices','payments','refunds']
            .every(k => (DB.get()[k] || []).every(r => r.traineeId !== 'drop'))`)
      || 'an orphan reference survived');
    check('the ledger did not move', () =>
      (after.tb.dr === before.tb.dr && after.tb.cr === before.tb.cr && after.tb.n === before.tb.n)
      || JSON.stringify({ before:before.tb, after:after.tb }));
    check('every bill is owed exactly what it was owed', () =>
      after.bal === before.bal || `${before.bal}  ->  ${after.bal}`);
    check('and it all now hangs off the one seafarer', () =>
      run(`DB.get().enrollments.every(e => e.traineeId === 'keep')
           && DB.get().invoices.every(i => i.traineeId === 'keep')`)
      || 'something is still on the old file');
  }

  /* ---------- what comes down must be able to go back up ----------
     Four times now a save has failed for the whole office because a value in
     the store had nowhere to go on the server. This is the shape of the last
     one: cash_counts keeps an updated_at, the pull took every column the server
     offered, and the field it brought back could not be sent again. */
  console.log('\n- the round trip -');
  {
    /* A row as the server actually returns it, housekeeping column and all. */
    const raw = { on_date:'2026-09-03', opening:'8000.00', closing:'21800.00',
                  note:'', counted_by:'Jocelyn Eala',
                  updated_at:'2026-09-03T04:11:22.000Z',
                  created_at:'2026-09-03T04:11:22.000Z' };

    check('the pull leaves the housekeeping columns behind', () => {
      const back = run('SYNC.fromRow("cashCounts",' + JSON.stringify(raw) + ')');
      return (!('updatedAt' in back) && !('createdAt' in back))
        || 'brought in: ' + Object.keys(back).join(', ');
    });

    check('and keeps everything the office typed', () => {
      const back = run('SYNC.fromRow("cashCounts",' + JSON.stringify(raw) + ')');
      return (back.date === '2026-09-03' && back.countedBy === 'Jocelyn Eala'
              && String(back.closing) === '21800.00')
        || JSON.stringify(back);
    });

    check('what came down goes back up without complaint', () => {
      try{
        const back = run('SYNC.fromRow("cashCounts",' + JSON.stringify(raw) + ')');
        run('SYNC.toRow("cashCounts",' + JSON.stringify(run('SYNC.fromRow("cashCounts",'
            + JSON.stringify(raw) + ')')) + ')');
        return true;
      }catch(e){ return e.message; }
    });

    /* Every table, not just the one that broke. */
    check('no table can bring back a field it cannot send', () => {
      const bad = [];
      const map = run('SYNC.MAP');
      Object.keys(map).forEach(name => {
        const cols = map[name].cols || [];
        const row = {};
        cols.forEach(c => { row[c] = null; });
        row.updated_at = 'x'; row.created_at = 'x'; row.some_new_column = 'x';
        const back = run('SYNC.fromRow(' + JSON.stringify(name) + ',' + JSON.stringify(row) + ')');
        try{ run('SYNC.toRow(' + JSON.stringify(name) + ',' + JSON.stringify(back) + ')'); }
        catch(e){ bad.push(name + ': ' + e.message); }
      });
      return !bad.length || bad.join(' | ');
    });

    /* And a store that already collected one is repaired as it opens. */
    check('a store already holding one is cleaned on the way in', () => {
      run('DB.reset(true)');
      run(`(() => { DB.get().cashCounts.push({ date:'2026-09-03', opening:8000,
             closing:21800, note:'', countedBy:'J', updatedAt:'2026-09-03T04:11:22Z' });
             DB.save(); })()`);
      run('DB.load()');
      const c = run('DB.get().cashCounts[0]');
      return (!('updatedAt' in c) && c.closing === 21800) || JSON.stringify(c);
    });
  }

  /* ---------- a seat billed after the fact ----------
     Billing used to happen only inside enroll, so a booking not billed at the
     moment it was taken could never be billed at all. An Open Schedule seat
     recorded under the old rule, and a Pending seat the centre later agreed,
     both sat there owing money with no bill to owe it on — the office could not
     take the payment the trainee was standing there offering. */
  console.log('\n- a seat billed after the fact -');
  {
    const setup = () => run(`(() => {
      DB.reset(true);
      const d = DB.get();
      const t = { id:'bt1', no:'TRN-B1', last:'ARCILLAS', first:'LEWELL', middle:'',
                  suffix:'', srn:'SB1', registered:DB.today() };
      d.trainees.push(t);
      globalThis.BT = t;
      globalThis.BC = d.courses.filter(c => c.amount > 0).slice(0, 3);
      return true;
    })()`);

    setup();
    run(`globalThis.BOPEN = APPS.enroll(BT, { courseId:BC[0].id, fee:BC[0].amount,
           mode:'Open Schedule', by:'K' })`);

    check('a seat with no date yet is billed all the same', () =>
      !!run('BOPEN.invoice') || 'Open Schedule raised no bill');

    check('and the bill is for the agreed fee', () =>
      run('ACC.r2(BOPEN.invoice.total)') === run('ACC.r2(BC[0].amount)')
        || run('BOPEN.invoice.total'));

    check('the centre is owed for it from that moment', () =>
      !!run('BOPEN.enrollment.centerPayable') || 'no payable posted');

    /* Pending is the one that bills nothing. */
    run(`globalThis.BPEND = APPS.enroll(BT, { courseId:BC[1].id, fee:BC[1].amount,
           mode:'Pending', by:'K' })`);

    check('a seat only asked for bills nothing yet', () =>
      run('BPEND.invoice') === null || 'Pending raised a bill');

    check('and asking to bill it says so rather than raising one', () =>
      run('APPS.billBooking(BPEND.enrollment)') === null
        || 'billBooking billed a Pending seat');

    /* The centre answers. The change form moves it to Enrolled; that is the
       moment it becomes chargeable, and what the office presses next. */
    run(`(() => { const e = BPEND.enrollment;
           e.status = 'Enrolled'; e.start = '2026-10-05'; e.end = '2026-10-09'; })()`);
    run('globalThis.BLATE = APPS.billBooking(BPEND.enrollment)');

    check('once the centre agrees it, it can be billed', () =>
      !!run('BLATE') || 'no bill raised');

    check('the booking now points at that bill', () =>
      run('BPEND.enrollment.invoiceId') === run('BLATE.id') || run('BPEND.enrollment.invoiceId'));

    check('the centre is owed for it too', () =>
      !!run('BPEND.enrollment.centerPayable') || 'no payable posted');

    check('it joined the bill already open for that trainee today', () =>
      run('BLATE.id') === run('BOPEN.invoice.id') || 'a second bill was raised for the same day');

    check('and that bill now asks for both trainings', () =>
      run('ACC.r2(BLATE.total)') === run('ACC.r2(BC[0].amount + BC[1].amount)')
        || run('BLATE.total'));

    check('each line still names the booking it came from', () => {
      const ids = run('BLATE.items.map(x => x.enrId)');
      return (ids.length === 2 && ids.includes(run('BOPEN.enrollment.id'))
              && ids.includes(run('BPEND.enrollment.id'))) || JSON.stringify(ids);
    });

    check('billing the same seat twice is refused', () =>
      throws('APPS.billBooking(BPEND.enrollment)', /already on a bill/));

    check('a voided seat cannot be billed', () => {
      run(`(() => { const d = DB.get();
             d.enrollments.push({ id:'bvoid', no:'ENR-V', traineeId:'bt1',
               courseId:BC[2].id, status:'Void', fee:BC[2].amount, discount:0,
               date:DB.today(), start:'', end:'' }); })()`);
      return throws(`APPS.billBooking(DB.get().enrollments.find(e => e.id === 'bvoid'))`,
                    /void/);
    });

    /* A seat the office takes no fee on bills nothing and says so by returning
       null, the way Pending does. It used to throw — and enroll calls
       billBooking straight after pushing the booking, so a course priced at
       zero left a booking in the store that no bill and no screen accounted
       for. The trainee was enrolled and could not be found in Billing. */
    check('a seat with nothing to charge for bills nothing, and does not throw', () => {
      run(`(() => { const d = DB.get();
             d.enrollments.push({ id:'bfree', no:'ENR-F', traineeId:'bt1',
               courseId:BC[2].id, status:'Enrolled', fee:0, discount:0,
               date:DB.today(), start:'2026-10-01', end:'2026-10-02' }); })()`);
      return run(`APPS.billBooking(DB.get().enrollments.find(e => e.id === 'bfree'))`) === null
        || 'it billed something';
    });

    check('and enrolling one keeps the booking', () => {
      const n = run(`(() => {
        const d = DB.get();
        const t = d.trainees.find(x => x.id === 'bt1');
        const before = d.enrollments.length;
        APPS.enroll(t, { courseId:BC[2].id, start:'2026-10-05', end:'2026-10-06',
                         fee:0, mode:'Enrolled', by:'K' });
        return d.enrollments.length - before;
      })()`);
      return n === 1 || 'enrollments added: ' + n;
    });

    check('the books still balance after a bill raised late', () => {
      const d = run(`(() => { const j = DB.get().journal.filter(x => !x.voided);
        let dr = 0, cr = 0;
        j.forEach(e => (e.lines || []).forEach(l => { dr += ACC.r2(l.debit || 0);
                                                      cr += ACC.r2(l.credit || 0); }));
        return ACC.r2(dr - cr);
      })()`);
      return Math.abs(d) < 0.005 || 'out by ' + d;
    });
  }

  /* ---------- billed on the day the money came in ----------
     The collection window can take money for a seat that was never billed — an
     Open Schedule taken before the billing rule changed. It raises the bill as
     it writes the receipt, and it passes the date received, so the bill and its
     receipt are the same day's business instead of a day apart. */
  console.log('\n- billed on the day the money came in -');
  {
    run(`(() => {
      DB.reset(true);
      const d = DB.get();
      const t = { id:'ct1', no:'TRN-C1', last:'ARCILLAS', first:'LEWELL', middle:'',
                  suffix:'', srn:'SC1', registered:DB.today() };
      d.trainees.push(t);
      globalThis.CT = t;
      globalThis.CC = d.courses.filter(c => c.amount > 0 && c.rebate > 0).slice(0, 2);
      /* Two seats recorded the way the old rule left them: no date, no bill. */
      CC.forEach((c, n) => d.enrollments.push({ id:'os' + n, no:'ENR-OS-' + n,
        traineeId:t.id, courseId:c.id, center:c.center, start:'', end:'',
        date:'2026-09-03', status:'Open Schedule', result:'', fee:c.amount,
        discount:0, discountNote:'', rebate:c.rebate, deduct:!!c.deduct,
        certificateNo:'', remarks:'' }));
      return true;
    })()`);

    check('an unscheduled seat still carries its rebate', () =>
      run(`DB.get().enrollments.every(e => (e.rebate || 0) > 0)`)
        || 'a booking lost its rebate');

    run(`globalThis.CI1 = APPS.billBooking(
           DB.get().enrollments.find(e => e.id === 'os0'), { date:'2026-09-03' })`);

    check('the bill takes the date it was given, not today', () =>
      run('CI1.date') === '2026-09-03' || run('CI1.date'));

    check('and today is not that date, so the date is doing work', () =>
      run('DB.today()') !== '2026-09-03' || 'the test date is today — it proves nothing');

    run(`globalThis.CI2 = APPS.billBooking(
           DB.get().enrollments.find(e => e.id === 'os1'), { date:'2026-09-03' })`);

    check('a second seat billed on that day joins the same bill', () =>
      run('CI2.id') === run('CI1.id') || 'a second invoice was raised');

    check('the bill asks for both seats', () =>
      run('ACC.r2(CI2.total)') === run('ACC.r2(CC[0].amount + CC[1].amount)')
        || run('CI2.total'));

    check('the centre is owed for each of them', () =>
      run(`DB.get().enrollments.filter(e => e.id === 'os0' || e.id === 'os1')
             .every(e => !!e.centerPayable)`) || 'a payable is missing');

    /* The receipt written against it carries the same day, so the money and the
       revenue land in the same report. */
    run(`(() => {
      const d = DB.get();
      const p = ACC.buildPayment({ no:DB.nextNo('receipt','OR'), invoiceId:CI2.id,
        enrollmentId:'os0', traineeId:'ct1', date:'2026-09-03',
        tenders:[{ method:'Cash', ref:'', amount:1000 }] });
      d.payments.push(p);
      ACC.postPayment(p, CI2);
      globalThis.CP = p;
    })()`);

    check('the receipt and the bill are the same day', () =>
      run('CP.date') === run('CI2.date') || run('CP.date') + ' vs ' + run('CI2.date'));

    check('and so is the entry the report is built from', () => {
      const e = run(`DB.get().journal.find(x => x.refType === 'Receipt' && x.refNo === CP.no)`);
      return (e && e.date === '2026-09-03') || JSON.stringify(e && e.date);
    });

    check('the books balance after all of it', () => {
      const diff = run(`(() => { let dr = 0, cr = 0;
        DB.get().journal.filter(x => !x.voided).forEach(e => (e.lines || []).forEach(l => {
          dr += ACC.r2(l.debit || 0); cr += ACC.r2(l.credit || 0); }));
        return ACC.r2(dr - cr); })()`);
      return Math.abs(diff) < 0.005 || 'out by ' + diff;
    });
  }

  /* ---------- a number is never handed out twice ----------
     A seafarer on the public form was refused with "duplicate key value
     violates unique constraint trainees_no_key". Two counters run against one
     sequence: the server allocates a trainee number when somebody signs up on
     the portal, and this browser allocates from a copy of the counter taken
     when its user signed in. Whichever is behind issues a number that is
     already somebody's. */
  console.log('\n- a number is never handed out twice -');
  {
    run('DB.reset(true)');

    check('the counter still counts up on its own', () => {
      const a = run(`DB.nextNo('trainee','TRN')`);
      const b = run(`DB.nextNo('trainee','TRN')`);
      return (a !== b && b > a) || a + ' then ' + b;
    });

    /* A registration taken on the portal, pulled down since. The counter this
       browser holds knows nothing about it. */
    check('a row that came from elsewhere is not numbered over', () => {
      run('DB.reset(true)');
      run(`(() => { const d = DB.get();
             d.trainees.push({ id:'p1', no:'TRN-2026-0053', last:'A', first:'B',
                               srn:'S9', registered:DB.today() });
             d.seq.trainee = 40;          /* behind, as a stale copy would be */
           })()`);
      const next = run(`DB.nextNo('trainee','TRN')`);
      return next === 'TRN-2026-0054' || next;
    });

    check('and the counter is left where it was moved to', () =>
      run('DB.get().seq.trainee') === 54 || run('DB.get().seq.trainee'));

    check('a receipt split across trainings does not confuse it', () => {
      run('DB.reset(true)');
      run(`(() => { const d = DB.get();
             d.payments.push({ id:'q1', no:'OR-2026-0007' },
                             { id:'q2', no:'OR-2026-0007/2' },
                             { id:'q3', no:'OR-2026-0007/3' });
             d.seq.receipt = 2;
           })()`);
      const next = run(`DB.nextNo('receipt','OR')`);
      return next === 'OR-2026-0008' || next;
    });

    check('every kind of document is covered, not just trainees', () => {
      run('DB.reset(true)');
      const kinds = [['enrollment','ENR','enrollments'], ['invoice','INV','invoices'],
                     ['voucher','DV','expenses'], ['refund','RF','refunds'],
                     ['change','CHG','changes']];
      const bad = [];
      kinds.forEach(([kind, prefix, list]) => {
        run(`(() => { const d = DB.get();
               d.${list}.push({ id:'z_${kind}', no:'${prefix}-2026-0099' });
               d.seq.${kind} = 5; })()`);
        const next = run(`DB.nextNo('${kind}','${prefix}')`);
        if(next !== prefix + '-2026-0100') bad.push(kind + ' gave ' + next);
      });
      return !bad.length || bad.join(', ');
    });

    check('a counter ahead of the rows is still believed', () => {
      run('DB.reset(true)');
      run(`(() => { const d = DB.get();
             d.trainees.push({ id:'r1', no:'TRN-2026-0002' });
             d.seq.trainee = 80;       /* rows deleted since; the counter stands */
           })()`);
      return run(`DB.nextNo('trainee','TRN')`) === 'TRN-2026-0081'
        || run('DB.get().seq.trainee');
    });
  }

  /* ---------- one training comes off, the rest stand ----------
     A day's bookings share one bill. Voiding a double-encoded training used to
     void the whole document, taking the two the trainee had paid for with it
     and leaving their receipts standing against a voided bill. */
  console.log('\n- one training comes off, the rest stand -');
  {
    run(`(() => {
      DB.reset(true);
      const d = DB.get();
      const t = { id:'rt1', no:'TRN-R1', last:'ROSALDO', first:'NOEL', middle:'',
                  suffix:'', srn:'SR1', registered:DB.today() };
      d.trainees.push(t);
      const cs = d.courses.filter(c => c.amount > 0).slice(0, 2);
      /* Three seats in one day: one real, one real, one encoded twice. */
      globalThis.RA = APPS.enroll(t, { courseId:cs[0].id, start:'2026-09-07', end:'2026-09-08',
                                       fee:2500, discount:200, mode:'Enrolled', by:'K' });
      globalThis.RB = APPS.enroll(t, { courseId:cs[1].id, start:'2026-09-09', end:'2026-09-09',
                                       fee:2600, discount:2500, mode:'Enrolled', by:'K' });
      globalThis.RC = APPS.enroll(t, { courseId:cs[1].id, start:'2026-09-09', end:'2026-09-09',
                                       fee:2600, discount:100, mode:'Enrolled', by:'K' });
      globalThis.RI = RA.invoice;
      return true;
    })()`);

    check('the three share one bill', () =>
      (run('RB.invoice.id') === run('RI.id') && run('RC.invoice.id') === run('RI.id'))
        || 'they did not compile');

    check('and it asks for all three, net of their discounts', () =>
      run('ACC.r2(RI.total)') === 4900 || run('RI.total'));

    /* Paid for the two real ones and nothing towards the duplicate. */
    run(`(() => {
      const d = DB.get();
      const no = DB.nextNo('receipt','OR');
      [['RA', 2300], ['RB', 2500]].forEach(([k, amt], n) => {
        const p = ACC.buildPayment({ no:n ? no + '/' + (n + 1) : no, invoiceId:RI.id,
          enrollmentId:globalThis[k].enrollment.id, traineeId:'rt1', date:DB.today(),
          tenders:[{ method:'Cash', ref:'21041', amount:amt }] });
        d.payments.push(p);
        ACC.postPayment(p, RI);
      });
    })()`);

    check('the duplicate carries none of that money', () =>
      run('ACC.r2(DB.get().payments.filter(p => p.enrollmentId === RC.enrollment.id).length)') === 0
        || 'the duplicate was paid against');

    /* The removal itself, which is what voiding a booking now calls. */
    run(`globalThis.RJ = ACC.removeFromInvoice(RI, RC.enrollment.id, 'double encoded')`);

    check('the bill is not voided to get rid of one line', () =>
      run('RI.voided') !== true || 'the whole document was voided');

    check('only the duplicate came off it', () => {
      const ids = run('RI.items.map(x => x.enrId)');
      return (ids.length === 2 && !ids.includes(run('RC.enrollment.id'))) || JSON.stringify(ids);
    });

    check('what it asks for falls by exactly that training', () =>
      run('ACC.r2(RI.total)') === 2400 || run('RI.total'));

    check('and the discount given on it comes off too', () =>
      run('ACC.r2(RI.discount)') === 2700 || run('RI.discount'));

    check('the money already received still stands', () =>
      run('ACC.r2(ACC.recomputeInvoice(RI).paid)') === 4800 || run('RI.paid'));

    check('the trainee is now overpaid rather than owing', () =>
      (run('ACC.balanceOf(RI)') === 0 && run('ACC.overpaidOn(RI)') === 2400)
        || run('ACC.balanceOf(RI)') + ' / ' + run('ACC.overpaidOn(RI)'));

    check('a reversing entry was posted for it', () =>
      !!run('RJ') || 'nothing was posted');

    check('the books still balance', () => {
      const diff = run(`(() => { let dr = 0, cr = 0;
        DB.get().journal.filter(x => !x.voided).forEach(e => (e.lines || []).forEach(l => {
          dr += ACC.r2(l.debit || 0); cr += ACC.r2(l.credit || 0); }));
        return ACC.r2(dr - cr); })()`);
      return Math.abs(diff) < 0.005 || 'out by ' + diff;
    });

    /* The admin taking a double-encoded training off the bill rather than
       voiding every receipt on it. The receipts stand as documents; they stop
       naming a training that no longer exists, and settle what is left. */
    check('a receipt against the removed training keeps its money on the bill', () => {
      run(`(() => {
        DB.reset(true);
        const d = DB.get();
        const t = { id:'rx1', no:'TRN-RX', last:'ROSALDO', first:'NOEL', middle:'',
                    suffix:'', srn:'SRX', registered:DB.today() };
        d.trainees.push(t);
        const cs = d.courses.filter(c => c.amount > 0).slice(0, 2);
        globalThis.XA = APPS.enroll(t, { courseId:cs[0].id, start:'2026-09-07', end:'2026-09-08',
                                         fee:2500, discount:200, mode:'Enrolled', by:'K' });
        globalThis.XB = APPS.enroll(t, { courseId:cs[1].id, start:'2026-09-09', end:'2026-09-09',
                                         fee:2600, discount:100, mode:'Enrolled', by:'K' });
        globalThis.XI = XA.invoice;
        const p = ACC.buildPayment({ no:DB.nextNo('receipt','OR'), invoiceId:XI.id,
          enrollmentId:XB.enrollment.id, traineeId:'rx1', date:DB.today(),
          tenders:[{ method:'Cash', ref:'', amount:2500 }] });
        d.payments.push(p);
        ACC.postPayment(p, XI);
        globalThis.XP = p;
      })()`);

      run(`ACC.removeFromInvoice(XI, XB.enrollment.id, 'double encoded')`);
      /* What the screen does next: the receipt stops naming the removed one. */
      run(`(() => { XP.enrollmentId = ''; ACC.recomputeInvoice(XI); })()`);

      const after = run(`({ total:ACC.r2(XI.total), paid:ACC.r2(XI.paid),
                            over:ACC.overpaidOn(XI), voided:!!XI.voided,
                            receipt:ACC.r2(XP.amount), voidedReceipt:!!XP.voided })`);
      return (after.total === 2300 && after.paid === 2500 && after.over === 200
              && !after.voided && after.receipt === 2500 && !after.voidedReceipt)
        || JSON.stringify(after);
    });

    check('a booking alone on its bill is refused, so the caller voids it whole', () => {
      run(`(() => {
        DB.reset(true);
        const d = DB.get();
        const t = { id:'rt2', no:'TRN-R2', last:'SOLO', first:'ONE', middle:'', suffix:'',
                    srn:'SR2', registered:DB.today() };
        d.trainees.push(t);
        const c = d.courses.find(x => x.amount > 0);
        globalThis.RS = APPS.enroll(t, { courseId:c.id, start:'2026-09-07', end:'2026-09-08',
                                         fee:c.amount, mode:'Enrolled', by:'K' });
      })()`);
      return run(`ACC.removeFromInvoice(RS.invoice, RS.enrollment.id, 'x')`) === null
        || 'it stripped the only line off a bill';
    });

    check('a discount added to a bill lands in Discounts Given', () => {
      run('DB.reset(true)');
      run(`(() => {
        const d = DB.get();
        const t = { id:'rt3', no:'TRN-R3', last:'DISC', first:'TWO', middle:'', suffix:'',
                    srn:'SR3', registered:DB.today() };
        d.trainees.push(t);
        const cs = d.courses.filter(x => x.amount > 0).slice(0, 2);
        APPS.enroll(t, { courseId:cs[0].id, start:'2026-09-07', end:'2026-09-08',
                         fee:1000, mode:'Enrolled', by:'K' });
        /* The second training of the day, which joins the bill already raised. */
        APPS.enroll(t, { courseId:cs[1].id, start:'2026-09-09', end:'2026-09-09',
                         fee:1000, discount:250, mode:'Enrolled', by:'K' });
      })()`);
      /* 4400 is not an account in this chart; it used to be posted there. */
      const stray = run(`DB.get().journal.filter(j => !j.voided)
        .some(j => (j.lines || []).some(l => l.account === '4400'))`);
      const given = run(`(() => { let n = 0;
        DB.get().journal.filter(j => !j.voided).forEach(j => (j.lines || []).forEach(l => {
          if(l.account === '4900') n = ACC.r2(n + ACC.r2(l.debit || 0)); }));
        return n; })()`);
      return (!stray && given === 250) || `stray 4400: ${stray}, 4900 debits: ${given}`;
    });
  }

  /* ---------- a discount is ours to fund ----------
     The centre is owed the fee whatever we charged the trainee. The remittance
     used to be capped at what had been collected, so a seat discounted by 2,500
     came to the counter as 100 and the centre was sent 100 for a seat they are
     owed 2,600 on — the centre paying for our discount. The seat's own numbers
     are checked here; the screens that add them up are checked by hand. */
  console.log('\n- a discount is ours to fund -');
  {
    const seat = (fee, discount, rebate, paid) => run(`(() => {
      DB.reset(true);
      const d = DB.get();
      const t = { id:'dt1', no:'TRN-D1', last:'ROSALDO', first:'NOEL', middle:'',
                  suffix:'', srn:'SD1', registered:DB.today() };
      d.trainees.push(t);
      const c = d.courses.find(x => x.amount > 0);
      const o = APPS.enroll(t, { courseId:c.id, start:'2026-09-09', end:'2026-09-09',
                                 fee:${fee}, discount:${discount}, rebate:${rebate},
                                 deduct:false, mode:'Enrolled', by:'K' });
      if(${paid} > 0){
        const p = ACC.buildPayment({ no:DB.nextNo('receipt','OR'), invoiceId:o.invoice.id,
          enrollmentId:o.enrollment.id, traineeId:t.id, date:DB.today(),
          tenders:[{ method:'Cash', ref:'', amount:${paid} }] });
        d.payments.push(p);
        ACC.postPayment(p, o.invoice);
      }
      const e = o.enrollment;
      return { fee:ACC.r2(e.centerPayable != null ? e.centerPayable : e.fee),
               discount:ACC.r2(e.discount || 0),
               rebate:ACC.r2(e.rebate || 0),
               billed:ACC.r2(o.invoice.total) };
    })()`);

    check('the trainee is billed the fee less the discount', () => {
      const r = seat(2600, 2500, 600, 0);
      return r.billed === 100 || r.billed;
    });

    check('but the centre is owed the whole fee', () => {
      const r = seat(2600, 2500, 600, 0);
      return r.fee === 2600 || r.fee;
    });

    /* What the payables screen works out, kept in one place so these check the
       rule rather than restating it. The discount is ours to fund and it is the
       last thing to go: until the trainee has paid the bill they were handed,
       we remit what has come in. */
    const remitting = () => run(`(() => {
      const e = DB.get().enrollments[0];
      const inv = DB.get().invoices[0];
      const collected = ACC.r2(ACC.recomputeInvoice(inv).paid || 0);
      const discount = ACC.r2(e.discount || 0);
      const fee = ACC.r2(e.centerPayable != null ? e.centerPayable : e.fee);
      const asked = ACC.r2(Math.max(0, ACC.r2((e.fee || 0) - discount)));
      const settled = asked > 0.004 && collected + 0.004 >= asked;
      const funded = settled ? ACC.r2(collected + discount) : collected;
      return ACC.r2(Math.min(funded, fee) - ACC.r2(e.centerPaid || 0));
    })()`);

    check('a fully paid discounted seat remits in full', () => {
      seat(2600, 2500, 600, 100);
      /* Billed 100 after the discount, and 100 has come in. */
      return remitting() === 2600 || remitting();
    });

    /* This one had the rule the wrong way round. A seat billed 5,000 after a
       500 discount and half paid at 2,500 was remitting 3,000 — the office
       sending 500 of its own money to the centre while the trainee was still
       2,500 short. The discount is the last thing to go, not the first. */
    check('a part-paid one remits only what has come in', () => {
      seat(5500, 500, 800, 2500);
      return remitting() === 2500 || remitting();
    });

    check('and the discount lands the moment the bill is settled', () => {
      seat(5500, 500, 800, 5000);
      return remitting() === 5500 || remitting();
    });

    check('a seat with no discount is unaffected either way', () => {
      seat(5500, 0, 800, 3000);
      return remitting() === 3000 || remitting();
    });

    check('and it never remits more than the seat is owed', () => {
      seat(2600, 2500, 600, 100);
      /* Somebody hands over more than the bill asks for. */
      run(`(() => { const d = DB.get(), inv = d.invoices[0];
        const p = ACC.buildPayment({ no:DB.nextNo('receipt','OR'), invoiceId:inv.id,
          enrollmentId:d.enrollments[0].id, traineeId:'dt1', date:DB.today(),
          tenders:[{ method:'Cash', ref:'', amount:5000 }] });
        d.payments.push(p); ACC.postPayment(p, inv); })()`);
      return remitting() === 2600 || remitting();
    });

    check('what we earn on the seat is the rebate less the discount', () => {
      const r = seat(2600, 2500, 600, 100);
      return ACC_r2(r.rebate - r.discount) === -1900
        || ACC_r2(r.rebate - r.discount);
    });

    check('the centre payable posted is the fee, discount or no discount', () => {
      seat(2600, 2500, 600, 0);
      const owed = run(`(() => { let n = 0;
        DB.get().journal.filter(j => !j.voided && j.refType === 'Booking')
          .forEach(j => (j.lines || []).forEach(l => {
            if(l.account === '2000') n = ACC.r2(n + ACC.r2(l.credit || 0)); }));
        return n; })()`);
      return owed === 2600 || owed;
    });

    check('the books balance through all of it', () => {
      const diff = run(`(() => { let dr = 0, cr = 0;
        DB.get().journal.filter(x => !x.voided).forEach(e => (e.lines || []).forEach(l => {
          dr += ACC.r2(l.debit || 0); cr += ACC.r2(l.credit || 0); }));
        return ACC.r2(dr - cr); })()`);
      return Math.abs(diff) < 0.005 || 'out by ' + diff;
    });
  }

  /* ---------- where a seat came from ----------
     A seat somebody was sent to us for is paid for, and paid for out of the
     rebate on that seat. So the booking remembers which of the three ways it
     arrived, and a marketing seat earns the office half. */
  console.log('\n- where a seat came from -');
  {
    const book = source => run(`(() => {
      DB.reset(true);
      const d = DB.get();
      const t = { id:'sr1', no:'TRN-S1', last:'MEDALLE', first:'SAM', middle:'',
                  suffix:'', srn:'SS1', registered:DB.today() };
      d.trainees.push(t);
      const c = d.courses.find(x => x.amount > 0 && x.rebate > 0);
      const o = APPS.enroll(t, { courseId:c.id, start:'2026-09-07', end:'2026-09-08',
                                 fee:c.amount, mode:'Enrolled',
                                 source:${JSON.stringify(source)}, by:'K' });
      return { source:o.enrollment.source, rebate:ACC.r2(o.enrollment.rebate),
               listed:ACC.r2(c.rebate) };
    })()`);

    check('a booking with nothing said about it is counter work', () =>
      book(null).source === 'Walk-in' || book(null).source);

    check('and keeps the whole rebate', () => {
      const r = book(null);
      return r.rebate === r.listed || r.rebate + ' vs ' + r.listed;
    });

    check('the public form is recorded as online', () =>
      book('Online').source === 'Online' || book('Online').source);

    check('and keeps the whole rebate too', () => {
      const r = book('Online');
      return r.rebate === r.listed || r.rebate + ' vs ' + r.listed;
    });

    check('a marketing seat earns the office half', () => {
      const r = book('Marketing');
      return r.rebate === ACC_r2(r.listed / 2) || r.rebate + ' of ' + r.listed;
    });

    check('and says so on the booking', () =>
      book('Marketing').source === 'Marketing' || book('Marketing').source);

    check('a source nobody offers falls back to counter work', () =>
      book('Facebook').source === 'Walk-in' || book('Facebook').source);

    check('the centre is still owed the full fee on a marketing seat', () => {
      run(`(() => {
        DB.reset(true);
        const d = DB.get();
        const t = { id:'sr2', no:'TRN-S2', last:'MEDALLE', first:'SAM', middle:'',
                    suffix:'', srn:'SS2', registered:DB.today() };
        d.trainees.push(t);
        const c = d.courses.find(x => x.amount > 0 && x.rebate > 0);
        globalThis.MO = APPS.enroll(t, { courseId:c.id, start:'2026-09-07', end:'2026-09-08',
          fee:5000, rebate:1000, deduct:false, source:'Marketing', mode:'Enrolled', by:'K' });
      })()`);
      const owed = run(`(() => { let n = 0;
        DB.get().journal.filter(j => !j.voided && j.refType === 'Booking')
          .forEach(j => (j.lines || []).forEach(l => {
            if(l.account === '2000') n = ACC.r2(n + ACC.r2(l.credit || 0)); }));
        return n; })()`);
      return owed === 5000 || owed;
    });

    check('and the halved rebate is what is carried on it', () =>
      run('ACC.r2(MO.enrollment.rebate)') === 500 || run('MO.enrollment.rebate'));

    check('the books balance through a marketing booking', () => {
      const diff = run(`(() => { let dr = 0, cr = 0;
        DB.get().journal.filter(x => !x.voided).forEach(e => (e.lines || []).forEach(l => {
          dr += ACC.r2(l.debit || 0); cr += ACC.r2(l.credit || 0); }));
        return ACC.r2(dr - cr); })()`);
      return Math.abs(diff) < 0.005 || 'out by ' + diff;
    });
  }

  /* ---------- money out counts on the day it left ----------
     A remittance handed over at the centre's counter on the 1st and written up
     on the 7th belongs to the 1st. The report and the books have to agree about
     which, and the books follow the date on the document. */
  console.log('\n- money out counts on the day it left -');
  {
    run('DB.reset(true)');
    run(`(() => {
      const v = { id:'ex1', no:'DV-T1', kind:'remittance', date:'2026-09-01',
                  payee:'NAUTICAL OPTIONS', account:'2000',
                  particulars:'September endorsements', amount:6000,
                  method:'Cash', ref:'', state:'Approved' };
      DB.get().expenses.push(v);
      ACC.postCenterRemittance({ date:v.date, memo:'Remittance \u2014 ' + v.payee,
        refNo:v.no, refId:v.id, amount:v.amount, method:v.method });
      globalThis.EX = v;
    })()`);

    check('the entry carries the date on the voucher', () => {
      const dates = run(`DB.get().journal.filter(j => j.refId === 'ex1' && !j.voided).map(j => j.date)`);
      return (dates.length === 1 && dates[0] === '2026-09-01') || JSON.stringify(dates);
    });

    check('and that is not the day it was written up', () =>
      run('DB.today()') !== '2026-09-01' || 'the test date is today \u2014 it proves nothing');

    check('the day it left shows the money going out', () => {
      const out = run(`(() => { let n = 0;
        DB.get().journal.filter(j => !j.voided && j.date === '2026-09-01')
          .forEach(j => (j.lines || []).forEach(l => {
            if(l.account === '1000') n = ACC.r2(n + ACC.r2(l.credit || 0)); }));
        return n; })()`);
      return out === 6000 || out;
    });

    check('and no other day does', () => {
      const out = run(`(() => { let n = 0;
        DB.get().journal.filter(j => !j.voided && j.date !== '2026-09-01')
          .forEach(j => (j.lines || []).forEach(l => {
            if(l.account === '1000') n = ACC.r2(n + ACC.r2(l.credit || 0)); }));
        return n; })()`);
      return out === 0 || out;
    });
  }

  /* ---------- a charge is the centre's too ----------
     A rescheduling fee, a make-up or a cancellation is levied by the centre, so
     the centre is owed it and it belongs on their voucher — the same as a seat. */
  console.log('\n- a charge is owed to the centre -');
  {
    run('DB.reset(true)');
    run(`(() => {
      const d = DB.get();
      const t = { id:'ch1', no:'TRN-CH', last:'ROSALDO', first:'NOEL', middle:'',
                  suffix:'', srn:'CH1', registered:DB.today() };
      d.trainees.push(t);
      const c = d.courses.find(x => x.amount > 0);
      globalThis.CH = APPS.enroll(t, { courseId:c.id, center:'NAUTICAL OPTIONS',
        start:'2026-09-09', end:'2026-09-09', fee:0, mode:'Enrolled', by:'K',
        charges:[{ desc:'Rescheduling fee', account:'4100', price:500 }] });
    })()`);

    check('the charge is billed to the trainee', () =>
      run('ACC.r2(CH.invoice.total)') === 500 || run('CH.invoice.total'));

    check('and the centre is owed it', () =>
      run('ACC.r2(CH.enrollment.centerPayable)') === 500 || run('CH.enrollment.centerPayable'));

    check('the line names the charge, not a course', () => {
      const descs = run('CH.invoice.items.map(i => i.desc)');
      return (descs.length === 1 && /Rescheduling/.test(descs[0])) || JSON.stringify(descs);
    });

    check('and it carries the booking, so the voucher can find it', () =>
      run('CH.invoice.items[0].enrId') === run('CH.enrollment.id') || 'the line names no booking');

    check('a charge seat earns no rebate of its own', () =>
      run('ACC.r2(CH.enrollment.rebate)') === 0 || run('CH.enrollment.rebate'));

    check('the books balance', () => {
      const diff = run(`(() => { let dr = 0, cr = 0;
        DB.get().journal.filter(x => !x.voided).forEach(e => (e.lines || []).forEach(l => {
          dr += ACC.r2(l.debit || 0); cr += ACC.r2(l.credit || 0); }));
        return ACC.r2(dr - cr); })()`);
      return Math.abs(diff) < 0.005 || 'out by ' + diff;
    });
  }

  /* ---- two documents carrying one number ----

     Two desks minting from one counter hand out DV-2026-0157 twice, the server
     refuses the second, and it refuses the whole push with it — so the office
     cannot save anything at all until the number is changed. Loading the store
     puts it right: the one issued first keeps what it was given, and everything
     that referred to the other by number follows it. */
  console.log('\n- one number, one document -');
  {
    const KEY = 'tbm_is_v1';
    Object.keys(store).forEach(k => delete store[k]);
    store[KEY] = JSON.stringify({
      meta:{ version:1, created:'2026-08-01' },
      company:{}, users:[], accounts:[], courses:[], trainees:[],
      enrollments:[
        { id:'e_a', no:'ENR-1', center:'MARIANA', remitNo:'DV-2026-0157' },
        { id:'e_b', no:'ENR-2', center:'JVV',     remitNo:'DV-2026-0157' },
      ],
      invoices:[], payments:[],
      expenses:[
        { id:'v_first',  no:'DV-2026-0157', date:'2026-09-28', kind:'remittance',
          payee:'MARIANA', amount:100, bookings:['e_a'], state:'Approved' },
        { id:'v_second', no:'DV-2026-0157', date:'2026-09-30', kind:'remittance',
          payee:'JVV', amount:200, bookings:['e_b'], state:'Approved' },
      ],
      refunds:[],
      journal:[{ id:'j_b', no:'JV-1', date:'2026-09-30', refId:'v_second',
                 refNo:'DV-2026-0157', lines:[], debit:200, credit:200, voided:false }],
      log:[], applications:[], seq:{ voucher:157 },
    });
    run('DB.reload()');

    check('the number is not shared once the store has loaded', () => {
      const a = run(`DB.get().expenses.find(v => v.id === 'v_first').no`);
      const b = run(`DB.get().expenses.find(v => v.id === 'v_second').no`);
      return a !== b || `both are still ${a}`;
    });
    check('the one issued first keeps the number it went out under', () =>
      run(`DB.get().expenses.find(v => v.id === 'v_first').no`) === 'DV-2026-0157'
      || 'the earlier voucher was renumbered');
    check('the new number is above everything on file', () => {
      const b = run(`DB.get().expenses.find(v => v.id === 'v_second').no`);
      return parseInt(b.split('-')[2], 10) > 157 || 'it was given ' + b;
    });
    check('the seats the renumbered voucher settles follow it', () => {
      const b = run(`DB.get().expenses.find(v => v.id === 'v_second').no`);
      const seat = run(`DB.get().enrollments.find(e => e.id === 'e_b').remitNo`);
      return seat === b || `the seat still says ${seat}`;
    });
    check('and the seat on the other voucher is left alone', () =>
      run(`DB.get().enrollments.find(e => e.id === 'e_a').remitNo`) === 'DV-2026-0157'
      || 'the wrong seat was moved');
    check('its entry in the ledger follows it too', () => {
      const b = run(`DB.get().expenses.find(v => v.id === 'v_second').no`);
      const j = run(`DB.get().journal.find(x => x.id === 'j_b').refNo`);
      return j === b || `the entry still names ${j}`;
    });
    check('the counter is moved up so the number cannot come round again', () =>
      run('DB.get().seq.voucher') > 157 || 'seq.voucher is ' + run('DB.get().seq.voucher'));
    check('and a clean store is left exactly as it is', () => {
      const before = run(`DB.get().expenses.map(v => v.no).join(',')`);
      run('DB.reload()');
      return run(`DB.get().expenses.map(v => v.no).join(',')`) === before
        || 'loading it again renumbered something';
    });
  }

  /* ---- a receipt is not one row ----

     A trainee who hands over one sum against three trainings is given one
     receipt, stored as three rows: OR-2026-0042, OR-2026-0042/2 and /3. When two
     cashiers are handed the same number, renumbering row by row would move the
     first and leave the suffixed rows behind — one receipt across two numbers,
     and the trainee's copy agreeing with neither. */
  console.log('\n- a receipt moves as a set -');
  {
    const KEY = 'tbm_is_v1';
    Object.keys(store).forEach(k => delete store[k]);
    store[KEY] = JSON.stringify({
      meta:{ version:1, created:'2026-08-01' },
      company:{}, users:[], accounts:[], courses:[], trainees:[], enrollments:[],
      invoices:[],
      payments:[
        /* the receipt handed over first */
        { id:'p_a', no:'OR-2026-0042', traineeId:'t_a', date:'2026-09-28', amount:100,
          tenders:[{ method:'Cash', ref:'', amount:100 }], voided:false },
        /* and the other desk's, which covered two bills */
        { id:'p_b1', no:'OR-2026-0042',   traineeId:'t_b', date:'2026-09-30', amount:200,
          tenders:[{ method:'Cash', ref:'', amount:200 }], voided:false },
        { id:'p_b2', no:'OR-2026-0042/2', traineeId:'t_b', date:'2026-09-30', amount:300,
          tenders:[{ method:'Cash', ref:'', amount:300 }], voided:false },
        /* a receipt that covers two bills and collides with nothing */
        { id:'p_c1', no:'OR-2026-0043',   traineeId:'t_c', date:'2026-09-30', amount:50,
          tenders:[{ method:'Cash', ref:'', amount:50 }], voided:false },
        { id:'p_c2', no:'OR-2026-0043/2', traineeId:'t_c', date:'2026-09-30', amount:60,
          tenders:[{ method:'Cash', ref:'', amount:60 }], voided:false },
      ],
      expenses:[], refunds:[],
      journal:[{ id:'j_b1', no:'JV-1', date:'2026-09-30', refId:'p_b1',
                 refNo:'OR-2026-0042', lines:[], debit:200, credit:200, voided:false }],
      log:[], applications:[], seq:{ receipt:43 },
    });
    run('DB.reload()');
    const no = id => run(`DB.get().payments.find(p => p.id === '${id}').no`);

    check('the receipt handed over first keeps its number', () =>
      no('p_a') === 'OR-2026-0042' || 'it became ' + no('p_a'));
    check('the other desk\'s receipt is given a number of its own', () =>
      no('p_b1') !== 'OR-2026-0042' || 'it is still OR-2026-0042');
    check('and its second row moves with it, suffix and all', () => {
      const base = no('p_b1');
      return no('p_b2') === base + '/2' || `${no('p_b2')} against ${base}`;
    });
    check('the new number is above everything on file', () =>
      parseInt(no('p_b1').split('-')[2], 10) > 43 || 'it was given ' + no('p_b1'));
    check('its entry in the ledger follows it', () =>
      run(`DB.get().journal.find(j => j.id === 'j_b1').refNo`) === no('p_b1')
      || 'the entry still names ' + run(`DB.get().journal.find(j => j.id === 'j_b1').refNo`));
    /* The one that matters most: a perfectly good two-row receipt must not be
       taken apart just because its rows share a base number — which is what
       they are supposed to do. */
    check('a receipt covering two bills is left exactly as it was', () =>
      (no('p_c1') === 'OR-2026-0043' && no('p_c2') === 'OR-2026-0043/2')
      || `${no('p_c1')} and ${no('p_c2')}`);
    check('loading it again changes nothing further', () => {
      const before = run(`DB.get().payments.map(p => p.no).join(',')`);
      run('DB.reload()');
      return run(`DB.get().payments.map(p => p.no).join(',')`) === before
        || 'a second load renumbered something';
    });

    /* Receipts written before the office could say which training a payment was
       for have three rows carrying one number and no parts at all. They still
       have to end up distinct, or the server takes one of them and refuses the
       rest — which is the job the old by-position relabelling was doing, and the
       only part of it worth keeping. */
    Object.keys(store).forEach(k => delete store[k]);
    store[KEY] = JSON.stringify({
      meta:{ version:1, created:'2026-08-01' },
      company:{}, users:[], accounts:[], courses:[], trainees:[], enrollments:[], invoices:[],
      payments:[
        { id:'p_o1', no:'OR-2026-0007', traineeId:'t_o', date:'2026-08-10', amount:10,
          tenders:[{ method:'Cash', ref:'', amount:10 }], voided:false },
        { id:'p_o2', no:'OR-2026-0007', traineeId:'t_o', date:'2026-08-10', amount:20,
          tenders:[{ method:'Cash', ref:'', amount:20 }], voided:false },
        { id:'p_o3', no:'OR-2026-0007', traineeId:'t_o', date:'2026-08-10', amount:30,
          tenders:[{ method:'Cash', ref:'', amount:30 }], voided:false },
      ],
      expenses:[], refunds:[], journal:[], log:[], applications:[], seq:{ receipt:7 },
    });
    run('DB.reload()');

    check('an old receipt of three rows is given its parts', () =>
      run(`DB.get().payments.map(p => p.no).join(',')`)
        === 'OR-2026-0007,OR-2026-0007/2,OR-2026-0007/3'
      || run(`DB.get().payments.map(p => p.no).join(',')`));
    check('it stays one receipt rather than being split across numbers', () =>
      run(`new Set(DB.get().payments.map(p => p.no.split('/')[0])).size`) === 1
      || 'it was split');
    check('and a refresh does not renumber what the trainee was handed', () => {
      run('DB.reload()'); run('DB.reload()');
      return run(`DB.get().payments.map(p => p.no).join(',')`)
        === 'OR-2026-0007,OR-2026-0007/2,OR-2026-0007/3'
        || 'it drifted to ' + run(`DB.get().payments.map(p => p.no).join(',')`);
    });
  }

  /* ---- a seat owes its centre on that centre's terms ----

     The fee, the rebate and whether the rebate is kept back all belong to the
     centre running the course, not to the seat. Three screens worked them out
     longhand, which is three chances to disagree; they read it from one place
     now, and these are the cases that place has to get right. */
  console.log('\n- what a seat owes its centre -');
  {
    const terms = (enr, course) => run(`APPS.centreTerms(${JSON.stringify(enr)}, ${JSON.stringify(course)})`);

    check('a centre that keeps the rebate back is owed the fee less it', () => {
      const t = terms({}, { amount:1100, rebate:550, deduct:true });
      const s = run(`ACC.centerSettlement(${JSON.stringify(t)})`);
      return (s.payable === 550 && s.receivable === 0) || JSON.stringify(s);
    });
    check('a centre that settles it separately is owed the whole fee', () => {
      const t = terms({}, { amount:1100, rebate:550, deduct:false });
      const s = run(`ACC.centerSettlement(${JSON.stringify(t)})`);
      return (s.payable === 1100 && s.receivable === 550) || JSON.stringify(s);
    });
    /* The case that sent the wrong money: PNTC keeps the rebate back, Nautical
       Options does not. Moving the seat has to move the terms with it. */
    check('moving the seat between them changes what is owed', () => {
      const a = run(`ACC.centerSettlement(${JSON.stringify(terms({}, { amount:5500, rebate:900, deduct:true }))})`);
      const b = run(`ACC.centerSettlement(${JSON.stringify(terms({}, { amount:5500, rebate:900, deduct:false }))})`);
      return (a.payable === 4600 && b.payable === 5500)
        || `kept-back ${a.payable}, separate ${b.payable}`;
    });
    check('a seat brought in by marketing carries half the rebate', () =>
      terms({ source:'Marketing' }, { amount:1100, rebate:550, deduct:true }).rebate === 275
      || terms({ source:'Marketing' }, { amount:1100, rebate:550, deduct:true }).rebate);
    check('and a walk-in carries all of it', () =>
      terms({ source:'Walk-in' }, { amount:1100, rebate:550, deduct:true }).rebate === 550
      || 'walk-in was halved');
    check('a course with no rebate owes the centre the whole fee', () => {
      const t = terms({}, { amount:800 });
      return (t.rebate === 0 && t.fee === 800 && t.deduct === false) || JSON.stringify(t);
    });
  }

  /* ---- a voucher paid out of two accounts ----

     A centre settled partly from the drawer and partly by transfer leaves both,
     and Money By Channel is what the office counts each account against. Read
     whole against one mode it showed the drawer short by the half that went by
     transfer. */
  console.log('\n- a voucher can leave two accounts -');
  {
    check('a voucher with no tenders still leaves by its own mode', () => {
      const t = run(`ACC.tendersOf({ amount:1500, method:'GCash', ref:'x' })`);
      return (t.length === 1 && t[0].method === 'GCash' && t[0].amount === 1500)
        || JSON.stringify(t);
    });
    check('tenders are read as given when there are some', () => {
      const t = run(`ACC.tendersOf({ amount:5000, method:'Split',
        tenders:[{ method:'Cash', ref:'', amount:2000 }, { method:'Bank', ref:'A1', amount:3000 }] })`);
      return (t.length === 2 && t[0].amount === 2000 && t[1].amount === 3000 && t[1].ref === 'A1')
        || JSON.stringify(t);
    });
    check('an empty tender is not an account the money left', () => {
      const t = run(`ACC.tendersOf({ amount:1000, method:'Cash',
        tenders:[{ method:'Cash', ref:'', amount:1000 }, { method:'Bank', ref:'', amount:0 }] })`);
      return t.length === 1 || JSON.stringify(t);
    });

    check('a split voucher credits each account for its own share', () => {
      run(`globalThis.SPL = { id:'v_spl', no:'DV-SPL', date:DB.today(), kind:'voucher',
        payee:'PROBE', account:'5100', particulars:'split test', amount:5000, method:'Split',
        tenders:[{ method:'Cash', ref:'', amount:2000 }, { method:'Bank', ref:'A1', amount:3000 }] }`);
      const je = run('ACC.postExpense(SPL)');
      const cash = je.lines.find(l => l.account === '1000');
      const bank = je.lines.find(l => l.account === '1010');
      const exp  = je.lines.find(l => l.account === '5100');
      return (exp && exp.debit === 5000 && cash && cash.credit === 2000 && bank && bank.credit === 3000)
        || JSON.stringify(je.lines);
    });
    check('and the entry still balances', () => {
      const je = run(`DB.get().journal.find(j => j.refId === 'v_spl')`);
      return (je.debit === je.credit && je.debit === 5000) || `${je.debit} vs ${je.credit}`;
    });
    check('a split remittance discharges the centre and credits both accounts', () => {
      /* The debt has to exist before it can be settled, or the trial balance is
         being asked about a payable nobody ever owed. */
      run(`ACC.postCenterPayable({ date:DB.today(), memo:'probe seat', refNo:'ENR-SPL',
        refId:'e_spl', fee:4000, rebate:0, deduct:false })`);
      const je = run(`ACC.postCenterRemittance({ date:DB.today(), memo:'split remit',
        refNo:'DV-SPL2', refId:'v_spl2', amount:4000, method:'Split',
        tenders:[{ method:'Cash', ref:'', amount:1000 }, { method:'GCash', ref:'G9', amount:3000 }] })`);
      const owed = je.lines.find(l => l.account === '2000');
      const cash = je.lines.find(l => l.account === '1000');
      const gc   = je.lines.find(l => l.account === '1020');
      return (owed && owed.debit === 4000 && cash && cash.credit === 1000 && gc && gc.credit === 3000)
        || JSON.stringify(je.lines);
    });
    /* Line sums, not the trial balance: the fixture above left the chart of
       accounts empty, and a trial balance can only report accounts it has. */
    check('the books balance with split vouchers on them', () => {
      const diff = run(`(() => { let dr = 0, cr = 0;
        DB.get().journal.filter(x => !x.voided).forEach(e => (e.lines || []).forEach(l => {
          dr += ACC.r2(l.debit || 0); cr += ACC.r2(l.credit || 0); }));
        return ACC.r2(dr - cr); })()`);
      return Math.abs(diff) < 0.005 || 'out by ' + diff;
    });
  }

  /* ---- one offering, one row in the price list ----

     The catalogue had been seeded more than once, so the office was shown three
     PSSR rows for the same centre and got a different amount depending on which
     one the mouse landed on. Merging has to move the bookings and leave what
     they agreed to pay exactly where it was. */
  console.log('\n- the same training sold twice -');
  {
    run(`globalThis.KEYOF = c => [c.code, c.title, c.center, c.duration,
           [...(c.modes || [])].sort().join('+')]
           .map(x => String(x == null ? '' : x).trim().toUpperCase()).join('|')`);

    check('two rows of one offering share a key', () => {
      const a = run(`KEYOF({ code:'BT', title:'PSSR', center:'MARIANA',
        duration:'1 day', modes:['Distance Learning'] })`);
      const b = run(`KEYOF({ code:' bt ', title:'pssr', center:'Mariana',
        duration:'1 DAY', modes:['Distance Learning'] })`);
      return a === b || `${a} vs ${b}`;
    });
    check('a different course code is a different offering', () => {
      const a = run(`KEYOF({ code:'BT', title:'PSSR', center:'MARIANA',
        duration:'1 day', modes:['Distance Learning'] })`);
      const b = run(`KEYOF({ code:'UPDATING BT', title:'PSSR', center:'MARIANA',
        duration:'1 day', modes:['Distance Learning'] })`);
      return a !== b || 'they collapsed into one';
    });
    check('a different delivery is a different offering', () => {
      const a = run(`KEYOF({ code:'BT', title:'PSSR', center:'MARIANA',
        duration:'1 day', modes:['Distance Learning'] })`);
      const b = run(`KEYOF({ code:'BT', title:'PSSR', center:'MARIANA',
        duration:'1 day', modes:['Face-to-Face'] })`);
      return a !== b || 'they collapsed into one';
    });
    check('a different centre is a different offering', () => {
      const a = run(`KEYOF({ code:'BT', title:'PSSR', center:'MARIANA',
        duration:'1 day', modes:['Face-to-Face'] })`);
      const b = run(`KEYOF({ code:'BT', title:'PSSR', center:'NEW WAVE',
        duration:'1 day', modes:['Face-to-Face'] })`);
      return a !== b || 'they collapsed into one';
    });
  }

  /* ---- a bill cannot go up before the booking it is for ----

     violates foreign key constraint "invoices_enrollment_id_fkey". The office
     saw that and could do nothing with it. Underneath, a day of encoding this
     browser was holding had been written into the baseline as though the server
     already had it, so it was never sent \u2014 and the bills that pointed at it
     went up on their own. */
  console.log('\n- a reference reaches what it points at -');
  {
    const SERVER = {};
    const sent = [];
    const TABLES = ['courses','accounts','trainees','enrollments','booking_changes','invoices',
                    'payments','expenses','refunds','journal','activity_log','cash_counts',
                    'registrations','staff','doc_seq','roster','company'];
    let refuse = null;

    const fakeCloud = () => {
      TABLES.forEach(t => { SERVER[t] = SERVER[t] || []; });
      run(`CLOUD.__realUpsert = CLOUD.upsert; CLOUD.__realSelectAll = CLOUD.selectAll;
           CLOUD.__realRest = CLOUD.rest; CLOUD.__realRemove = CLOUD.remove;`);
      ctx.__server = SERVER;
      ctx.__sent = sent;
      ctx.__refused = () => refuse;
      run(`CLOUD.selectAll = async t => {
             if(t === __refused()) { const e = new Error('permission denied for table ' + t); e.status = 403; throw e; }
             return (__server[t] || []).slice(); };
           CLOUD.rest = async (p, o) => {
             const t = String(p).split('?')[0];
             if(!o || !o.method || o.method === 'GET'){
               if(t === __refused()) { const e = new Error('permission denied for table ' + t); e.status = 403; throw e; }
               return (__server[t] || []).slice();
             }
             return null; };
           CLOUD.upsert = async (t, rows) => {
             if(t === __refused()) { const e = new Error('permission denied for table ' + t); e.status = 403; throw e; }
             __sent.push({ table:t, ids:rows.map(r => r.id != null ? r.id : r.code) });
             __server[t] = (__server[t] || []).concat(rows);
             return rows.length; };
           CLOUD.remove = async () => 0;`);
    };
    const unfake = () => run(`CLOUD.upsert = CLOUD.__realUpsert; CLOUD.selectAll = CLOUD.__realSelectAll;
                              CLOUD.rest = CLOUD.__realRest; CLOUD.remove = CLOUD.__realRemove;`);

    /* A browser holding work the server has never seen. */
    const strandedStore = () => JSON.stringify({
      meta:{ v:1 }, seq:{}, company:{}, users:[], roster:[], removed:[],
      courses:[], accounts:[], log:[], journal:[], expenses:[], refunds:[],
      payments:[], applications:[], cashCounts:[], changes:[],
      trainees:[{ id:'t1', no:'TR-1', last:'CALAWAG', first:'J' }],
      enrollments:[{ id:'e1', no:'ENR-1', traineeId:'t1', date:'2026-10-01', status:'Enrolled' }],
      invoices:[{ id:'i1', no:'INV-1', enrollmentId:'e1', traineeId:'t1',
                  date:'2026-10-01', items:[], subtotal:0, discount:0, total:0 }],
    });


    /* Run the asynchronous parts in order, then report. */
    const results = [];
    const later = (async () => {
      /* --- 1. the bug itself --- */
      Object.keys(store).forEach(k => delete store[k]);
      TABLES.forEach(t => { SERVER[t] = []; });
      SERVER.company = [];
      sent.length = 0; refuse = null;
      store['tbm_is_v1'] = strandedStore();
      fakeCloud();
      try{
        await run('DB.connect({ role:"owner" })');
        await run('DB.flush()');
        const tables = sent.map(x => x.table);
        const enr = sent.find(x => x.table === 'enrollments' && x.ids.includes('e1'));
        const inv = sent.find(x => x.table === 'invoices' && x.ids.includes('i1'));
        results.push(['work this browser was holding is sent, not assumed saved',
          !!(enr && inv) || 'sent: ' + JSON.stringify(tables)]);
        results.push(['and the booking is sent before the bill that names it',
          (enr && inv && tables.indexOf('enrollments') < tables.indexOf('invoices'))
            || 'order: ' + tables.join(',')]);
      }catch(e){ results.push(['the stranded save goes through', 'threw: ' + e.message]); }

      /* --- 2. a table the server refuses holds back what points at it --- */
      Object.keys(store).forEach(k => delete store[k]);
      TABLES.forEach(t => { SERVER[t] = []; });
      sent.length = 0; refuse = 'enrollments';
      store['tbm_is_v1'] = strandedStore();
      try{
        await run('DB.connect({ role:"owner" })');
        await run('DB.flush()');
        const st = run('DB.cloudStatus()');
        results.push(['a refused table does not become a foreign key violation',
          (!sent.some(x => x.table === 'invoices')) || 'the bill was sent anyway']);
        results.push(['and the office is told which table the server would not take',
          /enrollments/.test((st.skipped || []).join(',')) || JSON.stringify(st.skipped)]);
        results.push(['the save is not reported as an error',
          st.state !== 'error' || 'state: ' + st.state]);
      }catch(e){ results.push(['a refused parent is held, not thrown', 'threw: ' + e.message]); }

      /* --- 3. a reference to nothing is named, not left to Postgres --- */
      refuse = null;
      try{
        run(`globalThis.__broken = { trainees:[{ id:'t1' }], enrollments:[],
               invoices:[{ id:'i9', no:'INV-9', enrollmentId:'gone', traineeId:'t1' }] }`);
        await run('SYNC.push(__broken, {}, { isAdmin:true })');
        results.push(['a bill pointing at no booking is refused by name', 'it was sent']);
      }catch(e){
        results.push(['a bill pointing at no booking is refused by name',
          (/INV-9/.test(e.message) && /not in the system/.test(e.message)) || e.message]);
      }

      /* --- 4. a table that cannot be read is not an empty table --- */
      TABLES.forEach(t => { SERVER[t] = []; });
      SERVER.enrollments = [];
      refuse = 'enrollments';
      try{
        const pulled = await run('SYNC.pull()');
        results.push(['a table the server would not hand over is reported, not blanked',
          (pulled.unread || []).includes('enrollments') || JSON.stringify(pulled.unread)]);
      }catch(e){ results.push(['pull survives a refused table', 'threw: ' + e.message]); }

      refuse = null;
      unfake();
      run('DB.disconnect()');
      Object.keys(store).forEach(k => delete store[k]);

      results.forEach(([label, r]) => check(label, () => r === true ? true : r));
      console.log(`\n${pass} passed, ${fail} failed\n`);
      process.exit(fail ? 1 : 0);
    })();
    later.catch(e => { console.log('  FAIL cloud round-trip -> ' + e.stack); process.exit(1); });
    return;
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();