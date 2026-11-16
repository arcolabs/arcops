<!-- gate: bun run typecheck && bun test -->
# arcops — Automated Code Review Contract (`REVIEW.md`)

> Consumed by `~/.local/bin/jreview` (fresh-context, read-only review) from the local `pre-push` hook.
> The first line is the deterministic gate the hook runs before the review.
> Minimal baseline added 2026-11-15. Repo-specific invariants live in `AGENTS.md`; add a
> path-triggered check here only when a real incident shows a gap.

## Block on

- Concrete bugs: wrong results, crashes, broken error handling, race conditions.
- Security: missing auth or tenant scoping, secrets in code or logs, unvalidated input at a system boundary, SSRF.
- Money: any amount, price, tier, or credit grant not decided server-side; non-idempotent webhook or ledger writes.
- Data: migrations that are not backward compatible, or that destroy data without a recorded backup.
- Direct violations of an invariant stated in `AGENTS.md`.

## Do not block on

- Style, formatting, naming, or speculative edge cases.
- Generated files, lockfiles, build output.
- Pure `Revert "..."` commits (emergency rollback fast-path).
