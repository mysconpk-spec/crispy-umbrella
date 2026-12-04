/* MYSCON live layer
   Turns the shared screens in core.js into a multi-user app:
   real logins (Supabase Auth), one shared database, live updates,
   bill photos in private storage, user administration for the CEO.
   Business rules are enforced again on the server (supabase/schema.sql),
   so nobody can bypass a limit by editing the app. */
(function () {
  'use strict';
  const CFG = window.MYSCON_CONFIG || {};
  const L = window.LIVE;
  const $ = (id) => document.getElementById(id);
  if (!CFG.supabaseUrl || CFG.supabaseUrl.includes('YOUR-PROJECT')) {
    $('loginMsg').textContent = 'Setup is not finished: put your Supabase URL and key in config.js.';
    return;
  }
  // keep only https://<project>.supabase.co (a pasted /rest/v1/ or trailing slash breaks sign-in)
  if (/supabase\.com\/dashboard/.test(String(CFG.supabaseUrl))) { $('loginMsg').textContent = 'config.js has the Supabase dashboard address. Use the Project URL (https://<id>.supabase.co) instead.'; return; }
  const m = String(CFG.supabaseUrl).trim().match(/^https?:\/\/[^/\s]+/);
  if (m) CFG.supabaseUrl = m[0];
  const sb = supabase.createClient(CFG.supabaseUrl, String(CFG.supabaseAnonKey).trim(), { auth: { persistSession: true, autoRefreshToken: true } });
  L.sb = sb;

  const ARR = ['projects','mats','dir','boq','pos','moves','returns','demands','tools','toolReqs','assets','vouchers','tasks',
    'openings','closings','bills','payments','prs','subBills','alerts','emails','quality','rateReqs','audit','banks','bankTx','bankImports',
    'workItems','cbills','retentions','attendance','mess','checks','idcards','checkReqs','income',
    'staffAtt','leaves','advances','spends','payroll','gallery','posts',
    'hrTerms','centres','oexp','dirChanges','todos',
    'invParties','invTx','csrTx','confDaily','privTotals',
    'agents','agentFunds','agentBills','agentImports','ceoActs','agreements','sheetChanges'];
  const STAFF_ALL = ['CEO','ADM'];   // others see the projects given to their login, or every project when given "All projects"
  let snap = {}, saving = false, again = false, timer = null, counters = {}, asLog = [];
  L.profiles = []; L.emails = {};

  /* ---------------- login ---------------- */
  function showLogin(msg) { $('login').hidden = false; $('appRoot').hidden = true; $('loginMsg').textContent = msg || ''; }
  function showApp() { $('login').hidden = true; $('appRoot').hidden = false; }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginMsg').textContent = 'Signing in…';
    const id = $('lgEmail').value.trim();
    const { error } = await sb.auth.signInWithPassword({ email: id.includes('@') ? id : id.toLowerCase() + '@' + (CFG.loginDomain || 'login.myscon.pk'), password: $('lgPass').value });
    if (error) { $('loginMsg').textContent = error.message === 'Invalid login credentials' ? 'Email or password is wrong.' : error.message; return; }
    start();
  });
  $('forgotBtn').addEventListener('click', async () => {
    const em = $('lgEmail').value.trim();
    if (!em) { $('loginMsg').textContent = 'Enter your email first.'; return; }
    if (!em.includes('@')) { $('loginMsg').textContent = 'Logins made from a name have no email. Ask the CEO to set a new password for you.'; return; }
    const { error } = await sb.auth.resetPasswordForEmail(em, { redirectTo: location.origin + location.pathname });
    $('loginMsg').textContent = error ? error.message : 'If this email has an account, a link to set a new password is on its way.';
  });
  $('newPassForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = $('npPass').value;
    if (pw.length < 8) { $('npMsg').textContent = 'Use at least 8 characters.'; return; }
    const { error } = await sb.auth.updateUser({ password: pw });
    $('npMsg').textContent = error ? error.message : 'Password changed.';
    if (!error) { $('newPass').hidden = true; start(); }
  });
  sb.auth.onAuthStateChange((ev) => { if (ev === 'PASSWORD_RECOVERY') { $('login').hidden = true; $('newPass').hidden = false; } });
  window.signOut = async () => { await sb.auth.signOut(); location.reload(); };

  /* ---------------- loading ---------------- */
  async function fetchAll(build) {
    let out = [], from = 0;
    for (;;) {
      const { data, error } = await build().range(from, from + 999);
      if (error) throw error;
      out = out.concat(data);
      if (data.length < 1000) break;
      from += 1000;
    }
    return out;
  }
  // all records, 1,000 at a time, each batch continuing after the last record of the one before (no offsets:
  // fast however large the data grows); a dropped connection is retried before giving up
  async function fetchRecords() {
    let out = [], last = null, tries = 0;
    for (;;) {
      let q = sb.from('records').select('coll,id,data,updated_at').order('coll').order('id').limit(1000);
      if (last) q = q.or(`coll.gt.${pgq(last.coll)},and(coll.eq.${pgq(last.coll)},id.gt.${pgq(last.id)})`);
      const { data, error } = await q;
      if (error) {
        if (++tries <= 4) { await new Promise((r) => setTimeout(r, 1500 * tries)); continue; }
        throw new Error((error.message || 'Network error') + ' (after ' + out.length + ' records)');
      }
      tries = 0; out = out.concat(data); data.forEach((r) => { if (r.updated_at > syncTs) syncTs = r.updated_at; });
      const m = $('loginMsg'); if (m && out.length >= 3000) m.textContent = 'Loading your projects… ' + out.length.toLocaleString() + ' records';
      if (data.length < 1000) break;
      last = data[data.length - 1];
    }
    return out;
  }
  const pgq = (v) => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  // staff who may not see private Directory details get the Directory from dir_public() (without them)
  const privDir = () => ((L.real ? L.real.roles : L.roles) || []).some((r) => ['CEO', 'PD', 'AC'].includes(r));
  async function fetchDirPublic(since) {
    let out = [];
    for (let pg = 0; ; pg++) {
      const { data, error } = await sb.rpc('dir_public', { since }).range(pg * 1000, pg * 1000 + 999);
      if (error) throw error;
      out = out.concat((data || []).map((r) => ({ coll: 'dir', id: r.id, data: r.data, updated_at: r.updated_at })));
      if (!data || data.length < 1000) break;
    }
    return out;
  }
  async function withDir(rows, since) {
    if (privDir()) return rows;
    const have = new Set(rows.filter((r) => r.coll === 'dir').map((r) => r.id));
    return rows.concat((await fetchDirPublic(since)).filter((r) => !have.has(r.id)));
  }
  async function loadAll() { syncTs = ''; return buildState(await withDir(await fetchRecords(), null)); }
  async function buildState(rows) {
    const s = { ver: 6, seq: {}, akeys: [], set: {}, rates: {}, cash: {}, appr: [] }; const salaries = {};
    ARR.forEach((c) => (s[c] = []));
    snap = {};
    rows.forEach((r) => {
      snap[r.coll + '|' + r.id] = JSON.stringify(r.data);
      if (r.coll === 'set') s.set = r.data;
      else if (r.coll === 'rates') s.rates[r.id] = r.data;
      else if (r.coll === 'cash') s.cash[r.id] = r.data;
      else if (r.coll === 'salaries') salaries[r.id] = r.data;
      else if (s[r.coll]) s[r.coll].push(r.data);
    });
    s.dir.forEach((d) => { if (salaries[d.id]) d.salary = salaries[d.id].salary; });
    s.locs = [];
    if ((L.roles || []).some((x) => ['PD', 'CEO'].includes(x))) {
      const { data: lc } = await sb.from('staff_locations').select('id,emp,att_id,ts,lat,lng,acc').order('id', { ascending: false }).limit(1000);
      s.locs = (lc || []).map((x) => ({ id: 'LC-' + x.id, att: x.att_id, emp: x.emp, ts: new Date(x.ts).getTime(), lat: x.lat, lng: x.lng, acc: Math.round(x.acc || 0) }));
    }
    s.alerts.sort((a, b) => b.ts - a.ts);
    s.emails.sort((a, b) => b.ts - a.ts);
    s.audit.sort((a, b) => b.ts - a.ts);
    s.bankImports.sort((a, b) => a.ts - b.ts);
    s.appr = await loadAppr();
    return s;
  }
  /* ---------- the saved copy on this device: sign-in shows it at once, then fetches only what changed ---------- */
  let syncTs = '', cacheDirty = false, cacheTimer = null;
  const CACHE_V = 2;
  const idb = () => new Promise((res, rej) => { const r = indexedDB.open('myscon', 1); r.onupgradeneeded = () => r.result.createObjectStore('cache'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  async function idbGet(k) { try { const db = await idb(); return await new Promise((res) => { const t = db.transaction('cache').objectStore('cache').get(k); t.onsuccess = () => res(t.result); t.onerror = () => res(null); }); } catch (e) { return null; } }
  async function idbSet(k, v) { try { const db = await idb(); await new Promise((res) => { const t = db.transaction('cache', 'readwrite'); t.objectStore('cache').put(v, k); t.oncomplete = res; t.onerror = res; t.onabort = res; }); } catch (e) {} }
  async function idbClear() { try { const db = await idb(); await new Promise((res) => { const t = db.transaction('cache', 'readwrite'); t.objectStore('cache').clear(); t.oncomplete = res; t.onerror = res; }); } catch (e) {} }
  const accessKey = (prof) => JSON.stringify([CACHE_V, prof.id, (prof.roles || [prof.role]).slice().sort(), (prof.projects || []).slice().sort(), !!prof.ledgers, prof.emp_id || '', prof.vendor_id || '', prof.contractor_id || '']);
  function saveCacheSoon() { cacheDirty = true; clearTimeout(cacheTimer); cacheTimer = setTimeout(saveCache, 20000); }
  async function saveCache() {
    if (!L.uid || !syncTs || !cacheDirty) return; cacheDirty = false;
    await idbSet('u:' + L.uid, { key: L.cacheKey, ts: syncTs, saved: Date.now(), snap: Object.entries(snap) });
  }
  async function loadFromCache(prof) {
    const c = await idbGet('u:' + prof.id);
    if (!c || c.key !== accessKey(prof) || !c.ts || !Array.isArray(c.snap) || Date.now() - (c.saved || 0) > 14 * 864e5) return null;
    const rows = c.snap.map(([k, j]) => { const i = k.indexOf('|'); return { coll: k.slice(0, i), id: k.slice(i + 1), data: JSON.parse(j) }; });
    syncTs = c.ts;
    return buildState(rows);
  }
  // what changed on the server since the saved copy: new and edited records, and records deleted or no longer visible to me
  async function syncDelta() {
    const from = syncTs; if (!from) return 0;
    let got = [], page = 0;
    for (;;) {
      const { data, error } = await sb.from('records').select('coll,id,data,updated_at').gte('updated_at', from).order('updated_at').order('coll').order('id').range(page * 1000, page * 1000 + 999);
      if (error) throw error;
      got = got.concat(data); if (data.length < 1000) break; page++;
    }
    got = await withDir(got, from);
    const seen = new Set(got.map((r) => r.coll + '|' + r.id));
    const { data: gone } = await sb.rpc('records_gone_since', { since: from });
    const drop = (gone || []).filter((g) => !seen.has(g.coll + '|' + g.id) && (g.coll + '|' + g.id) in snap);
    let n = 0;
    if (got.length + drop.length > 2000) {   // a big change (e.g. an upload): rebuild from the updated copy, faster than one by one
      got.forEach((r) => { snap[r.coll + '|' + r.id] = JSON.stringify(r.data); });
      drop.forEach((g) => { delete snap[g.coll + '|' + g.id]; });
      const ui = S.ui; S = await buildState(Object.entries(snap).map(([k, j]) => { const i = k.indexOf('|'); return { coll: k.slice(0, i), id: k.slice(i + 1), data: JSON.parse(j) }; })); S.ui = ui;
      n = got.length + drop.length;
    } else {
      got.forEach((r) => { const j = JSON.stringify(r.data); if (snap[r.coll + '|' + r.id] !== j) { apply(r.coll, r.id, r.data); n++; } });
      drop.forEach((g) => { apply(g.coll, g.id, null); n++; });
    }
    got.forEach((r) => { if (r.updated_at > syncTs) syncTs = r.updated_at; });
    (gone || []).forEach((g) => { if (g.ts > syncTs) syncTs = g.ts; });
    cacheDirty = true; await saveCache();
    return n;
  }
  // merge two parties on the server in one step (POs, bills and requests included), then pick up the changes
  L.mergeParty = async (keep, drop) => {
    clearTimeout(timer); await flush();
    const { data, error } = await sb.rpc('merge_party', { keep, drop });
    if (error) throw new Error(clean(error.message));
    await syncDelta(); ledCache = {}; ensureCash(); refreshView(false);
    return data || 0;
  };
  setInterval(() => { if (L.uid && syncTs && !privDir() && !busy()) syncDelta().then((n) => { if (n) refreshView(false); }).catch(() => {}); }, 300000);
  // before adding someone to the Directory: is this CNIC / NTN or phone already there?
  L.dirDupe = async (uid, phone, except) => { const { data } = await sb.rpc('dir_find_dupe', { uid: uid || '', phone: phone || '', except_id: except || '' }); return data || null; };
  // Admin / CEO apply or keep a line edited or deleted in the Google Sheet (done on the server in one step)
  L.sheetChange = async (id, approve) => {
    clearTimeout(timer); await flush();
    const { error } = await sb.rpc('sheet_change_apply', { cid: id, approve });
    if (error) throw new Error(clean(error.message));
    await syncDelta(); ledCache = {}; refreshView(false);
  };
  window.forgetDevice = async () => { await idbClear(); toast('Saved data removed from this device.'); };
  L.saveCache = () => { cacheDirty = true; return saveCache(); };
  addEventListener('pagehide', () => { saveCache(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveCache(); });
  async function loadAppr() {
    if (L.role === 'VN') return [];
    const { data } = await sb.from('approvals').select('day,role,amount,ref').eq('day', TODAY);
    return (data || []).map((a) => ({ date: a.day, by: a.role, amount: +a.amount, ref: a.ref }));
  }
  async function loadProfiles() {
    if (!['CEO', 'PD', 'GM', 'AC'].includes(L.role)) return;
    const { data } = await sb.from('profiles').select('*').order('full_name');
    L.profiles = data || [];
    if (L.role === 'CEO') {
      const r = await sb.functions.invoke('admin-users', { body: { action: 'list' } });
      if (r.data && r.data.users) r.data.users.forEach((u) => (L.emails[u.id] = u.email));
    }
  }
  function ensureCash() {
    S.projects.forEach((p) => { if (!S.cash[p.id]) S.cash[p.id] = { project: p.id, cashier: '', inHand: 0, tx: [] }; });
  }

  async function start() {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) { showLogin(); return; }
    const { data: prof, error } = await sb.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
    if (error || !prof || !prof.active) {
      await sb.auth.signOut();
      showLogin(error ? error.message : 'Your account is not set up yet. Ask the CEO to add you in Users & Projects.');
      return;
    }
    const roles = prof.roles && prof.roles.length ? prof.roles : [prof.role];
    Object.assign(L, { ledgers: !!prof.ledgers, uid: session.user.id, name: prof.full_name, code: prof.code, role: roles[0], roles, vendor: prof.vendor_id, contractor: prof.contractor_id, emp: prof.emp_id, loginId: prof.login_id, email: session.user.email });
    L.cacheKey = accessKey(prof);
    let fromCache = null;
    try { fromCache = await loadFromCache(prof); } catch (e) { fromCache = null; }
    if (fromCache) S = fromCache;
    else {
      $('loginMsg').textContent = 'Loading your projects… (first time on this device: this takes a while, next time it is quick)';
      try { S = await loadAll(); } catch (e) { showLogin('Could not load data: ' + e.message); return; }
      cacheDirty = true; saveCache();
    }
    const all = S.projects.filter((p) => p.active !== false).map((p) => p.id);
    L.projects = roles.some((r) => STAFF_ALL.includes(r)) || (prof.projects || []).includes('ALL') ? all : (prof.projects || []).filter((p) => all.includes(p));
    L.allProjects = L.projects.length === all.length;
    let ui = {};
    try { ui = JSON.parse(localStorage.getItem('myscon-ui-' + L.uid) || '{}'); } catch (e) {}
    S.ui = Object.assign({ page: 'dashboard', tab: {} }, ui, { pmode: null, draft: null, cbd: null });
    if (!roles.includes(S.ui.role)) S.ui.role = roles[0];
    if (roles.includes('CT')) await loadPortal();
    S.ui.vendorLogin = prof.vendor_id || (S.dir.find((d) => d.type === 'Vendor') || {}).id;
    if (!L.projects.includes(S.ui.project)) S.ui.project = L.projects[0] || null;
    if (!S.dir.some((d) => d.id === S.ui.prPayee)) S.ui.prPayee = (S.dir.find((d) => ['Vendor', 'Contractor', 'Employee'].includes(d.type)) || {}).id;
    if (!S.dir.some((d) => d.id === S.ui.ledger)) S.ui.ledger = (S.dir.find((d) => ['Vendor', 'Contractor'].includes(d.type)) || {}).id;
    ensureCash();
    await loadProfiles();
    if (['CEO','ADM'].includes(prof.role) && !L.projects.length) S.ui.page = 'users';
    startPeople();
    showApp();
    fillAs();
    render();
    runChecks();
    popAlerts();
    showCeoActs();
    if (fromCache) {   // bring the saved copy up to date in the background
      syncDelta().then((n) => { if (n) { ensureCash(); refreshView(false); } }).catch(() => { toast('Could not check for new data. It will update when the connection is back.', 'bad'); });
    }
    subscribe();
    setInterval(() => { if (runChecks()) { render(); popAlerts(); } }, 1800000);
    setInterval(() => {
      $('clock').textContent = new Date().toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' }) + ' · ' + nowHM();
      if (D(0) !== TODAY && !document.querySelector('#main input:focus,#main textarea:focus')) location.reload();
    }, 30000);
  }

  /* contractor login: labour and work come from a server function that returns only this contractor's lines */
  async function loadPortal() { const { data } = await sb.rpc('contractor_portal'); L.portal = data || { labour: [], work: [] }; }
  window.ctData = function (c) {
    const p = L.portal || { labour: [], work: [] };
    const labour = L.roles.includes('CT') ? p.labour : []; const work = L.roles.includes('CT') ? p.work : [];
    if (!L.roles.includes('CT')) { (S.openings || []).forEach((o) => { if (o.sc && o.sc[c] && o.sc[c].count) labour.push({ date: o.date, project: o.project, count: o.sc[c].count, trades: o.sc[c].trades }); });
      (S.closings || []).forEach((x) => (x.scWork || []).filter((w) => w.sc === c).forEach((w) => work.push({ date: x.date, project: x.project, wi: w.wi, qty: w.qty, note: w.note }))); }
    return { labour, work, bills: S.cbills.filter((b) => b.contractor === c), ledger: S.bills.filter((b) => b.payee === c), pays: S.payments.filter((x) => x.payee === c), rets: S.retentions.filter((r) => r.contractor === c) };
  };

  L.markAttendance = async function (arrival, loc) {
    const { data, error } = await sb.rpc('mark_attendance', { arrival, lat: loc.lat, lng: loc.lng, acc: loc.acc });
    if (error) { toast(clean(error.message), 'bad'); return; }
    apply('staffAtt', data.id, data); render();
    toast(data.inside ? 'Attendance marked. Location confirmed at site.' : 'Attendance marked, but you are outside the site area. Your manager has been told.');
  };
  L.markLeaving = async function (leaving, loc) {
    const { data, error } = await sb.rpc('mark_leaving', { leaving, lat: loc.lat, lng: loc.lng, acc: loc.acc });
    if (error) { toast(clean(error.message), 'bad'); return; }
    apply('staffAtt', data.id, data); render(); const h = attHours(data);
    toast('Leaving marked.' + (h != null ? ' ' + h.toFixed(1) + ' hours today.' : '') + (h != null && h < HRP().workHrs ? ' This counts as an early leave.' : ''));
  };
  L.correctAtt = async function (emp, day, status, arrival, leaving, reason) {
    const { data, error } = await sb.rpc('correct_attendance', { emp, day, status, arrival, leaving, reason });
    if (error) { toast(clean(error.message), 'bad'); return; }
    apply('staffAtt', data.id, data); render(); toast('Attendance changed.');
  };
  L.publishPost = async function (id) {
    clearTimeout(timer); await flush();
    toast('Posting to Facebook and Instagram…');
    const { data, error } = await sb.functions.invoke('social-post', { body: { id } });
    if (error || (data && data.error)) toast('Posting failed: ' + await fnError('social-post', data, error), 'bad'); else toast('Posted.');
  };

  /* ---------------- IDs and alerts ---------------- */
  window.nid = function (p) {
    const pre = p + '-' + L.code + '-';
    if (counters[pre] == null) {
      let mx = 0;
      ARR.forEach((c) => (S[c] || []).forEach((o) => {
        if (o && typeof o.id === 'string' && o.id.startsWith(pre)) { const n = parseInt(o.id.slice(pre.length), 10); if (n > mx) mx = n; }
      }));
      counters[pre] = mx;
    }
    return pre + String(++counters[pre]).padStart(4, '0');
  };
  window.notify = function (to, text, key) {
    const id = key ? 'AL-' + key : nid('AL');
    if (S.alerts.some((a) => a.id === id)) return false;
    S.alerts.unshift({ id, ts: Date.now(), to, text, read: [] });
    return true;
  };
  window.myAlerts = function () {
    return S.alerts.filter((a) => (a.to.includes(role()) || (L.vendor && a.to.includes('VN:' + L.vendor)) || (L.contractor && a.to.includes('CT:' + L.contractor))) && !(a.read || []).includes(L.uid));
  };
  window.readAlerts = function () { myAlerts().forEach((a) => (a.read = (a.read || []).concat(L.uid))); closeModal(); render(); };
  window.setRole = function () {};
  // site checks run on the server every 15 minutes; overdue-task reminders are made by each person's own app, addressed only to that person
  window.runChecks = function () {
    const e = myEmp(); if (!e) return 0; let n = 0;
    (S.todos || []).filter((x) => x.due && x.due < TODAY && !['Done', 'Accepted'].includes(x.status)).forEach((x) => {
      if (x.toUid === L.uid && notify(['EMP:' + e], `Overdue task: ${x.title} (due ${fmtD(x.due)}).`, 'tk-' + x.id + '-' + TODAY)) n++;
      if (x.byUid === L.uid && x.toUid !== L.uid && notify(['EMP:' + e], `${x.toName} has not finished: ${x.title} (due ${fmtD(x.due)}).`, 'tkb-' + x.id + '-' + TODAY)) n++;
    });
    if (n) save();
    return n;
  };
  window.manualCheck = async function (k) {
    const { data, error } = await sb.rpc('run_site_checks', { force: k });
    if (error) { toast(clean(error.message), 'bad'); return; }
    await reload();
    toast(k === 'open' ? data + ' opening alert(s) sent.' : data + ' closing report(s) auto-submitted.');
  };
  async function reload() { const ui = S.ui; S = await loadAll(); S.ui = ui; ensureCash(); render(); }

  /* ---------------- saving ---------------- */
  function collect() {
    const out = [];
    const canSal = (L.roles || []).some((x) => ['PD', 'CEO'].includes(x));
    ARR.forEach((c) => (S[c] || []).forEach((o) => {
      if (!o || !o.id) return;
      if (c === 'dir') { const { salary, ...rest } = o; out.push([c, o.id, rest]); if (canSal && salary != null && salary !== '') out.push(['salaries', o.id, { id: o.id, salary: +salary || 0 }]); }
      else out.push([c, o.id, o]);
    }));
    Object.entries(S.rates || {}).forEach(([k, v]) => out.push(['rates', k, v]));
    Object.entries(S.cash || {}).forEach(([k, v]) => { v.project = k; out.push(['cash', k, v]); });
    if (S.set && Object.keys(S.set).length) out.push(['set', 'main', S.set]);
    return out;
  }
  const projOf = (c, id, o) => (c === 'cash' ? id : o.project || null);
  const clean = (m) => String(m || 'Something went wrong.').replace(/^.*?ERROR:\s*/, '');

  window.save = function () {
    try { localStorage.setItem('myscon-ui-' + L.uid, JSON.stringify(Object.assign({}, S.ui, { draft: null, pmode: null, bimp: null, cbd: null }))); } catch (e) {}
    clearTimeout(timer);
    timer = setTimeout(flush, 250);
  };
  async function flush() {
    if (!L.uid) return;
    if (saving) { again = true; return; }
    saving = true;
    let changed = [];
    try {
      collect().forEach(([c, id, o]) => {
        if (!((c + '|' + id) in snap) && typeof verStamp === 'function' && !L.as) verStamp(c, o);   // new Accountant / Cashier entries wait for the PD (not when the CEO makes them)
        let j = JSON.stringify(o); if (snap[c + '|' + id] === j) return;
        if (L.as && c !== 'ceoActs' && c !== 'alerts') { o.ceoFor = { uid: L.as.uid, name: L.as.name, by: L.real.name, ts: Date.now() }; j = JSON.stringify(o); asLog.push([c, id, o, !((c + '|' + id) in snap)]); }
        changed.push([c, id, o]);
      });
      if (!changed.length) return;
      for (const ch of changed) {
        if (ch[0] === 'pos' && typeof ch[2].bill === 'string' && ch[2].bill.startsWith('data:')) await uploadBill(ch[2]);
        await uploadPhotos(ch[0], ch[2]);
      }
      // big changes (such as an old-data import) go in batches, so no single request runs too long;
      // records that others point to (projects, parties, banks, settings) go first
      const FIRST = ['set', 'projects', 'dir', 'banks', 'centres', 'mats', 'workItems'];
      changed.sort((x, y) => (FIRST.includes(x[0]) ? FIRST.indexOf(x[0]) : 99) - (FIRST.includes(y[0]) ? FIRST.indexOf(y[0]) : 99));
      const BATCH = 150, big = changed.length > BATCH;
      for (let i = 0; i < changed.length; i += BATCH) {
        const part = changed.slice(i, i + BATCH);
        if (big) toast(`Saving ${Math.min(i + BATCH, changed.length)} of ${changed.length} records… please keep the app open.`);
        const send = async (list) => {
          // staff who cannot see private Directory details save Directory records through dir_save (the server keeps those details)
          const priv = (L.real ? L.real.roles : L.roles).some((r) => ['CEO', 'PD', 'AC'].includes(r));
          const dirs = priv ? [] : list.filter(([c]) => c === 'dir'), rest = priv ? list : list.filter(([c]) => c !== 'dir');
          const rows = (l) => l.map(([c, id, o]) => ({ coll: c, id, project: projOf(c, id, o), data: o }));
          if (dirs.length) { const r = await sb.rpc('dir_save', { rows: rows(dirs), act: role() }); if (r.error) return r; }
          return rest.length ? sb.rpc('save_records', { rows: rows(rest), act: role() }) : { error: null };
        };
        let { error } = await send(part);
        if (error && /timeout|canceling statement/i.test(error.message)) {
          // slow server: try the same records again in two smaller halves
          const half = Math.ceil(part.length / 2);
          ({ error } = await send(part.slice(0, half)));
          if (!error) { part.slice(0, half).forEach(([c, id, o]) => (snap[c + '|' + id] = JSON.stringify(o))); ({ error } = await send(part.slice(half))); }
        }
        if (error) {
          const rest = changed.slice(i);
          toast(clean(error.message) + (i ? ` ${i} of ${changed.length} records were saved; the rest were not. Tell the Admin before trying again.` : ''), 'bad');
          await revert(rest); return;
        }
        part.forEach(([c, id, o]) => (snap[c + '|' + id] = JSON.stringify(o))); saveCacheSoon();
      }
      if (big) toast(`All ${changed.length} records saved.`);
      if (L.as && asLog.length) {   // one log entry per save, shown to the person next time they sign in
        const items = asLog.splice(0); S.ceoActs = S.ceoActs || [];
        S.ceoActs.push({ id: 'CA-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6), for: L.as.uid, forName: L.as.name, by: L.real.name, ts: Date.now(), seen: false,
          items: items.slice(0, 60).map(([c, id, o, isNew]) => ({ coll: c, id, isNew, label: ceoLabel(c, o) })), more: Math.max(0, items.length - 60) });
        again = true;
      }
      if (changed.some((c) => ['pos', 'prs'].includes(c[0]))) { S.appr = await loadAppr(); }
      setNet(true);
    } catch (e) {
      setNet(false);
      toast('Not saved: ' + clean(e.message || e) + ' Check your connection; the change will be retried.', 'bad');
      setTimeout(flush, 8000);
    } finally {
      saving = false;
      if (again) { again = false; flush(); }
    }
  }
  async function revert(changed) {
    const byColl = {};
    changed.forEach(([c, id]) => (byColl[c] = byColl[c] || []).push(id));
    for (const c in byColl) {
      const { data } = await sb.from('records').select('id,data').eq('coll', c).in('id', byColl[c]);
      const got = {}; (data || []).forEach((r) => (got[r.id] = r.data));
      byColl[c].forEach((id) => apply(c, id, got[id] || null));
    }
    S.appr = await loadAppr();
    counters = {};
    render();
  }
  function apply(c, id, d) {
    const k = c + '|' + id;
    if (d == null) delete snap[k]; else snap[k] = JSON.stringify(d);
    saveCacheSoon();
    if (c === 'salaries') { const x = S.dir.find((y) => y.id === id); if (x) x.salary = d ? d.salary : undefined; return; }
    if (c === 'dir' && d) { const x = S.dir.find((y) => y.id === id); if (x && x.salary != null) d = Object.assign({}, d, { salary: x.salary }); }
    if (c === 'set') { if (d) S.set = d; }
    else if (c === 'rates') { if (d) S.rates[id] = d; else delete S.rates[id]; }
    else if (c === 'cash') { if (d) S.cash[id] = d; else delete S.cash[id]; }
    else if (S[c]) {
      const i = S[c].findIndex((o) => o.id === id);
      if (d == null) { if (i >= 0) S[c].splice(i, 1); }
      else if (i >= 0) S[c][i] = d;
      else if (c === 'alerts' || c === 'emails') S[c].unshift(d); else S[c].push(d);
    }
  }
  function setNet(ok) { const b = $('netBar'); if (b) b.hidden = ok; }

  const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  /* ---------------- bill photos ---------------- */
  async function uploadBill(o) {
    const blob = await (await fetch(o.bill)).blob();
    const path = (o.project || 'general') + '/' + o.id + '.jpg';
    const { error } = await sb.storage.from('bills').upload(path, blob, { contentType: 'image/jpeg', upsert: true });
    if (error) throw error;
    o.bill = 'sb:' + path;
  }
  // photos: progress gallery, post images, staff photos and registration documents
  async function putImage(bucket, path, dataUrl) {
    const blob = await (await fetch(dataUrl)).blob();
    const { error } = await sb.storage.from(bucket).upload(path, blob, { contentType: 'image/jpeg', upsert: true });
    if (error) throw error;
    return 'st:' + bucket + '/' + path;
  }
  const isData = (v) => typeof v === 'string' && v.startsWith('data:');
  async function uploadPhotos(c, o) {
    if (c === 'gallery' && isData(o.src)) o.src = await putImage('gallery', `${o.project}/${o.date}/${o.id}.jpg`, o.src);
    if (c === 'leaves' && isData(o.proof)) o.proof = await putImage('people', `${o.emp}/leave-${o.id}.jpg`, o.proof);
    if (c === 'todos' && Array.isArray(o.log)) for (const l of o.log) if (isData(l.photo)) l.photo = await putImage('people', `tasks/${o.id}-${Date.now()}.jpg`, l.photo);
    if (c === 'dirChanges' && o.changes) for (const k of Object.keys(o.changes)) if (isData(o.changes[k][1])) o.changes[k][1] = await putImage('people', `${o.dir}/${k}-${Date.now()}.jpg`, o.changes[k][1]);
    if (c === 'posts' && isData(o.collage)) o.collage = await putImage('gallery', `${o.project}/posts/${o.id}.jpg`, o.collage);
    if (c === 'dir') {
      const d = S.dir.find((x) => x.id === o.id);
      if (isData(o.photo)) { o.photo = await putImage('people', `${o.id}/photo-${Date.now()}.jpg`, o.photo); if (d) d.photo = o.photo; }
      for (const k of ['cnicFront', 'cnicBack']) if (isData(o[k])) { o[k] = await putImage('people', `${o.id}/${k}-${Date.now()}.jpg`, o[k]); if (d) d[k] = o[k]; }
      if (Array.isArray(o.docs)) for (let i = 0; i < o.docs.length; i++) if (isData(o.docs[i])) { o.docs[i] = await putImage('people', `${o.id}/doc-${Date.now()}-${i}.jpg`, o.docs[i]); if (d) d.docs = o.docs; }
    }
  }
  const sCache = {};
  function signed(ref) {
    if (!ref || typeof ref !== 'string' || !ref.startsWith('st:')) return ref;
    const full = ref.slice(3), bucket = full.split('/')[0], path = full.slice(bucket.length + 1);
    if (sCache[full]) return sCache[full];
    if (sCache[full] !== null) { sCache[full] = null; sb.storage.from(bucket).createSignedUrl(path, 3600).then(({ data }) => { if (data) { sCache[full] = data.signedUrl; render(); } }); }
    return BLANK;
  }
  L.galleryUrl = signed; L.photoUrl = signed; L.docUrl = signed;
  // the post picture is drawn from gallery photos, so their links must be ready first
  async function ready(ref) {
    if (!ref || !String(ref).startsWith('st:')) return;
    const full = ref.slice(3), bucket = full.split('/')[0];
    if (sCache[full]) return;
    const { data } = await sb.storage.from(bucket).createSignedUrl(full.slice(bucket.length + 1), 3600);
    if (data) sCache[full] = data.signedUrl;
  }
  if (typeof collage === 'function') { const orig = collage; window.collage = collage = async function (photos, ...rest) { await Promise.all(photos.map((p) => ready(p.src))); return orig(photos, ...rest); }; }
  const urlCache = {};
  L.billUrl = function (b) {
    if (!b || !b.startsWith('sb:')) return b;
    const p = b.slice(3);
    if (urlCache[p]) return urlCache[p];
    if (urlCache[p] !== null) {
      urlCache[p] = null;
      sb.storage.from('bills').createSignedUrl(p, 3600).then(({ data }) => { if (data) { urlCache[p] = data.signedUrl; render(); } });
    }
    return BLANK;
  };

  /* reading the total off a bill photo (runs on the phone) */
  function loadScript(src) { return new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = no; document.head.appendChild(s); }); }
  function pickTotal(t) {
    const nums = (l) => (l.match(/\d[\d,]*(?:\.\d{1,2})?/g) || []).map((x) => +x.replace(/,/g, '')).filter((x) => x > 0 && x < 1e8);
    const lines = t.split('\n');
    for (const l of lines.slice().reverse()) if (/total|net|amount|grand|payable|rs\.?/i.test(l)) { const n = nums(l); if (n.length) return n[n.length - 1]; }
    const all = lines.flatMap(nums);
    return all.length ? Math.max(...all) : null;
  }
  window.ocrBill = async function (dataUrl) {
    const pill = () => $('ocrPill');
    try {
      if (!window.Tesseract) await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js');
      const { data } = await Tesseract.recognize(dataUrl, 'eng');
      const n = pickTotal(data.text || '');
      if (S.ui.draft) { S.ui.draft.ocrTotal = n; S.ui.draft.ocrDone = true; }
      if (pill()) pill().textContent = n ? 'Total read from photo: ' + rs(n) : 'Total not readable; approver will check the photo';
    } catch (e) {
      if (S.ui.draft) S.ui.draft.ocrDone = true;
      if (pill()) pill().textContent = 'Bill reading not available';
    }
  };

  /* ---------------- staff list, who is online, chat ---------------- */
  const online = new Set(); let chatMsgs = []; let peopleTimer = null;
  async function loadStaff() {
    const { data } = await sb.rpc('staff_list');
    L.staff = (data || []).map((p) => ({ uid: p.uid, name: p.name, roles: p.roles || [], emp: p.emp, projects: p.projects || [], seen: p.last_seen ? new Date(p.last_seen).getTime() : 0 }));
  }
  async function startPeople() {
    if (L.roles.some((r) => ['VN', 'CT'].includes(r))) return;
    await loadStaff();
    const touch = () => sb.rpc('touch_seen').then(() => {}, () => {});   // .then() makes the request actually go out
    touch(); setInterval(touch, 120000); setInterval(loadStaff, 300000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) touch(); });
    const { data } = await sb.from('chat_messages').select('*').order('ts', { ascending: false }).limit(800);
    chatMsgs = (data || []).reverse().map(toMsg);
    const pres = sb.channel('myscon-online', { config: { presence: { key: L.uid } } });
    pres.on('presence', { event: 'sync' }, () => { online.clear(); Object.keys(pres.presenceState()).forEach((k) => online.add(k)); if (['chat', 'dashboard'].includes(S.ui.page)) refreshView(false); })
      .subscribe((st) => { if (st === 'SUBSCRIBED') pres.track({ uid: L.uid, at: Date.now() }); });
    sb.channel('myscon-chat').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages' }, (p) => {
      const m = toMsg(p.new); if (chatMsgs.some((x) => x.id === m.id)) return; chatMsgs = chatMsgs.filter((x) => !(x.tmp && x.room === m.room && x.text === m.text && x.from === m.from)); chatMsgs.push(m);
      clearTimeout(peopleTimer); peopleTimer = setTimeout(() => { if (S.ui.page === 'chat') { render(); const b = document.getElementById('chatBox'); if (b) b.scrollTop = b.scrollHeight; } else refreshView(false); }, 200);
    }).subscribe();
  }
  const toMsg = (r) => ({ id: r.id, room: r.room, from: r.sender, fromName: r.sender_name, text: r.body, ts: new Date(r.ts).getTime() });
  L.chat = {
    people() { return (L.staff || []).map((p) => Object.assign({}, p, { online: online.has(p.uid) || p.uid === L.uid })); },
    list(room) { return chatMsgs.filter((m) => m.room === room); },
    rooms() { return [...new Set(chatMsgs.map((m) => m.room))]; },
    async send(room, text) {
      chatMsgs.push({ id: 'tmp' + Date.now(), tmp: true, room, from: L.uid, fromName: L.name, text, ts: Date.now() }); render();
      const { error } = await sb.from('chat_messages').insert({ room, body: text, sender_name: L.name });
      if (error) { chatMsgs = chatMsgs.filter((m) => !m.tmp); render(); toast(clean(error.message), 'bad'); }
    } };

  /* ---------------- live updates ---------------- */
  let liveTimer = null;
  function subscribe() {
    sb.channel('myscon-records')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'records' }, (p) => {
        const rec = p.eventType === 'DELETE' ? p.old : p.new;
        if (!rec || !rec.coll) return;
        const d = p.eventType === 'DELETE' ? null : p.new.data;
        if (d && snap[rec.coll + '|' + rec.id] === JSON.stringify(d)) return;
        apply(rec.coll, rec.id, d);
        if (['payments', 'bills', 'bankTx', 'dir'].includes(rec.coll)) ledCache = {};
        if (rec.coll === 'projects') { const all = S.projects.map((x) => x.id); if (L.roles.some((r) => STAFF_ALL.includes(r)) || L.allProjects) L.projects = all; ensureCash(); }
        if (L.roles.includes('CT') && ['openings', 'closings'].includes(rec.coll)) loadPortal();
        if (rec.coll === 'pos' || rec.coll === 'prs') loadAppr().then((a) => (S.appr = a));
        clearTimeout(liveTimer);
        liveTimer = setTimeout(() => refreshView(rec.coll === 'alerts'), 400);
      })
      .subscribe();
  }
  function busy() {
    const a = document.activeElement;
    return !!S.ui.pmode || !!(a && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName) && $('main').contains(a)) || !!$('modalRoot').innerHTML;
  }
  // full party ledgers come from the server (it decides who may read them and masks private heads)
  let ledCache = {}; const ledPending = {};
  L.partyLedger = function (pid) {
    if (ledCache[pid]) return ledCache[pid];
    if (!ledPending[pid]) {
      ledPending[pid] = true;
      sb.rpc('party_ledger', { pid }).then(({ data, error }) => {
        delete ledPending[pid]; ledCache[pid] = error ? { error: clean(error.message) } : (data || []); refreshView(false);
      }, (e) => { delete ledPending[pid]; ledCache[pid] = { error: 'Could not load the ledger. Check your connection.' }; refreshView(false); });
    }
    return null;
  };
  /* ---------------- the CEO works as another account (never as Admin or another CEO) ---------------- */
  L.as = null; L.real = null;
  const COLL_NAME = { payments: 'Payment', prs: 'Payment request', pos: 'Purchase order', bills: 'Bill', cbills: 'Contractor bill', spends: 'Spending', advances: 'Advance', leaves: 'Leave', staffAtt: 'Attendance', attendance: 'Labour attendance', bankTx: 'Bank line', dir: 'Directory record', moves: 'Store entry', todos: 'Task', tasks: 'Schedule task', mess: 'Mess entry', checks: 'Site check', income: 'Client bill / receipt' };
  function ceoLabel(c, o) {
    const a = +o.amount || +o.dr || +o.cr || +o.gross || 0, who_ = o.payee || o.vendor || o.contractor || o.emp;
    return (COLL_NAME[c] || c) + ' ' + (o.no || o.id) + (who_ && S.dir.find((d) => d.id === who_) ? ' · ' + S.dir.find((d) => d.id === who_).name : '') + (a ? ' · Rs ' + Math.round(a).toLocaleString('en-PK') : '') + (o.status ? ' · ' + o.status : '');
  }
  function fillAs() {
    const w = $('asWrap'); if (!w) return;
    const mine = L.real ? L.real.roles : L.roles, can = (mine || []).includes('CEO');
    w.hidden = !can; if (!can) return;
    const me_ = L.real ? L.real.uid : L.uid;
    const list = (L.profiles || []).filter((p) => p.active && p.id !== me_ && !rolesOf(p).some((r) => ['ADM', 'CEO'].includes(r)));
    $('asSel').innerHTML = '<option value="">Myself (CEO)</option>' + list.map((p) => `<option value="${p.id}" ${L.as && L.as.uid === p.id ? 'selected' : ''}>${esc(p.full_name)} · ${rolesOf(p).map((r) => ROLE[r] || r).join(', ')}</option>`).join('');
  }
  function asBar() {
    let b = $('asBar');
    if (!L.as) { if (b) b.remove(); document.body.classList.remove('acting'); return; }
    if (!b) { b = document.createElement('div'); b.id = 'asBar'; b.className = 'asbar'; ($('appRoot') || document.body).prepend(b); }
    document.body.classList.add('acting');
    b.innerHTML = `<span>Working as <b>${esc(L.as.name)}</b> (${esc(L.roles.map((r) => ROLE[r] || r).join(', '))}). Every change is recorded as made by you, the CEO, for them, and they will see a list of it.</span><button onclick="setAs('')">Back to my account</button>`;
  }
  window.setAs = async function (uid) {
    if (asLog.length || saving) { clearTimeout(timer); await flush(); }
    if (!L.real) L.real = { uid: L.uid, name: L.name, role: L.role, roles: L.roles, projects: L.projects, allProjects: L.allProjects, emp: L.emp, vendor: L.vendor, contractor: L.contractor, ledgers: L.ledgers, uiRole: S.ui.role };
    const R = L.real;
    if (!R.roles.includes('CEO')) return;
    if (!uid) {
      Object.assign(L, { as: null, name: R.name, role: R.role, roles: R.roles, projects: R.projects, allProjects: R.allProjects, emp: R.emp, vendor: R.vendor, contractor: R.contractor, ledgers: R.ledgers });
      S.ui.role = R.uiRole; L.real = null; toast('Back in your own account.');
    } else {
      const p = (L.profiles || []).find((x) => x.id === uid); if (!p) return;
      const roles = rolesOf(p); if (roles.some((r) => ['ADM', 'CEO'].includes(r))) { toast('You cannot work as an Admin or CEO account.', 'bad'); return; }
      const all = S.projects.filter((x) => x.active !== false).map((x) => x.id);
      const projects = (p.projects || []).includes('ALL') ? all : (p.projects || []).filter((x) => all.includes(x));
      Object.assign(L, { as: { uid, name: p.full_name }, name: R.name + ' (CEO) for ' + p.full_name, role: roles[0], roles, projects, allProjects: projects.length === all.length, emp: p.emp_id || null, vendor: p.vendor_id || null, contractor: p.contractor_id || null, ledgers: !!p.ledgers });
      S.ui.role = roles[0]; if (p.vendor_id) S.ui.vendorLogin = p.vendor_id; if (p.contractor_id) S.ui.ctLogin = p.contractor_id;
      S.audit.unshift({ id: nid('AU'), ts: Date.now(), t: R.name + ' (CEO) started working as ' + p.full_name });
      toast('Working as ' + p.full_name + '. Changes are recorded as made by you for them.');
    }
    if (!L.projects.includes(S.ui.project)) S.ui.project = L.projects[0] || null;
    S.ui.page = 'dashboard'; asBar(); fillAs(); render(); window.scrollTo(0, 0);
  };
  // the person sees what the CEO did in their name, the next time they sign in
  function showCeoActs() {
    if (L.as) return;
    const mine = (S.ceoActs || []).filter((a) => a.for === L.uid && !a.seen).sort((a, b) => a.ts - b.ts);
    if (!mine.length) return;
    modal(`<h3>Changes the CEO made for you</h3><div class="muted">While you were away the CEO worked in your account. These are the changes, so nothing is a surprise.</div>
      ${mine.map((a) => `<div class="lbl" style="margin-top:10px">${esc(a.by)} · ${new Date(a.ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</div><ul style="margin:4px 0 0;padding-left:18px">${a.items.map((i) => `<li>${i.isNew ? 'Added' : 'Changed'}: ${esc(i.label)}</li>`).join('')}${a.more ? `<li>and ${a.more} more</li>` : ''}</ul>`).join('')}
      <div class="row" style="margin-top:12px"><button class="btn pri" onclick="ceoActsSeen()">I have seen these</button></div>`);
  }
  window.ceoActsSeen = function () { (S.ceoActs || []).filter((a) => a.for === L.uid && !a.seen).forEach((a) => { a.seen = true; a.seenTs = Date.now(); }); closeModal(); render(); };
  function refreshView(alert) {
    if (busy()) { $('liveBar').hidden = false; }
    else { $('liveBar').hidden = true; render(); }
    if (alert && myAlerts().length && !$('modalRoot').innerHTML) popAlerts();
  }
  window.showUpdates = function () { $('liveBar').hidden = true; render(); };

  /* ---------------- pages: Users & Roles (CEO) ---------------- */
  const coreRender = window.render;
  window.render = function () {
    if (!S || !S.ui) return;
    if (!S.ui.project && !['VN', 'CT', 'CEO'].includes(role())) {
      $('rail').innerHTML = '';
      $('main').innerHTML = '<div class="note">You are not assigned to any project yet. Ask the CEO to add you to a project.</div>';
      return;
    }
    if (!S.ui.project && role() === 'CEO') S.ui.page = 'users';
    coreRender();
  };
  const rolesOf = (u) => (u.roles && u.roles.length ? u.roles : [u.role]);
  const roleTicks = (name, sel) => Object.entries(ROLE).map(([k, v]) => `<label class="row" style="gap:4px;font-size:12px"><input type="checkbox" name="${name}" value="${k}" ${sel.includes(k) ? 'checked' : ''}>${v}</label>`).join('');
  // Users & Roles: each list of ticks sits in a drop-down that shows what is chosen, so the table reads one line per person
  const dd = (label, inner, wide) => `<details class="dd"><summary>${esc(label)}</summary><div class="ddbox${wide ? ' wide' : ''}">${inner}</div></details>`;
  const roleBoxes = (name, sel) => dd(sel.length ? sel.map((r) => ROLE[r] || r).join(', ') : 'Choose roles', roleTicks(name, sel));
  window.p_users = function () {
    const pj = S.projects;
    const vendors = S.dir.filter((d) => d.type === 'Vendor'), cons = S.dir.filter((d) => d.type === 'Contractor');
    const projTicks = (name, sel) => `<label class="row" style="gap:6px;font-size:12px;font-weight:600"><input type="checkbox" name="${name}" value="ALL" ${sel.includes('ALL') ? 'checked' : ''}>All projects</label>` + pj.map((p) => `<label class="row" style="gap:6px;font-size:12px"><input type="checkbox" name="${name}" value="${p.id}" ${sel.includes(p.id) ? 'checked' : ''}>${esc(p.name)}</label>`).join('') || '<span class="muted">Add a project first</span>';
    const projBoxes = (name, sel) => dd(sel.includes('ALL') ? 'All projects' : sel.length ? (sel.length <= 3 ? sel.join(', ') : sel.length + ' projects') : 'No projects', projTicks(name, sel), true);
    return `<div class="pagehead"><div><div class="lbl">Administration</div><h2>Users & Roles</h2><p>Only you can see this page. A person can hold several roles and switches with "Acting as". Site Purchaser can be added to GM / PM, DPM / CM, Site Incharge or Adm / JCO / Cashier. Admin and CEO see all projects; everyone else (PD, Accountant, HR Manager, Cashier included) sees only the projects ticked here, or every project when "All projects" is ticked.</p></div></div>
    <section class="panel"><header><h3>Projects, cities and site locations</h3><span class="muted">Staff attendance is checked against the site location. Tip: in Google Maps, long-press the site and copy the two numbers.</span></header>
      ${pj.length ? `<div class="tw"><table><thead><tr><th>ID</th><th>Name</th><th>City</th><th>Site latitude</th><th>Site longitude</th><th>Radius (m)</th><th>Status</th><th></th></tr></thead><tbody>${pj.map((p) => `<tr><td class="mono">${esc(p.id)}</td><td>${esc(p.name)}</td><td>${esc(p.city || '')}</td><td><input id="pla-${p.id}" value="${p.lat ?? ''}" style="width:96px" aria-label="Latitude"></td><td><input id="plo-${p.id}" value="${p.lng ?? ''}" style="width:96px" aria-label="Longitude"></td><td><input id="prd-${p.id}" type="number" value="${p.radius || S.set.geoRadius || 300}" style="width:72px" aria-label="Radius"> <button class="btn sm" onclick="saveSite('${p.id}')">Save</button></td><td>${p.active === false ? '<span class="pill">Closed</span>' : '<span class="pill good">Active</span>'}</td><td><button class="btn sm" onclick="toggleProject('${p.id}')">${p.active === false ? 'Reopen' : 'Close project'}</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="note">Add your first project to start.</div>'}
      <div class="form"><div class="f"><label for="npId">Project ID</label><input id="npId" placeholder="PRJ-09"></div><div class="f"><label for="npName">Project name</label><input id="npName"></div><div class="f"><label for="npCity">City</label><input id="npCity" list="npCities"><datalist id="npCities">${[...new Set(pj.map((p) => p.city).filter(Boolean))].map((c) => `<option value="${esc(c)}">`).join('')}</datalist></div><div class="f"><button class="btn pri" onclick="addProject()">Add project</button></div></div>
    </section>
    <section class="panel"><header><h3>People</h3><span class="muted">${L.profiles.length} accounts</span></header>
      <div class="tw"><table><thead><tr><th>Name</th><th>Login ID</th><th>Staff record</th><th>Roles</th><th>Projects</th><th>Status</th><th></th></tr></thead><tbody>
      ${L.profiles.map((u) => { const rs = rolesOf(u); return `<tr><td>${esc(u.full_name)}<div class="muted mono" style="font-size:11px">${esc(u.code)}</div></td><td class="mono">${esc(u.login_id || L.emails[u.id] || '')}</td><td>${rs.some((r) => ['VN', 'CT'].includes(r)) ? '—' : `<select id="ue-${u.id}" aria-label="Staff record"><option value="">Not linked</option>${S.dir.filter((d) => isK(d, 'Employee')).map((d) => `<option value="${d.id}" ${u.emp_id === d.id ? 'selected' : ''}>${d.id} · ${esc(d.name)}</option>`).join('')}</select>`}</td>
        <td>${roleBoxes('ur-' + u.id, rs)}${rs.some((r) => ['PD', 'AC', 'CSH'].includes(r)) ? `<label class="row" style="gap:6px;font-size:12px;font-weight:600;margin-top:6px"><input type="checkbox" id="ul-${u.id}" ${u.ledgers ? 'checked' : ''}>Can see ledgers (parties paid in their projects)</label>` : ''}</td>
        <td>${rs.some((r) => ['CEO', 'ADM'].includes(r)) ? '<span class="muted">All projects</span>' : rs.includes('VN') ? esc(who(u.vendor_id).name || '') : rs.includes('CT') ? esc(who(u.contractor_id).name || '') : projBoxes('up-' + u.id, u.projects || [])}</td>
        <td>${u.active ? '<span class="pill good">Active</span>' : '<span class="pill bad">Blocked</span>'}</td>
        <td><div class="row" style="flex-wrap:nowrap"><button class="btn sm" onclick="saveUser('${u.id}')">Save</button>${u.id !== L.uid ? `<button class="btn sm ${u.active ? 'bad' : 'good'}" onclick="toggleUser('${u.id}')">${u.active ? 'Block' : 'Unblock'}</button><button class="btn sm" onclick="resetPw('${u.id}')">New password</button>` : ''}</div></td></tr>`; }).join('')}
      </tbody></table></div>
      <h3>Add a person</h3>
      <div class="form">
        <div class="f"><label for="nuEmp">Staff record (leave empty to create a new one)</label><select id="nuEmp" onchange="const d=who(this.value);document.getElementById('nuName').value=d.name||'';document.getElementById('nuLogin').value=loginFromName(d.name)"><option value="">— new person (creates the staff record), or vendor / contractor login</option>${S.dir.filter((d) => isK(d, 'Employee') && !L.profiles.some((p) => p.emp_id === d.id)).map((d) => `<option value="${d.id}">${d.id} · ${esc(d.name)}</option>`).join('')}</select></div>
        <div class="f"><label for="nuName">Full name</label><input id="nuName"></div>
        <div class="f"><label for="nuLogin">Login ID (from the name)</label><input id="nuLogin" placeholder="e.g. junaid.ahmed"></div>
        <div class="f"><label for="nuEmail">Contact email (optional)</label><input id="nuEmail" type="email"></div>
        <div class="f"><label for="nuPass">Temporary password</label><input id="nuPass" value="${tempPw()}"></div>
        <div class="f"><label for="nuCode">Short code (2–5 letters)</label><input id="nuCode" placeholder="e.g. AK" maxlength="5"></div>
        <div class="f"><label for="nuVendor">Vendor (vendor logins only)</label><select id="nuVendor"><option value="">—</option>${vendors.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join('')}</select></div>
        <div class="f"><label for="nuCon">Contractor (contractor logins only)</label><select id="nuCon"><option value="">—</option>${cons.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join('')}</select></div>
      </div>
      <div class="f"><span class="lbl">Roles</span><div class="row" style="gap:4px 12px">${roleBoxes('nuRoles', [])}</div></div>
      <div class="f"><span class="lbl">Projects this person can see (tick "All projects" for every project; CEO and Admin always see all)</span><div class="row">${projBoxes('nuProj', [])}</div></div>
      <div class="row"><button class="btn pri" onclick="addUser()">Create login</button><span class="muted">Give the person their email and temporary password. They can change it from the sign-in page with "Forgot password".</span></div>
    </section>
    <section class="panel"><header><h3>Backup and change history</h3></header>
      <div class="row"><button class="btn" onclick="downloadBackup()">Download all data (JSON)</button><button class="btn" onclick="showAudit()">Show last 100 changes</button></div>
      <div id="auditBox"></div>
    </section>`;
  };
  function tempPw() { const c = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'; let s = ''; for (let i = 0; i < 10; i++) s += c[Math.floor(Math.random() * c.length)]; return s; }
  const checked = (name) => [...document.querySelectorAll(`input[name="${name}"]:checked`)].map((x) => x.value);
  async function admin(body) {
    const { data, error } = await sb.functions.invoke('admin-users', { body });
    if (error || (data && data.error)) { toast(await fnError('admin-users', data, error), 'bad'); return null; }
    if (!data || (!data.ok && !data.users)) { toast('The "admin-users" function in Supabase is not the MYSCON code (it may still be the sample code). Open Edge Functions → admin-users → Code, replace everything with supabase/functions/admin-users/index.ts and deploy.', 'bad'); return null; }
    return data;
  }
  // turn "Edge function returned a non-2xx status code" into the real reason
  async function fnError(name, data, error) {
    if (data && data.error) return data.error;
    let st = 0, msg = '';
    try { st = error.context.status; const j = await error.context.clone().json(); msg = j.error || j.message || j.msg || ''; } catch (e) { try { msg = await error.context.text(); } catch (e2) {} }
    if (st === 404 || /not found/i.test(msg)) return `The server function "${name}" is not set up yet. In Supabase, open Edge Functions and create "${name}" (setup step 5).`;
    if (st === 401 && !msg) return 'Sign out and sign in again, then retry.';
    if (/FunctionsFetchError|Failed to send/i.test(String(error && error.name) + String(error && error.message))) return `Could not reach the server function "${name}". Check that it is deployed and your internet is on.`;
    return msg || clean(error && error.message);
  }
  window.addProject = function () {
    const id = $('npId').value.trim().toUpperCase(), name = $('npName').value.trim(), city = $('npCity').value.trim();
    if (!/^[A-Z0-9-]{2,20}$/.test(id) || !name || !city) { toast('Enter an ID (letters, numbers, dash), a name and the city.', 'bad'); return; }
    if (S.projects.some((p) => p.id === id)) { toast('That project ID already exists.', 'bad'); return; }
    S.projects.push({ id, name, city, active: true });
    S.cash[id] = { project: id, cashier: '', inHand: 0, tx: [] };
    L.projects.push(id);
    if (!S.ui.project) S.ui.project = id;
    render(); toast('Project added.');
  };
  window.toggleProject = function (id) { const p = S.projects.find((x) => x.id === id); p.active = p.active === false; render(); };
  window.addUser = async function () {
    let roles = checked('nuRoles'); if (!roles.length) roles = ['STF'];
    const b = { action: 'create', full_name: $('nuName').value.trim(), email: $('nuEmail').value.trim(), login_id: $('nuLogin').value.trim().toLowerCase(), emp_id: $('nuEmp').value || null, password: $('nuPass').value,
      code: $('nuCode').value.trim().toUpperCase(), roles, role: roles[0], vendor_id: $('nuVendor').value || null, contractor_id: $('nuCon').value || null, projects: checked('nuProj') };
    if (!b.full_name || !/^[a-z][a-z0-9.]{2,40}$/.test(b.login_id) || b.password.length < 8 || !/^[A-Z0-9]{2,5}$/.test(b.code)) { toast('Fill the name, a login ID (letters and dots), a password of 8+ characters and a 2–5 letter code.', 'bad'); return; }
    if (!roles.length) { b.roles = ['STF']; b.role = 'STF'; }
    const pr = rolesProblem(roles); if (pr) { toast(pr, 'bad'); return; }
    if (roles.includes('VN') && !b.vendor_id) { toast('Choose which vendor this login belongs to.', 'bad'); return; }
    if (roles.includes('CT') && !b.contractor_id) { toast('Choose which contractor this login belongs to.', 'bad'); return; }
    if (!b.emp_id && !roles.some((x) => ['VN','CT'].includes(x))) {
      // every login that is not a vendor or contractor is an employee: make the staff record now (its code never changes)
      const d = { id: nid('E'), type: 'Employee', name: b.full_name, kinds: [], regBy: actorName(), regDate: TODAY };
      S.dir.push(d); clearTimeout(timer); await flush(); b.emp_id = d.id;
    }
    const r = await admin(b);
    if (r) { await loadProfiles(); render(); toast('Login created for ' + b.full_name + (b.emp_id ? ' (staff record ' + b.emp_id + ')' : '') + '.'); }
  };
  window.saveUser = async function (id) {
    const u = L.profiles.find((x) => x.id === id);
    const roles = checked('ur-' + id); const pr = rolesProblem(roles); if (pr) { toast(pr, 'bad'); return; }
    if (id === L.uid && !roles.some((x) => ['CEO','ADM'].includes(x))) { toast('You cannot remove your own CEO / Admin role.', 'bad'); return; }
    const upd = { roles, role: roles[0] }; const ue = document.getElementById('ue-' + id); if (ue) upd.emp_id = ue.value || null;
    if (document.querySelector(`input[name="up-${id}"]`)) upd.projects = checked('up-' + id);
    const ul = document.getElementById('ul-' + id); if (ul) upd.ledgers = ul.checked;
    const { error } = await sb.from('profiles').update(upd).eq('id', id);
    if (error) { toast(clean(error.message), 'bad'); return; }
    Object.assign(u, upd); render(); toast('Saved. The person sees the change next time they open the app.');
  };
  window.toggleUser = async function (id) {
    const u = L.profiles.find((x) => x.id === id);
    const { error } = await sb.from('profiles').update({ active: !u.active }).eq('id', id);
    if (error) { toast(clean(error.message), 'bad'); return; }
    u.active = !u.active; render();
  };
  window.resetPw = async function (id) {
    const pw = tempPw();
    const r = await admin({ action: 'set-password', id, password: pw });
    if (r) modal(`<h3>New temporary password</h3><p>Give this to ${esc(L.profiles.find((x) => x.id === id).full_name)}:</p><div class="note mono" style="font-size:18px">${pw}</div><div class="row"><button class="btn pri" onclick="closeModal()">Done</button></div>`);
  };
  window.downloadBackup = async function () {
    const rows = await fetchAll(() => sb.from('records').select('coll,id,project,data,updated_at').order('coll').order('id'));
    const blob = new Blob([JSON.stringify({ exported: new Date().toISOString(), rows }, null, 1)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'myscon-backup-' + TODAY + '.json'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  window.showAudit = async function () {
    const { data, error } = await sb.from('audit_log').select('ts,actor,actor_role,op,coll,rec_id,old_data,new_data').order('id', { ascending: false }).limit(100);
    if (error) { toast(clean(error.message), 'bad'); return; }
    const nm = (id) => (L.profiles.find((p) => p.id === id) || {}).full_name || 'System';
    const st = (d) => (d && d.status ? d.status : '');
    $('auditBox').innerHTML = `<div class="tw"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Record</th><th>Status</th></tr></thead><tbody>${(data || []).map((a) => `<tr><td>${fmtTs(new Date(a.ts).getTime())}</td><td>${esc(nm(a.actor))} <span class="muted">${esc(a.actor_role || '')}</span></td><td>${a.op === 'INSERT' ? 'Created' : a.op === 'UPDATE' ? 'Changed' : 'Deleted'}</td><td class="mono">${esc(a.coll)} · ${esc(a.rec_id)}</td><td>${esc(st(a.old_data))}${st(a.old_data) && st(a.new_data) && st(a.old_data) !== st(a.new_data) ? ' → ' : ''}${st(a.new_data) !== st(a.old_data) ? esc(st(a.new_data)) : ''}</td></tr>`).join('')}</tbody></table></div>`;
  };

  /* ---------------- go ---------------- */
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  start();
})();
