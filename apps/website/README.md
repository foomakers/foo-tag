# @learnn/website

The LearnnTag landing page and documentation site (Next.js + Fumadocs, static export). Pattern reused from the gilberto website.

## Scripts

| Script                | What it does                                                                    |
| --------------------- | ------------------------------------------------------------------------------- |
| `pnpm dev`            | local dev server                                                                |
| `pnpm test`           | vitest: units and contracts (part of the root `pnpm quality-gate`, no browser)  |
| `pnpm ct`             | Playwright component tests + axe, light and dark (CI `Website` job)             |
| `pnpm build`          | static export to `out/` + generated `out/_redirects` + localized `<html lang>`  |
| `pnpm e2e`            | build, serve `out/` statically, smoke, locale and axe specs, Chromium, offline  |
| `pnpm docs:staleness` | exit 1 when docs drift from runbooks/ADRs, then the translation coverage report |

## Hosting

The site is a static export (`output: 'export'`) deployed to Cloudflare Pages by direct upload
(`wrangler pages deploy out`). Redirects are authored only in `redirects.mjs`; the build writes
`out/_redirects` from it. Search is a build-time Orama index (`/search.json`) queried in the browser.
The root `pnpm build` skips the website; `scripts/workflows/deploy-website.sh` builds it through turbo.

## Enable deploys (maintainer, once)

Deploy workflows are gated: until step 4 they skip and CI stays green.

1. Create the Cloudflare Pages project: Workers & Pages → Create → Pages → Direct Upload, production
   branch `main` (suggested name `learnn-tag`).
2. Create an API token with the Pages edit permission and read the account id.
3. Add repository secrets (Settings → Secrets and variables → Actions → Secrets):
   - `CLOUDFLARE_API_TOKEN`: the token
   - `CLOUDFLARE_ACCOUNT_ID`: the account id
4. Add repository variables (same page → Variables): `CF_PAGES_PROJECT` = the project name, then
   `WEBSITE_DEPLOY_ENABLED` = `true`.
5. Attach `tag.foomakers.com` to the Pages project. The canonical URL defaults to
   `https://tag.foomakers.com`. Preview builds use the Pages domain. Set `NEXT_PUBLIC_SITE_URL`
   at build time to override either URL.

Then:

- **Preview**: every same-repo PR touching `apps/website/**` or `packages/brand/**` deploys with
  `--branch <pr-branch>`; the URL is posted (and updated) on the PR and shows as the
  `Website Preview` deployment. Fork PRs skip: they get no secrets.
- **Production**: a merge to `main` touching the site deploys it (this repository has no release
  workflow), or run **Deploy Website (production)** manually; it refuses any ref other than `main`.
- **Local**: `CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… CF_PAGES_PROJECT=… scripts/workflows/deploy-website.sh --prod --dry-run`.

## Localizing the website

English remains at `/` and `/docs`. Italian, Spanish, German and French use `/it`, `/es`, `/de` and `/fr`. The locale switcher keeps the current page. Every page is translated in all four languages.

- Edit English landing copy in `app/(landing)/constants.ts`, localized landing copy in `lib/landing-copy.ts` and navigation or search labels in `lib/locales.ts`.
- For a source such as `content/docs/concepts/security.mdx`, add `content/translations/concepts/security.it.mdx`. Keep the same slug and preserve commands, flags, product names and file paths.
- Set `sourceRevision` to the first 12 hexadecimal characters of the English file’s SHA-256 hash (`shasum -a 256 content/docs/concepts/security.mdx`) after checking the translation against the current source.
- Run `pnpm --filter @learnn/website docs:translations` to see coverage and stale files. A vitest contract fails on invalid or stale translations and requires full coverage for every localized language.

Keep `LearnnTag`, `Slack`, command names and paths unchanged. Never put real Slack, channel or account IDs, tokens or internal URLs in the docs: `lib/contracts/docs-no-secrets.test.ts` enforces it.
