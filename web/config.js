/* MYSCON website settings (Supabase → Project Settings → API).
   The anon key is safe to publish: the database rules decide what each login can do. Never put the service_role key here. */
window.MYSCON_CONFIG = {
  supabaseUrl: 'https://qmjkrcszechvppwjyptv.supabase.co',
  supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFtamtyY3N6ZWNodnBwd2p5cHR2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM5NTU0NTksImV4cCI6MjEwOTUzMTQ1OX0.KU5_bzmc4dIK9qe7b7nJFW5O92WhMUWVzCiWuhCOqkA',
  // logins made from names (e.g. junaid.ahmed) sign in as junaid.ahmed@<this domain>
  loginDomain: 'login.myscon.pk'
};
