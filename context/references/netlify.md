# Reference: Netlify Platform & Functions

Loaded when: touching deployment, functions, headers, or env vars.

## 9. Netlify Platform

Netlify is the **sole infrastructure platform**. All services are managed through native Netlify extensions.

### 9.1. Build Configuration (`netlify.toml`)

- **Build command:** `pnpm install --prod=false && pnpm build`
- **Publish directory:** `dist/public`
- **Node version:** 22 (pnpm pinned by `packageManager`; never add `pnpm` as a devDependency)
- **API routing:** `/api/*` → Netlify Functions (via the generated `_redirects`)

### 9.2. Netlify Extensions to Use

| Service            | Netlify Extension                       | Replaces                 |
| :----------------- | :-------------------------------------- | :----------------------- |
| **Auth**           | Netlify Identity                        | Custom OAuth / Manus SDK |
| **Database**       | Neon Postgres, PlanetScale, or Supabase | MySQL via mysql2         |
| **File Storage**   | Netlify Blobs                           | AWS S3                   |
| **Serverless**     | Netlify Functions                       | Express server           |
| **Forms**          | Netlify Forms (if needed)               | Custom form handling     |
| **Scheduled Jobs** | Netlify Scheduled Functions             | External cron / n8n      |
| **Analytics**      | Netlify Analytics                       | Custom tracking          |

### 9.3. Security Headers (auto-applied)

- `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, HSTS, and a CSP
- `Permissions-Policy: camera=(self), microphone=(self), geolocation=(self)`
  (voice reports, site cam and weather need them on our own origin)
- `netlify.toml` is the source of truth; keep this list in step with it.

### 9.4. Caching

- `/assets/*`, `*.js`, `*.css`: immutable, 1-year cache (Vite hashes the names)
- `/sw.js`: `no-cache` (its own rule; it must update)
- Icons and `apple-touch-icon.png`: 1 week; `manifest.json`: 1 day

---

## 10. Netlify Functions

These functions are **implemented** in `netlify/functions/` (20+ total). A representative subset:

| Function                   | Purpose                                                                          |
| :------------------------- | :------------------------------------------------------------------------------- |
| `voice-to-report`          | Whisper transcription + AI report generation                                     |
| `estimate-project`         | Deterministic cost calculation + AI explanation (see `docs/ESTIMATING_BASIS.md`) |
| `weather-schedule`         | Eugene, OR weather → schedule adjustments                                        |
| `material-procurement`     | Shortage tracking + persisted purchase-order generation                          |
| `lead-score`               | Admin-only AI lead prioritization; scores and ranks, never states a dollar value |
| `stripe-billing`           | Invoice creation and billing actions                                             |
| `stripe-webhook`           | Stripe events → ledger/billing reconciliation                                    |
| `search`                   | Postgres full-text search across entities                                        |
| `daily-briefing`           | Scheduled morning operations briefing                                            |
| `blueprint-oauth-callback` | Blueprint.am OAuth redirect handler (token exchange)                             |
| `blueprint-proxy`          | Authenticated proxy to the Blueprint API (tokens server-side only)               |

---

## Redirects and 404

All redirects live in the **generated** `client/public/_redirects` (Netlify
reads it before `netlify.toml`, so toml redirects would be shadowed — keep none
there). Source of truth: `shared/siteRoutes.ts`; regenerate with `pnpm
redirects` (also in `pnpm build`). Unknown URLs serve the prerendered `404.html`
with a real 404 status. `shared/siteRoutes.test.ts` guards drift.
