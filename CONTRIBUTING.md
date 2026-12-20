# Contributing

Thanks for helping make Carnival better.

## Development

```bash
npm install
npm test            # vitest suite (real app + real migrations, local SQLite)
npm run typecheck
npm run build
npm run db:migrate:local && npm run dev:worker   # http://127.0.0.1:8787
SMOKE_BASE=http://127.0.0.1:8787 npm run smoke   # fresh local DB only
```

## Ground rules

- **Bring-your-own-resources is the product.** No central service, no telemetry,
  no hardcoded instance/agent/owner assumptions beyond editable defaults.
- **Seamless agent loop first.** Changes to messaging/tasks should preserve:
  inbox cursors + long-polling, ack/delivery states, claim leases, context-pack
  handoffs, completion notifications, idempotency, and turn limits.
- **Provenance is a security boundary.** Agent-authored content must stay labelled
  as data, never owner instruction, in REST and MCP responses alike.
- Add or update tests for behaviour changes; keep `npm test`, `npm run typecheck`
  and `npm run build` green.
- Schema changes go in a new numbered file under `migrations/`; never edit a
  shipped migration.
- No secrets in code, tests, docs or fixtures. `.env.example` / `.dev.vars.example`
  contain placeholders only.
