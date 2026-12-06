// Opens the live registration form like a phone and checks the sign-up service answers (uses an invalid email, so no login is created).
const { chromium, devices } = require('playwright');
(async () => {
  const b = await chromium.launch(); const ctx = await b.newContext({ ...devices['Pixel 7'] }); const p = await ctx.newPage(); const log = [];
  p.on('pageerror', (e) => log.push('page error: ' + e.message));
  p.on('requestfailed', (r) => log.push('FAILED ' + r.method() + ' ' + r.url().slice(0, 120) + ' → ' + (r.failure() || {}).errorText));
  p.on('response', (r) => { if (/supabase\.co/.test(r.url())) log.push(r.status() + ' ' + r.request().method() + ' ' + r.url().slice(0, 110)); });
  await p.goto('https://myscon.pages.dev/mysapp.html', { waitUntil: 'load' }); await p.waitForTimeout(4000);
  log.push('direct sign-up test: ' + await p.evaluate(async () => { try { const c = window.supabase.createClient(MYSCON_CONFIG.supabaseUrl, MYSCON_CONFIG.supabaseAnonKey, { auth: { persistSession: false } });
    const r = await c.auth.signUp({ email: 'not-an-email', password: 'abcdefgh1', options: { emailRedirectTo: location.origin + location.pathname } }); return JSON.stringify({ err: r.error && (r.error.status + ' ' + r.error.message) }); } catch (e) { return 'threw ' + e.message; } }));
  log.push('form test: ' + await p.evaluate(async () => { try { if (typeof regForm !== 'function') return 'no regForm'; regForm('Employee'); await new Promise((r) => setTimeout(r, 300));
    document.querySelectorAll('#modalRoot input,#modalRoot select,#modalRoot textarea').forEach((e) => { if (e.tagName === 'SELECT') { if (e.options.length > 1) e.selectedIndex = 1; } else if (e.type === 'date') e.value = '2026-12-01'; else e.value = 'Test 1234567890123'; });
    const set = (k, v) => { const e = document.getElementById('rg_' + k); if (e) e.value = v; }; set('uid', '3520212345671'); set('contact', '03001234567'); set('email', 'bad@@x'); set('name', 'Test');
    document.getElementById('rg_pw').value = document.getElementById('rg_pw2').value = 'abcdefgh1';
    await regSubmit(); await new Promise((r) => setTimeout(r, 6000)); return (document.getElementById('rgMsg') || {}).textContent; } catch (e) { return 'threw ' + e.message; } }));
  console.log(log.join('\n')); await b.close();
})();
