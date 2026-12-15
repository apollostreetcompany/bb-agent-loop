# Contributing to Agent Loop

Contributions are welcome. Keep pull requests focused, factual, and covered by tests.

## Prerequisites

- Node.js `>=22.18.0`
- BB App CLI `>=0.49.0` (`bb` on `PATH`)
- `git`

## Local setup

```sh
git clone https://github.com/apollostreetcompany/bb-agent-loop.git
cd bb-agent-loop
npm install
bb plugin install .
```

During active development, rebuild and reload on every save:

```sh
bb plugin dev
```

## Verification checks

Run these commands before opening a pull request:

```sh
npm run typecheck
npm test
npm run check:copy
bb plugin types --check
npm run build
```

## Project conventions

- **Dependencies:** BB installs Git plugins with `npm install --omit=dev --omit=optional --ignore-scripts` and builds `dist/` during installation. Keep `dist/` out of git. Any runtime-imported package that BB does not shim at runtime (such as `@get-bb/plugin-sdk`, `zod`, `@radix-ui/react-checkbox`, and `@radix-ui/react-slot`) belongs in `dependencies`. Keep host-shimmed packages (`react`, `react-dom`, portaling `@radix-ui/*` packages, `sonner`, `vaul`, `@pierre/diffs`, `clsx`, `tailwind-merge`, `class-variance-authority`) and server-externalized types (`better-sqlite3`, `hono`) in `devDependencies`. Run `bb plugin types` when updating the target BB SDK version.
- **Database migrations:** `MIGRATIONS` in `lib/store.ts` is append-only. BB hashes each entry by array index, so never edit an earlier migration; append a new SQL statement at the end.
- **Shared contract:** Keep `lib/contract.ts` free of Node-only imports so frontend bundles stay browser-clean.
- **HTML and asset safety:** Sanitize agent-supplied HTML and serve previews and image assets through `lib/artifacts.ts` with the existing CSP, `nosniff`, and opaque iframe sandbox rules.
- **UI styling:** Use BB host theme tokens and scoped styles. Do not add global `:root` overrides or unreferenced assets.
- **Copy and privacy:** Keep user-facing text direct and free of filler, hype, or uppercase micro-labels (`npm run check:copy` enforces this). Never commit local paths, secrets, status dumps, or private project names in source or test fixtures.
- **Store listing sync:** When adding or removing a user-facing surface, update `bb.description` in `package.json`, `PLUGIN_OVERVIEW.md`, and `README.md` together.

## Pull requests

1. Branch from `main`.
2. Write or update Vitest tests in `tests/` matching your change.
3. Run all verification checks above and confirm they pass.
4. Keep commits concise and explain why the change is needed in the pull request description.

## Releases

Each release uses a bumped `version` in `package.json` and an immutable annotated tag (`vX.Y.Z`):

```sh
git tag -a v0.2.0 -m "Release v0.2.0"
git push origin main v0.2.0
```

Never move an existing release tag; BB pins the commit hash for each installed tag and refuses moved tags. Publish fixes under a new version.
