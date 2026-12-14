// Optional PostgreSQL + pgvector regression checks. See tests/README.md.
// Uses a private in-memory instance only. No connection string.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const dbDir = fileURLToPath(new URL('../backend/src/db/', import.meta.url));
// Resolve PGlite from the temporary NODE_PATH, not a new project dependency.
const load = createRequire(import.meta.url);
const { PGlite } = load('@electric-sql/pglite');
const { vector } = load('@electric-sql/pglite/vector');
const { migrate } = load(path.join(dbDir, 'migrate.ts'));
const base = readFileSync(path.join(dbDir, 'schema.sql'), 'utf8');
const extra = readFileSync(path.join(dbDir, 'migrations/002_characters_progress.sql'), 'utf8');
const old = base.replace('id VARCHAR(255) PRIMARY KEY', 'id UUID PRIMARY KEY DEFAULT gen_random_uuid()');
const db = new PGlite({ extensions: { vector } });
const client = {query: async (sql, params) => params ? db.query(sql, params) : (await db.exec(sql)).at(-1)};
const sql = async statement => (await db.query(statement)).rows;
const fresh = async () => db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
const keys = async () => sql("SELECT * FROM bookwise_migrations ORDER BY version");
const cases = [];
function test(name, run) { cases.push([name,run]); }
test('cold install creates all ten tables, vector and 5 ledger entries', async () => {
    assert.equal((await migrate(client)).length, 5);
    assert.equal((await keys()).length, 5);
    assert.equal((await sql("SELECT * FROM pg_tables WHERE schemaname='public'")).length, 10);
    assert.equal((await sql("SELECT * FROM pg_extension WHERE extname='vector'")).length, 1);
});
test('repeated runs do not mutate rows or ledger', async () => {
    await db.exec(`INSERT INTO conversations(id,messages,mode) VALUES ('abc', '[{"text":"hello"}]', 'quiz')`);
    const before = await keys();
    assert.deepEqual(await migrate(client), []);
    assert.deepEqual(await keys(), before);
    assert.deepEqual(await sql('SELECT id,messages,mode FROM conversations'), [{id:'abc',messages:[{text:'hello'}],mode:'quiz'}]);
});
test('checksum mismatch aborts with original history intact',async () => {
    await db.exec("UPDATE bookwise_migrations SET checksum='changed' WHERE version=1");
    await assert.rejects(migrate(client), /history mismatch/);
    assert.equal((await keys())[1].checksum, 'changed');
});
test('legacy UUID upgrades preserve IDs and messages; old defaults and new custom IDs work', async () => {
    await fresh();
    await db.exec(old);
    await db.exec(`INSERT INTO conversations (messages) VALUES ('[{"message":"keep me"}]')`);
    const before = await sql('SELECT * FROM conversations');
    assert.equal((await migrate(client)).length,5);
    const after = await sql('SELECT id,user_id,title,messages,created_at,updated_at FROM conversations');
    assert.deepEqual(after,before);
    await db.exec("INSERT INTO conversations (id) VALUES ('custom-A'); INSERT INTO conversations DEFAULT VALUES;");
    assert.equal((await sql('SELECT id FROM conversations')).length,3);
});
test('existing string schema and feature records preserved on adoption', async () => {
    await fresh();
    await db.exec(base + '\n' + extra);
    await db.exec(`
        INSERT INTO users(email,password_hash) VALUES ('sample@example.test','offline');
        INSERT INTO books(title,file_uri,file_type,uploaded_by) SELECT 'fixture','dummy','txt', id FROM users;
        INSERT INTO characters(book_id,name) SELECT id,'Cal' FROM books;
        INSERT INTO reading_progress(user_id,book_id,current_page) SELECT uploaded_by,id,37 FROM books;
        INSERT INTO conversations(id,user_id,mode,book_id,character_id) SELECT 'existing:1',b.uploaded_by,'character',b.id,c.id FROM books b JOIN characters c ON c.book_id=b.id;`);
    const tableSql = 'SELECT * FROM conversations JOIN characters ON conversations.character_id=characters.id JOIN reading_progress ON conversations.user_id=reading_progress.user_id';
    const before = await sql(tableSql);
    assert.equal(before.length,1);
    assert.equal((await migrate(client)).length,5);
    assert.deepEqual(await sql(tableSql),before);
    assert.deepEqual(await migrate(client),[]);
});
test('old string baseline gains modes, progress and characters', async () => {
    await fresh();
    await db.exec(base);
    await db.exec("INSERT INTO conversations (id) VALUES ('thread-1')");
    await migrate(client);
    assert.deepEqual(await sql('SELECT id,mode FROM conversations'),[{id:'thread-1',mode:'legacy_chat'}]);
});
test('003 only changes generic legacy chats and creates deterministic latest-job index', async () => {
    await fresh();
    await db.exec(base + '\n' + extra);
    await db.exec(`
        INSERT INTO users(email,password_hash) VALUES ('fixture@example.test','hash');
        INSERT INTO books(title,file_uri,file_type,uploaded_by) SELECT 'fixture','dummy','txt',id FROM users;
        INSERT INTO characters(book_id,name) SELECT id,'Cal' FROM books;
        INSERT INTO conversations(id,user_id,mode,book_id) SELECT 'a',uploaded_by,'companion',id FROM books;
        INSERT INTO conversations(id,user_id,mode,character_id) SELECT 'b',b.uploaded_by,'companion',c.id FROM books b JOIN characters c ON c.book_id=b.id;
        INSERT INTO conversations(id,mode) VALUES ('c','quiz'),('d',null),('e','companion'),('f','legacy_chat');`);
    await migrate(client);
    assert.deepEqual((await sql('SELECT mode FROM conversations ORDER BY id')).map(x=>x.mode),
        ['companion','companion','quiz','legacy_chat','legacy_chat','legacy_chat']);
    const index = (await sql("SELECT indexdef FROM pg_indexes WHERE indexname='idx_ingestion_jobs_latest_by_book'"))[0];
    assert.match(index.indexdef,/book_id, created_at DESC, id DESC/);
    await db.exec("INSERT INTO conversations(id,mode) VALUES ('after','companion')");
    assert.deepEqual(await migrate(client), []);
    assert.equal((await sql("SELECT mode FROM conversations WHERE id='after'"))[0].mode,'companion');
});
test('partial schema and incompatible ID rejected without creating a ledger', async () => {
    await fresh();
    await db.exec('CREATE TABLE users (id uuid primary key)');
    await assert.rejects(migrate(client),/missing users.email/);
    await assert.rejects(keys(),/does not exist/);
    await fresh();
    await db.exec(base.replace('id VARCHAR(255) PRIMARY KEY','id INTEGER PRIMARY KEY'));
    await assert.rejects(migrate(client), /Unsupported conversations.id/);
    await assert.rejects(keys(),/does not exist/);
});
test('failure in 002 rolls back 001, ledger and new tables', async () => {
    await fresh();
    await db.exec(old);
    await db.exec("INSERT INTO conversations DEFAULT VALUES; CREATE TABLE characters(id uuid PRIMARY KEY)");
    const before = await sql('SELECT * FROM conversations');
    await assert.rejects(migrate(client),/book_id/);
    assert.deepEqual(await sql('SELECT * FROM conversations'),before);
    assert.equal((await sql("SELECT pg_typeof(id)::text AS type FROM conversations"))[0].type,'uuid');
    await assert.rejects(keys(),/does not exist/);
    await assert.rejects(sql('SELECT * FROM reading_progress'),/does not exist/);
});
test('foreign key dependencies block type conversion without removing references', async () => {
    await fresh();
    await db.exec(old);
    await db.exec("CREATE TABLE external_ref(id UUID REFERENCES conversations(id)); INSERT INTO conversations DEFAULT VALUES; INSERT INTO external_ref SELECT id FROM conversations;");
    await assert.rejects(migrate(client), /foreign key|cannot be implemented/);
    assert.equal((await sql("SELECT * FROM external_ref JOIN conversations USING(id)")).length,1);
    await assert.rejects(keys(),/does not exist/);
});
test('an applied 003 ledger upgrades without re-embedding or losing history', async () => {
    // Recreate the exact previous-release database, including immutable checksums.
    await fresh();
    await migrate(client);
    const previous = (await keys()).filter(row => row.version < 4);
    assert.deepEqual(previous.map(row => row.version), [0, 1, 2, 3]);
    await fresh();
    await db.exec(`CREATE TABLE bookwise_migrations (
        version integer PRIMARY KEY, filename text NOT NULL, checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`);
    for (const row of previous) {
        const file = path.join(dbDir, row.version === 0 ? '' : 'migrations', row.filename);
        await db.exec(readFileSync(file, 'utf8'));
        await db.query('INSERT INTO bookwise_migrations(version,filename,checksum) VALUES ($1,$2,$3)',
            [row.version, row.filename, row.checksum]);
    }
    await db.exec(`INSERT INTO books(title,file_uri,file_type) VALUES ('Legacy','fixture','txt');
        INSERT INTO chunks(book_id,chunk_index,text,embedding)
        SELECT id,0,'old passage',array_fill(0.5::real,ARRAY[768])::vector FROM books;`);
    const before = await sql('SELECT id, book_id, text, embedding::text AS vector FROM chunks');
    assert.equal((await migrate(client)).length, 1);
    assert.deepEqual(await sql('SELECT id, book_id, text, embedding::text AS vector FROM chunks'), before);
    assert.deepEqual(await sql('SELECT embedding_model FROM books'), [{ embedding_model: 'gemini-embedding-001' }]);
    assert.deepEqual(await sql('SELECT embedding_local FROM chunks'), [{ embedding_local: null }]);
    assert.deepEqual(await migrate(client), []);
});
test('a missing checkpoint table with a complete ledger is not silently accepted', async () => {
    await fresh();
    await migrate(client);
    await db.exec('DROP TABLE ingestion_chunk_checkpoints');
    await assert.rejects(migrate(client), /ingestion_chunk_checkpoints/);
});
test('missing feature table after completed migration raises drift error', async () => {
    await fresh();
    await migrate(client);
    await db.exec("DROP TABLE reading_progress");
    await assert.rejects(migrate(client),/missing reading_progress/);
});
(async () => {
    for (const [name, run] of cases) {
        await run();
        console.log('PASS', name);
    }
    console.log(cases.length,'checks passed');
})().catch(error => { console.error(error.message, error.stack?.slice(0,650));process.exitCode=1; }).finally(() => db.close());
