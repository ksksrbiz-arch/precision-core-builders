# Reference: File Structure & Path Aliases

Loaded when: you need to find where something lives.

Verified against the tree on 2026-12-07. When this disagrees with the code,
the code wins — fix this file.

## Layout

```
precision-core-builders/
├── client/                      # React 19 SPA (Vite), deployed as static assets
│   ├── index.html               # Also registers every Netlify Form statically
│   ├── public/                  # sitemap.xml (generated), _redirects, sw.js, icons
│   └── src/
│       ├── App.tsx              # Routes (wouter, patched — see patches/)
│       ├── main.tsx             # React + tRPC + React Query bootstrap
│       ├── _core/               # apiError, validation, hooks/useAuth
│       ├── components/          # App components; ui/ = shadcn/ui primitives
│       │   ├── ai/  layout/  plan/  portfolio/  ui/
│       │   └── GanttChart, OpsCopilot, PortalAssistant, PoReceiveDialog, …
│       ├── config/              # projects.ts, schedule.ts — client-side config
│       ├── data/                # Static marketing data (portfolio projects)
│       ├── hooks/               # useRealtimeTable, useSEO, usePlanWorkspace, …
│       ├── lib/                 # trpc, supabase, formatters, paymentBasis,
│       │                        #   ganttMath, scheduleOrder, planScene, seo, …
│       └── pages/
│           ├── admin/           # Eric's back office (Command Center, projects,
│           │                    #   estimates, schedule, ledger, billing, …)
│           ├── portal/          # Client portal (dashboard, payments, ledger,
│           │                    #   finishes, reports, blueprint)
│           ├── auth/            # Login, DevLogin
│           ├── services/        # Service pages (_template + index)
│           ├── locations/       # Service-area pages (_template + index)
│           ├── blog/            # Blog posts
│           └── Home, About, Contact, Estimator, FAQ, Portfolio, Showroom, …
├── server/                      # tRPC API, served by netlify/functions/trpc.ts
│   ├── routers.ts               # appRouter — registers every domain router
│   ├── routers/                 # One router per domain (projects, estimates,
│   │                            #   ledger, schedule, fieldReports, …)
│   ├── _data/                   # Supabase repositories (*Repo.ts) — the only
│   │                            #   layer that talks to tables
│   ├── db.ts                    # Supabase service-role client
│   └── _core/
│       ├── trpc.ts              # publicProcedure / protectedProcedure / adminProcedure
│       ├── access.ts            # assertProjectAccess — client ownership checks
│       ├── context.ts  auth/    # Request context, token verification
│       ├── ai/                  # router.ts (deterministic routing), specialists,
│       │                        #   tools, projectState
│       ├── llm.ts  aiUsage.ts   # Provider chain + usage metering
│       ├── opsSnapshot.ts       # Admin co-pilot grounding data
│       ├── portalSnapshot.ts    # Client portal assistant grounding data
│       ├── env.ts               # Environment variable aggregation
│       └── index.ts  vite.ts    # Legacy local Express entry (dev only)
├── netlify/functions/           # Production serverless functions
│   ├── trpc.ts                  # Mounts the tRPC appRouter
│   ├── stripe-webhook.ts  stripe-billing.ts
│   ├── submission-created.ts    # Netlify Forms trigger → scored lead
│   ├── n8n-webhook.ts           # Automation relay (auth: secret or admin)
│   ├── ai-*.ts  portal-*.ts     # AI surfaces (all routed via server/_core/ai)
│   ├── daily-briefing.ts  weather-schedule.ts   # Scheduled functions
│   ├── _lib/                    # crypto, http, llm/, moneyGuard
│   ├── _utils/                  # authGuard, corsGuard, rateLimiter, leadDelivery, …
│   └── __tests__/               # Function tests (vitest)
├── shared/                      # Code used by client, server and functions
│   ├── estimating/              # basis.ts (dated rates), compute.ts, validateBasis.ts
│   ├── businessDate.ts          # businessToday() — Pacific calendar date
│   ├── siteRoutes.ts            # Source of truth for sitemap + redirects
│   ├── poReceipt.ts  scheduleDeps.ts  planMeasure.ts  finishOptions.ts
│   └── const.ts  types.ts  _core/errors.ts
├── drizzle/
│   ├── schema.ts  relations.ts  # Schema reference (Postgres / Supabase)
│   ├── migrations/              # Hand-written, reviewed SQL — committed
│   └── *.sql                    # RLS, ledger immutability, audits
├── scripts/                     # Build steps (sitemap, redirects, prerender, SW
│                                #   stamp), checks (estimating, eval-ai, marketing),
│                                #   smoke tests, toolchain.test.ts
├── context/                     # ICM layers: references/ and workflows/
├── docs/                        # Operating contracts, audits, guides; archive/
├── patches/                     # pnpm patches (wouter@3.7.1)
├── netlify.toml                 # Build, functions, headers, redirects
├── vite.config.ts  vitest.config.ts  tsconfig.json  drizzle.config.ts
└── package.json                 # pnpm pinned via "packageManager" — never add
                                 #   pnpm as a dependency (see scripts/toolchain.test.ts)
```

## Path aliases

- `@/*` → `client/src/*` (client code)
- `@shared/*` → `shared/*`
- Server and function code imports `shared/` by relative path
  (`../../shared/...`), which is what the function bundler resolves.

## Tests live next to the code

Vitest picks up `*.test.ts(x)` under `client/src`, `server`, `shared`,
`netlify/functions/__tests__` and `scripts` (see `vitest.config.ts`). A test
that needs the DOM starts with `// @vitest-environment jsdom`.
