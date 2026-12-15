# Website and brand identity

**Date:** 2026-12-15
**Status:** Accepted
**Type:** Non-architectural (tooling / communication)

## Context

LearnnTag had no public-facing explanation beyond the README. The sibling projects gilberto and pair already ship a website and a brand package with a proven pattern (Next.js + Fumadocs static export, i18n, translation coverage, docs staleness, axe-checked components, Cloudflare Pages deploy gated by a repository variable).

## Decision

- Reuse the **gilberto** pattern (the most recent: Cloudflare Pages, `_redirects` generation, localize-export, translation coverage) over pair's Vercel setup.
- `packages/brand` (`@learnn/brand`): own identity (Learnn violet, Manrope + IBM Plex Mono, tag-as-thread logo), documented in `packages/brand/BRAND.md`.
- `apps/website` (`@learnn/website`): landing + docs in en, it, es, de, fr; docs derived only from public-safe repository content (runbooks, ADR summaries, PRD overview), never IDs or secrets.
- Hosting: **Cloudflare Pages** direct upload (`wrangler pages deploy out`) from `scripts/workflows/deploy-website.sh`. Production on merges to `main` touching the site (the repository has no release workflow) or manual dispatch; previews on same-repo PRs.
- Deploys stay **off** until a maintainer sets secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, variable `CF_PAGES_PROJECT` and then `WEBSITE_DEPLOY_ENABLED=true`.
- The `Quality gate` stays browser-free: website and brand `test` run vitest only; Playwright component, e2e and axe checks run in a separate non-required `Website` CI job. The root `build` excludes the website, so the service deploy does not build it.

## Logo

A luggage tag that is also a Slack thread: *tag* is the gesture that starts a job (you tag the bot), the eyelet is the mention, the two bars are a message and its indented reply. One filled path (even-odd) in Learnn violet, legible at 16px; wordmark `LearnnTag` with *Tag* in the primary color. Distinct from gilberto (stroked amber "g") and pair. Rules in `packages/brand/BRAND.md`.

## Consequences

- One more CI job (Chromium) on every PR; the required check is unchanged.
- The GitHub repository is private: GitHub links on the site work only for members until it is made public.
