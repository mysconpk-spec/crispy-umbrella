# MYSCON website

The MYSCON ERP and MYSapp web app, served at https://myscon.pages.dev.

- `web/` is the whole website. Any change pushed to `main` is published automatically (see `.github/workflows/publish.yml`).
- Publishing uses two repository secrets: `CLOUDFLARE_API_TOKEN` (Cloudflare Pages: Edit) and `CLOUDFLARE_ACCOUNT_ID`.
- Only public values belong here. Never commit the Supabase service_role key, passwords or bank details.
