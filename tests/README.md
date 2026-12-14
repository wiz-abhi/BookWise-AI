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

## Local indexing and resume checks

With the same temporary PGlite install as above:

```sh
(cd backend && NODE_PATH="$deps/node_modules" node --import tsx ../tests/epic-check.mjs)
```

The fixture makes a synthetic, searchable 1,000-page PDF and exercises the actual
upload route handler, worker, PDF parser, page-local splitting, SQL migrations,
checkpoint writes, and pgvector retrieval against an in-memory PostgreSQL database.
It interrupts a job after 496 rows, verifies that no incomplete result can be queried,
and checks that resuming writes only the remaining 504. It also covers duplicate
and stale jobs, owner checks, changed source data, legacy versus local indexes,
and retrieval up to the reader’s page.

The queue, file storage, token counts, embedding vectors, and character extraction
are doubles. These tests do **not** measure retrieval quality, ONNX memory use,
Gemini throughput, deployed-host reliability, or the multipart transport layer.
