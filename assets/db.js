/* db.js — persistence layer, schema and seed data.
   Everything lives in localStorage under one key so backup/restore is a single JSON blob. */

const DB = (() => {
  const KEY = 'tbm_is_v1';
  /* Two different things, and they were sharing a name.

     SALVAGE is a store that would not parse — a genuine fault, rare, and worth
     shouting about.

     SNAPSHOT is the copy taken before this browser hands its records to the
     server. That is routine: it happens on every sign-in. Filing it under
     "unreadable" meant twelve ordinary safety copies were reported to the
     office as twelve corrupted stores, dated 1970 because the timestamp did
     not parse, and none of them ever cleared. At 75KB each they were also on
     their way to filling the browser's storage, which is what causes the save
     failures this copy exists to protect against. */
  const SALVAGE  = 'tbm_is_v1.unreadable.';
  const SNAPSHOT = 'tbm_is_v1.snapshot.';
  /* Enough to cover a bad afternoon, not enough to fill the drawer. */
  const KEEP_SNAPSHOTS = 3;
  let data = null;

  /* ---------- Chart of accounts ----------
     `nature` decides which side increases the account, and drives the trial balance. */
  const COA = [
    { code:'1000', name:'Cash on Hand',            type:'Asset',     nature:'debit'  },
    { code:'1010', name:'Cash in Bank',            type:'Asset',     nature:'debit'  },
    { code:'1020', name:'GCash Wallet',             type:'Asset',     nature:'debit'  },
    { code:'1200', name:'Accounts Receivable',     type:'Asset',     nature:'debit'  },
    { code:'1250', name:'Rebates Receivable',      type:'Asset',     nature:'debit'  },
    { code:'2000', name:'Payable to Training Centers', type:'Liability', nature:'credit' },
    { code:'2200', name:'Unearned Training Fees',  type:'Liability', nature:'credit' },

    { code:'3000', name:"Owner's Equity",          type:'Equity',    nature:'credit' },
    { code:'4000', name:'Training Fees Revenue',   type:'Revenue',   nature:'credit' },
    { code:'4100', name:'Assessment & Other Fees', type:'Revenue',   nature:'credit' },
    { code:'4200', name:'Rebate Income',           type:'Revenue',   nature:'credit' },
    /* Money handed over beyond what the bill asked for. Kept, and kept in its
       own line so the month's sales can be read without it. */
    { code:'4300', name:'Overpayments',            type:'Revenue',   nature:'credit' },
    { code:'4900', name:'Discounts Given',         type:'Revenue',   nature:'debit'  }, // contra-revenue
    /* 5050 is not a category anybody picks: a seat at a center is charged here
       automatically when the booking is made, and settled from the Payables
       tab. It is a system account and the voucher form leaves it out. */
    { code:'5050', name:'Training Center Fees',    type:'Expense',   nature:'debit'  },
    /* What a disbursement voucher may be charged to. The admin maintains this
       list in Settings — these four are where the office starts. */
    { code:'5100', name:'Office Supplies',         type:'Expense',   nature:'debit'  },
    { code:'5200', name:'Salary / Wages',          type:'Expense',   nature:'debit'  },
    { code:'5300', name:'Government',              type:'Expense',   nature:'debit'  },
    { code:'5400', name:'Food and Drinks',         type:'Expense',   nature:'debit'  },
    /* What is paid to whoever brought a trainee in. It is charged per seat, so
       it is posted from the Marketing tab rather than picked on a blank voucher
       — but it is an ordinary expense once it is out. */
    { code:'5500', name:'Marketing Referral Fees',  type:'Expense',   nature:'debit'  },
    /* Money handed back that the books did not say was owed — a seafarer sent
       home, a run the centre closed, a decision taken at the counter. An
       overpayment returned comes out of 4300 and a cancelled booking out of
       1200, because that is where those sums were sitting; this is for the rest,
       which was never sitting anywhere. It is an expense: money out, for no
       goods and no service. */
    { code:'5600', name:'Refunds & Goodwill',        type:'Expense',   nature:'debit'  },
  ];

  /* Accounts the system posts to itself. The admin may rename these but not
     delete them: remove one and a booking, a remittance or a refund would have
     nowhere to land. */
  const SYSTEM_ACCOUNTS = ['1000','1010','1020','1200','1250','2000','4000','4100','4200','4300','4900','5050','5600'];


  /* Accounts are maintained by the admin in Settings. `code` is the sign-in
     password. It is stored in clear text because this build has no server to
     hash against and no session to protect — anyone who can open the browser's
     local storage can read every record anyway. Moving the store to a backend
     is what makes these worth hashing; until then the password is a way of
     keeping the wrong desk out of the wrong screen, not a security boundary. */
  const USERS = [
    /* There are no passwords here any more, and that is the point. This file is
       served to anyone who opens the site, so for as long as sign-in compared
       what was typed against a string on this list, the passwords were public —
       there was no version of that arrangement which was not.

       Supabase Auth holds them now. What is left is the office's own roster in
       the shape the screens expect, used before anybody has signed in and as
       the fallback when the network is not there. The real list is tbm.staff,
       pulled down at sign-in, and it replaces this one. */
    { id:'u1', name:'Kyla Esguerra', role:'owner',
      initials:'KE', email:'kyla.esguerra24@gmail.com' },
    { id:'u4', name:'Kate Esguerra', role:'admin',
      initials:'KA', email:'pkmesguerra.ph@gmail.com' },
    { id:'u2', name:'Jocelyn Eala',  role:'frontdesk',
      initials:'JE', email:'ealajocelyn.qaplamaritime@gmail.com' },
  ];

  /* What each role is called on screen. The key is what the code checks and
     what a stored account carries; this is what a person reads, and "frontdesk"
     is not a job anybody at this office would say they do. */
  const ROLE_LABEL = {
    owner:      'Admin & Accounting',
    admin:      'Admin',
    frontdesk:  'Registration & Cashier',
    accounting: 'Accounting',
  };
  const roleName = r => ROLE_LABEL[r] || r;

  /* Which modules each role may open. Admin sees everything. */
  const PERMS = {
    /* The admin maintains the price list and the accounts but does not work the
       journal — that is accounting's screen, and two people posting entries by
       hand into the same ledger is how a ledger stops being trustworthy. */
    /* Admin and accounting in one person. It exists because the plain admin
       role deliberately has no ledger — two people posting entries by hand into
       the same journal is how a journal stops being trustworthy — and somebody
       who does both jobs needs the one screen the other admins do not get. */
    owner:      ['dashboard','daily','trainees','courses','enrollments','sales','invoices','payments','reconcile','payables','refunds','expenses','payroll','approvals','ledger','reports','settings'],
    admin:      ['dashboard','daily','trainees','courses','enrollments','sales','invoices','payments','reconcile','payables','refunds','expenses','payroll','approvals','reports','settings'],
    /* Registration and the cash window are one job at this office — the same
       person takes the enrollment and then takes the money for it — so they are
       one role rather than two accounts to sign in and out of between a
       trainee's two sentences. There were once spare registrar and cashier
       roles as well; nobody was ever on them, and three names for one desk is
       three chances to give somebody the wrong one.
       It does not touch the course list: prices and rebates are the admin's. */
    /* Centre payables and disbursements are on this list because the desk is
       the one that knows a centre has been paid and that the courier has been
       settled. Seeing them and deciding them are still different jobs: raising
       a voucher is a request, and approving it — the moment money counts as
       gone — remains the admin's, as does voiding one. */
    frontdesk:  ['dashboard','daily','trainees','enrollments','invoices','payments','payables','expenses','refunds','reports'],
    accounting: ['dashboard','daily','sales','invoices','payments','reconcile','payables','refunds','expenses','approvals','ledger','reports','settings'],
  };

  const DEFAULT_COMPANY = {
    name:'TB - MARITIME TRAINING AND ASSESSMENT ENDORSEMENT',
    address:'9th Flr. GLC Bldg., T.M. Kalaw, Ermita, Manila',
    contact:'0985 804 4310  •  tarabarkomaritime@gmail.com',
    tin:'009-482-771-000',
    /* Shown under the contact line on every document. */
    tradeName:'by QMCS',
    /* One line per row when displayed. Editable in Settings so the office can
       change them without a code change. */
    hours:'Monday to Friday, 8:00 AM – 5:00 PM\nSaturday, 8:00 AM – 5:00 PM',
    /* Where an applicant sends the screenshot of their submitted enrollment.
       Left blank on purpose — the acknowledgement then reads "our page" rather
       than naming somewhere that does not exist. Fill it in under Settings. */
    page:'',
    /* Documents the applicant sends in along with that screenshot, one per line.
       Listed on the acknowledgement so a single screenshot captures both the
       enrollment and what still has to follow it. Editable in Settings. */
    requirements:[
      'Basic Training Certificate / COP',
      'Any Government Valid ID',
      'Medical PEME Format',
      '2x2 Photo',
      'SRN Screenshot',
    ].join('\n'),
    /* Modes of payment the cashier may accept, and where each one's money
       lands. Maintained by the admin in Settings. */
    methods:[
      { name:'Cash',  account:'1000', ref:false },
      { name:'GCash', account:'1020', ref:true  },
      { name:'Bank',  account:'1010', ref:true  },
    ],
    /* Chargeable items offered as tick-boxes when billing a booking. The three
       here come out of the terms and conditions. */
    addons:[
      { desc:'Rescheduling fee',  account:'4100', price:500 },
      { desc:'Make-up class fee', account:'4100', price:800 },
      { desc:'Cancellation fee',  account:'4100', price:500 },
    ],
    fiscalYear:new Date().getFullYear(),
  };

  /* ---------- delivery ----------
     Four ways a course is delivered, and no others. The price matrix the
     catalogue was imported from used its own spellings and mixed in things that
     are not a delivery at all, so everything is folded into this list on the way
     in — once at seed time, once on migration — and the course form only offers
     these four.

     "Blended" is not one of them. It means part in a classroom and part not, so
     it maps to both of the deliveries it is made of rather than being dropped.
     "With/without accommodation" is a boarding arrangement, not a delivery, and
     moves to the course's options. */
  const DELIVERY = ['Face-to-Face','Module','Distance Learning','Non-Appearance'];

  const DELIVERY_ALIAS = {
    'face to face':['Face-to-Face'], 'face-to-face':['Face-to-Face'], 'f2f':['Face-to-Face'],
    'module':['Module'], 'modular':['Module'],
    'distance learning':['Distance Learning'], 'distance-learning':['Distance Learning'],
    'online':['Distance Learning'], 'distance':['Distance Learning'],
    'non-appearance':['Non-Appearance'], 'non appearance':['Non-Appearance'],
    'nonappearance':['Non-Appearance'], 'no appearance':['Non-Appearance'],
    'blended':['Face-to-Face','Distance Learning'],
  };
  const isBoarding = v => /accommodation/i.test(String(v));

  /* ---------- lists the office maintains itself ----------
     Every one of these used to be a fixed array in the source, which meant a
     rank this office actually hires for could only be added by editing
     JavaScript. They are defaults now, not the law: whatever is saved under
     company.lists wins, and the same shape as ACC.methods() so there is one
     pattern to learn rather than two.

     A value already written on a record is never taken away by editing a list.
     Removing "Bosun" stops it being offered; it does not reach back and blank
     the rank of every bosun already in the registry. */
  const LIST_DEFAULTS = {
    ranks: ['Master','Chief Mate','2nd Officer','3rd Officer','Deck Cadet','Bosun',
      'Able Seaman','Ordinary Seaman','Chief Engineer','2nd Engineer','3rd Engineer',
      '4th Engineer','Engine Cadet','Oiler','Fitter','Electrician','Pumpman','Chief Cook',
      'Messman','Steward','Laundryman','Radio Officer'],
    relations: ['Spouse','Parent','Child','Sibling','Grandparent','Relative','Friend','Guardian'],
    suffix: ['Jr.','Sr.','II','III','IV','V'],
    delivery: DELIVERY.slice(),
  };

  const LIST_DEFS = [
    { key:'ranks',     label:'Ranks / Positions', where:'Public registration and the trainee record' },
    { key:'relations', label:'Relationships',     where:'Emergency contact, on both forms' },
    { key:'suffix',    label:'Name Suffixes',     where:'Trainee record' },
    { key:'delivery',  label:'Modes Of Learning', where:'Course catalogue' },
  ];

  function list(name){
    const co = (data && data.company) || {};
    const custom = (co.lists || {})[name];
    return Array.isArray(custom) && custom.length
      ? custom.slice()
      : (LIST_DEFAULTS[name] || []).slice();
  }
  /* What to offer for a field that already holds a value: the list, plus
     anything already encoded that is no longer on it, so opening a record can
     never quietly change what it says. */
  function listWith(name, ...held){
    const seen = new Set();
    return [...list(name), ...held.flat()]
      .filter(v => v && !seen.has(String(v).toLowerCase()) && seen.add(String(v).toLowerCase()));
  }

  /* Returns { modes, options } — never an empty modes list, because a course
     with no recorded delivery is delivered face to face, the house default. */
  function normalizeDelivery(raw){
    const out = [], options = [];
    (raw || []).forEach(v => {
      const t = String(v || '').trim();
      if(!t) return;
      if(isBoarding(t)){ options.push(t); return; }
      const mapped = DELIVERY_ALIAS[t.toLowerCase()] || (DELIVERY.includes(t) ? [t] : null);
      if(mapped) mapped.forEach(m => { if(!out.includes(m)) out.push(m); });
    });
    return { modes: out.length ? out : ['Face-to-Face'],
             options: [...new Set(options)] };
  }

  /* ---------- helpers ---------- */
  /* The course ID already carries the acronym, so the title does not need to say
     it again: next to an ID of AI, "AI - ACCIDENT INVESTIGATION" is just
     "ACCIDENT INVESTIGATION". Only stripped when the prefix really is the ID and
     something is left after it — a course called ATCT with an ID of ATCT keeps
     its name rather than becoming blank. */
  function titleWithoutCode(code, title){
    const c = String(code || '').trim(), t = String(title || '').trim();
    if(!c || !t || !t.toUpperCase().startsWith(c.toUpperCase())) return t;
    const sep = t.slice(c.length).match(/^\s*[-–—]\s*/);
    if(!sep) return t;
    const rest = t.slice(c.length + sep[0].length).trim();
    /* "AFF - R" is Advanced Fire Fighting, refresher. Strip the AFF and what is
       left is "R", which names nothing — so a remainder too short to stand on
       its own means the title was never an ID plus a description, and the whole
       name stays. "BT - PSSR" and "COOKERY - NCII" survive the cut; the
       refreshers do not get mangled. */
    return rest.length >= 3 ? rest : t;
  }

  const today = () => new Date().toISOString().slice(0,10);
  const uid   = p => p + '-' + Math.random().toString(36).slice(2,9);
  const r2    = n => Math.round((Number(n)||0) * 100) / 100;

  function blank(){
    return {
      meta:{ version:1, created:today() },
      company:{ ...DEFAULT_COMPANY },
      users:USERS.map(u => ({...u})),
      accounts:COA.map(a => ({...a})),
      /* Rows the office deliberately deleted, waiting to be deleted on the
         server too. A deletion has to be asked for; it can never be inferred
         from a row being absent here. */
      removed:[],
      seq:{ trainee:0, course:0, enrollment:0, invoice:0, receipt:0, voucher:0, refund:0, journal:0,
            application:0, change:0 },
      applications:[], cashCounts:[], changes:[],
      trainees:[], courses:[], enrollments:[],
      invoices:[], payments:[], expenses:[], refunds:[], journal:[],
      log:[],
    };
  }

  /* Backups written before a store existed must still open. Every new top-level
     collection gets a default here rather than a version-bump migration script. */
  function migrate(d){
    d.applications = d.applications || [];
    d.cashCounts   = d.cashCounts || [];
    d.changes      = d.changes || [];

    /* Receipts that could not be saved.

       A collection covering several trainings is one row per training, and for
       a while every one of those rows carried the same receipt number. The
       server will not have that — payments.no is unique — so the second row of
       each such receipt was refused, and the whole save went down with it. The
       office was left with a red bar and a day's work in a browser tab with
       nowhere to put it.

       The later rows are renumbered here, on the way in, so work that is
       already stuck goes up on the next save rather than being typed again.
       The suffix is a database matter only; nothing prints it. */
    /* Vouchers written with a state the server will not take.

       Voiding one used to set state to "Voided", which is not among the three
       the column allows, so the save was refused and everything after it went
       down too. They are moved to Rejected here, with a note saying which of
       the two it was, so work already stuck goes up on the next save. */
    /* Housekeeping columns the server keeps and the app never asked for.

       cash_counts carries an updated_at; the pull used to bring every column
       down whatever the map knew, so it arrived as updatedAt, sat in the store,
       and then could not be sent back — a field with no column stops the whole
       save. The office saw NOT SAVED naming a column they had never typed into.

       The pull no longer takes them. These are the ones already in a store,
       stripped on the way in so work stuck behind them goes up on the next
       save. Nothing reads them: they were never the app's to keep. */
    ['cashCounts','trainees','courses','accounts','enrollments','invoices',
     'payments','expenses','refunds','journal','log','changes','applications']
      .forEach(k => {
        if(!Array.isArray(d[k])) return;
        d[k].forEach(r => { delete r.updatedAt; delete r.createdAt; });
      });

    if(Array.isArray(d.expenses)){
      d.expenses.forEach(v => {
        if(v.state !== 'Voided') return;
        v.state = 'Rejected';
        const why = String(v.decisionNote || '').trim();
        v.decisionNote = why.indexOf('Voided after approval') === 0
          ? why : ('Voided after approval' + (why ? ' \u2014 ' + why : ''));
      });
    }

    /* Receipt part-numbers used to be handed out here, by position in the
       array, on every single load.

       It was written to give the rows of one receipt their /2 and /3 — a
       trainee who hands over one sum against three trainings gets one receipt
       stored as three rows — and it did that by walking d.payments in order and
       renumbering everything it passed. Array order is not the same in two
       browsers: the same row is the /2 in one and the base in the other, each
       pushes what it believes, and the server ends up asked to put two rows on
       one number:

         NOT SAVED — duplicate key value violates unique constraint "payments_no_key"

       It also meant a receipt already printed and handed over could be
       renumbered by a page refresh, which is worse than the error.

       The repair below does the same job without any of that: it works on one
       receipt at a time, leaves a receipt alone when its rows are already
       distinct, and never depends on what order the rows happen to be in. */
    /* Staff added since a store was written. A code the office has already
       changed is left alone — this fills gaps, it does not reset anybody: an
       upgrade that quietly restored a temporary password would be a way in that
       nobody knew was open. */
    if(Array.isArray(d.users)){
      /* Matched on the address, not on the seed's own id.
         The seed calls Kyla u1 and Kate u4. The server calls them by their
         Supabase uid, and signing in replaces this list with the server's. So
         on the next load nothing here had id u4 any more, a second Kate was
         added back, and the load after that found the same gap again. The
         office ended up with every member of staff listed twice — which is why
         a message naming who else could approve read "Kate Esguerra or Kate
         Esguerra". The email is the one identity both halves agree on. */
      const samePerson = (a, b) => {
        const ae = String(a.email || '').toLowerCase();
        const be = String(b.email || '').toLowerCase();
        return a.id === b.id || (!!ae && ae === be);
      };
      USERS.forEach(seedUser => {
        const mine = d.users.find(u => samePerson(u, seedUser));
        if(!mine){ d.users.push({ ...seedUser }); return; }
        if(!mine.email && seedUser.email) mine.email = seedUser.email;
      });

      /* The stores that already collected the duplicates keep them until
         something takes them out. Where there are two rows for one address the
         server's wins: it carries the id the staff table actually uses, and the
         placeholder's id matches nobody. */
      const seedIds = new Set(USERS.map(u => u.id));
      const keep = [], at = {};
      d.users.forEach(u => {
        const key = String(u.email || '').toLowerCase();
        if(!key){ keep.push(u); return; }
        if(!(key in at)){ at[key] = keep.length; keep.push(u); return; }
        if(seedIds.has(keep[at[key]].id) && !seedIds.has(u.id)) keep[at[key]] = u;
      });
      d.users = keep;
      /* Any store written before authentication moved to Supabase still has the
         passwords sitting in it in clear text. Taking them out of the source
         does nothing for the browsers that already copied them, and those are
         the machines actually sitting in the office — so they are stripped on
         the next load, wherever that store happens to be. */
      d.users.forEach(u => { delete u.code; });
    }

    /* Two documents carrying one number.

       The server will not take the second of them, and it refuses the whole
       save with it — every receipt, every booking, everything the office has
       typed since, held behind one voucher number. Jocelyn's screen went red on
       expenses_no_key and stayed red, because nothing the office could do from
       the counter would change the number on the document.

       It happens when two browsers mint from one counter: a tab open since the
       morning has a snapshot of the sequence taken when somebody signed in, and
       the other desk has moved it on since. reserveNo below is what stops it
       happening again; this is what gets the office working when it already
       has.

       The document issued first keeps the number it was issued under — that is
       the one on paper, in somebody's hand, and quite possibly already on the
       server. The later one is renumbered above everything on file, and
       anything that referred to it by number is brought along: the seats a
       voucher settles carry its number, and so does its entry in the journal. */
    (() => {
      const renamed = [];

      /* A number above everything on file and above the counter. */
      const freshNo = (kind, prefix) => {
        let high = (d.seq && d.seq[kind]) || 0;
        (d[NUMBERED[kind]] || []).forEach(x => {
          const n = parseInt(String(x.no || '').split('-')[2], 10);
          if(n > high) high = n;
        });
        const next = high + 1;
        d.seq = d.seq || {};
        d.seq[kind] = next;
        return `${prefix}-${new Date().getFullYear()}-${String(next).padStart(4, '0')}`;
      };

      const follow = (row, was) => {
        renamed.push({ was, now:row.no });
        (d.journal || []).forEach(j => { if(j.refId === row.id && j.refNo === was) j.refNo = row.no; });
      };

      /* Receipts first, because a receipt is not one row.

         A trainee who hands over one sum against three trainings is given one
         receipt, and it is stored as three rows numbered OR-2026-0042,
         OR-2026-0042/2 and /3 — one number, three bills settled. Renumbering
         row by row would move the first of those and leave /2 and /3 behind,
         splitting one receipt across two numbers and leaving the trainee's copy
         agreeing with neither.

         So they are handled as sets. Two receipts sharing a number are told
         apart by who paid and when; the earlier keeps the number the trainee
         was handed, and the later one moves with all of its rows, suffixes and
         all. */
      (() => {
        const rows = d.payments;
        if(!Array.isArray(rows)) return;
        const byBase = new Map();
        rows.forEach(p => {
          if(!p.no) return;
          const b = String(p.no).split('/')[0];
          if(!byBase.has(b)) byBase.set(b, []);
          byBase.get(b).push(p);
        });
        /* Putting one receipt onto one number. Rows that already differ keep
           the parts they were given — that is what is printed on the copy in
           the trainee's hand — and are only moved across to a new base. Rows
           that do not differ are the ones that need parts, and they are handed
           them here. Either way, running it twice changes nothing. */
        const distinct = g => new Set(g.map(p => p.no)).size === g.length;
        const move = (g, base) => g.forEach((p, i) => {
          const was = p.no;
          const part = distinct(g) ? String(p.no).split('/')[1] : (i ? String(i + 1) : '');
          p.no = part ? `${base}/${part}` : base;
          if(p.no !== was) follow(p, was);
        });

        byBase.forEach((set, b) => {
          const groups = new Map();
          set.forEach(p => {
            const k = `${p.traineeId || ''}|${p.date || ''}`;
            if(!groups.has(k)) groups.set(k, []);
            groups.get(k).push(p);
          });
          const order = [...groups.values()].sort((x, y) =>
            String(x[0].date || '').localeCompare(String(y[0].date || ''))
            || String(x[0].id || '').localeCompare(String(y[0].id || '')));
          /* The receipt handed over first keeps the number it was handed
             under; the rest are given numbers of their own. */
          move(order[0], b);
          order.slice(1).forEach(g => move(g, freshNo('receipt', b.split('-')[0])));
        });
      })();

      Object.keys(NUMBERED).forEach(kind => {
        /* Done above, as sets rather than as rows. */
        if(kind === 'receipt') return;
        const rows = d[NUMBERED[kind]];
        if(!Array.isArray(rows)) return;
        const seen = new Set();
        /* Oldest first, so first issued is first served. */
        const order = rows.slice().sort((a, b) =>
          String(a.date || '').localeCompare(String(b.date || ''))
          || String(a.id || '').localeCompare(String(b.id || '')));
        order.forEach(r => {
          const no = String(r.no || '');
          if(!no) return;
          if(!seen.has(no)){ seen.add(no); return; }
          const was = r.no;
          r.no = freshNo(kind, no.split('-')[0]);
          seen.add(r.no);
          /* A voucher's number is written onto every seat it settles — and the
             seats on the voucher that kept the number say the same thing, which
             is the whole trouble. Only this document's own bookings move. */
          if(kind === 'voucher'){
            const mine = new Set(r.bookings || []);
            (d.enrollments || []).forEach(e => {
              if(mine.has(e.id) && e.remitNo === was) e.remitNo = r.no;
            });
          }
          /* And its own entry in the ledger follows it. */
          follow(r, was);
        });
      });
      if(renamed.length){
        d.log = d.log || [];
        renamed.forEach(x => d.log.unshift({ ts:new Date().toISOString(), user:'system',
          action:'Renumbered a document that shared its number', ref:`${x.was} \u2192 ${x.now}` }));
        d.log = d.log.slice(0, 300);
      }
    })();

    /* Overpayment used to land in receivables; the account it belongs in may
       not exist in an older store. */
    if(d.accounts && !d.accounts.some(a => a.code === '4300')){
      d.accounts.push({ code:'4300', name:'Overpayments', type:'Revenue', nature:'credit' });
    }
    /* Titles used to repeat the course ID. Renaming the catalogue leaves any
       invoice line already written alone: a document says what it said when it
       was issued. */
    (d.courses || []).forEach(c => { c.title = titleWithoutCode(c.code, c.title); });
    /* The four categories the office starts with are put back if they are
       missing, and nothing else is touched.

       This used to do more, and the more was destroying the office's work.
       migrate() runs on every single load, and it deleted any expense account
       that was not one of these four, was not 5050, and had nothing posted to
       it yet — which is the exact description of a category somebody has just
       created. Add "Facebook Ads" in Settings, reload, and it was gone. It
       looked like the sync failing; it was this, deleting the row before the
       sync ever saw it.

       It was written as a one-time tidy-up for stores that still offered
       categories from an older build. That job is long done, and a migration
       that keeps running is a migration that eventually deletes something
       somebody meant to keep. */
    if(d.accounts){
      [ { code:'5100', name:'Office Supplies' },
        { code:'5200', name:'Salary / Wages' },
        { code:'5300', name:'Government' },
        { code:'5400', name:'Food and Drinks' },
      ].forEach(c => {
        if(!d.accounts.some(a => a.code === c.code)){
          d.accounts.push({ code:c.code, name:c.name, type:'Expense', nature:'debit' });
        }
      });
    }
    d.expenses     = d.expenses || [];
    d.refunds      = d.refunds || [];
    if(d.seq && d.seq.refund == null) d.seq.refund = d.refunds.length;
    /* Money out now waits for an approval before it posts. Anything already in
       a store was posted the moment it was written, so it is approved by
       definition — marking it pending would un-post history. */
    (d.expenses || []).forEach(v => {
      if(!v.state){ v.state = 'Approved'; v.approvedBy = v.approvedBy || 'Migrated'; v.approvedOn = v.approvedOn || v.date; }
    });
    d.log          = d.log || [];
    d.seq          = d.seq || {};
    if(d.seq.application == null) d.seq.application = d.applications.length;
    d.company      = { ...DEFAULT_COMPANY, ...(d.company||{}) };

    /* A stored company profile normally wins over the default — it is what the
       admin typed in Settings. The exception is the placeholder identity that
       shipped with early builds: leaving it in place would print a phone number
       that reaches nobody, a wrong address, and an accreditation the company
       does not hold, on every page an applicant reads. Each is retired only when
       it still matches the placeholder exactly, so edited values survive. */
    const PLACEHOLDERS = {
      contact:'(02) 8523-4567  •  registrar@tarabarko.ph',
      name:'TARA BARKO MARITIME TRAINING & ASSESSMENT CENTER, INC.',
      address:'2nd Flr. Seafarer Bldg., Kalaw Ave., Ermita, Manila 1000',
    };
    Object.entries(PLACEHOLDERS).forEach(([field, old]) => {
      if(d.company[field] === old) d.company[field] = DEFAULT_COMPANY[field];
    });
    /* The company endorses seafarers to accredited partner centers; it does not
       hold an accreditation of its own, so the field is retired outright. */
    delete d.company.accreditation;

    /* ---- schedules folded into enrollments ----
       A batch used to hold the course, the dates, the partner center and the
       fee, and an enrollment pointed at one. Enrollments now carry those four
       fields themselves, booked per trainee. Copy them across before the
       batches go, or every historical enrollment loses its course and price. */
    if(Array.isArray(d.batches)){
      const byId = Object.fromEntries(d.batches.map(b => [b.id, b]));
      (d.enrollments || []).forEach(e => {
        const b = byId[e.batchId];
        if(!b) return;
        if(!e.courseId) e.courseId = b.courseId;
        if(e.center == null) e.center = b.center;
        if(e.start  == null) e.start  = b.start;
        if(e.end    == null) e.end    = b.end;
        if(e.room   == null) e.room   = b.room;
        if(e.instructor == null) e.instructor = b.instructor;
        if(e.fee == null) e.fee = b.fee;
        delete e.batchId;
      });
      delete d.batches;
    }
    (d.applications || []).forEach(a => { delete a.batchId; });
    delete d.seq.batch;

    /* Modes of payment and charges became editable lists; a store written
       before that has neither, and the cashier would open an empty dropdown. */
    if(!Array.isArray(d.company.methods) || !d.company.methods.length){
      d.company.methods = DEFAULT_COMPANY.methods.map(m => ({ ...m }));
    }
    if(!Array.isArray(d.company.addons) || !d.company.addons.length){
      d.company.addons = DEFAULT_COMPANY.addons.map(a => ({ ...a }));
    }
    /* This used to fill a missing password in with the role name, so an account
       without one silently became signable-into as "admin" or "frontdesk". It
       was there to keep old stores openable and it long outlived that job.
       Supabase holds the passwords now; the only correct thing to do with one
       found in a browser store is take it out. */
    (d.users || []).forEach(u => {
      if(u.email == null) u.email = '';
      delete u.code;
      if(!u.initials) u.initials = String(u.name||'?').split(/\s+/).map(w => w[0]).join('').slice(0,2).toUpperCase();
    });

    /* Delivery was free text and carried values that are not a delivery. Fold
       every stored course onto the four allowed ones. */
    (d.courses || []).forEach(c => {
      const { modes, options } = normalizeDelivery([...(c.modes || []), c.note, ...(c.options || [])].filter(Boolean));
      c.modes = modes;
      if(options.length) c.options = options;
      delete c.note;
      /* Courses no longer carry a status. One is either on the price list or it
         is deleted from it. */
      delete c.active;
      if(c.amount == null) c.amount = 0;
      if(c.rebate == null) c.rebate = 0;
      if(c.deduct == null) c.deduct = false;
      if(c.center == null) c.center = '';
    });

    /* ---- no VAT, no other taxes ---- */
    delete d.company.vatRate;
    delete d.company.vatInclusive;

    /* GCash is reconciled against a GCash statement, so it needs its own
       account. Stores created before that will have posted GCash into Cash in
       Bank; those entries stay where they are — rewriting posted journal lines
       would falsify a closed period. New collections land in 1020. */
    d.accounts = d.accounts || [];
    if(!d.accounts.some(a => a.code === '1020')){
      const at = d.accounts.findIndex(a => a.code === '1200');
      const row = { code:'1020', name:'GCash Wallet', type:'Asset', nature:'debit' };
      at >= 0 ? d.accounts.splice(at, 0, row) : d.accounts.push(row);
    }
    /* Endorsing a trainee creates a debt to the training center, and a rebate
       the center either nets off that debt or settles separately. Older stores
       have nowhere to post either. */
    /* 5600 joins them: a refund raised beyond what the books held had nowhere to
       post before it existed. */
    COA.filter(a => ['1250','2000','4200','5050','5600'].includes(a.code)).forEach(a => {
      if(!d.accounts.some(x => x.code === a.code)) d.accounts.push({ ...a });
    });
    d.accounts.sort((a,b) => a.code.localeCompare(b.code));

    /* A receipt may now be settled in several tenders. One-mode receipts get a
       single tender so every reader can assume the array is there. */
    (d.payments || []).forEach(p => {
      if(!Array.isArray(p.tenders) || !p.tenders.length){
        p.tenders = [{ method:p.method || 'Cash', ref:p.ref || '', amount:p.amount }];
      }
    });
    return d;
  }

  /* Document numbers: PREFIX-YYYY-#### */
  /* Which list holds the documents of each kind, so a counter that has fallen
     behind can be caught up from what is actually on file. */
  const NUMBERED = { trainee:'trainees', enrollment:'enrollments', invoice:'invoices',
                     receipt:'payments', voucher:'expenses', refund:'refunds',
                     change:'changes' };

  /* The next number of its kind, never one already in use.

     This counter is not the only one running. The public registration form
     allocates trainee numbers on the server, for seafarers this browser has
     never heard of, and this browser's copy of the counter is a snapshot taken
     when somebody signed in. So between the sign-up and the next refresh the
     office's copy is behind, and it would hand a walk-in a trainee number that
     already belongs to somebody — which the server refuses, taking the whole
     save down with it.

     The rows themselves are the record of what has been issued, and they come
     down on every refresh. So the counter is only ever a floor: what is on
     file wins where it is higher. A receipt covering three trainings is
     numbered OR-2026-0007/2 and /3, and parseInt stops at the slash.

     The other half of this is on the server, where doc_seq refuses to go
     backwards — without that, saving from here would walk the counter back
     over registrations taken in the meantime, which is what broke the public
     form. */
  /* Deleting a row and saying so. Nothing else may remove anything from the
     server: absence is not an instruction. */
  function forget(table, id){
    if(!table || !id) return;
    data.removed = data.removed || [];
    if(!data.removed.some(x => x.table === table && x.id === id))
      data.removed.push({ table, id });
  }

  function nextNo(kind, prefix){
    let high = 0;
    (data[NUMBERED[kind]] || []).forEach(r => {
      const n = parseInt(String(r.no || '').split('-')[2], 10);
      if(n > high) high = n;
    });
    const next = Math.max(data.seq[kind] || 0, high) + 1;
    data.seq[kind] = next;
    return `${prefix}-${new Date().getFullYear()}-${String(next).padStart(4,'0')}`;
  }

  /* A number from the server, which is the only place that can promise nobody
     else is being handed it.

     nextNo below works from this browser's own copy of the counter and the rows
     this browser happens to hold, and that is the best a browser can do alone.
     It is not enough when two desks are working: Kyla marks a voucher paid at
     one counter and Jocelyn marks one paid at the other, and both are handed
     DV-2026-0157. The second save is refused — and not just that voucher, the
     whole push, so the office cannot save anything at all until somebody
     notices.

     tbm.next_no has been on the server since the schema was written, doing the
     increment inside the database where it is atomic. The browser simply never
     asked it. It does now, for the documents two people really do raise at
     once, and the counter here is moved up to match so an offline mint later
     cannot walk back over it.

     Offline, or signed out, it falls back to counting locally — which is what
     it has always done, and is still right when there is only one of you. */
  async function reserveNo(kind, prefix){
    try{
      if(typeof CLOUD !== 'undefined' && CLOUD && CLOUD.rpc){
        const no = await CLOUD.rpc('next_no', { p_kind:kind, p_prefix:prefix });
        const n = parseInt(String(no || '').split('-')[2], 10);
        if(no && n > 0){
          data.seq = data.seq || {};
          data.seq[kind] = Math.max(data.seq[kind] || 0, n);
          return no;
        }
      }
    }catch(e){ /* no connection, no session, no matter — count locally */ }
    return nextNo(kind, prefix);
  }

  /* Reading and parsing used to share one try block, so a store that would not
     parse was treated exactly like a browser with no store at all: seed a blank
     one and save it. That save landed on top of the only copy of whatever was
     really there. Now the unreadable text is set aside under its own key first,
     where Settings can offer it back as a file, and only then does the system
     start fresh — a broken record is still a record. */
  function load(){
    let raw = null;
    try{ raw = localStorage.getItem(KEY); }catch(e){ raw = null; }
    data = null;
    if(raw){
      try{ data = JSON.parse(raw); }
      catch(e){
        try{ localStorage.setItem(SALVAGE + Date.now(), raw); }catch(_){}
      }
    }
    if(!data || !data.meta){ data = blank(); seed(); save(); }
    else {
      migrate(data);
      /* Write the migrated store back. Migrating only in memory meant a store
         was re-migrated on every single load and never actually fixed — which
         is harmless for a defaulted field and not harmless at all for taking a
         password out: it would have been stripped for the session and still
         been sitting on the disk afterwards. */
      cache();
    }
    return data;
  }

  /* The moment a key was written. Anything that is not a plain number is from
     an older build that put the word "preupload" in the middle; those are
     snapshots, and they are dated by falling back to the number on the end. */
  function stampOf(key, prefix){
    const tail = key.slice(prefix.length);
    const n = Number(tail.replace(/^preupload\./, ''));
    return Number.isFinite(n) && n > 0 ? new Date(n) : null;
  }

  function listing(prefix, filter){
    const out = [];
    try{
      for(let i = 0; i < localStorage.length; i++){
        const k = localStorage.key(i);
        if(!k || k.indexOf(prefix) !== 0) continue;
        if(filter && !filter(k)) continue;
        const v = localStorage.getItem(k) || '';
        out.push({ key:k, when:stampOf(k, prefix), kb:(v.length / 1024).toFixed(1) });
      }
    }catch(e){}
    return out.sort((a, b) => (b.when || 0) - (a.when || 0));
  }

  /* Stores that would not parse. A real fault, and nothing routine in here. */
  const salvaged = () => listing(SALVAGE, k => k.indexOf('preupload') < 0);

  /* The copy taken before this browser last handed its records over. Includes
     the ones an older build misfiled under the unreadable prefix. */
  const snapshots = () => listing(SNAPSHOT)
    .concat(listing(SALVAGE, k => k.indexOf('preupload') >= 0))
    .sort((a, b) => (b.when || 0) - (a.when || 0));

  /* Keep a few and drop the rest. One per sign-in, unbounded, at 75KB each is
     how a browser runs out of room — and running out of room is the thing that
     stops records being saved at all. */
  function pruneSnapshots(){
    try{
      snapshots().slice(KEEP_SNAPSHOTS).forEach(s => localStorage.removeItem(s.key));
    }catch(e){}
  }
  function downloadSalvaged(key){
    const raw = localStorage.getItem(key);
    if(!raw) return false;
    const blob = new Blob([raw], { type:'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'TBM-' + (key.indexOf(SNAPSHOT) === 0 || key.indexOf('preupload') > 0
                          ? 'backup' : 'unreadable') + '-'
                        + (stampOf(key, key.indexOf(SNAPSHOT) === 0 ? SNAPSHOT : SALVAGE) || new Date())
                            .toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json';
    a.click();
    URL.revokeObjectURL(a.href);
    return true;
  }

  /* The public portal writes into the same store from a second tab. Re-reading
     before a write keeps the registrar's screen from clobbering a fresh application. */
  function reload(){ data = null; return load(); }
  /* Storage can refuse: private browsing, a full quota, or a frame with no
     origin to store against. load() already tolerated that; save() did not, so
     the very first save on a fresh store threw and took the sign-in list with
     it — an empty user picker and a Sign in button that did nothing. The
     records now live in memory instead, which keeps the session usable, and
     the office is told once that nothing is being kept. */
  /* A toast that shows once and fades was the wrong shape for this. Somebody
     encoding a day of enrollments looks up, misses four seconds of orange, and
     keeps typing into a system that is writing nothing down — and finds out at
     closing time. So the warning is a bar that stays until saving works again,
     re-asserted on every single save, and it cannot be dismissed. */
  let storageLogged = false, storageOk = true;
  function storageBanner(show){
    if(typeof document === 'undefined' || !document.body) return;
    const id = 'tbmStorageWarn';
    let el = document.getElementById(id);
    if(!show){ if(el) el.remove(); return; }
    if(el) return;
    el = document.createElement('div');
    el.id = id;
    el.setAttribute('role', 'alert');
    el.textContent = 'NOTHING IS BEING SAVED. This browser is refusing to store records, so '
      + 'anything typed now disappears when the page is closed. Stop encoding and tell the admin.';
    el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;'
      + 'background:#b3001b;color:#fff;text-align:center;letter-spacing:.01em;'
      + 'font:600 13px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;padding:11px 16px;'
      + 'box-shadow:0 -2px 14px rgba(0,0,0,.28)';
    document.body.appendChild(el);
  }
  function cache(){
    try{
      localStorage.setItem(KEY, JSON.stringify(data));
      if(!storageOk){ storageOk = true; storageBanner(false); }
      return true;
    }catch(e){
      storageOk = false;
      if(!storageLogged){
        storageLogged = true;
        console.warn('Tara Barko: this browser will not let the system save.');
      }
      /* Losing the local cache while the cloud is answering is untidy, not
         fatal — the records are on the server. Saying "nothing is being saved"
         then would be a lie, and a lie that stops a day's work. */
      storageBanner(!cloudOn);
      return false;
    }
  }

  function save(){
    cache();
    schedulePush();
    return data;
  }

  function get(){ return data || load(); }

  /* ---------------------------------------------------------------- cloud
     Everything above this line still works exactly as it did: one object in
     memory, read synchronously by three thousand lines of view code that must
     not have to learn about promises. What changes is where that object comes
     from and where it goes.

     On sign-in the store is pulled from Supabase and localStorage becomes a
     cache rather than the record — it is what lets the screens paint before the
     network answers, and what survives a dropped connection. Saves still write
     to memory and to the cache immediately, then push the rows that changed a
     moment later. If that push fails the work is not lost: it is still in the
     browser, still marked dirty, and the status says so out loud rather than
     letting somebody close the laptop believing it landed. */
  let cloudOn = false, baseline = null, pushTimer = null, pushing = false, dirty = false;
  let cloudState = 'off', cloudNote = '';
  let skippedTables = [];
  const watchers = [];
  const onCloud = fn => { watchers.push(fn); fn(cloudState, cloudNote); };
  function setState(s, note){
    cloudState = s; cloudNote = note || '';
    watchers.forEach(f => { try{ f(cloudState, cloudNote); }catch(e){} });
  }
  const cloudStatus = () => ({ on:cloudOn, state:cloudState, note:cloudNote,
                               pending:dirty, skipped:skippedTables.slice() });

  /* The catalogue and the chart of accounts are what the system needs to be
     able to take a booking at all. A project with neither is not a fresh start,
     it is a system that cannot work, so the first sign-in fills them. */
  function seedShape(){
    const keep = data;
    data = blank(); seed();
    const out = { courses:data.courses, accounts:data.accounts, company:data.company, seq:data.seq };
    data = keep;
    return out;
  }

  /* Anything this browser has that the server has never heard of.

     This is the whole of "moving the data", and it is the moment the move could
     have destroyed it: the first cloud sign-in replaces the store in memory and
     then writes that over the local cache, so a machine holding a day of
     encoding that was never uploaded would have lost it to the very change
     meant to stop that happening. So local rows the server does not have are
     carried across and go up with the first push, and a copy of the store as it
     was is kept aside regardless — the cheapest possible insurance against
     being wrong about any of this. */
  /* Key order out of Postgres is not the order the browser wrote them in, so
     two identical profiles compare unequal unless they are sorted first. */
  function sortKeys(o){
    if(!o || typeof o !== 'object' || Array.isArray(o)) return o;
    return Object.keys(o).sort().reduce((out, k) => { out[k] = sortKeys(o[k]); return out; }, {});
  }

  const CARRY = ['trainees','enrollments','invoices','payments','expenses',
                 'refunds','journal','applications','courses'];
  function carryLocal(local, store){
    if(!local || !local.meta) return { carried:0, where:[] };
    let carried = 0; const where = [];
    CARRY.forEach(name => {
      const mine = local[name];
      if(!Array.isArray(mine) || !mine.length) return;
      const known = new Set((store[name] || []).map(r => String(r.id != null ? r.id : r.code)));
      let extra = mine.filter(r => !known.has(String(r.id != null ? r.id : r.code)));
      /* A course is not stranded work the way a booking is. A browser with no
         store of its own seeds the whole price list under fresh ids on load,
         and a browser that has not signed in for a while still holds courses
         an admin has since merged or deleted. Carrying either up put every
         training back on the price list two and three times over, and brought
         deleted rows back from the dead after every fresh sign-in. So the only
         course that travels is one a booking going up with it actually points
         at — without it that booking would be refused by its foreign key.
         Courses are last in CARRY, so the bookings carried above count. */
      if(name === 'courses'){
        const wanted = new Set((store.enrollments || []).map(e => String(e.courseId || '')));
        extra = extra.filter(r => wanted.has(String(r.id)));
      }
      if(!extra.length) return;
      store[name] = [...(store[name] || []), ...extra];
      carried += extra.length;
      where.push(`${extra.length} ${name}`);
    });
    return { carried, where };
  }

  /* Passed in rather than read off SESSION: the shell sets that immediately
     after this resolves, and the first push is already scheduled by then. A
     race decided by a 700ms timer is not a way to decide who may write. */
  let amAdmin = true;

  async function connect(staff){
    amAdmin = !staff || ['owner','admin'].includes(staff.role);
    let local = null;
    try{ local = JSON.parse(localStorage.getItem(KEY) || 'null'); }catch(e){ local = null; }

    const store = await SYNC.pull();
    const unread = store.unread || [];
    delete store.unread;

    /* What the server actually had, read before anything of this browser's is
       put beside it.

       It used to be taken at the end, after carryLocal had already added every
       local row the server had never seen — so the first thing the baseline
       said about a day of stranded encoding was that the server already had it.
       It was therefore never sent. The bookings stayed in this browser, the
       bills that referred to them went up without them, and Postgres refused
       the lot: violates foreign key constraint invoices_enrollment_id_fkey.
       The comment under here always claimed the baseline was what the server
       had. Now it is. */
    const served = SYNC.snapshot({ ...store, company:store.company, seq:store.seq });

    const brought = carryLocal(local, store);
    /* Kept whether or not anything was carried. The copy used to be written
       only when rows came across, which meant a browser whose only work was in
       Settings — payment modes, charges, the dropdown lists — had nothing set
       aside before it was replaced. That is precisely the case that lost work. */
    if(local && local.meta){
      try{ localStorage.setItem(SNAPSHOT + Date.now(), JSON.stringify(local)); }catch(e){}
      pruneSnapshots();
    }
    if(brought.carried){
      console.warn('Tara Barko: carried up from this browser — ' + brought.where.join(', '));
    }

    const fresh = blank();
    data = { ...fresh, ...store, meta:fresh.meta };

    /* The company record holds the modes of payment, the chargeable extras, the
       dropdown lists and the office's own details — everything from Settings.
       It was only taken from this browser when the server had none at all, so
       the moment a bare default landed up there, an admin who had spent an
       afternoon setting up payment modes lost them on their next sign-in: the
       server's untouched copy won, and the local one was written over.

       So a default on the server does not count as an answer. If this browser
       holds something and the server holds only what it shipped with, the
       browser's version is the real one and goes up. Two edited copies is a
       different question, and there the server still wins — it is the one
       everybody else is already reading. */
    const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
    const mine = (local && local.company && Object.keys(local.company).length) ? local.company : null;
    const theirs = (store.company && Object.keys(store.company).length) ? store.company : null;

    if(!theirs)                          data.company = mine || { ...DEFAULT_COMPANY };
    else if(mine && same(theirs, DEFAULT_COMPANY) && !same(mine, DEFAULT_COMPANY))
                                         data.company = mine;
    else                                 data.company = theirs;

    const need = seedShape();
    if(!data.courses.length)  data.courses  = need.courses;
    if(!data.accounts.length) data.accounts = need.accounts;
    if(!data.seq || !Object.keys(data.seq).length) data.seq = need.seq;
    /* Take the higher of the two counters. Reusing a receipt number because the
       server started from zero would put two OR-2026-0007s in the same drawer. */
    const seqs = { ...need.seq, ...(data.seq || {}) };
    Object.keys((local && local.seq) || {}).forEach(k => {
      seqs[k] = Math.max(Number(seqs[k] || 0), Number(local.seq[k] || 0));
    });
    data.seq = seqs;

    data.carriedUp = brought.carried || 0;
    migrate(data);
    cloudOn = true;
    /* The baseline is what the server had. Anything the seed just supplied is
       deliberately not in it, so the first push uploads the catalogue — and
       neither is anything carried up out of this browser, so the first push
       uploads that too. */
    baseline = served;
    /* A table nobody could read is a table nobody knows the contents of. Not
       one row of it counts as seen, or the next save would skip the lot. */
    unread.forEach(t => {
      const name = Object.keys(SYNC.MAP).find(k => SYNC.MAP[k].table === t);
      if(name) delete baseline[name];
    });
    if(unread.length) console.warn('Tara Barko: could not be read — ' + unread.join(', '));
    cache();
    setState('ready');
    schedulePush();
    return data;
  }

  function disconnect(){
    cloudOn = false; baseline = null; dirty = false;
    clearTimeout(pushTimer);
    setState('off');
  }

  function schedulePush(){
    if(!cloudOn) return;
    dirty = true;
    setState(cloudState === 'error' ? 'error' : 'dirty', cloudNote);
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { flush(); }, 700);
  }

  async function flush(){
    if(!cloudOn || pushing || !dirty) return cloudStatus();
    pushing = true; dirty = false; setState('saving');
    try{
      const done = await SYNC.push(data, baseline, { isAdmin:amAdmin });
      /* Anything skipped stays out of the baseline, so it is not mistaken for
         saved — the next admin to sign in pushes it. */
      baseline = SYNC.snapshot(data);
      /* A skipped table is not a saved table. Saying 'Saved' over the top of one
         is the same quiet loss this whole layer exists to stop, so the state
         carries the names and the screen says them out loud. */
      /* Held back, not saved — and for a worse reason than skipped: the server
         refused the write or has no such table yet. These were left out of
         this list entirely, so the baseline recorded them as sent and they were
         never tried again. The rows sat in the browser for good while
         everything that referred to them went up without them. */
      skippedTables = [...(done.skipped || []), ...(done.missing || [])];
      skippedTables.forEach(t => {
        const name = Object.keys(SYNC.MAP).find(k => SYNC.MAP[k].table === t.replace(' (delete)', ''));
        if(name) delete baseline[name]; else if(t === 'company') delete baseline.company;
      });
      /* Two different reasons to be short of the server, and the office can do
         something about only one of them. A table that is the admin's wants an
         admin; a table the server refused wants somebody told. */
      const note = [
        (done.skipped || []).length ? 'not sent, and an admin has to: ' + done.skipped.join(', ') : '',
        (done.missing || []).length ? 'the server would not take: ' + done.missing.join(', ') : '',
      ].filter(Boolean).join(' · ');
      setState('ready', note);
    }catch(e){
      /* Put the flag back up. The rows are still in memory and still in the
         cache, so the next save — or the next retry — carries them again. */
      dirty = true;
      setState('error', e.message || 'The save did not reach the server.');
    }finally{ pushing = false; }
    return cloudStatus();
  }

  /* Somebody else's work. Only ever applied when this browser has nothing
     waiting to go up, because merging a half-pushed edit against a fresher
     server row is how one desk silently undoes another. */
  async function refreshFromCloud(){
    if(!cloudOn || dirty || pushing) return false;
    const store = await SYNC.pull();
    const unread = store.unread || [];
    delete store.unread;
    /* Somebody else's work, yes — but only the part of it that was actually
       read. A table the server would not hand over comes back empty, and
       letting that empty list stand would wipe this browser's copy of it and
       leave every record that points into it dangling. */
    unread.forEach(t => {
      const name = Object.keys(SYNC.MAP).find(k => SYNC.MAP[k].table === t);
      if(name) store[name] = data[name] || [];
    });
    const fresh = blank();
    data = { ...fresh, ...store, meta:fresh.meta };
    if(!data.company || !Object.keys(data.company).length) data.company = { ...DEFAULT_COMPANY };
    migrate(data);
    baseline = SYNC.snapshot(store);
    unread.forEach(t => {
      const name = Object.keys(SYNC.MAP).find(k => SYNC.MAP[k].table === t);
      if(name) delete baseline[name];
    });
    cache();
    setState('ready');
    return true;
  }


  function reset(withSeed){
    data = blank();
    if(withSeed) seed();
    save();
  }

  function activity(action, ref){
    data.log.unshift({ ts:new Date().toISOString(), user:(window.SESSION&&SESSION.name)||'system', action, ref:ref||'' });
    data.log = data.log.slice(0, 300);
  }

  /* ---------- backup / restore ---------- */
  function exportJSON(){
    const blob = new Blob([JSON.stringify(data,null,2)], {type:'application/json'});
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `TBM-backup-${today()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  function importJSON(text){
    const parsed = JSON.parse(text);
    if(!parsed.meta || !Array.isArray(parsed.trainees)) throw new Error('Not a Tara Barko backup file.');
    data = migrate(parsed);
    save();
  }

  /* ---------- seed ---------- */
  /* Which training centers let the office keep the rebate back from what it
     remits, agreed center by center.

     Every row used to be imported as "do not deduct" — safe, and not the
     office's actual arrangement with anybody, so the whole catalogue said
     something untrue about the money. NEW WAVE is the one center split by
     course rather than by name: its STCW courses are remitted in full and the
     rebate settled afterwards, everything else it runs deducts.

     GRAMCARE is deliberately absent. Nothing was agreed either way, so it stays
     on the cautious side rather than being guessed at.

     This decides what a fresh install starts with. Editing a single course in
     the catalogue still overrides it, and migrate() never touches deduct — a
     rule that reached back and rewrote the office's own corrections would be
     the expense-category bug all over again. */
  const REBATE_DEDUCTED = [
    'MARIANA', 'GREAT SEAS', 'RAJ', 'PNTC', 'UNITED INTERNATIONAL',
    'JVV', 'COMPASS', 'GRANDLINE', 'HEALTHLINE', 'TONSBERG', 'NEW WAVE',
  ];
  const NEW_WAVE_STCW = ['AFF', 'SCRB', 'BTR', 'AFFR', 'BT', 'SCRBR', 'BTOC', 'BTLGT'];
  function deductsRebate(center, code){
    const c = String(center || '').trim().toUpperCase();
    if(c === 'NEW WAVE') return !NEW_WAVE_STCW.includes(String(code || '').trim().toUpperCase());
    return REBATE_DEDUCTED.includes(c);
  }

  function seed(){
    /* The catalogue is generated from the internal price matrix by
       tools/import-courses.js — 239 courses, duplicates already collapsed, and
       carrying no fees or partner names. Tara Barko brokers seats at partner
       training centers, so a fee belongs to a booking at a named center, not to
       the course itself: `fee` therefore lives on the batch. */
    if(typeof COURSE_CATALOGUE === 'undefined'){
      throw new Error('assets/courses.js must be loaded before db.js — the seed builds the ' +
                      'catalogue from it. Regenerate with tools/import-courses.js if it is missing.');
    }
    /* The masterlist is the office price matrix, one entry per course at a
       training center, carrying that center's fee and rebate. The same course at
       two centers is two entries at two prices — which is the business. */
    data.courses = COURSE_CATALOGUE.map(c => {
      const { modes, options } = normalizeDelivery([...(c.modes || []), ...(c.options || [])]);
      return {
        id:uid('crs'),
        code:c.code, title:titleWithoutCode(c.code, c.title),
        days:c.days ?? null, duration:c.duration || '',
        modes, options,
        center:c.center || '',
        amount:r2(c.amount || 0),
        rebate:r2(c.rebate || 0),
        deduct:deductsRebate(c.center, c.code),
      };
    });
    data.seq.course = data.courses.length;

    /* The office starts empty. Everything above is what the system needs to
       work at all — the price list, the chart of accounts, the people who sign
       in, the company's own details. Everything below used to be an invented
       month of trainees, bookings, bills and receipts, and it is gone: it made
       the first screen look busy and every figure on it a lie.

       This is also what "Erase everything" now returns you to. Wiping used to
       leave a store with no courses in it, which is not a fresh start, it is a
       system that cannot take a booking. */
  }

  return { load, reload, save, get, reset, nextNo, exportJSON, importJSON, activity, uid, r2, today,
           salvaged, snapshots, pruneSnapshots, downloadSalvaged,
           connect, disconnect, flush, refreshFromCloud, onCloud, cloudStatus,
           forget, reserveNo,
           PERMS, ROLE_LABEL, roleName, blank, DELIVERY, normalizeDelivery, SYSTEM_ACCOUNTS,
           list, listWith, LIST_DEFS, LIST_DEFAULTS };
})();
