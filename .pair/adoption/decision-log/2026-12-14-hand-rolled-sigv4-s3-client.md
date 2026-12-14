# Decision: Hand-rolled SigV4 S3 client for the run archive

## Date

2026-12-14

## Status

Active

## Category

Convention Adoption

## Context

[Story #34](https://github.com/learnn-com/learnn-tag/issues/34) archives each run to MinIO. Task T-1 planned an S3 SDK.

## Decision

Sign path-style `PUT` and `GET` with SigV4 over `fetch` in `packages/integrity` (`storage.ts`). No new dependency. A fixed vector computed outside the codebase pins the signature.

## Alternatives Considered

- `@aws-sdk/client-s3`: large dependency tree for two operations, and a new supply-chain surface in a `risk:red` package.

## Consequences

Only `PUT` and `GET` of string bodies on path-style endpoints. Multipart, streaming, virtual-host style and session tokens need this client extended or the SDK adopted via ADR. Not yet exercised against real MinIO.

## Adoption Impact

None to adoption files: MinIO stays the object storage ([infrastructure.md](../tech/infrastructure.md)).
