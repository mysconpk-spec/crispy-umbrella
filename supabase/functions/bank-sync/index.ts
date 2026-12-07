// MYSCON · bank-sync
// Receives a whole bank-statement tab from the Google Sheets script and brings MYSCON in line with it.
//  • Plain statement tab: one bank account, named in the script (bank: 'BK-...').
//  • MYSCON old-data format (FY, NTN, Bank, Year, Date, Head, Code, Title, Party, Reason, Description, Debit, Credit,
//    Available Balance): set bank: 'AUTO' in the script. Each row's Bank + NTN picks (or creates) the bank account,
//    Head picks the project, Code / Party picks (or creates) the party, and each withdrawal with a party
//    becomes a payment in that party's ledger ("Bank (old data)").
//  • Adds lines MYSCON has not seen. A line is the same line when bank, date and amount match (counted, so a
//    payment made twice is kept twice); the description is not compared, because uploads clean it.
//  • Where each Head goes comes from the CEO's choices saved by the master upload (Settings set.headMap);
//    a Head never seen before goes to Unallocated (Admin / CEO only) and shows as New on the Bank page.
//  • A Date whose year disagrees with the Year and FY columns is corrected to that year (as in the master upload).
//  • Removes lines deleted or corrected in the sheet, unless already reconciled (those are flagged for Accounts).
// v17: a row whose fingerprint changed but whose bank, date, amounts, head and party are the same is relinked quietly
//      (a column added to the sheet changes every fingerprint; that must not send thousands of lines to review),
//      and gone rows are looked up by bank + date, so a big batch finishes within the time limit.
// Secret needed: BANK_SYNC_KEY (the same text goes into the Google Sheets script). Turn OFF "Verify JWT".
import { createClient } from 'jsr:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });

type Line = { date: string; desc: string; ref: string; dr: number; cr: number; bal: number | null; line: number;
  bankName: string; ntn: string; head: string; code: string; party: string; title: string; fy: string; ptype: string; reason: string; d0: string; fp?: string };

const MON: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function pDate(v: string): string | null {
  const out = (y: number, m: number, d: number) => {
    if (y < 100) y += 2000;
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };
  const s = String(v ?? '').trim(); let m;
  if ((m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/))) return out(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-\/. ](\d{1,2})[-\/. ](\d{2,4})/))) return out(+m[3], +m[2], +m[1]);   // day first, as Pakistani banks print
  if ((m = s.match(/^(\d{1,2})[-\/ ]([A-Za-z]{3})[A-Za-z]*[-\/ ,]*(\d{2,4})/)) && MON[m[2].toLowerCase()]) return out(+m[3], MON[m[2].toLowerCase()], +m[1]);
  if ((m = s.match(/^([A-Za-z]{3})[A-Za-z]*[ -](\d{1,2}),?[ -](\d{2,4})/)) && MON[m[1].toLowerCase()]) return out(+m[3], MON[m[1].toLowerCase()], +m[2]);
  return null;
}
function pNum(v: string): number {
  let s = String(v ?? '').trim(); if (!s) return 0;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /\bdr\.?$/i.test(s);
  s = s.replace(/[^0-9.]/g, ''); if (!s) return 0;
  const n = parseFloat(s); return isNaN(n) ? NaN : neg ? -n : n;
}
const FIELDS: [string, RegExp][] = [
  ['date', /date/], ['desc', /desc|narrat|particular|detail|remark|transaction/], ['ref', /cheque|chq|ref|instrument/],
  ['dr', /debit|withdraw|^dr\b|paid out/], ['cr', /credit|deposit|^cr\b|paid in/], ['amt', /^amount$/], ['bal', /balance/],
  ['bankName', /^bank$|bank account|account name/], ['ntn', /^ntn$/], ['head', /^head$|^project/], ['code', /^code$|party code/], ['ptype', /^party type$/],
  ['party', /^party$|payee/], ['title', /^title$/], ['reason', /^reason$|purpose/], ['fy', /^fy$|financial year/], ['year', /^year$/],
];
function parse(rows: string[][]): { lines: Line[]; multi: boolean; error?: string } {
  rows = rows.filter((r) => r.some((c) => String(c).trim() !== ''));
  let best = 0, hr = -1;
  rows.slice(0, 25).forEach((r, i) => {
    const t = r.map((c) => String(c).toLowerCase()); let sc = 0;
    [/date/, /desc|narrat|particular|detail/, /debit|withdraw/, /credit|deposit/, /balance/, /cheque|chq|ref/].forEach((re) => { if (t.some((c) => re.test(c))) sc++; });
    if (sc > best) { best = sc; hr = i; }
  });
  if (best < 2) return { lines: [], multi: false, error: 'No heading row found. Put headings like Date, Description, Debit, Credit, Balance in the first rows.' };
  const hd = rows[hr].map((c) => String(c).toLowerCase().trim()); const map: Record<string, number> = {};
  FIELDS.forEach(([k, re]) => { const i = hd.findIndex((c, j) => re.test(c) && !Object.values(map).includes(j)); if (i >= 0) map[k] = i; });
  if (map.dr != null || map.cr != null) delete map.amt;
  if (map.date == null || (map.dr == null && map.cr == null && map.amt == null)) return { lines: [], multi: false, error: 'Could not find the Date and Debit/Credit (or Amount) columns.' };
  const g = (r: string[], k: string) => (map[k] != null ? String(r[map[k]] ?? '').trim() : '');
  const fpCol = hd.indexOf('__fp');
  const lines: Line[] = [];
  rows.slice(hr + 1).forEach((r, i) => {
    let date = pDate(g(r, 'date')); let dr = 0, cr = 0;
    if (date) date = fixYear(date, g(r, 'year'), g(r, 'fy'));
    if (map.amt != null) { const a = pNum(g(r, 'amt')); if (a < 0) dr = -a; else cr = a; }
    else { dr = Math.abs(pNum(g(r, 'dr')) || 0); cr = Math.abs(pNum(g(r, 'cr')) || 0); }
    if (!date || (!dr && !cr) || isNaN(dr) || isNaN(cr)) return;
    const b = map.bal != null && g(r, 'bal') !== '' ? pNum(g(r, 'bal')) : null;
    const desc = [g(r, 'reason'), g(r, 'desc')].filter(Boolean).join(' · ') || g(r, 'title');
    lines.push({ date, desc, ref: g(r, 'ref'), dr, cr, bal: b != null && !isNaN(b) ? b : null, line: hr + 2 + i,
      bankName: g(r, 'bankName'), ntn: g(r, 'ntn'), head: g(r, 'head'), code: g(r, 'code'), party: g(r, 'party'), title: g(r, 'title'), fy: g(r, 'fy'), ptype: g(r, 'ptype'), reason: g(r, 'reason'), d0: g(r, 'desc'), fp: fpCol >= 0 ? String(r[fpCol] ?? '') : '' });
  });
  return { lines, multi: map.bankName != null };
}
const key = (t: { date: string; dr: number; cr: number }) => [t.date, Math.round(t.dr * 100), Math.round(t.cr * 100)].join('|');
// a Date typed with the wrong year: trust the Year and FY columns when they agree with each other
function fixYear(date: string, year: string, fy: string): string {
  const Y = parseInt(year, 10), F = parseInt(fy, 10); if (!Y || !F || +date.slice(0, 4) === Y) return date;
  const d2 = Y + date.slice(4); const m = +d2.slice(5, 7), dd = +d2.slice(8, 10);
  if (new Date(Y, m - 1, dd).getDate() !== dd) return date;
  return Y + (m >= 7 ? 1 : 0) === F ? d2 : date;
}
// ---------- the same cleaning as the master upload ----------
const PERSON_CATS: Record<string, string> = { salary: 'Employee', salaries: 'Employee', 'eid allowance': 'Employee', consultancy: 'Vendor', 'cda consultancy': 'Vendor', labour: 'Contractor' };
const CATS = new Set(["advance book", "advance received", "apple", "atm", "balance", "bank charges", "bank guarantee", "bid security", "bill payment", "bill receipt", "bill received", "bills", "car 9709", "car ijarah", "car maintenance", "car rental", "car repair bill", "car tag", "carriage", "carriage charges", "cash", "cda payment received", "cement payment", "chairs payment", "chatgpt", "cheque return", "children", "children account transfer", "club fees", "cms", "corolla 9706", "courier", "credit card", "credit card bill", "credit card payment", "dha bill", "dha bills", "education", "electric bill", "electric meter", "electricity bill", "expense payment", "family", "fbr tax", "fees", "fees student", "fuel", "fuel & maintenance", "fund transfer", "furniture", "gas bill", "gepco bill", "godown rent", "google", "grocery", "hafsa fees", "income tax", "insurance guarantee", "insurance gurantee", "insurance payment", "international sale", "internet bill", "investment", "jazzcash", "kips rent", "labour charges", "labour payment", "lcci fees", "lesco bill", "loan", "loan return", "loan salary", "maid salary", "meals & ent", "meals & entertainment", "meals and entertainment", "meals and entertainmnent", "meals n enter", "medical", "medicine", "membership fees", "mepco bill", "milkman", "mobile", "mobile bill", "mobile bills", "mobilization advance", "moulds sale", "non const charges payment", "none", "office expense", "online", "online cash deposit", "online purchase", "online qaria", "online quran", "online sale", "online sale receipt", "online sales", "opening balance", "outing", "parents", "passport fees", "payment received", "pe salary", "pec expense", "pec renewal", "personal expenses", "petrol payment", "police loan", "police shuhada fund loan", "profit", "ptcl bill", "qaria online", "quickbooks", "quran online", "qurbani", "qurbani payment", "rent", "rent academy", "rent godown", "rent staff accomodation", "reversal", "revo payment", "revo rent", "revo sale", "room reservation", "sale return", "sales return", "school fees", "secp", "secp fees", "shopping", "silver sales", "site expense", "staff accomodation", "staff accomodation rent", "staff residence bill", "steel payment", "sub base", "sui gas bill", "suzuki rent", "suzuki rental", "taha fees", "tax", "tcs", "tcs charges", "tcs sale receipt", "transfer", "tucson", "tuition", "tution", "university fees", "unknown", "unloading charges", "visa fees", "warehouse rent", "water sewerage bill", "water tanker", "website", "wht", "withholding tax", "woodwork"]);
const OWN = new Set(["askari bank", "ct albaraka", "ct inter", "ct meezan c", "ct meezan s", "ct meezan-c", "ct meezan-s", "ct rwp", "gbs meezan", "junaid bin suhail", "junaid inter", "junaid meezan", "junaid raya", "m a suhail inter", "mcb gbs", "meezan gbs", "meezan sa", "myscon", "myscon inter", "primotrends", "sa meezan", "sa raya", "ubl"]);
const CONTRACTOR = /\b(contractor|contr|labour|painter|tile fixer|mason|plumber|carpenter|electrician|ceiling|plaster|shuttering)\b/i;
type Clean = { party: string; code: string; hint: string; cat: string; used: boolean };
function cleanParty(l: Line): Clean {
  const p = l.party.trim(), rsn = l.reason.trim() === '-' ? '' : l.reason.trim(), code = l.code.trim() === '-' ? '' : l.code.trim(), pl = p.toLowerCase();
  if (code) return { party: l.title.trim() || p, code, hint: /^E/i.test(code) ? 'Employee' : '', cat: CATS.has(pl) || pl in PERSON_CATS ? p : '', used: false };
  if (pl in PERSON_CATS) return rsn ? { party: rsn, code: '', hint: PERSON_CATS[pl], cat: p, used: true } : { party: '', code: '', hint: '', cat: p, used: false };
  if (CATS.has(pl) || OWN.has(pl) || !p || p === '-') return { party: '', code: '', hint: '', cat: p === '-' ? '' : p, used: false };
  return { party: p, code: '', hint: '', cat: '', used: false };
}
const KIND_RX: [RegExp, string][] = [[/^(opening balance|balance)$/, 'opening'], [/^unallocated\b/, 'unalloc'], [/^company\b/, 'company'], [/^other business\b/, 'other'], [/^personal\b/, 'personal'],
  [/^inter\b/, 'inter'], [/^(investment|investor|inv)\b/, 'inv'], [/^loans?\b/, 'loan'], [/^csr\b/, 'csr']];
const PRIV_PAY = ['unalloc', 'company'];
const digits = (s: unknown) => String(s || '').replace(/\D/g, '').replace(/^0+/, '');
const words = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !['construction', 'establishment', 'the', 'and', 'no', '20'].includes(w));

async function all(coll: string) {
  const out: { id: string; data: any }[] = []; let from = 0;
  for (;;) { const { data, error } = await db.from('records').select('id,data').eq('coll', coll).order('id').range(from, from + 999);   /* fixed order, or pages can skip lines */ if (error) throw error; out.push(...data); if (data.length < 1000) break; from += 1000; }
  return out;
}

/* ---------- people who pay on behalf: Bills and Fund Received tabs ---------- */
const AG_COLS: Record<string, RegExp> = { vno: /^(cpv|bpv|voucher|v ?no)/, date: /^date$/, head: /^head$/, desc: /^desc/, details: /^details?$/, party: /party/, unit: /^unit$/, qty: /^qty|quantity/, rate: /^rate$/, amount: /^amount$/, debit: /^debit$/, ref: /cash\/cheque|cheque|^ref/, remarks: /remarks?|^received from/, project: /^project$/, from: /^from$|paid by/ };
const AG_PROJ: Record<string, string> = { 'JMC': 'PRJ-03', 'PS': 'PRJ-04', 'G-9': 'PRJ-04', 'G-5': 'PRJ-04', 'RAMNA': 'PRJ-04', 'F-8': 'PRJ-04', 'F-7': 'PRJ-04', 'SABZI MANDI': 'PRJ-04', 'POLICE LINE': 'PRJ-04', 'POLICE LINES': 'PRJ-04' };
const agNorm = (s: string) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[().,\-\/']/g, ' ').split(/\s+/).filter((w) => w && !['sb', 'sahib', 'mr', 'islamabad', 'isl', 'the', 'm', 'muhammad', 'col', 'r', 'retd'].includes(w)).join(' ');
async function personSync(agentId: string, rows: string[][]) {
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const agents = (await all('agents')).map((r) => r.data); const me = agents.find((a) => a.id === agentId);
  if (!me) return { error: `Person ${agentId} is not in MYSCON. Check the ID on the Paid on behalf page.` };
  const hi = rows.findIndex((r) => r.filter((c) => Object.values(AG_COLS).some((rx) => rx.test(c.trim().toLowerCase()))).length >= 3);
  if (hi < 0) return { error: 'No Bills or Fund Received headings found in this tab.' };
  const H = rows[hi].map((c) => c.trim().toLowerCase()); const col: Record<string, number> = {};
  for (const [k, rx] of Object.entries(AG_COLS)) { const i = H.findIndex((x) => rx.test(x)); if (i >= 0 && col[k] == null) col[k] = i; }
  const kind = col.head != null && col.amount != null && col.party != null ? 'bills' : col.amount != null && col.remarks != null ? 'funds' : col.debit != null && col.party != null ? 'direct' : null;
  if (!kind) return { error: 'This tab is not a Bills, Fund Received or direct-payments tab.' };
  const g = (r: string[], k: string) => (col[k] != null ? String(r[col[k]] ?? '').trim() : '');
  const stamp = Date.now(); const sid = stamp.toString(36); let seq = 0; const nid = (p: string) => `${p}-SH-${sid}-${seq++}`;
  const fromKind = (s: string) => { s = s.toLowerCase(); if (/waheed|\bcol\b|\bct\b/.test(s)) return 'Col Abdul Waheed'; if (/junaid/.test(s)) return 'Junaid'; if (/myscon/.test(s)) return 'MYSCON'; if (/\bcash\b/.test(s)) return 'Cash'; return 'Other'; };
  const out: any[] = [];
  for (const r of rows.slice(hi + 1)) {
    const date = pDate(g(r, 'date')); if (!date) continue;
    if (kind === 'funds') {
      const a = Math.abs(pNum(g(r, 'amount'))); if (!a) continue; const rem = g(r, 'remarks'); const from = g(r, 'from') || fromKind(rem); const fa = agents.find((x) => x.name === from);
      out.push({ coll: 'agentFunds', agent: agentId, date, ref: g(r, 'ref'), amount: a, from, fromAgent: fa ? fa.id : '', remarks: rem });
    } else {
      const a = Math.abs(pNum(g(r, kind === 'bills' ? 'amount' : 'debit'))); if (!a) continue; const pn = g(r, 'party'); const code = g(r, 'project').toUpperCase();
      const ta = /fund|transfer|imprest/i.test(g(r, 'head') + ' ' + g(r, 'desc')) ? agents.find((x) => agNorm(x.name.replace(/\s*\(.*\)/, '')) === agNorm(pn) && x.id !== agentId) : null;
      out.push({ coll: 'agentBills', agent: agentId, vno: g(r, 'vno'), date, head: g(r, 'head') || (kind === 'bills' ? '' : 'Direct payment'), desc: g(r, 'desc'), details: g(r, 'details'), partyName: pn === '-' ? '' : pn, unit: g(r, 'unit'), qty: pNum(g(r, 'qty')) || '', rate: pNum(g(r, 'rate')) || '', amount: a, projCode: code, project: AG_PROJ[code] || '', site: code && !['PS', 'JMC'].includes(code) ? code : '', toAgent: ta ? ta.id : '' });
    }
  }
  const k = (x: any) => [x.agent, x.date, Math.round(x.amount), String(x.vno || x.ref || '').toLowerCase(), String(x.desc || x.remarks || '').toLowerCase().slice(0, 30)].join('|');
  const existing = [...(await all('agentFunds')), ...(await all('agentBills'))].map((r) => r.data).filter((x) => x.agent === agentId);
  const have: Record<string, number> = {}; existing.forEach((x) => (have[k(x)] = (have[k(x)] || 0) + 1));
  const seen: Record<string, number> = {}; const add = out.filter((x) => { const kk = k(x); seen[kk] = (seen[kk] || 0) + 1; return seen[kk] > (have[kk] || 0); });
  // link payees to the Directory; add those paid Rs 50,000 or more in total
  const dir = (await all('dir')).map((r) => r.data); const dk: Record<string, string> = {}; dir.forEach((d) => (dk[agNorm(d.name)] = d.id));
  const set = (await db.from('records').select('data').eq('coll', 'set').eq('id', 'main').maybeSingle()).data?.data || {}; const min = +set.agentDirMin || 50000;
  const tot: Record<string, { name: string; amt: number; heads: string[] }> = {};
  [...existing.filter((x) => x.partyName && !x.party), ...add.filter((x) => x.coll === 'agentBills' && x.partyName && !x.toAgent)].forEach((x) => { const kk = agNorm(x.partyName); if (!kk || dk[kk]) return; (tot[kk] = tot[kk] || { name: x.partyName, amt: 0, heads: [] }).amt += x.amount; tot[kk].heads.push(x.head || ''); });
  let newP = 0;
  for (const [kk, v] of Object.entries(tot)) {
    if (v.amt < min) continue;
    const ty = v.heads.some((h) => /wage|labour/i.test(h)) ? 'Contractor' : v.heads.some((h) => /salar/i.test(h)) ? 'Employee' : 'Vendor';
    const id = nid(({ Vendor: 'V', Contractor: 'SC', Employee: 'E' } as Record<string, string>)[ty]);
    const d = { id, type: ty, name: v.name.replace(/\b\w+/g, (w) => w[0] + w.slice(1).toLowerCase()), code: '', idType: '', uid: '', kinds: [], fromOld: true, regBy: 'Google Sheet (payer)', regDate: new Date().toISOString().slice(0, 10) };
    await db.from('records').insert({ coll: 'dir', id, project: null, data: d }); dk[kk] = id; newP++;
  }
  const recs = add.map((x) => { const { coll, ...d } = x; const id = nid(coll === 'agentFunds' ? 'AF' : 'AB'); if (coll === 'agentBills') d.party = dk[agNorm(d.partyName)] || ''; return { coll, id, project: d.project || null, data: { id, ...d, agentEmp: me.dir || '', imp: 'AI-SH-' + sid } }; });
  for (let i = 0; i < recs.length; i += 500) { const { error } = await db.from('records').insert(recs.slice(i, i + 500)); if (error) return { error: error.message }; }
  return { added: recs.length, removed: 0, matched: 0, newParties: newP, skipped: out.length - add.length };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (!Deno.env.get('BANK_SYNC_KEY') || req.headers.get('x-sync-key') !== Deno.env.get('BANK_SYNC_KEY')) return json({ error: 'Wrong sync key.' }, 403);
  const body = await req.json().catch(() => null);
  if (!body || typeof body.bank !== 'string' || !Array.isArray(body.rows)) return json({ error: 'Bad request.' }, 400);
  console.log(JSON.stringify({ mode: body.mode || 'full', bank: body.bank, rows: body.rows.length, gone: Array.isArray(body.gone) ? body.gone.length : 0, last: body.last, header: (body.header || []).slice(-1)[0] }));
  // master sheet, changes only: the sheet sends rows that are new or edited ({fp, cells}) and the fingerprints of rows gone
  if (body.mode === 'delta') {
    const header: string[][] = (body.header || []).map((r: unknown[]) => (r || []).map((c) => String(c ?? '')));
    if (!header.length) return json({ error: 'Header rows missing.' }, 400);
    const hdr = header.map((r, i) => (i === header.length - 1 ? [...r, '__fp'] : r));
    body.rows = [...hdr, ...body.rows.map((x: any) => [...(x.cells || []).map((c: unknown) => String(c ?? '')), String(x.fp || '')])];
  }

  // a tab linked to a person who pays on the company's behalf (TABS value 'AG-..') goes to that person's account
  if (/^AG-/.test(body.bank)) return json(await personSync(body.bank, body.rows.map((r: unknown[]) => (r || []).map((c) => String(c ?? '')))));
  const { lines, multi, error } = parse(body.rows.map((r: unknown[]) => (r || []).map((c) => String(c ?? ''))));
  if (error) return json({ error }, 400);
  const stamp = Date.now(); const sid = stamp.toString(36); let seq = 0; const nid = (p: string) => `${p}-SH-${sid}-${seq++}`;

  // which bank account each line belongs to
  const banks = await all('banks');
  const bankFor: Map<Line, string> = new Map();
  if (multi || body.bank === 'AUTO') {
    const bIdx: Record<string, any> = {}; banks.forEach((x) => (bIdx[((x.data.name || '') + ' · ' + (x.data.holder || '')).toLowerCase()] = x));
    for (const l of lines) {
      const k = (l.bankName + ' · ' + l.ntn).toLowerCase();
      let b = bIdx[k];
      if (!b) {
        const id = nid('BK'); b = { id, data: { id, name: l.bankName || 'Bank account', holder: l.ntn, acct: '', opening: 0, openDate: l.date, fromOld: true } };
        await db.from('records').insert({ coll: 'banks', id, project: null, data: b.data }); banks.push(b); bIdx[k] = b;
      }
      bankFor.set(l, b.id);
    }
  } else {
    if (!banks.some((b) => b.id === body.bank)) return json({ error: `Bank account ${body.bank} is not in MYSCON. Check the ID in the script, or use 'AUTO' for a tab with a Bank column.` }, 400);
    lines.forEach((l) => bankFor.set(l, body.bank));
  }

  // projects and parties (old-data format)
  const projects = (await all('projects')).map((r) => r.data);
  const dir = (await all('dir')).map((r) => r.data);
  const setRec = (await db.from('records').select('data').eq('coll', 'set').eq('id', 'main').maybeSingle()).data?.data || {};
  const hm: Record<string, { to: string; auto?: boolean; since?: string }> = { ...(setRec.headMap || {}) };
  const master = Object.keys(hm).length > 0; let hmNew = 0;
  const hmLow: Record<string, string> = {}; Object.keys(hm).forEach((k) => (hmLow[k.toLowerCase()] = k));
  const fuzzy: Record<string, string | null> = {};
  const projectOf = (h: string) => {
    if (!h) return null; if (h in fuzzy) return fuzzy[h];
    const hw = words(h); let best: string | null = null, bs = 0;
    projects.forEach((p) => { const pw = words(p.name); const sc = hw.filter((w) => pw.includes(w)).length; if (sc > bs) { bs = sc; best = p.id; } });
    return (fuzzy[h] = bs >= 2 || (bs >= 1 && hw.length === 1) ? best : null);
  };
  // where a line goes: a project id, or unalloc / company / other / personal / inter / inv / loan / csr / opening
  const targetOf = (l: Line, date: string): string | null => {
    const h = l.head.trim();
    if (!h) return master ? 'unalloc' : null;   // master format: a line with no Head stays Admin / CEO only until allocated
    const k = h in hm ? h : hmLow[h.toLowerCase()]; if (k) return hm[k].to;
    const pj = projects.find((p) => p.id.toLowerCase() === h.toLowerCase() || String(p.name || '').trim().toLowerCase() === h.toLowerCase()); if (pj) return pj.id;
    const s = h.toLowerCase(); for (const [rx, t] of KIND_RX) if (rx.test(s)) return t;
    if (!master) return projectOf(h);
    hm[h] = { to: 'unalloc', auto: true, since: date }; hmLow[s] = h; hmNew++; return 'unalloc';
  };
  const partyOf = async (c: Clean, create: boolean) => {
    if (!c.code && !c.party) return null; const nm = c.party.toLowerCase();
    let d = dir.find((x) => c.code && (String(x.code || '').toLowerCase() === c.code.toLowerCase() || x.id.toLowerCase() === c.code.toLowerCase()))
      || dir.find((x) => nm && String(x.name || '').toLowerCase() === nm)
      || dir.find((x) => nm && (x.aliases || []).some((a: string) => String(a).toLowerCase() === nm));
    for (let i = 0; d && d.merged && d.mergedInto && i < 5; i++) d = dir.find((x) => x.id === d.mergedInto) || d;
    if (!d && create) {
      const ty = c.hint || (/^E\d/i.test(c.code) ? 'Employee' : CONTRACTOR.test(c.party) ? 'Contractor' : 'Vendor');
      const id = nid(({ Employee: 'E', Vendor: 'V', Contractor: 'SC', Labour: 'L' } as Record<string, string>)[ty]); d = { id, type: ty, name: c.party || 'Party ' + c.code, code: c.code, idType: '', uid: '', kinds: [], fromOld: true };
      await db.from('records').insert({ coll: 'dir', id, project: null, data: d }); dir.push(d);
    }
    return d ? d.id : null;
  };

  // confidential kinds (visible only to Admin / CEO)
  const KINDS: Record<string, string> = { inv: 'Investment', loan: 'Loan', csr: 'CSR', inter: 'Inter transfer', unalloc: 'Unallocated', company: 'Company', other: 'Other business', personal: 'Personal' };
  const tgt: Map<Line, string | null> = new Map(); lines.forEach((l) => tgt.set(l, l.head || l.code || l.party || (multi && master) ? targetOf(l, l.date) : null));
  const invs = (await all('invParties')).map((r) => r.data);
  const invOf = async (l: Line, kind: string) => {
    const code = String(l.code || '').trim(), name = String(l.party || l.title || '').trim(); if (!code && !name) return null;
    let p = invs.find((x) => code && String(x.code || '').toLowerCase() === code.toLowerCase()) || invs.find((x) => name && String(x.name || '').toLowerCase() === name.toLowerCase());
    if (!p) {
      const d = dir.find((x) => code && String(x.code || '').toLowerCase() === code.toLowerCase()) || dir.find((x) => name && String(x.name || '').toLowerCase() === name.toLowerCase());
      p = { id: nid('IN'), name: d ? d.name : name || 'Party ' + code, code: code || d?.code || '', dir: d ? d.id : '', kind, since: l.date, by: 'Google Sheet' };
      await db.from('records').insert({ coll: 'invParties', id: p.id, project: null, data: p }); invs.push(p);
    }
    return p.id;
  };
  const hbLow: Record<string, { to: string; cat: string }> = {}; Object.entries(setRec.headBook || {}).forEach(([k, v]: [string, any]) => (hbLow[k.trim().toLowerCase()] = v));
  const hbOf = (h: string) => hbLow[String(h || '').trim().toLowerCase()] || null;
  const used = new Set<string>();
  const totals: any = { added: 0, removed: 0, flagged: 0, matched: 0, payments: 0, linked: 0, changed: 0, toReview: 0 };
  const imp = 'BI-SH-' + sid;
  async function buildLine(l: Line, bank: string): Promise<any> {
    const to = tgt.get(l) ?? null; const isProj = !!to && projects.some((p) => p.id === to); const conf = to && !isProj ? to : null;
    const c = cleanParty(l);
    const desc = [c.cat, c.used ? '' : (l.reason === '-' ? '' : l.reason), l.d0].filter(Boolean).join(' · ') || l.title || l.desc;
    const t: any = { id: nid('BT'), bank, date: l.date, desc, ref: l.ref, dr: l.dr, cr: l.cr, bal: l.bal, seqNo: l.line, match: null, imp, src: 'sheet' };
    if (conf && !PRIV_PAY.includes(conf)) {
      Object.assign(t, { conf, head: l.head, fy: l.fy, partyName: c.party || l.party || l.title || '', match: { type: 'category', cat: KINDS[conf], auto: true } });
      if (conf === 'inv' || conf === 'loan') t.party = await invOf({ ...l, party: c.party || l.party, code: c.code }, conf === 'inv' ? 'Investor' : 'Lender');
    } else if (to || l.head || l.code || l.party) {
      t.project = isProj ? to : null; t.head = l.head; t.fy = l.fy; t.partyName = c.party; if (conf) t.conf = conf;
      t.party = await partyOf(c, l.dr > 0);
      if (l.dr > 0 && t.party) {
        const pid = nid('PY');
        await db.from('records').insert({ coll: 'payments', id: pid, project: t.project, data: { id: pid, date: l.date, payee: t.party, project: t.project, amount: l.dr, pr: '', mode: 'Bank (old data)', ref: (desc || l.title).slice(0, 60), bankTx: t.id, fy: l.fy, byName: 'Google Sheet', ...(conf ? { conf } : {}) } });
        t.match = { type: 'payment', id: pid, auto: true }; used.add(pid); totals.payments++;
      }
      if (conf && !t.match) t.match = { type: 'category', cat: KINDS[conf], auto: true };
    }
    if (l.fp) t.rowHash = l.fp;
    // heads chart (v16.2): a new line of a charted head is booked to its project and expense head at once
    const hb = setRec.headBookAuto && l.head ? hbOf(l.head) : null;
    if (hb && hb.to && hb.cat && (hb.to === 'HO' || projects.some((p) => p.id === hb.to)) && t.dr > 0 && !t.party && t.match?.type !== 'payment' && ((t.project && !t.conf) || t.conf === 'unalloc')) {
      const from = { project: t.project || null, conf: t.conf || null };
      t.booked = { to: hb.to, head: hb.cat, by: 'Google Sheet (heads chart)', ts: stamp, from, chart: true, auto: true };
      if (hb.to === 'HO') { t.project = null; t.conf = 'company'; } else { t.project = hb.to; delete t.conf; }
      totals.booked = (totals.booked || 0) + 1;
    }
    return t;
  }

  // a change to a line already in MYSCON waits for Admin / CEO (Bank page → Google Sheet changes)
  const review: any[] = [];
  const summary = (t: any) => ({ date: t.date, desc: t.desc, dr: t.dr, cr: t.cr, head: t.head || '', partyName: t.partyName || '', bank: t.bank });
  const lineSum = (l: Line, bank: string) => ({ date: l.date, desc: l.desc, dr: l.dr, cr: l.cr, head: l.head, party: cleanParty(l).party, code: l.code, title: l.title, reason: l.reason, d0: l.d0, fy: l.fy, bank, target: tgt.get(l) ?? null });

  if (body.mode === 'delta') {
    const gone: string[] = Array.isArray(body.gone) ? body.gone.map(String) : [];
    // MYSCON lines whose sheet row is gone (edited or deleted in the sheet): only the fields needed, looked up by bank + date
    const goneLines: { id: string; data: any }[] = [];
    for (let i = 0; i < gone.length; i += 300) {
      const { data, error: e } = await db.from('records').select('id,bank:data->>bank,date:data->>date,dr:data->>dr,cr:data->>cr,rowHash:data->>rowHash,desc:data->>desc,head:data->>head,partyName:data->>partyName')
        .eq('coll', 'bankTx').in('data->>rowHash', gone.slice(i, i + 300));
      if (e) return json({ error: e.message }, 500);
      (data || []).forEach((r: any) => goneLines.push({ id: r.id, data: { ...r, dr: +r.dr || 0, cr: +r.cr || 0 } }));
    }
    const goneBy: Record<string, { id: string; data: any }[]> = {};
    goneLines.forEach((g) => (goneBy[g.data.bank + '|' + g.data.date] = goneBy[g.data.bank + '|' + g.data.date] || []).push(g));
    const paired = new Set<string>();
    const fresh = lines.filter((l) => tgt.get(l) !== 'opening');
    // existing lines in the same dates, to link (first time) instead of adding twice
    const dates = fresh.map((l) => l.date).sort();
    let near: any[] = [];
    if (dates.length) {
      for (let pg = 0; ; pg++) {
        const { data, error: e } = await db.from('records').select('id,bank:data->>bank,date:data->>date,dr:data->>dr,cr:data->>cr,rh:data->>rowHash').eq('coll', 'bankTx')
          .gte('data->>date', dates[0]).lte('data->>date', dates[dates.length - 1]).order('id').range(pg * 1000, pg * 1000 + 999);   /* fixed order: no line is skipped */
        if (e) return json({ error: e.message }, 500);
        near = near.concat(data || []); if (!data || data.length < 1000) break;
      }
    }
    const k4 = (b: string, d: string, dr: number, cr: number) => [b, d, Math.round(+dr * 100), Math.round(+cr * 100)].join('|');
    const linkedFp = new Set(near.filter((r) => r.rh).map((r) => r.rh));
    const free: Record<string, any[]> = {}; near.filter((r) => !r.rh).forEach((r) => (free[k4(r.bank, r.date, r.dr, r.cr)] = free[k4(r.bank, r.date, r.dr, r.cr)] || []).push(r));
    const links: { id: string; fp: string }[] = []; const add: any[] = [];
    const same = (a: string, b: string) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    let relinked = 0;
    // most of the sheet reported changed at once (columns inserted, moved or shifted): link by bank, date and amount only,
    // change nothing in MYSCON and send nothing to review; one alert tells Admin / CEO to check the sheet
    const mass = gone.length > 2000;
    for (const l of fresh) {
      const bank = bankFor.get(l)!;
      if (l.fp && linkedFp.has(l.fp)) continue;   // already in MYSCON (a repeat of an earlier part)
      // an edited row: a gone row of the same bank and date (same amount preferred)
      const cand = (goneBy[bank + '|' + l.date] || []).filter((g) => !paired.has(g.id));
      const sameAmt = cand.find((g) => Math.abs(g.data.dr - l.dr) < 0.5 && Math.abs(g.data.cr - l.cr) < 0.5);
      const ed = sameAmt || (cand.length === 1 ? cand[0] : null);
      if (ed) {
        paired.add(ed.id);
        // only the fingerprint changed (for example a column was added to the sheet): relink quietly, nothing to review
        if (mass && sameAmt !== ed) continue;
        if (sameAmt === ed && (mass || same(ed.data.head, l.head)) && (mass || [cleanParty(l).party, l.party, l.title].some((x) => same(ed.data.partyName, x)))) { if (l.fp) { links.push({ id: ed.id, fp: l.fp }); linkedFp.add(l.fp); } relinked++; continue; }
        review.push({ id: 'SCC-' + ed.id, kind: 'changed', line: ed.id, oldFp: ed.data.rowHash, newFp: l.fp, old: summary(ed.data), new: lineSum(l, bank), status: 'Pending', ts: stamp, sheet: String(body.sheet || '').slice(0, 80) });
        continue;
      }
      const f = free[k4(bank, l.date, l.dr, l.cr)];
      if (f && f.length) { const r = f.shift(); if (l.fp) links.push({ id: r.id, fp: l.fp }); continue; }   // the same line is already in MYSCON (uploaded earlier): link it
      add.push(await buildLine(l, bank));
    }
    if (body.last !== false && !mass) goneLines.filter((g) => !paired.has(g.id)).forEach((g) => review.push({ id: 'SCR-' + g.id, kind: 'removed', line: g.id, oldFp: g.data.rowHash, old: summary(g.data), status: 'Pending', ts: stamp, sheet: String(body.sheet || '').slice(0, 80) }));
    for (let i = 0; i < add.length; i += 500) { const { error: e } = await db.from('records').insert(add.slice(i, i + 500).map((d) => ({ coll: 'bankTx', id: d.id, project: d.project ?? null, data: d }))); if (e) return json({ error: e.message }, 500); }
    for (let i = 0; i < links.length; i += 500) { const { error: e } = await db.rpc('bank_link_rows', { pairs: links.slice(i, i + 500) }); if (e) return json({ error: e.message }, 500); }
    totals.added = add.length; totals.linked = links.length; totals.relinked = relinked;
    if (mass) {
      totals.mass = true;
      const aid = 'AL-SM-' + new Date().toISOString().slice(0, 10);   // one alert a day, not one per batch
      await db.from('records').upsert({ coll: 'alerts', id: aid, project: null, data: { id: aid, ts: stamp, to: ['CEO'], read: [],
        text: 'Almost every row of the Google Sheet "' + String(body.sheet || '').slice(0, 60) + '" changed at once. In several rows the values have moved to other columns (for example the Head is empty and its name is in the Party column), which happens when cells are inserted into part of the sheet. MYSCON linked the rows by bank, date and amount and changed nothing. Please check the sheet columns.' } }, { onConflict: 'coll,id' });
    }
    await finishReview();
    await pairInter();
    await saveHeads();
    if (totals.added) await db.from('records').insert({ coll: 'bankImports', id: imp, project: null, data: { id: imp, bank: 'several', file: 'Google Sheet: ' + String(body.sheet || '').slice(0, 80), rows: totals.added, by: 'Sheet sync', byName: 'Google Sheet', ts: stamp } });
    console.log(JSON.stringify(totals));
    return json(totals);
  }
  async function finishReview() {
    if (!review.length) return;
    const ids = [...new Set(review.flatMap((r) => [r.id, 'SCC-' + r.line]))];
    let had: any[] = [];
    for (let i = 0; i < ids.length; i += 300) { const { data } = await db.from('records').select('id,status:data->>status').eq('coll', 'sheetChanges').in('id', ids.slice(i, i + 300)); had = had.concat(data || []); }
    const known = new Set(had.filter((r: any) => r.status === 'Pending' || !r.status).map((r: any) => r.id));
    // a line already waiting as "edited" is not reported again as "deleted"; a decided change can come back if the sheet changes again
    const fresh = review.filter((r) => !known.has(r.id) && !(r.kind === 'removed' && known.has('SCC-' + r.line)));
    const decided = new Set(had.filter((r: any) => r.status && r.status !== 'Pending').map((r: any) => r.id));
    const del = fresh.filter((r) => decided.has(r.id)).map((r) => r.id);
    for (let i = 0; i < del.length; i += 300) await db.from('records').delete().eq('coll', 'sheetChanges').in('id', del.slice(i, i + 300));
    for (let i = 0; i < fresh.length; i += 500) await db.from('records').insert(fresh.slice(i, i + 500).map((r) => ({ coll: 'sheetChanges', id: r.id, project: null, data: r })));
    totals.toReview = fresh.length; totals.changed = fresh.filter((r) => r.kind === 'changed').length;
    if (fresh.length) await db.from('records').insert({ coll: 'alerts', id: 'AL-SC-' + sid, project: null,
      data: { id: 'AL-SC-' + sid, ts: stamp, to: ['CEO'], read: [], text: `${fresh.length} line(s) already in MYSCON were edited or deleted in the Google Sheet. Approve or keep them under Accounts → Bank → Google Sheet changes.` } });
  }
  const existingAll = await all('bankTx');
  const payments = (await all('payments')).map((r) => r.data).filter((p) => !['Cash in hand', 'Cash'].includes(p.mode));
  existingAll.filter((r) => r.data.match?.type === 'payment').forEach((r) => used.add(r.data.match.id));

  for (const bank of new Set(bankFor.values())) {
    const mine = lines.filter((l) => bankFor.get(l) === bank && tgt.get(l) !== 'opening');   // opening balances are set on the account, never a line
    const existing = existingAll.filter((r) => r.data.bank === bank);
    if (!mine.length && existing.some((r) => r.data.src === 'sheet')) continue;   // never wipe an account because a tab came through empty
    const want: Record<string, Line[]> = {}; mine.forEach((l) => (want[key(l)] = want[key(l)] || []).push(l));
    const have: Record<string, { id: string; data: any }[]> = {}; existing.forEach((r) => (have[key(r.data)] = have[key(r.data)] || []).push(r));
    const add: any[] = [];
    for (const k of new Set([...Object.keys(want), ...Object.keys(have)])) {
      const w = want[k] || [], h = (have[k] || []).slice().sort((a, b) => (b.data.match ? 1 : 0) - (a.data.match ? 1 : 0));
      for (const l of w.slice(h.length)) {
        const t = await buildLine(l, bank);
        add.push(t);
      }
      // a sheet line no longer in the sheet: never deleted here; Admin / CEO decide (Google Sheet changes)
      h.slice(w.length).filter((r) => r.data.src === 'sheet').forEach((r) => review.push({ id: 'SCR-' + r.id, kind: 'removed', line: r.id, old: summary(r.data), status: 'Pending', ts: stamp, sheet: String(body.sheet || '').slice(0, 80) }));
    }
    // match plain-statement withdrawals to MYSCON payments
    for (const t of add) {
      if (!(t.dr > 0) || t.match) continue;
      const c = payments.filter((p) => !used.has(p.id) && Math.abs(p.amount - t.dr) < 0.5);
      if (!c.length) continue;
      const td = digits(t.ref) + ' ' + digits(t.desc);
      let hit = c.find((p) => { const d = digits(p.ref); return d.length >= 4 && td.includes(d); });
      if (!hit) { const near = c.filter((p) => Math.abs(+new Date(p.date) - +new Date(t.date)) <= 7 * 864e5); if (near.length === 1) hit = near[0]; }
      if (hit) { t.match = { type: 'payment', id: hit.id, auto: true }; used.add(hit.id); totals.matched++; }
    }
    for (let i = 0; i < add.length; i += 500) {
      const { error: e } = await db.from('records').insert(add.slice(i, i + 500).map((d) => ({ coll: 'bankTx', id: d.id, project: d.project ?? null, data: d })));
      if (e) return json({ error: e.message }, 500);
    }
    totals.added += add.length;
  }

  await finishReview();
  await pairInter();
  await saveHeads();
  if (totals.added) {
    await db.from('records').insert({ coll: 'bankImports', id: imp, project: null,
      data: { id: imp, bank: multi ? 'several' : body.bank, file: 'Google Sheet: ' + String(body.sheet || '').slice(0, 80), rows: totals.added, by: 'Sheet sync', byName: 'Google Sheet', ts: stamp } });
  }
  console.log(JSON.stringify(totals));
  return json(totals);

  // pair transfers between your own accounts (same amount, out of one account and into another within 3 days)
  async function pairInter() {
  const { data: interRows } = await db.from('records').select('id,data').eq('coll', 'bankTx').eq('data->>conf', 'inter').is('data->>pair', null);
  const inter = interRows || [];
  for (const o of inter.filter((r) => r.data.dr > 0)) {
    if (o.data.pair) continue;
    const c = inter.filter((r) => !r.data.pair && r.data.cr > 0 && r.data.bank !== o.data.bank && Math.abs(r.data.cr - o.data.dr) < 0.5 && Math.abs(+new Date(r.data.date) - +new Date(o.data.date)) <= 3 * 864e5)
      .sort((a, b) => Math.abs(+new Date(a.data.date) - +new Date(o.data.date)) - Math.abs(+new Date(b.data.date) - +new Date(o.data.date)))[0];
    if (!c) continue;
    o.data.pair = c.id; c.data.pair = o.id;
    await db.from('records').update({ data: o.data }).eq('coll', 'bankTx').eq('id', o.id);
    await db.from('records').update({ data: c.data }).eq('coll', 'bankTx').eq('id', c.id);
  }
  }
  async function saveHeads() {
  if (hmNew) {
    await db.from('records').update({ data: { ...setRec, headMap: hm } }).eq('coll', 'set').eq('id', 'main');
    await db.from('records').insert({ coll: 'alerts', id: 'AL-BH-' + sid, project: null,
      data: { id: 'AL-BH-' + sid, ts: stamp, to: ['CEO'], read: [], text: `${hmNew} new Head(s) came from the Google Sheet and went to Unallocated. Choose where they go under Accounts → Bank → Where Google Sheet heads go.` } });
  }
  totals.newHeads = hmNew;
  }
});
