// Opens the live site like a phone, tries a sign-in with a wrong password, and reports what the network did.
const { chromium, devices } = require('playwright');
(async () => {
  const b = await chromium.launch(); const ctx = await b.newContext({ ...devices['Pixel 7'] }); const p = await ctx.newPage();
  const log = [];
  p.on('console', (m) => { if (['error', 'warning'].includes(m.type())) log.push('console ' + m.type() + ': ' + m.text().slice(0, 300)); });
  p.on('pageerror', (e) => log.push('page error: ' + e.message));
  p.on('requestfailed', (r) => log.push('FAILED ' + r.method() + ' ' + r.url().slice(0, 120) + ' → ' + (r.failure() || {}).errorText));
  p.on('response', (r) => { if (/supabase\.co/.test(r.url())) log.push(r.status() + ' ' + r.request().method() + ' ' + r.url().slice(0, 110)); });
  for (const page of ['mysapp.html', '']) {
    log.push('==== https://myscon.pages.dev/' + page);
    await p.goto('https://myscon.pages.dev/' + page, { waitUntil: 'load' }); await p.waitForTimeout(3000);
    log.push('supabase library loaded: ' + await p.evaluate(() => typeof window.supabase + ' ' + (window.supabase && typeof window.supabase.createClient)));
    log.push('config: ' + await p.evaluate(() => JSON.stringify({ url: (window.MYSCON_CONFIG || {}).supabaseUrl, key: String((window.MYSCON_CONFIG || {}).supabaseAnonKey || '').slice(0, 12) })));
    log.push('service worker: ' + await p.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); return r ? (r.active ? 'active' : 'installing') : 'none'; }));
    await p.fill('#lgEmail', 'test.check'); await p.fill('#lgPass', 'wrong-password-123'); await p.click('#loginForm button[type=submit]');
    await p.waitForTimeout(6000);
    log.push('sign-in message: ' + await p.textContent('#loginMsg'));
    // a direct call from the page, outside the app
    log.push('direct fetch: ' + await p.evaluate(async () => { try { const r = await fetch(window.MYSCON_CONFIG.supabaseUrl + '/auth/v1/health', { headers: { apikey: window.MYSCON_CONFIG.supabaseAnonKey } }); return r.status + ' ' + (await r.text()).slice(0, 100); } catch (e) { return 'ERROR ' + e.message; } }));
    await p.reload(); await p.waitForTimeout(3000);
  }
  console.log(log.join('\n')); await b.close();
})();
