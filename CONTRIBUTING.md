# Contributing

Thanks for helping. Bug reports, new collectors, docs fixes and small UI improvements are all welcome.

Before you start on something big, open an issue so we can agree on the shape first.

## Set up

You need [Bun](https://bun.sh) 1.3 or later.

```sh
git clone https://github.com/Declan-Watts/keepwatch.git && cd keepwatch
bun install
bun run dev:server     # API, UI and MCP on http://127.0.0.1:8762 (demo mode without a config)
bun run dev:web        # UI with hot reload on http://127.0.0.1:8763
```

Without a `keepwatch.yaml`, the server runs in demo mode on a synthetic lab. That is the easiest way to work on the
UI. To develop against your own lab, copy `keepwatch.example.yaml` to `keepwatch.yaml` (it is git-ignored).

## Layout

| Path | What |
| --- | --- |
| `apps/server` | Bun + Hono API, collectors, SQLite history, rules, action engine, MCP |
| `apps/web` | React + Vite + Tailwind UI |
| `apps/agent` | `keepwatch-agent`, the optional read-only agent for Linux and macOS hosts |
| `apps/probe-worker` | Outside probe, a Cloudflare Worker |
| `packages/shared` | API types shared by server and web |
| `packages/fixtures` | The synthetic demo lab |
| `contrib` | Optional tools beside Keepwatch: feed producers, agent install, ingest and pull ([contrib/README.md](contrib/README.md)) |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces fit.

## Checks

CI runs these on every pull request. Run them before you push:

```sh
bunx tsc --noEmit -p apps/server/tsconfig.json
bunx tsc --noEmit -p apps/web/tsconfig.json
bunx tsc --noEmit -p apps/agent/tsconfig.json
bun test apps
bunx biome check .
bun run --cwd apps/web build
```

For a change under `contrib`, also run its Python tests (CI does) and `shellcheck` on any shell script:

```sh
uv run --no-project --with pytest --with zeroconf pytest contrib
```

`bun run format` fixes most formatting.

## Code style

- Strict TypeScript. No `any`.
- Small, readable functions. Prefer the simple solution.
- Tests next to the area they cover (`apps/server/test`, `*.test.ts` in the web app). Use fakes, never real devices
  or accounts.
- UI text: plain, short words. Very little text on screen.

## Branches and pull requests

1. Fork the repo and branch from `main`.
2. Keep each pull request to one change. Small is easier to review.
3. Add or update tests and docs with the change.
4. Make sure the checks above pass.
5. Open the pull request and fill in the template.

## Adding a collector

A collector reads one kind of source and returns part of the lab's state. It never changes anything.

1. Add its config block to `apps/server/src/config.ts` (zod). Secrets are always a file path or `env:NAME`, never a
   value.
2. Write `apps/server/src/collectors/<name>.ts`. It returns a `Collector` (`apps/server/src/collectors/types.ts`):
   an `id`, a `kind`, an interval and `run(ctx)`, which returns a `Collection` (hosts, services, backups, network,
   logs, metrics and so on).
3. Throw `CollectorError` with a short, safe message on failure. Never put response bodies, paths or credentials in
   it. The last good data stays visible and the error shows on the Settings page.
4. Register it with the other collectors in `apps/server/src/store/snapshot.ts`.
5. Add tests in `apps/server/test/<name>.test.ts` with a recorded, scrubbed response under
   `apps/server/test/fixtures/`.
6. Document it in `docs/collectors.md` and `docs/configuration.md`, and add a commented example to
   `keepwatch.example.yaml`.

Ask for the least access the collector needs, and say what that is in the docs.

## Demo fixtures

The demo lab lives in `packages/fixtures`. Everything in it is invented: host names, apps, `example.org` and
`example.test` domains, and a fictional subnet. Keep it that way. Never add a real host name, IP, domain, account or
person.

There are two sets: `typical` and `incident`. If your change adds a new view or field, add believable demo data for it
so the demo and the screenshots stay complete.

## Screenshots

README screenshots come from demo mode only. Retake them with a demo server on a spare port, never from a real lab.

## Security

Please do not open a public issue for a security problem. See [SECURITY.md](SECURITY.md).

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
