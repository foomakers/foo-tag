# @learnn/brand

Private workspace package (never published): design tokens, React components and Tailwind preset for LearnnTag surfaces. See [BRAND.md](./BRAND.md).

Exports: `.` (tokens + components), `./colors`, `./tokens.css`, `./tailwind-preset`.

```bash
pnpm --filter @learnn/brand ts:check
pnpm --filter @learnn/brand test   # vitest (units, tokens, contrast, assets)
pnpm --filter @learnn/brand ct     # Playwright component tests + axe (needs: pnpm exec playwright install chromium)
pnpm --filter @learnn/brand dev    # gallery
```
