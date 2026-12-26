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
    'agents','agentFunds','agentBills','agentImports','ceoActs','agreements','sheetChanges',
    'alloc','glOk','journals','ipcs','fassets','regs','items','smoves','sales','customers','spurch',
    'billIn','bankAlerts','mailStmt'];
  const TRASH = ['bankTx','payments','bills','spends','agentBills','income','journals','ipcs','fassets'];   // deleted records are kept aside (Admin / CEO can restore)
  const STAFF_ALL = ['CEO','ADM'];   // others see the projects given to their login, or every project when given "All projects"
  let snap = {}, saving = false, again = false, timer = null, counters = {}, asLog = [];
  L.profiles = []; L.emails = {};

  /* ---------------- login ---------------- */
  function showLogin(msg) { try { document.documentElement.classList.remove('has-login'); } catch (e) {} $('login').hidden = false; $('appRoot').hidden = true; $('loginMsg').textContent = msg || ''; }
  function showWait(msg) { try { document.documentElement.classList.add('has-login'); } catch (e) {} $('appRoot').hidden = true; const m = $('splashMsg'); if (m) m.textContent = msg || 'Opening…'; }   // signed in, waiting for signal: never the sign-in page
  function showApp() { try { document.documentElement.classList.remove('has-login'); } catch (e) {} $('login').hidden = true; $('appRoot').hidden = false; }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginMsg').textContent = 'Signing in…';
    const id = $('lgEmail').value.trim().toLowerCase().replace(/\s*\.\s*/g, '.').replace(/\s+/g, '.').replace(/\.{2,}/g, '.');   // "amjad. hussain" or "Muhammad Khan" → amjad.hussain, muhammad.khan (phone keyboards add a space after the dot)
    const { error } = await sb.auth.signInWithPassword({ email: id.includes('@') ? id.toLowerCase() : id.toLowerCase() + '@' + (CFG.loginDomain || 'login.myscon.pk'), password: $('lgPass').value });
    if (error) { $('loginMsg').textContent = error.message === 'Invalid login credentials' ? 'Login ID or password is wrong. Check the login ID (for example muhammad.khan), or ask Admin / CEO to give you the default password.' : /confirm/i.test(error.message) ? 'Your email is not confirmed yet. Ask Admin / CEO to give you the default password; that also confirms the login.' : error.message; return; }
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
  // the login saved on this phone (it stays until Sign out, the app is removed, or Admin ends it)
  const savedLogin = () => { try { return Object.keys(localStorage).some((k) => /^sb-.+-auth-token$/.test(k) && localStorage.getItem(k)); } catch (e) { return false; } };
  const authLog = (ev, more) => { try { const l = JSON.parse(localStorage.getItem('myscon-authlog') || '[]'); l.unshift({ t: Date.now(), ev, more: more ? String(more).slice(0, 120) : '', online: navigator.onLine }); localStorage.setItem('myscon-authlog', JSON.stringify(l.slice(0, 25))); } catch (e) {} };
  L.authLog = () => { try { return JSON.parse(localStorage.getItem('myscon-authlog') || '[]'); } catch (e) { return []; } };
  sb.auth.onAuthStateChange((ev) => {
    if (ev === 'PASSWORD_RECOVERY') { $('login').hidden = true; $('newPass').hidden = false; }
    authLog(ev);
    if (ev === 'SIGNED_OUT' && L.uid) { L.uid = null; showLogin('You were signed out of MYSCON on this device (by you or by Admin). Sign in again to continue.'); }   // only Sign out, or Admin, ends a login
  });
  // Sign out always works, with or without signal: the server is told when it can be reached, and this phone forgets the login either way
  const upTo = (p, ms) => Promise.race([Promise.resolve(p).catch(() => {}), new Promise((ok) => setTimeout(ok, ms))]);
  window.signOut = async () => {
    try { localStorage.setItem('myscon-authlog', JSON.stringify([{ t: Date.now(), ev: 'pressed Sign out' }])); } catch (e) {}
    L.ended = true; try { showWait('Signing out…'); } catch (e) {}
    const net = navigator.onLine !== false;   // with no signal there is nothing to wait for
    if (net) await upTo(L.push && L.push.off(), 2500);   // this phone stops getting the person's notifications
    if (net) await upTo(sb.auth.signOut(), 3000); else sb.auth.signOut().catch(() => {});
    try { Object.keys(localStorage).filter((k) => /^sb-.+-auth-token/.test(k) || /^myscon-(prof|cg):/.test(k)).forEach((k) => localStorage.removeItem(k)); } catch (e) {}
    try { if (navigator.clearAppBadge) navigator.clearAppBadge(); } catch (e) {}
    location.replace(location.pathname);
  };
  // Refresh: the newest version of MYSCON / MYSapp and the newest data, in one press
  window.appRefresh = async () => {
    if (navigator.onLine === false) { toast('No internet connection. Refresh when there is signal.', 'bad'); return; }
    try { showWait('Getting the latest version…'); } catch (e) {}
    try {
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
      if (reg) {
        await upTo(reg.update(), 10000);
        const nw = reg.installing || reg.waiting;
        if (nw) await upTo(new Promise((ok) => { if (nw.state === 'activated') return ok(); nw.addEventListener('statechange', () => { if (nw.state === 'activated' || nw.state === 'redundant') ok(); }); }), 20000);
      }
    } catch (e) {}
    try { const m = $('splashMsg'); if (m) m.textContent = 'Getting the latest data…'; } catch (e) {}
    try { await upTo(saveCache(), 3000); } catch (e) {}
    location.replace(location.pathname + (location.search || ''));
  };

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
      const { data, error } = await sb.rpc('dir_public', { since }).order('id').range(pg * 1000, pg * 1000 + 999);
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
  async function buildState(rows, offline) {
    const s = { ver: 6, seq: {}, akeys: [], set: {}, rates: {}, cash: {}, appr: [], trash: {} }; const salaries = {};
    ARR.forEach((c) => (s[c] = []));
    snap = {};
    rows.forEach((r) => {
      snap[r.coll + '|' + r.id] = JSON.stringify(r.data);
      if (r.coll === 'set') s.set = r.data;
      else if (r.coll === 'rates') s.rates[r.id] = r.data;
      else if (r.coll === 'cash') s.cash[r.id] = r.data;
      else if (r.coll === 'salaries') salaries[r.id] = r.data;
      else if (r.data && r.data.deleted && TRASH.includes(r.coll)) (s.trash[r.coll] = s.trash[r.coll] || []).push(r.data);
      else if (s[r.coll]) s[r.coll].push(r.data);
    });
    s.dir.forEach((d) => { if (salaries[d.id]) d.salary = salaries[d.id].salary; });
    s.locs = [];
    if (offline) { s.appr = []; try { const a = JSON.parse(localStorage.getItem('myscon-appr:' + L.uid) || 'null'); if (a && a.day === TODAY) s.appr = a.list || []; } catch (e) {} }   // from the saved copy: the network parts follow in the background (moreLater)
    else if ((L.roles || []).some((x) => ['PD', 'CEO'].includes(x))) {
      const { data: lc } = await sb.from('staff_locations').select('id,emp,att_id,ts,lat,lng,acc').order('id', { ascending: false }).limit(1000);
      s.locs = (lc || []).map((x) => ({ id: 'LC-' + x.id, att: x.att_id, emp: x.emp, ts: new Date(x.ts).getTime(), lat: x.lat, lng: x.lng, acc: Math.round(x.acc || 0) }));
    }
    s.alerts.sort((a, b) => b.ts - a.ts);
    s.emails.sort((a, b) => b.ts - a.ts);
    s.audit.sort((a, b) => b.ts - a.ts);
    s.bankImports.sort((a, b) => a.ts - b.ts);
    if (!offline) { s.appr = await loadAppr(); try { localStorage.setItem('myscon-appr:' + L.uid, JSON.stringify({ day: TODAY, list: s.appr })); } catch (e) {} }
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
    return buildState(rows, true);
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
    const { data: r, error } = await sb.rpc('sheet_change_apply_many', { cids: [id], approve });
    if (!error && r && r.failed) throw new Error(r.error || 'Could not do it.');
    if (error) throw new Error(clean(error.message));
    await syncDelta(); ledCache = {}; refreshView(false);
  };
  L.sheetRepair = async (dry) => {
    clearTimeout(timer); await flush();
    const { data, error } = await sb.rpc('sheet_repair', { dry: !!dry });
    if (error) throw new Error(clean(error.message));
    if (!dry) { await syncDelta(); ledCache = {}; refreshView(false); }
    return data || {};
  };
  L.sheetChangeMany = async (ids, approve, last) => {
    clearTimeout(timer); await flush();
    const { data, error } = await sb.rpc('sheet_change_apply_many', { cids: ids, approve });
    if (error) throw new Error(clean(error.message));
    if (last) { await syncDelta(); ledCache = {}; refreshView(false); }
    return data || { done: 0, failed: ids.length };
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
  async function moreLater() {
    try { const a = await loadAppr(); S.appr = a; try { localStorage.setItem('myscon-appr:' + L.uid, JSON.stringify({ day: TODAY, list: a })); } catch (e) {} } catch (e) {}
    if ((L.roles || []).some((x) => ['PD', 'CEO'].includes(x))) { try { const { data: lc, error } = await sb.from('staff_locations').select('id,emp,att_id,ts,lat,lng,acc').order('id', { ascending: false }).limit(1000);
      if (!error) S.locs = (lc || []).map((x) => ({ id: 'LC-' + x.id, att: x.att_id, emp: x.emp, ts: new Date(x.ts).getTime(), lat: x.lat, lng: x.lng, acc: Math.round(x.acc || 0) })); } catch (e) {} }
  }
  async function loadProfiles() {
    if (!['CEO', 'PD', 'GM', 'AC'].includes(L.role)) return;
    const { data } = await sb.from('profiles').select('*').order('full_name');
    L.profiles = data || [];
    if (L.role === 'CEO') {
      const r = await sb.functions.invoke('admin-users', { body: { action: 'list' } });
      if (r.data && r.data.users) r.data.users.forEach((u) => { L.emails[u.id] = u.email; L.signin[u.id] = { last: u.last, def: u.def }; });
    }
  }
  L.signin = {};
  // default password: reminder after signing in, and "Password" in the top bar for everyone
  window.changePw = function (forced) {
    modal(`<h3>Change your password</h3>${forced ? '<div class="note">You are signed in with the default password that Admin / CEO gave. You can keep working, but please choose your own password.</div>' : ''}
      <div class="form"><div class="f"><label for="cpA">New password (8 or more characters)</label><input id="cpA" type="password" autocomplete="new-password"></div><div class="f"><label for="cpB">Type it again</label><input id="cpB" type="password" autocomplete="new-password"></div></div>
      <div class="msg muted" id="cpMsg" role="status"></div><div class="row"><button class="btn pri" onclick="changePwSave()">Save new password</button><button class="btn" onclick="closeModal()">${forced ? 'Later' : 'Cancel'}</button></div>`);
  };
  window.changePwSave = async function () {
    const a = $('cpA').value, b = $('cpB').value, m = $('cpMsg');
    if (a.length < 8) { m.textContent = 'Use at least 8 characters.'; return; }
    if (a !== b) { m.textContent = 'The two passwords are not the same.'; return; }
    m.textContent = 'Saving…';
    const { error } = await sb.auth.updateUser({ password: a, data: { default_pw: false } });
    if (error) { m.textContent = /same|different/i.test(error.message) ? 'Choose a password different from the default one.' : error.message; return; }
    closeModal(); toast('Password changed. Use it next time you sign in.');
  };
  window.giveDefaultPw = async function (ids, what) {
    const pw = ($('dpwVal') || {}).value || '';
    if (pw.length < 8) { toast('Write the default password first (8 or more characters).', 'bad'); return; }
    try { localStorage.setItem('myscon-defpw', pw); } catch (e) {}
    ids = ids.filter((id) => id !== L.uid && !rolesOf(L.profiles.find((p) => p.id === id) || {}).some((r) => ['CEO', 'ADM'].includes(r)));
    if (!ids.length) { toast('No one to give it to.', 'bad'); return; }
    if (ids.length > 1 && !confirm(`Give the default password to ${ids.length} people (${what})? Their old passwords stop working.`)) return;
    const r = await admin({ action: 'set-default', ids, password: pw });
    if (!r) return;
    ids.forEach((id) => { L.signin[id] = Object.assign({}, L.signin[id], { def: true }); });
    render();
    modal(`<h3>Default password given to ${r.n} ${r.n === 1 ? 'person' : 'people'}</h3><p>Tell them to sign in with their <b>login ID</b> and this password:</p><div class="note mono" style="font-size:18px">${esc(pw)}</div><p class="muted">They can keep working with it; the app asks them to choose their own, and "Password" at the top lets them change it any time. Until they do, anyone who knows the default password and their login ID could sign in as them.</p><div class="row"><button class="btn pri" onclick="closeModal()">Done</button></div>`);
  };
  function ensureCash() {
    // a cash book is created for real only for the person's own projects; for other projects (whose cash book they cannot
    // read, e.g. a new PRJ-25) it is a screen-only placeholder that is never saved: saving it was refused by the server
    // ("new row violates row-level security policy for table records")
    S.projects.forEach((p) => {
      if (S.cash[p.id]) return;
      const v = { project: p.id, cashier: '', inHand: 0, tx: [] };
      if (L.allProjects || (L.projects || []).includes(p.id)) S.cash[p.id] = v;
      else Object.defineProperty(S.cash, p.id, { value: v, enumerable: false, writable: true, configurable: true });
    });
  }

  // the login this phone saved (who it is), read without waiting for the network
  const storedLogin = () => { try { const k = Object.keys(localStorage).find((x) => /^sb-.+-auth-token$/.test(x)); if (!k) return null; const v = JSON.parse(localStorage.getItem(k) || 'null'); const u = v && (v.user || (v.currentSession && v.currentSession.user)); return u && u.id ? { uid: u.id, email: u.email, meta: u.user_metadata || {} } : null; } catch (e) { return null; } };
  // MYSapp opens on the chat list from this phone's saved chats, with or without internet; MYSCON's data joins a moment later
  async function quickChats(roles) {
    let ui = {}; try { ui = JSON.parse(localStorage.getItem('myscon-ui-' + L.uid) || '{}'); } catch (e) {}
    const role0 = roles.includes(ui.role) ? ui.role : roles[0];
    if (typeof PAGES === 'undefined' || !PAGES.some((p) => p[0] === 'groups' && p[2].includes(role0))) return false;
    S = await buildState([], true); L.projects = []; L.allProjects = false; L.quick = true;
    S.ui = Object.assign({ page: 'dashboard', tab: {} }, ui, { pmode: null, draft: null, cbd: null, role: role0, page: 'groups', cgRoom: '', cgTab: 'chats', project: ui.project || null });
    window.__cgHome = 1;
    startGroups();   // reads the saved chats at once; new messages follow from the internet
    showApp(); render();
    return true;
  }
  async function start() {
    let session = null, se = null, prof = null, error = null;
    const st = storedLogin(); let fast = null;
    if (st) { try { fast = JSON.parse(localStorage.getItem('myscon-prof:' + st.uid) || 'null'); } catch (e) { fast = null; } if (fast && !fast.active) fast = null; }
    if (fast) {
      // FAST: open at once from what this phone saved; the login is renewed and the profile re-checked in the background
      authLog('opened (saved)');
      session = { user: { id: st.uid, email: st.email, user_metadata: st.meta } }; prof = fast;
      sb.auth.getSession().then(({ data, error: e }) => { if (data && data.session) authLog('renewed'); else if (!savedLogin()) { authLog('login ended'); L.ended = true; L.uid = null; showLogin('Your login has ended on this device (signed out by you or by Admin). Sign in again.'); } else authLog('renew later', e && e.message); }).catch(() => {});
      setTimeout(async () => {
        try { const r = await sb.from('profiles').select('*').eq('id', st.uid).maybeSingle(); if (r.error) return;
          if (!r.data || !r.data.active) { try { localStorage.removeItem('myscon-prof:' + st.uid); } catch (e) {} authLog('login switched off'); await sb.auth.signOut(); location.reload(); return; }
          try { localStorage.setItem('myscon-prof:' + st.uid, JSON.stringify(r.data)); } catch (e) {}
          if (accessKey(r.data) !== accessKey(fast) || JSON.stringify(r.data.roles || [r.data.role]) !== JSON.stringify(fast.roles || [fast.role])) location.reload();   // roles or projects changed
        } catch (e) {}
      }, 2500);
    } else {
      // FIRST TIME on this phone (or nothing saved): check with the server; a weak signal is retried, never a reason to sign out
      ({ data: { session }, error: se } = await sb.auth.getSession());
      for (let i = 0; i < 5 && !session && savedLogin(); i++) {
        authLog('renew-retry', se && se.message);
        if (i === 0) { showWait('Connecting…'); }
        await new Promise((ok) => setTimeout(ok, 1500 * (i + 1)));
        ({ data: { session }, error: se } = await sb.auth.getSession());
      }
      if (!session && savedLogin()) { authLog('waiting-for-signal', se && se.message); showWait('No internet connection. You are still signed in; MYSCON opens as soon as there is signal.'); setTimeout(start, 8000); return; }
      if (!session) { authLog('no-saved-login'); showLogin(); return; }
      authLog('opened');
      for (let i = 0; i < 3; i++) { const r = await sb.from('profiles').select('*').eq('id', session.user.id).maybeSingle(); prof = r.data; error = r.error; if (!error) break; await new Promise((ok) => setTimeout(ok, 1500 * (i + 1))); }
      const profKey = 'myscon-prof:' + session.user.id;
      if (error) { showWait('No internet connection. You are still signed in; MYSCON opens as soon as there is signal.'); setTimeout(start, 8000); return; }
      if (prof && prof.active) { try { localStorage.setItem(profKey, JSON.stringify(prof)); } catch (e) {} }
      if (!prof || !prof.active) {
        try { localStorage.removeItem(profKey); } catch (e) {}
        await sb.auth.signOut();
        showLogin((session.user.user_metadata || {}).registered ? 'Thank you for registering. Admin / CEO have not approved your login yet; you will get an email when they do.' : 'Your account is not set up yet. Ask the CEO to add you in Users & Projects.');
        return;
      }
    }
    const roles = prof.roles && prof.roles.length ? prof.roles : [prof.role];
    Object.assign(L, { ledgers: !!prof.ledgers, uid: session.user.id, name: prof.full_name, code: prof.code, role: roles[0], roles, vendor: prof.vendor_id, contractor: prof.contractor_id, emp: prof.emp_id, loginId: prof.login_id, email: session.user.email });
    setTimeout(() => { try { loadSeqs(); loadDocSeqs(); } catch (e) {} }, 0);
    L.cacheKey = accessKey(prof);
    let quick = false;
    if (fast && !roles.includes('CT') && !/[?&](g|page)=/.test(location.search) && (window.MYSAPP || (() => { try { return typeof cgHomeWanted === 'function' && cgHomeWanted(); } catch (e) { return false; } })())) {
      try { quick = await quickChats(roles); } catch (e) { console.warn('MYSapp quick open', e); quick = false; }
      if (quick) await new Promise((ok) => setTimeout(ok, 40));   // let the phone draw the chat list before the big unpacking
    }
    const quickUi = quick ? S.ui : null;
    let fromCache = null;
    try { fromCache = await loadFromCache(prof); } catch (e) { fromCache = null; }
    if (fromCache) { S = fromCache; if (quickUi) S.ui = quickUi; }
    else if (quick) {   // the chats are already showing: the rest of MYSCON loads behind them, never the sign-in page
      try { S = await loadAll(); S.ui = quickUi; cacheDirty = true; saveCache(); }
      catch (e) { authLog('erp later', e && e.message); window.addEventListener('online', () => { if (!S.ui.cgRoom) location.reload(); }, { once: true }); return; }
    }
    else {
      $('loginMsg').textContent = 'Loading your projects… (first time on this device: this takes a while, next time it is quick)'; showWait('Loading your projects… (first time on this device: this takes a while, next time it is quick)');
      try { S = await loadAll(); } catch (e) { showLogin('Could not load data: ' + e.message); return; }
      cacheDirty = true; saveCache();
    }
    const all = S.projects.filter((p) => p.active !== false).map((p) => p.id);
    L.projects = roles.some((r) => STAFF_ALL.includes(r)) || (prof.projects || []).includes('ALL') ? all : (prof.projects || []).filter((p) => all.includes(p));
    L.allProjects = L.projects.length === all.length;
    if (!quick) {
    let ui = {};
    try { ui = JSON.parse(localStorage.getItem('myscon-ui-' + L.uid) || '{}'); } catch (e) {}
    S.ui = Object.assign({ page: 'dashboard', tab: {} }, ui, { pmode: null, draft: null, cbd: null });
    if (!roles.includes(S.ui.role)) S.ui.role = roles[0];
    }
    if (!quick) try { const canChat = typeof PAGES !== 'undefined' && PAGES.some((p) => p[0] === 'groups' && p[2].includes(S.ui.role));
      if (canChat && !/[?&](g|page)=/.test(location.search) && (window.MYSAPP || (typeof cgHomeWanted === 'function' && cgHomeWanted()))) { S.ui.page = 'groups'; S.ui.cgRoom = ''; S.ui.cgTab = 'chats'; window.__cgHome = 1; } } catch (e) {}
    if ((session.user.user_metadata || {}).default_pw) setTimeout(() => window.changePw(true), 1200);
    if (roles.includes('CT')) await loadPortal();
    S.ui.vendorLogin = prof.vendor_id || (S.dir.find((d) => d.type === 'Vendor') || {}).id;
    if (!L.projects.includes(S.ui.project)) S.ui.project = L.projects[0] || null;
    if (!S.dir.some((d) => d.id === S.ui.prPayee)) S.ui.prPayee = (S.dir.find((d) => ['Vendor', 'Contractor', 'Employee'].includes(d.type)) || {}).id;
    if (!S.dir.some((d) => d.id === S.ui.ledger)) S.ui.ledger = (S.dir.find((d) => ['Vendor', 'Contractor'].includes(d.type)) || {}).id;
    ensureCash();
    if (['CEO','ADM'].includes(prof.role) && !L.projects.length && !quick) S.ui.page = 'users';
    startPeople(); if (!quick) startGroups(); startPush(); if (/[?&](g|page)=/.test(location.search)) { openFromUrl(location.href); history.replaceState(null, '', location.pathname); }
    if (L.ended) return;   // the login was ended while opening: stay on the sign-in page
    showApp();
    fillAs();
    const typing = document.activeElement && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName) && !document.getElementById('modalRoot').innerHTML;
    if (!(quick && typing)) render();   // someone already typing in a chat is not interrupted
    L.quick = false;
    if (fromCache) moreLater().then(() => refreshView(false)).catch(() => {});
    loadProfiles().then(() => { fillAs(); refreshView(false); }).catch(() => {});   // the user list follows a moment later
    runChecks();
    popAlerts();
    showCeoActs();
    if (fromCache) {   // bring the saved copy up to date in the background
      syncDelta().then((n) => { if (n) { ensureCash(); refreshView(false); } }).catch(() => { if (navigator.onLine !== false) toast('Could not check for new data. It will update when the connection is back.', 'bad'); });
    }
    subscribe();
    setInterval(() => { if (runChecks()) { render(); popAlerts(); } }, 1800000);
    setInterval(() => {
      $('clock').textContent = new Date().toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' }) + ' · ' + nowHM();
      if (D(0) !== TODAY && !document.querySelector('#main input:focus,#main textarea:focus')) location.reload();
    }, 30000);
  }

  /* ---------------- v15: registration, websites, TCS, backup ---------------- */
  L.regSubmit = async function (kind, x, pw) {
    // weak mobile internet: try again by itself; if an earlier try did reach the server, carry on with that login
    const net = (e) => /fetch|network|load failed|timed? ?out/i.test(String((e && e.message) || e));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    let data = null, error = null, netFail = false;
    for (let i = 0; i < 3; i++) {
      try { ({ data, error } = await sb.auth.signUp({ email: x.email, password: pw, options: { data: { full_name: x.name, registered: kind }, emailRedirectTo: location.origin + location.pathname } })); }
      catch (e) { error = e; }
      if (error && (net(error) || error.status === 0 || error.name === 'AuthRetryableFetchError')) { netFail = true; await wait(2000 * (i + 1)); continue; }
      break;
    }
    // "already registered" after a lost answer (or a second press of Send): the server-side step below decides; it refuses staff who already have logins
    if (error && /registered|already/i.test(error.message || '')) error = null;
    if (error) {
      if (net(error) || error.status === 0 || error.name === 'AuthRetryableFetchError') throw new Error('The internet connection did not reach the server. Check mobile data or Wi-Fi and press "Send registration" again. Your details are still filled in.');
      throw new Error(/registered|already/i.test(error.message) ? 'This email already has a login. Use "Forgot password" on the sign-in page.' : error.message);
    }
    let r = null;
    for (let i = 0; i < 3; i++) { r = await sb.rpc('register_request', { p_kind: kind, p_data: x }).catch((e) => ({ error: e })); if (r.error && net(r.error)) { await wait(2000 * (i + 1)); continue; } break; }
    if (r.error && /already has a login|not found/i.test(r.error.message || '')) throw new Error('This email already has a login. Use "Forgot password" on the sign-in page.');
    if (r.error) throw new Error(net(r.error) ? 'Your login was made, but the details did not reach the server because the internet dropped. Press "Send registration" again.' : clean(r.error.message));
    if (data && data.session) await sb.auth.signOut();
    return true;
  };
  L.regApprove = async function (reg, o) {
    const r = await sb.functions.invoke('admin-users', { body: { action: 'approve-reg', reg_id: reg.id, uid: reg.uid, full_name: reg.data.name, code: o.code, roles: o.roles, projects: o.projects,
      emp_id: reg.kind === 'Employee' ? o.dir : null, vendor_id: reg.kind === 'Vendor' ? o.dir : null, contractor_id: reg.kind === 'Contractor' ? o.dir : null } });
    const err = r.error ? (await r.error.context?.json?.().catch(() => null))?.error || r.error.message : r.data && r.data.error;
    if (err) throw new Error(err);
    await loadProfiles();
  };
  L.regReject = async function (reg) {
    const r = await sb.functions.invoke('admin-users', { body: { action: 'reject-reg', reg_id: reg.id, uid: reg.uid } });
    const err = r.error ? r.error.message : r.data && r.data.error; if (err) throw new Error(err);
  };
  async function fn(name, body) {
    const r = await sb.functions.invoke(name, { body });
    if (r.error) { let m = r.error.message; try { const j = await r.error.context.json(); m = j.error || m; } catch (e) {} throw new Error(m); }
    if (r.data && r.data.error) throw new Error(r.data.error);
    return r.data;
  }
  L.tcs = (action, payload) => fn('tcs', Object.assign({ action }, payload));
  // v16: AI bill reading, bank emails, Directory codes
  L.billRead = async (image, mime) => (await fn('bill-read', { image, mime })).fields;
  L.bankMail = (action, payload) => fn('bank-mail', Object.assign({ action }, payload));
  L.dirRenumber = async function () {
    const { data, error } = await sb.rpc('dir_renumber');
    if (error) throw new Error(clean(error.message));
    S.set.dirNo = true; await syncDelta(); render();
    return { message: `${data.n} records have new codes.` };
  };
  L.woo = (action, payload) => fn('woo-sync', Object.assign({ action }, payload));
  let wooTimer = null, wooIds = new Set();
  L.wooPush = function (ids) { ids.forEach((i) => wooIds.add(i)); clearTimeout(wooTimer); wooTimer = setTimeout(() => { const list = [...wooIds]; wooIds.clear(); fn('woo-sync', { action: 'push', items: list }).catch(() => {}); }, 4000); };
  L.backup = async function () { await window.downloadBackup(); };
  L.restore = async function (j) {
    const rows = j.rows || []; if (!rows.length) { toast('This file has no records.', 'bad'); return; }
    for (let i = 0; i < rows.length; i += 500) {
      toast(`Restoring ${Math.min(i + 500, rows.length).toLocaleString()} of ${rows.length.toLocaleString()}…`);
      const { error } = await sb.rpc('backup_restore', { rows: rows.slice(i, i + 500).map((r) => ({ coll: r.coll, id: r.id, project: r.project, data: r.data })) });
      if (error) { toast(clean(error.message) + ` (${i} restored)`, 'bad'); return; }
    }
    toast('Restored. Loading again…'); await idbClear(); location.reload();
  };

  /* contractor login: labour and work come from a server function that returns only this contractor's lines */
  async function loadPortal() { const { data } = await sb.rpc('contractor_portal'); L.portal = data || { labour: [], work: [] }; }
  window.ctData = function (c) {
    const p = L.portal || { labour: [], work: [] };
    const labour = L.roles.includes('CT') ? p.labour : []; const work = L.roles.includes('CT') ? p.work : [];
    if (!L.roles.includes('CT')) { (S.openings || []).forEach((o) => { if (o.sc && o.sc[c] && o.sc[c].count) labour.push({ date: o.date, project: o.project, count: o.sc[c].count, trades: o.sc[c].trades }); });
      (S.closings || []).forEach((x) => (x.scWork || []).filter((w) => w.sc === c).forEach((w) => work.push({ date: x.date, project: x.project, wi: w.wi, qty: w.qty, note: w.note }))); }
    return { labour, work, bills: S.cbills.filter((b) => b.contractor === c), ledger: S.bills.filter((b) => b.payee === c), pays: S.payments.filter((x) => x.payee === c), rets: S.retentions.filter((r) => r.contractor === c) };
  };

  // today's attendance from the server (a mark can reach the server while its answer is lost on a weak signal)
  L.fetchMyAtt = async function () {
    const emp = L.emp || (typeof myEmp === 'function' ? myEmp() : null); if (!emp) return null;
    const id = 'SA-' + String(emp).replace(/-/g, '') + '-' + TODAY.replace(/-/g, '');
    const { data, error } = await sb.from('records').select('data').eq('coll', 'staffAtt').eq('id', id).maybeSingle();
    if (error || !data) return null; apply('staffAtt', id, data.data); return data.data;
  };
  L.markAttendance = async function (arrival, loc) {
    const { data, error } = await sb.rpc('mark_attendance', { arrival, lat: loc.lat, lng: loc.lng, acc: loc.acc });
    if (error && /already marked/i.test(error.message || '')) { const a = await L.fetchMyAtt(); render(); toast(a ? 'You are already marked present today (arrived ' + a.arrival + ').' : clean(error.message)); return; }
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
      // numbers already used on the server under this code, also on projects this login cannot see
      if (seqCode !== L.code) loadSeqs(); else mx = Math.max(mx, +seqs[pre] || 0);
      counters[pre] = mx;
    }
    return pre + String(++counters[pre]).padStart(4, '0');
  };
  let seqs = {}, seqCode = null, seqBusy = false;
  async function loadSeqs() {
    if (!L.code || seqBusy) return; seqBusy = true; const c = L.code;
    try { const { data, error } = await sb.rpc('id_seqs', { p_code: c }); if (!error && data && L.code === c) { seqs = data; seqCode = c; counters = {}; } } catch (e) {}
    seqBusy = false;
  }
  L.loadSeqs = loadSeqs;
  // iPhone "Send to MYSapp" Shortcut: the person's own key, and the files it left in their private inbox
  L.adoption = async (days) => { const { data, error } = await sb.rpc('adoption_stats', { p_days: days || 7 }); if (error) throw new Error(clean(error.message)); return data || []; };
  L.shareKeyNew = async () => { const { data, error } = await sb.rpc('share_key_new'); if (error) throw new Error(clean(error.message)); return data; };
  L.shareKeyInfo = async () => { const { data } = await sb.rpc('share_key_info'); return data || {}; };
  L.shareKeyRevoke = async () => { const { error } = await sb.rpc('share_key_revoke'); if (error) throw new Error(clean(error.message)); };
  L.shareUrl = (window.MYSCON_CONFIG && MYSCON_CONFIG.supabaseUrl ? MYSCON_CONFIG.supabaseUrl : '') + '/functions/v1/share-in';
  L.shareInbox = async () => {
    if (!L.uid) return [];
    const { data, error } = await sb.from('share_items').select('*').order('created_at');
    if (error || !data || !data.length) return [];
    const out = [];
    for (const it of data) {
      try {
        if (it.path) { const { data: b, error: e } = await sb.storage.from('share').download(it.path); if (e || !b) continue; out.push({ file: new File([b], it.name || 'file', { type: it.mime || b.type }) }); await sb.storage.from('share').remove([it.path]); }
        else if (it.text) out.push({ text: it.text });
        await sb.from('share_items').delete().eq('id', it.id);
      } catch (e) {}
    }
    return out;
  };
  // document numbers (AG-26-0001 …): continue from the highest number on the server and on this device, never reuse one
  let dseqs = {}, dcount = {};
  async function loadDocSeqs() { try { const { data, error } = await sb.rpc('doc_seqs'); if (!error && data) dseqs = data; } catch (e) {} }
  window.docNo = function (prefix) {
    const pre = prefix + '-' + TODAY.slice(2, 4) + '-';
    let mx = Math.max(dcount[pre] || 0, +dseqs[pre] || 0);
    ARR.forEach((c) => (S[c] || []).forEach((o) => { const n = o && typeof o.no === 'string' && o.no.startsWith(pre) ? parseInt(o.no.slice(pre.length), 10) : 0; if (n > mx) mx = n; }));
    dcount[pre] = mx + 1; loadDocSeqs();
    return pre + String(mx + 1).padStart(4, '0');
  };
  window.notify = function (to, text, key) {
    const id = key ? 'AL-' + key : 'AL-' + L.code + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);   // alerts others can't see never share a number
    if (S.alerts.some((a) => a.id === id)) return false;
    S.alerts.unshift({ id, ts: Date.now(), to, text, read: [] });
    return true;
  };
  window.myAlerts = function () {
    return S.alerts.filter((a) => (a.to.includes(role()) || (L.emp && a.to.includes('EMP:' + L.emp)) || (L.vendor && a.to.includes('VN:' + L.vendor)) || (L.contractor && a.to.includes('CT:' + L.contractor))) && !(a.read || []).includes(L.uid));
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
    ARR.forEach((c) => (S[c] || []).concat((S.trash || {})[c] || []).forEach((o) => {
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
        if (['pos', 'billIn', 'spends', 'bills'].includes(ch[0]) && typeof ch[2].bill === 'string' && ch[2].bill.startsWith('data:')) await uploadBill(ch[2]);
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
    counters = {}; seqCode = null; await loadSeqs();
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
      if (TRASH.includes(c)) { S.trash = S.trash || {}; const t = S.trash[c] = S.trash[c] || []; const j = t.findIndex((o) => o.id === id); if (j >= 0) t.splice(j, 1); if (d && d.deleted) { const i0 = S[c].findIndex((o) => o.id === id); if (i0 >= 0) S[c].splice(i0, 1); t.push(d); return; } }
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
    const pdf = /^data:application\/pdf/.test(o.bill);
    const path = (o.project || 'general') + '/' + o.id + (pdf ? '.pdf' : '.jpg');
    const { error } = await sb.storage.from('bills').upload(path, blob, { contentType: pdf ? 'application/pdf' : 'image/jpeg', upsert: true });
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

  // a fresh link to a stored file (bills "sb:", others "st:bucket/…"), waited for — used by "Open the PDF"
  L.fileLink = async function (ref) {
    let bucket, path;
    if (ref.startsWith('sb:')) { bucket = 'bills'; path = ref.slice(3); }
    else if (ref.startsWith('st:')) { const full = ref.slice(3); bucket = full.split('/')[0]; path = full.slice(bucket.length + 1); }
    else return ref;
    const { data, error } = await sb.storage.from(bucket).createSignedUrl(path, 3600);
    if (error || !data) throw new Error(clean((error && error.message) || 'no link'));
    return data.signedUrl;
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
    pres.on('presence', { event: 'sync' }, () => { online.clear(); Object.keys(pres.presenceState()).forEach((k) => online.add(k)); if (['chat', 'dashboard'].includes(S.ui.page) || (S.ui.page === 'groups' && !S.ui.cgRoom)) refreshView(false); })
      .subscribe((st) => { if (st === 'SUBSCRIBED') pres.track({ uid: L.uid, at: Date.now() }); });
    sb.channel('myscon-chat').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages' }, (p) => {
      const m = toMsg(p.new); if (chatMsgs.some((x) => x.id === m.id)) return; chatMsgs = chatMsgs.filter((x) => !(x.tmp && x.room === m.room && x.text === m.text && x.from === m.from)); chatMsgs.push(m);
      clearTimeout(peopleTimer); peopleTimer = setTimeout(() => { if (S.ui.page === 'chat') { render(); const b = document.getElementById('chatBox'); if (b) b.scrollTop = b.scrollHeight; } else refreshView(false); }, 200);
    }).subscribe();
  }
  /* ---------------- groups (v17): staff, vendors and contractors; text, voice, files, payment requests ---------------- */
  let cgList = [], cgMsgs = [], cgPeople = {}, cgTimer = null; const cgUrl = {};
  const toCg = (r) => ({ id: r.id, room: r.room, from: r.sender, fromName: r.sender_name, text: r.body, kind: r.kind || 'text', file: r.file_path, fileName: r.file_name, mime: r.mime, meta: r.meta || null, ts: new Date(r.ts).getTime() });
  async function cgLoadGroups() { const { data, error } = await sb.from('chat_groups').select('*').order('name'); if (error) throw error; cgList = (data || []).map((g) => ({ id: g.id, name: g.name, project: g.project, kind: g.kind, members: g.members || [], active: g.active, ts: g.ts })); }
  const cgCacheKey = () => 'myscon-cg:' + L.uid;
  let cgSaveT = null;
  function cgSaveCache() { clearTimeout(cgSaveT); cgSaveT = setTimeout(() => { try { const keep = cgMsgs.filter((m) => !m.tmp).sort((a, b) => b.ts - a.ts).slice(0, 1500).map((m) => Object.assign({}, m, { local: undefined }));
      localStorage.setItem(cgCacheKey(), JSON.stringify({ g: cgList, m: keep, r: cgReads })); } catch (e) { try { localStorage.removeItem(cgCacheKey()); } catch (x) {} } }, 1500); }
  async function startGroups() {
    if (!startGroups.read) try { startGroups.read = 1; const c = JSON.parse(localStorage.getItem(cgCacheKey()) || 'null'); if (c) { cgList = c.g || []; cgMsgs = c.m || []; cgReads = c.r || {}; refreshView(false); } } catch (e) {}   // instant, from this phone
    try {
      await cgLoadGroups();
      const { data, error: me } = await sb.from('chat_messages').select('*').or('room.like.cg:%,room.like.dm:%').order('ts', { ascending: false }).limit(4000);   // newest by date (imported history has old dates)
      if (me) throw me;   // no internet: the saved chats stay as they are
      const pend = cgMsgs.filter((m) => m.tmp);   // messages still being sent stay on screen
      cgMsgs = (data || []).reverse().map(toCg).concat(pend);
      try { const { data: rd } = await sb.from('chat_reads').select('*').limit(10000); (rd || []).forEach(cgSetRead); } catch (e) {}
      [...new Set(cgMsgs.map((m) => m.room))].forEach((room) => { const n = maxOther(room); if (n) cgMark(room, n, 0); });   // these reached this phone
      cgSaveCache();
    } catch (e) { console.warn('groups', e);   // no internet now: try again when it is back (and every 30 s), keeping the saved chats on screen
      let once = false; const again = () => { if (once) return; once = true; window.removeEventListener('online', again); clearTimeout(t); startGroups(); };
      const t = setTimeout(again, 30000); window.addEventListener('online', again); return; }
    sb.channel('myscon-groups').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages' }, (p) => {
      if (!/^(cg|dm):/.test(String(p.new.room || ''))) return; const m = toCg(p.new); if (cgMsgs.some((x) => x.id === m.id)) return;
      cgMsgs = cgMsgs.filter((x) => !(x.tmp && x.room === m.room && x.from === m.from && x.kind === m.kind && x.text === m.text)); cgMsgs.push(m); cgSaveCache();
      if (m.from !== L.uid) { const open = S.ui.page === 'groups' && S.ui.cgRoom && (S.ui.cgRoom === m.room || 'cg:' + S.ui.cgRoom === m.room) && !document.hidden; cgMark(m.room, +m.id, open ? +m.id : 0); }
      if (m.from !== L.uid && !(m.meta && m.meta.imported) && typeof cgNotify === 'function') cgNotify(m);
      if (m.room.startsWith('dm:') && !chatMsgs.some((x) => x.id === m.id)) chatMsgs.push({ id: m.id, room: m.room, from: m.from, fromName: m.fromName, text: m.text, ts: m.ts });
      clearTimeout(cgTimer); cgTimer = setTimeout(() => { if (S.ui.page === 'groups') { render(); const b = document.getElementById('cgBox'); if (b) b.scrollTop = b.scrollHeight; } else refreshView(false); }, 150);
    }).on('postgres_changes', { event: '*', schema: 'public', table: 'chat_reads' }, (p) => {
      if (!p.new || !p.new.room) return; cgSetRead(p.new); clearTimeout(cgTimer); cgTimer = setTimeout(() => { if (S.ui.page === 'groups') render(); }, 250);
    }).on('postgres_changes', { event: '*', schema: 'public', table: 'chat_groups' }, () => { cgLoadGroups().then(() => refreshView(false)); }).subscribe();
    refreshView(false);
  }
  let cgReads = {}, markQ = {}, markT = null;   // room -> uid -> {g: received, d: read}
  const cgSetRead = (r) => { (cgReads[r.room] = cgReads[r.room] || {})[r.uid] = { g: +r.got_id || 0, d: +r.read_id || 0 }; };
  function cgMark(room, g, d) { const q = markQ[room] || { r: room, g: 0, d: 0 }; q.g = Math.max(q.g, g || 0); q.d = Math.max(q.d, d || 0); markQ[room] = q;
    const mine = (cgReads[room] || {})[L.uid] || { g: 0, d: 0 }; if (q.g <= mine.g && q.d <= mine.d) { delete markQ[room]; return; }
    clearTimeout(markT); markT = setTimeout(async () => { const items = Object.values(markQ); markQ = {}; if (!items.length) return;
      items.forEach((x) => cgSetRead({ room: x.r, uid: L.uid, got_id: Math.max(x.g, ((cgReads[x.r] || {})[L.uid] || {}).g || 0), read_id: Math.max(x.d, ((cgReads[x.r] || {})[L.uid] || {}).d || 0) }));
      try { await sb.rpc('chat_mark', { items }); } catch (e) {} }, 700); }
  const maxOther = (room) => cgMsgs.reduce((n, m) => (m.room === room && m.from !== L.uid && !m.tmp && +m.id > n ? +m.id : n), 0);
  L.groups = {
    reads(room) { return cgReads[room] || {}; },
    seen(room) { const n = maxOther(room); if (n) cgMark(room, n, document.hidden ? 0 : n); },

    list() { return cgList; },
    msgs(gid) { const room = String(gid).startsWith('dm:') ? gid : 'cg:' + gid; return cgMsgs.filter((m) => m.room === room); },
    staff() { return L.chat ? L.chat.people() : []; },
    all() { return cgMsgs; },
    async people() { const { data, error } = await sb.rpc('chat_people'); if (error) throw new Error(clean(error.message)); return data || []; },
    members(gid) {
      if (cgPeople[gid]) return cgPeople[gid];
      cgPeople[gid] = []; sb.rpc('chat_group_people', { gid }).then(({ data }) => { cgPeople[gid] = data || []; refreshView(false); });
      return cgPeople[gid];
    },
    async save(g) {
      const row = { id: g.id, name: g.name, project: g.project || null, kind: g.kind || 'group', members: g.members, active: g.active !== false };
      const { error } = await sb.from('chat_groups').upsert(row); if (error) throw new Error(clean(error.message));
      delete cgPeople[g.id]; await cgLoadGroups(); refreshView(false);
    },
    async send(gid, o) {
      const dm = String(gid).startsWith('dm:'), room = dm ? gid : 'cg:' + gid; let file_path = null;
      const tmp = { id: 'tmp' + Date.now(), tmp: true, room, from: L.uid, fromName: L.name, text: o.text, kind: o.kind || 'text', fileName: o.fileName, mime: o.mime, meta: o.meta || null, ts: Date.now(), local: o.localUrl };
      cgMsgs.push(tmp); render(); const b = document.getElementById('cgBox'); if (b) b.scrollTop = b.scrollHeight;
      try {
        if (o.blob) {
          const ext = (o.fileName || '').split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || (o.mime === 'application/pdf' ? 'pdf' : /audio/.test(o.mime) ? 'webm' : 'jpg');
          file_path = `${dm ? 'dm/' + gid.slice(3).replace(/\|/g, '_') : gid}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
          const { error: ue } = await sb.storage.from('chat').upload(file_path, o.blob, { contentType: o.mime || 'application/octet-stream' });
          if (ue) throw new Error(clean(ue.message));
        }
        const { data, error } = await sb.from('chat_messages').insert({ room, body: o.text, sender_name: L.name, kind: o.kind || 'text', file_path, file_name: o.fileName || null, mime: o.mime || null, meta: o.meta || null }).select().single();
        if (error) throw new Error(clean(error.message));
        cgMsgs = cgMsgs.filter((x) => x !== tmp); if (!cgMsgs.some((x) => x.id === data.id)) cgMsgs.push(toCg(data)); render(); cgSaveCache();
        return data.id;
      } catch (e) { cgMsgs = cgMsgs.filter((x) => x !== tmp); render(); toast(e.message || 'Could not send.', 'bad'); return null; }
    },
    url(path) {
      if (!path) return '';
      if (cgUrl[path]) return cgUrl[path];
      if (cgUrl[path] !== null) { cgUrl[path] = null; sb.storage.from('chat').createSignedUrl(path, 3600).then(({ data }) => { if (data) { cgUrl[path] = data.signedUrl; refreshView(false); } }); }
      return '';
    },
    // earlier messages of one chat (long histories, e.g. imported from WhatsApp)
    async older(id) {
      const room = String(id).startsWith('dm:') ? id : 'cg:' + id; const mine = cgMsgs.filter((m) => m.room === room && !m.tmp);
      const oldest = mine.reduce((t, m) => Math.min(t, m.ts), Date.now());
      const { data, error } = await sb.from('chat_messages').select('*').eq('room', room).lt('ts', new Date(oldest).toISOString()).order('ts', { ascending: false }).limit(500);
      if (error) throw new Error(clean(error.message));
      const add = (data || []).map(toCg).filter((m) => !cgMsgs.some((x) => x.id === m.id)); cgMsgs = add.concat(cgMsgs); render(); return add.length;
    },
    // a WhatsApp export: files first, then the messages in batches (Admin / CEO)
    async importRows(gid, rows, prog) {
      const room = 'cg:' + gid; let done = 0, files = 0, failed = 0; const stamp = Date.now().toString(36);
      const withFile = rows.filter((r) => r.blob); let fi = 0;
      const upOne = async () => { while (fi < withFile.length) { const r = withFile[fi++]; const ext = (r.fileName.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5);
        const path = `${gid}/wa-${stamp}-${fi}.${ext}`; const { error } = await sb.storage.from('chat').upload(path, r.blob, { contentType: r.mime || 'application/octet-stream', upsert: true });
        if (error) { failed++; r.blob = null; r.kind = 'text'; r.text = '📎 ' + r.fileName + (r.text ? '\n' + r.text : '') + ' (file could not be uploaded)'; } else { r.path = path; files++; }
        prog && prog(`Uploading files ${files + failed} of ${withFile.length}`); } };
      await Promise.all([upOne(), upOne(), upOne()]);
      for (let i = 0; i < rows.length; i += 300) {
        const chunk = rows.slice(i, i + 300).map((r) => ({ room, body: String(r.text || (r.kind === 'voice' ? '🎤 Voice message' : r.fileName || '·')).slice(0, 4000), sender_name: r.from, kind: r.kind,
          file_path: r.path || null, file_name: r.path ? r.fileName : null, mime: r.path ? r.mime : null, meta: Object.assign({ imported: true, waFrom: r.from }, r.uid ? { waUid: r.uid } : {}, r.sys ? { waSys: true } : {}), ts: new Date(r.ts).toISOString() }));
        const { error } = await sb.from('chat_messages').insert(chunk); if (error) throw new Error(clean(error.message) + ` (after ${done} messages)`);
        done += chunk.length; prog && prog(`Saving messages ${done} of ${rows.length}`);
      }
      const { data } = await sb.from('chat_messages').select('*').eq('room', room).order('ts', { ascending: false }).limit(1500);
      const got = (data || []).map(toCg); cgMsgs = cgMsgs.filter((m) => m.room !== room).concat(got); render();
      return { done, files, failed };
    },
    async billFrom(id) { const r = await fn('chat-bill', { id }); if (r && r.error) throw new Error(r.error); return r; },
  };
  /* ---------------- phone notifications (v17) ---------------- */
  let pushKey = null, mutes = new Set();
  const u8 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  L.push = {
    supported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; },
    standaloneNeeded() { return /iphone|ipad|ipod/i.test(navigator.userAgent) && !(window.matchMedia && matchMedia('(display-mode: standalone)').matches) && !navigator.standalone; },
    state() { if (!L.push.supported()) return 'unsupported'; return Notification.permission; },
    async key() { if (pushKey !== null) return pushKey; try { const r = await fetch(window.MYSCON_CONFIG.supabaseUrl + '/functions/v1/push'); pushKey = (await r.json()).key || ''; } catch (e) { pushKey = ''; } return pushKey; },
    async enable(ask) {
      if (!L.push.supported()) throw new Error('This phone or browser cannot show notifications from MYSCON.');
      const k = await L.push.key(); if (!k) throw new Error('Admin / CEO has not set up notifications yet (Settings → Notifications).');
      const perm = ask ? await Notification.requestPermission() : Notification.permission; if (perm !== 'granted') throw new Error(perm === 'denied' ? 'Notifications are blocked for MYSCON. Allow them in the phone or browser settings.' : 'Notifications were not allowed.');
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (sub && sub.options && sub.options.applicationServerKey) { const a = new Uint8Array(sub.options.applicationServerKey), b = u8(k); if (a.length !== b.length || a.some((x, i) => x !== b[i])) { await sub.unsubscribe(); sub = null; } }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: u8(k) });
      const j = sub.toJSON(); const { error } = await sb.rpc('push_save', { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, ua: navigator.userAgent });
      if (error) throw new Error(clean(error.message)); return true;
    },
    async off() { try { const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); if (sub) { await sb.rpc('push_forget', { endpoint: sub.endpoint }); await sub.unsubscribe(); } } catch (e) {} },
    async test() { return fn('push', { test: true }); },
    async diag() {   // the notification check: every link from this phone to the server
      const o = { supported: L.push.supported(), perm: L.push.supported() ? Notification.permission : 'unsupported', homeScreen: !L.push.standaloneNeeded(), key: false, sub: false, saved: false };
      try { o.key = !!(await L.push.key()); } catch (e) {}
      if (o.supported) try { const reg = await navigator.serviceWorker.ready; o.sw = !!reg.active; const sub = await reg.pushManager.getSubscription(); o.sub = !!sub;
        if (sub) { o.service = new URL(sub.endpoint).host; const { data } = await sb.rpc('push_mine', { ep: sub.endpoint }); o.saved = !!data; } } catch (e) { o.err = e.message; }
      return o;
    },
    async selftest() {   // database → push function → your phones, exactly like a new message (Admin / CEO)
      const { data: rid, error } = await sb.rpc('push_selftest'); if (error) return { error: clean(error.message) };
      for (let i = 0; i < 10; i++) { await new Promise((ok) => setTimeout(ok, 1000)); const { data } = await sb.rpc('push_result', { rid }); if (data && data.length) return data[0]; }
      return { waiting: true };
    },
    async log() { const { data, error } = await sb.rpc('push_log'); if (error) throw new Error(clean(error.message)); return data || []; },
    async phones() { const { data, error } = await sb.rpc('push_phones'); if (error) throw new Error(clean(error.message)); return data || []; },
    muted(room) { return mutes.has(room); },
    async mute(room, on) {
      if (on) { const { error } = await sb.from('chat_mutes').upsert({ uid: L.uid, room }); if (error) throw new Error(clean(error.message)); mutes.add(room); }
      else { await sb.from('chat_mutes').delete().eq('room', room).eq('uid', L.uid); mutes.delete(room); }
      refreshView(false);
    },
  };
  async function startPush() {
    try { const { data } = await sb.from('chat_mutes').select('room'); mutes = new Set((data || []).map((x) => x.room)); } catch (e) {}
    if (L.push.supported() && Notification.permission === 'granted') L.push.enable(false).catch(() => {});   // keep this phone's subscription fresh
  }
  const openFromUrl = (u) => { window.__cgOpenedAt = Date.now(); try { const q = new URL(u, location.href).searchParams; const g = q.get('g'); if (g) { S.ui.page = 'groups'; S.ui.cgRoom = g; render(); } else if (q.get('page')) { S.ui.page = q.get('page'); render(); } } catch (e) {} };
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.open) openFromUrl(e.data.open); });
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
    if (L.quick || S.ui.page === 'groups') { coreRender(); return; }   // MYSapp chats need no project
    if (!S.ui.project && !['VN', 'CT', 'CEO'].includes(role())) {
      $('rail').innerHTML = '';
      $('main').innerHTML = '<div class="note">You are not assigned to any project yet. Ask the CEO to add you to a project.</div>';
      return;
    }
    if (!S.ui.project && role() === 'CEO') S.ui.page = 'users';
    coreRender();
  };
  // Admin / CEO: end a person's login on every device (lost phone, someone leaving)
  window.signOutEverywhere = async function () {
    const sel = $('soWho'); if (!sel || !sel.value) { toast('Choose the person.', 'bad'); return; }
    const nm = sel.options[sel.selectedIndex].text;
    const { data, error } = await sb.rpc('admin_signout', { target: sel.value });
    if (error) { toast(clean(error.message), 'bad'); return; }
    toast(`${nm} is signed out on ${data || 0} device${data === 1 ? '' : 's'}. They sign in again with their password.`);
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
    ${L.role === 'CEO' ? (() => { let dv = ''; try { dv = localStorage.getItem('myscon-defpw') || ''; } catch (e) {} const others = L.profiles.filter((u) => u.id !== L.uid && !rolesOf(u).some((r) => ['CEO', 'ADM'].includes(r))); const never = others.filter((u) => L.signin[u.id] && !L.signin[u.id].last); return `<section class="panel"><header><h3>Default password</h3><span class="muted">For staff who cannot sign in</span></header>
      <div class="form"><div class="f"><label for="dpwVal">Default password (8 or more characters; kept only on this device)</label><input id="dpwVal" value="${esc(dv)}" placeholder="e.g. Myscon@2026"></div>
      <div class="f"><button class="btn pri" onclick="giveDefaultPw([...document.querySelectorAll('.dpw:checked')].map(x=>x.value),'ticked')">Give it to the ticked people</button></div>
      <div class="f"><button class="btn" onclick="giveDefaultPw(${esc(JSON.stringify(never.map((u) => u.id)))},'never signed in')" ${never.length ? '' : 'disabled'}>Give it to all who never signed in (${never.length})</button></div>
      <div class="f"><button class="btn" onclick="giveDefaultPw(${esc(JSON.stringify(others.map((u) => u.id)))},'everyone')">Give it to everyone except Admin / CEO (${others.length})</button></div>
      <div class="f"><button class="btn" onclick="storeDefaultPw()">Save as the reset password</button><small class="muted">Site Admin's resets and new logins get this password, without seeing it.</small></div></div>
      <div class="muted" style="font-size:12px">They sign in with their login ID and this password, keep working, and can choose their own password from "Password" at the top. Admin / CEO logins are never changed.</div></section>`; })() : ''}
    <section class="panel"><header><h3>People</h3><span class="muted">${L.profiles.length} accounts</span></header>
      <div class="tw"><table><thead><tr><th>Name</th><th>Login ID</th><th>Staff record</th><th>Roles</th><th>Projects</th><th>Status</th><th></th></tr></thead><tbody>
      ${L.profiles.map((u) => { const rs = rolesOf(u); const si = L.signin[u.id]; return `<tr><td>${L.role === 'CEO' && u.id !== L.uid && !rs.some((r) => ['CEO', 'ADM'].includes(r)) ? `<input type="checkbox" class="dpw" value="${u.id}" aria-label="Tick ${esc(u.full_name)}"> ` : ''}${esc(u.full_name)}<div class="muted mono" style="font-size:11px">${esc(u.code)}</div></td><td class="mono">${esc(u.login_id || L.emails[u.id] || '')}</td><td>${rs.some((r) => ['VN', 'CT'].includes(r)) ? '—' : `<select id="ue-${u.id}" aria-label="Staff record"><option value="">Not linked</option>${S.dir.filter((d) => isK(d, 'Employee')).map((d) => `<option value="${d.id}" ${u.emp_id === d.id ? 'selected' : ''}>${d.id} · ${esc(d.name)}</option>`).join('')}</select>`}</td>
        <td>${roleBoxes('ur-' + u.id, rs)}${rs.some((r) => ['PD', 'AC'].includes(r)) ? `<label class="row" style="gap:6px;font-size:12px;font-weight:600;margin-top:6px"><input type="checkbox" id="ul-${u.id}" ${u.ledgers ? 'checked' : ''}>Can see ledgers (parties paid in their projects)</label>` : ''}</td>
        <td>${rs.some((r) => ['CEO', 'ADM'].includes(r)) ? '<span class="muted">All projects</span>' : rs.includes('VN') ? esc(who(u.vendor_id).name || '') : rs.includes('CT') ? esc(who(u.contractor_id).name || '') : projBoxes('up-' + u.id, u.projects || [])}</td>
        <td>${u.active ? '<span class="pill good">Active</span>' : '<span class="pill bad">Blocked</span>'}${si ? `<div class="muted" style="font-size:11px">${si.last ? 'Last sign-in ' + fmtTs(Date.parse(si.last)) : 'Never signed in'}</div>${si.def ? '<span class="pill warn" style="font-size:11px">Default password</span>' : ''}` : ''}</td>
        <td><div class="row" style="flex-wrap:nowrap"><button class="btn sm" onclick="saveUser('${u.id}')">Save</button>${u.id !== L.uid ? `<button class="btn sm ${u.active ? 'bad' : 'good'}" onclick="toggleUser('${u.id}')">${u.active ? 'Block' : 'Unblock'}</button>${L.role === 'CEO' && !rs.some((r) => ['CEO', 'ADM'].includes(r)) ? `<button class="btn sm" onclick="giveDefaultPw(['${u.id}'],'one')">Default password</button>` : ''}<button class="btn sm" onclick="resetPw('${u.id}')">Random password</button>` : ''}</div></td></tr>`; }).join('')}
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
  L.admin = admin;
  L.flushNow = async () => { clearTimeout(timer); await flush(); };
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
  { const pu0 = window.p_users; window.p_users = function () { const h = pu0(); if (L.role !== 'CEO') return h;
    const ppl = (L.profiles || []).filter((u) => u.id !== L.uid).sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
    return h + `<section class="panel"><header><h3>Staying signed in</h3></header><p class="muted">People stay signed in on their own phone until they press Sign out, the app is removed, or you switch their login off. A weak signal never signs anyone out. For a lost phone or someone leaving, end their login on every device:</p>
      <div class="form"><div class="f"><label for="soWho">Person</label><select id="soWho"><option value="">Choose</option>${ppl.map((u) => `<option value="${u.id}">${esc(u.full_name || u.login_id || u.id)}</option>`).join('')}</select></div>
      <div class="f"><button class="btn bad" onclick="signOutEverywhere()">Sign out on all devices</button></div></div></section>`; }; }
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
  window.storeDefaultPw = async function () {
    const pw = ($('dpwVal') || {}).value || '';
    if (pw.length < 8) { toast('Write a default password of 8 or more characters first.', 'bad'); return; }
    const r = await admin({ action: 'store-default', password: pw });
    if (r) { try { localStorage.setItem('myscon-defpw', pw); } catch (e) {} toast('Saved on the server. Site Admin resets and new logins will use it.'); }
  };
  window.resetPw = async function (id) {
    const pw = tempPw();
    const r = await admin({ action: 'set-password', id, password: pw });
    if (r) modal(`<h3>New temporary password</h3><p>Give this to ${esc(L.profiles.find((x) => x.id === id).full_name)}:</p><div class="note mono" style="font-size:18px">${pw}</div><div class="row"><button class="btn pri" onclick="closeModal()">Done</button></div>`);
  };
  window.downloadBackup = async function () {
    const rows = await fetchAll(() => sb.from('records').select('coll,id,project,data,updated_at').order('coll').order('id'));
    const blob = new Blob([JSON.stringify({ app: 'MYSCON Group ERP', exported: new Date().toISOString(), rows, logins: (L.profiles || []).map((p) => ({ full_name: p.full_name, code: p.code, roles: p.roles || [p.role], projects: p.projects, emp_id: p.emp_id, vendor_id: p.vendor_id, contractor_id: p.contractor_id, login_id: p.login_id, email: L.emails[p.id] || null, active: p.active })) })], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'MYSCON-Group-backup-' + TODAY + '.json'; a.click();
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
