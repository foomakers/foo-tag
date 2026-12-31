# Disposable test output

Running the infra, admin CLI, and targeted connector, service and website suites repeatedly must not fill the machine's temporary directory.

- Infra tests use `withTestAssembly` (`apps/infra/src/__tests__/test-assembly.ts`), which allocates a unique `mkdtemp` directory and passes it explicitly to CDK `App({ outdir })`. Synthesize and read assets inside the synchronous callback; only return in-memory templates/results. The owned directory is removed in `finally`, including when synthesis or asset reading throws.
- Admin CLI test fixtures use `testTempDir` (`apps/admin-cli/src/__tests__/temp-dir.ts`) during the test. The Vitest finish hook removes its own directory even when the test throws. Close SQLite handles and stop/await subprocesses first; use `try/finally` around setup and work that opens a handle. Never delete a shared temporary parent or scan/delete names by prefix.
- Connector disk database fixtures use their test-owned directory helper and close handles in `finally`; daemon and website documentation fixtures likewise remove their own temporary directory at test completion.
- Never use this disposable lifecycle for intentional CDK deployment assemblies. For a diagnostic artifact explicitly requested by a developer, select a separate explicit output directory and retain it intentionally. Nothing removes an existing assembly on behalf of another process. Abrupt process termination (e.g. SIGKILL) cannot guarantee teardown.

To verify ownership and cleanup after dependencies are built:

```sh
pnpm exec turbo run build --filter=@learnn/infra^... --filter=@learnn/admin-cli^... --filter=@learnn/connectors^... --filter=@learnn/service^... --filter=@learnn/website^...
node scripts/check-test-temp-cleanup.mjs
```

The audit runs all covered suites twice with two workers and a unique `TMPDIR`, observes count and logical bytes of relevant directories before/after, and removes only its own isolated audit root after the workers exit. Its expected-failing fixture case exercises Vitest teardown; the CDK helper test also exercises a throw while a peer assembly exists. `--remaining` limits the audit to connector/service/website fixture regressions. `--once` is available for quick reproduction. Tests may skip optional live integrations in their normal environment; the audit needs no credentials or deployments.
