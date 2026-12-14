# Offline regressions

With dependencies installed in both the project root and `backend`, run from the root (Node 22.3 or newer):

```sh
npm test
```

These checks run the TypeScript source directly with isolated doubles for the database,
queue, object storage, HTTP responses, and model providers. PDF parsing uses a real,
synthetic two-page PDF. Chat components use React's static renderer. These checks
do not measure real provider quality, browser interaction, or deployed service health.

## Optional migration checks

These use the migration runner with a disposable in-memory PostgreSQL instance
and pgvector, not your database. Install the optional dependency outside this project:

```sh
deps=$(mktemp -d)
npm install --prefix "$deps" --no-save --no-audit --no-fund @electric-sql/pglite@0.3.14
(cd backend && NODE_PATH="$deps/node_modules" node --import tsx ../tests/migration-check.mjs)
```

No running server, API keys, Redis, or database URL are needed.
