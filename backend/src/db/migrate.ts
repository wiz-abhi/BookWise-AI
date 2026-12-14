import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { Client } from 'pg';

// One immutable baseline followed by numbered upgrades. Normalize checkout
// line endings so the same migration is recognized on Windows and Linux.
function readMigrations() {
    const dir = path.join(__dirname, 'migrations');
    const files = fs.readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
    const paths = [path.join(__dirname, 'schema.sql'), ...files.map(name => path.join(dir, name))];
    if (files.length < 3) throw new Error('Incomplete migration directory');
    return paths.map((file, version) => {
        const name = path.basename(file);
        if (version && !name.startsWith(String(version).padStart(3, '0') + '_')) {
            throw new Error(`Unexpected migration number: ${name}`);
        }
        const sql = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
        const checksum = createHash('sha256').update(sql).digest('hex');
        return { version, name, sql, checksum };
    });
}

const core = {
    users: 'id email name password_hash preferences created_at updated_at',
    books: 'id title author language file_uri file_type file_size uploaded_by chapters total_pages created_at',
    chunks: 'id book_id chapter page chunk_index text embedding metadata created_at',
    conversations: 'id user_id title messages created_at updated_at',
    user_memory: 'id user_id book_id quote_text page memory_type metadata created_at',
    ingestion_jobs: 'id book_id status progress total_chunks error_message created_at updated_at',
};
const current = {
    ...core,
    conversations: core.conversations + ' mode character_id book_id',
    characters: 'id book_id name aliases description traits relationships first_appearance extracted_at',
    reading_progress: 'id user_id book_id current_page total_pages last_read_at',
};

// IF NOT EXISTS alone can silently accept an unrelated table or a partial
// installation. Check the application's columns, key types and upsert keys.
async function checkSchema(client: Client, upgraded: boolean) {
    const { rows } = await client.query(`
        SELECT t.relname AS name, t.relkind AS kind, a.attname AS col,
               format_type(a.atttypid, a.atttypmod) AS type
        FROM pg_class t LEFT JOIN pg_attribute a
          ON t.oid = a.attrelid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE t.relnamespace = 'public'::regnamespace AND t.relname = ANY($1::text[])
    `, [Object.keys(current)]);
    if (!rows.length && !upgraded) return; // pristine installation
    const columns = new Map<string, string>();
    for (const row of rows) {
        if (row.kind !== 'r') throw new Error(`Expected a regular table: ${row.name}`);
        columns.set(`${row.name}.${row.col}`, row.type);
    }

    for (const [table, names] of Object.entries(upgraded ? current : core)) {
        for (const name of names.split(' ')) {
            const key = `${table}.${name}`;
            const type = columns.get(key);
            if (!type) throw new Error(`Incomplete BookWise schema: missing ${key}`);
            if (key === 'conversations.id') {
                const legacyUuid = !upgraded && type === 'uuid';
                if (!legacyUuid && !['text', 'character varying', 'character varying(255)'].includes(type)) {
                    throw new Error(`Unsupported ${key}: ${type}`);
                }
            } else if ((name === 'id' || name.endsWith('_id') || name === 'uploaded_by') && type !== 'uuid') {
                throw new Error(`Expected UUID for ${key}`);
            }
        }
    }
    if (columns.get('chunks.embedding') !== 'vector(768)') throw new Error('Expected chunks.embedding vector(768)');
    if (columns.get('conversations.messages') !== 'jsonb') throw new Error('Expected conversations.messages jsonb');
    const keys = await client.query(`
        SELECT conrelid::regclass::text AS name, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype IN ('p','u')
    `);
    function requireKey(table: string, definition: string) {
        if (!keys.rows.some(row => row.name === table && row.definition === definition)) {
            throw new Error(`Missing ${table} ${definition}`);
        }
    }
    for (const table of Object.keys(upgraded ? current : core)) requireKey(table, 'PRIMARY KEY (id)');
    requireKey('users', 'UNIQUE (email)');
    if (upgraded) {
        requireKey('characters', 'UNIQUE (book_id, name)');
        requireKey('reading_progress', 'UNIQUE (user_id, book_id)');
    }
}

// Caller supplies a dedicated connection: the lock, DDL and ledger must
// share the same PostgreSQL transaction, including on pooled endpoints.
export async function migrate(client: Client): Promise<string[]> {
    const migrations = readMigrations();
    const applied: string[] = [];
    await client.query('BEGIN');
    try {
        await client.query('SET LOCAL search_path TO public');
        await client.query("SET LOCAL lock_timeout = '15s'");
        await client.query('SELECT pg_advisory_xact_lock(43018, 1)');
        await client.query(`
            CREATE TABLE IF NOT EXISTS bookwise_migrations (
                version integer PRIMARY KEY, filename text NOT NULL, checksum text NOT NULL,
                applied_at timestamptz NOT NULL DEFAULT now()
            )
        `);
        const { rows } = await client.query('SELECT version, filename, checksum FROM bookwise_migrations ORDER BY version');
        for (const [index, row] of rows.entries()) {
            const expected = migrations[index];
            if (!expected || row.version !== index || row.filename !== expected.name || row.checksum !== expected.checksum) {
                throw new Error(`Migration history mismatch at version ${row.version}. Restore the original files before continuing.`);
            }
        }

        // A complete ledger is not proof the live schema still matches.
        if (rows.length < migrations.length) await checkSchema(client, rows.length > 2);
        for (const { version, name, sql, checksum } of migrations.slice(rows.length)) {
            await client.query(sql);
            await client.query('INSERT INTO bookwise_migrations (version, filename, checksum) VALUES ($1, $2, $3)',
                [version, name, checksum]);
            applied.push(name);
        }
        await checkSchema(client, true);
        await client.query('COMMIT');
        return applied;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    }
}

async function main() {
    // Match server.ts: process environment, then backend/.env, then root .env.
    dotenv.config({ path: path.resolve(__dirname, '../../.env') });
    dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('Set DATABASE_URL before running migrations');
    const client = new Client({ connectionString, connectionTimeoutMillis: 15000 });
    try {
        await client.connect();
        const applied = await migrate(client);
        console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
    } finally {
        await client.end();
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error('Migration failed:', error.message);
        process.exitCode = 1;
    });
}
