# ADR: Sandbox isolation — one Docker container per job

## Status

Accepted (amended 2026-10-27 — scope narrowed to the `docker-pi` sandbox provider by ADR-004; amended 2026-12-25 — a third proxy socket for egress under network rules, [ADR-026](./adr-026-sandbox-network-rules.md); to be verified at gate B)

Amended by [ADR-025](./adr-025-sandbox-outlives-its-run.md) for sandbox reuse across runs.

## Date

2026-10-27

## Context

- The PRD requires a fail-closed sandbox per job with no external network, no secrets, and access only to the credential proxy and the model proxy (spec SEC-01..SEC-08).
- The source spec assumed bubblewrap on a Linux host, with containers as the alternative.
- The POC runs on a macOS machine (ADR-002), where bubblewrap, Linux namespaces and cgroups v2 are not available natively; the target is a Linux VPC.

## Options Considered

### Option 1: Bubblewrap inside a local Linux VM

- **Description**: Run the service and bubblewrap in a Linux VM on the Mac.
- **Pros**: Matches the original spec.
- **Cons**: Extra VM to operate locally.

### Option 2: One Docker container per job

- **Description**: The service starts one container per job with `--network none`, non-root user, read-only root filesystem, only the job workspace (with the repository clone) mounted writable, `--cap-drop ALL`, `no-new-privileges`, CPU/memory/PID limits; the proxies are reachable only through Unix sockets mounted into the container.
- **Pros**: Works on macOS and on the Linux VPC unchanged; well-known tooling.
- **Cons**: The container runtime is a privileged component; its socket must never reach a job.

## Decision

Option 2. Only the service talks to the Docker daemon; containers never see the Docker socket. Fail-closed: if the daemon is unavailable or the isolation profile fails its tests, no job starts. Gate B verifies this profile.

### Startup verification (story #25)

The service inspects the created container, starts an idle Node process, and inspects the running container again. It runs the reachability checks in that same container so a successful check applies to the namespace and mounts that pi will use. The workspace bind excludes nested mounts. Each proxy socket has its own read-only bind.

The network check requires a route-denial error. The filesystem checks use the service's existing SQLite file and a temporary sibling workspace as host-side controls. A visible target, an inconclusive result, or a failed check prevents pi from starting. The service removes the sibling after the probe and requests container removal on failure.

Gate B runs the opt-in isolation suite on each target host. Set `PI_ISOLATION_INTEGRATION=1` and `PI_IMAGE`, then run `pnpm --filter @learnn/execution exec vitest run isolation.integration.test.ts`.

## Consequences

### Benefits

- Same isolation model locally and on the VPC.

### Trade-offs and Limitations

- Container start time counts in the 60 s p95 job-start target; measured at gate B.
- Docker (or a compatible runtime) becomes a host prerequisite.

## Adoption Impact

- `adoption/tech/infrastructure.md`: execution and isolation.
- `adoption/tech/tech-stack.md`: Isolation section (Docker replaces Bubblewrap).
