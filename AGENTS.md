# AGENTS.md

Agent instructions for this repository live in [CLAUDE.md](CLAUDE.md) (rules) and `docs/agent-guide/` (details). Read them first.

## Public repo rules

This tree is published.

- `docs/` is an allowlist enforced by `npm run lint:pii` (Rule L): only machine files that a script, test or workflow reads, and `docs/agent-guide/` + `docs/guides/`. Plans, specs, ship reports, audits, investigation SQL, incident narratives, payroll disputes and prod data pulls never go in this tree; keep them in the private archive or `~/claude-notes`.
- No real personal data anywhere (names, phones, e-mails, ID numbers, screenshots). Fixtures are synthetic only (phones in the 0900 range, e-mails tagged `+synthetic`, invented names).
- A new binary (image, font, PDF, sheet) needs an entry with its sha256 in `scripts/lib/public-asset-allowlist.json`; `npm run lint:pii:hashes` prints the lines. A changed file loses its approval.
- Commits pushed to the public repo use the owner's GitHub noreply identity.
