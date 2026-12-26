# Contributing to Arcops

Thank you for your interest in contributing to Arcops. We welcome focused bug fixes, documentation improvements, integration tests, and well-scoped feature contributions.

## Development Setup

### Prerequisites

- [Bun](https://bun.sh/) `1.3+`
- Node.js `22+` (for hygiene and license scripts)
- Docker & Docker Compose (for local PostgreSQL 17 and container verification)

### Local Install & Checks

```bash
git clone https://github.com/arcolabs/arcops.git
cd arcops
bun install --frozen-lockfile --ignore-scripts
```

Before opening a pull request, run the full local CI suite:

```bash
bun run format
bun run ci
```

For server database tests, point `TEST_DATABASE_URL` / `ARCOPS_TEST_PG_URL` at a disposable PostgreSQL 17 database and run the relevant `*.pg.test.ts` suite in `apps/server`.

## Pull Request Expectations

1. **Keep PRs focused and reviewable**: One clear problem or feature per PR. Discuss large architectural changes in a GitHub Issue or Discussion before writing code.
2. **Pass all checks**: Formatting (`bun run format:check`), typecheck, lint, tests, build, tenant isolation guards, OSS hygiene, and secret scanning must be green.
3. **Add tests for behavior changes**: Bug fixes should include a regression test. Changes touching multi-tenant queries, billing, auth, or webhooks require explicit boundary tests.
4. **Clean commit hygiene**: Keep commits clean and descriptive. Do not include automated AI tool attribution emails or `Co-Authored-By` trailers in commits.
5. **Respect licensing**: Server contributions are accepted under `AGPL-3.0`; contributions to `packages/cli/`, `skills/`, `distribution/`, and `apps/server/public/t.js` are accepted under `MIT`.

## Policy on Unverified AI-Generated PRs

AI coding assistants are welcome as development tools when a human contributor understands, tests, and takes responsibility for every line submitted.

However, **unverified AI-spam pull requests will be closed without review**. Examples include:

- Drive-by PRs with unreviewed, speculative, or hallucinated edits that do not solve a real issue.
- PRs that modify tests or lint rules to hide failures rather than fixing the root cause.
- Submissions where the author cannot explain the diff, reproduction steps, or verification results.

Every PR must include concrete verification evidence (commands run and observed behavior) in the PR description.
