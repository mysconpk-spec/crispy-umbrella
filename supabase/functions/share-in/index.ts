// MYSCON · share-in
// The iPhone "Send to MYSapp" Shortcut posts a shared file (a bank receipt, a bill PDF, a photo) or text here with the
// person's own key. The file waits in that person's private MYSapp inbox; the next time they open MYSapp it asks
// which chat to send it to (the same "Send to…" and "Send this as a bill?" steps as on Android).
// The key is made by the person in MYSapp (⋮ → iPhone sharing) and only its SHA-256 is kept (table share_keys).
// Turn OFF "Verify JWT": the Shortcut has no login; the key is checked on every request.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const say = (t: string, status = 200) => new Response(t, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
const hex = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/heif': 'heif', 'video/mp4': 'mp4', 'video/quicktime': 'mov' };

Deno.serve(async (req) => {
  if (req.method !== 'POST') return say('Send files with POST.', 405);
  let fd: FormData;
  try { fd = await req.formData(); } catch (_) { return say('MYSapp could not read what was shared. Share it again.', 400); }
  const key = String(req.headers.get('x-mys-key') || fd.get('key') || '').trim();
  if (!/^mys_[0-9a-f]{64}$/.test(key)) return say('Your MYSapp key is missing or wrong. In MYSapp open ⋮ → iPhone sharing and set the Shortcut up again.', 403);
  const { data: k } = await db.from('share_keys').select('user_id').eq('key_hash', await hex(key)).maybeSingle();
  if (!k) return say('This MYSapp key no longer works. In MYSapp open ⋮ → iPhone sharing to make a new one.', 403);
  const { data: prof } = await db.from('profiles').select('active').eq('id', k.user_id).maybeSingle();
  if (!prof || !prof.active) return say('Your MYSapp login is not active. Ask the Admin.', 403);
  const { count } = await db.from('share_items').select('id', { count: 'exact', head: true }).eq('user_id', k.user_id);
  if ((count || 0) >= 30) return say('Your MYSapp inbox already has 30 items waiting. Open MYSapp and send them first.', 429);

  let n = 0; const texts: string[] = [];
  for (const [name, v] of fd.entries()) {
    if (name === 'key') continue;
    if (typeof v === 'string') { if (v.trim()) texts.push(v.trim()); continue; }
    const f = v as File; if (!f.size) continue;
    const mime = f.type || 'application/octet-stream';
    if (f.size > (/^video\//.test(mime) ? 50e6 : 15e6)) return say(`"${f.name}" is too big (${Math.round(f.size / 1e6)} MB). Files up to 15 MB, videos up to 50 MB.`, 413);
    let fname = (f.name || '').replace(/[^\w.\- ]+/g, '_').slice(-80) || 'file';
    if (!/\.\w{2,5}$/.test(fname) && EXT[mime]) fname += '.' + EXT[mime];
    const path = `${k.user_id}/${crypto.randomUUID()}-${fname}`;
    const { error: e1 } = await db.storage.from('share').upload(path, f, { contentType: mime, upsert: false });
    if (e1) return say('MYSapp could not save the file: ' + e1.message, 500);
    const { error: e2 } = await db.from('share_items').insert({ user_id: k.user_id, path, name: fname, mime, size: f.size });
    if (e2) return say('MYSapp could not save the file: ' + e2.message, 500);
    n++;
  }
  if (texts.length) { await db.from('share_items').insert({ user_id: k.user_id, text: texts.join('\n').slice(0, 4000) }); }
  if (!n && !texts.length) return say('Nothing was shared. Share a file, photo or text.', 400);
  await db.from('share_keys').update({ last_used: new Date().toISOString() }).eq('key_hash', await hex(key));
  return say(`✅ Sent to MYSapp${n > 1 ? ` (${n} files)` : ''}. Open MYSapp to choose the chat.`);
});
