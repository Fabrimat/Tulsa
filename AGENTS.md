# Agent notes for Tulsa

- Toolchain: `mise install` (Node 24, pnpm 10), then `pnpm install`.
- Check everything: `pnpm check` (typecheck, lint, test). CI also runs `pnpm build`.
- Repo content in English. Never commit keys or real meeting content: tests and fixtures use synthetic data only.
- Every adapter that touches meeting content takes an `Authorization` from `src/privacy/policy.ts`. Do not add a path around it.
- Logs go through `src/util/log.ts`: ids, counts and statuses only, never transcript text or secrets.
- Tulsa never writes to external systems (ClickUp, Slack, GitHub) on its own: it proposes, the user approves.
- Store schema changes: append a new entry to `src/store/migrations.ts`, never edit a merged one.
