// Optional integration exercise. PostgreSQL + pgvector in memory; no credentials,
// model downloads or network requests. See tests/README.md for the command.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { service, source } from './source.mjs';

const load = createRequire(import.meta.url);
const { PGlite } = load('@electric-sql/pglite');
const { vector } = load('@electric-sql/pglite/vector');
const { migrate } = load('../backend/src/db/migrate.ts');
const db = new PGlite({ extensions: { vector } });
const sql = async (q, params = []) => (await db.query(q, params)).rows;
const query = async (q, params = []) => {
    const result = await db.query(q, params);
    return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
};
const database = {
    query,
    transaction: async callback => {
        await db.exec('BEGIN');
        try {
            await callback({ query });
            await db.exec('COMMIT');
        } catch (error) {
            await db.exec('ROLLBACK');
            throw error;
        }
    },
};

// ASCII PDF with unique page labels and a last-page-only fact. Exercise the
// actual parser, real page boundaries, and chunk mapping, not a metadata stub.
function epicPdf(total) {
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count ' + total + ' /Kids [' +
            Array.from({ length: total }, (_, i) => (4 + i * 2) + ' 0 R').join(' ') + '] >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    const story = '(The ferryman rowed past the old bridge and followed the river.) Tj T*\n'.repeat(26);
    for (let n = 1; n <= total; n++) {
        const label = 'Chapter ' + n + (n === total ? ' amber-lantern' : ' river');
        const text = 'BT /F1 10 Tf 48 732 Td 18 TL (' + label + ') Tj T*\n' + story + 'ET\n';
        objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
            (objects.length + 2) + ' 0 R >>', '<< /Length ' + text.length + ' >>\nstream\n' + text + 'endstream');
    }
    let body = '%PDF-1.4\n';
    let xref = 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
    objects.forEach((object, i) => {
        xref += String(body.length).padStart(10, '0') + ' 00000 n \n';
        body += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
    });
    return Buffer.from(body + xref + 'trailer\n<< /Size ' + (objects.length + 1) +
        ' /Root 1 0 R >>\nstartxref\n' + body.length + '\n%%EOF\n');
}

const local = 'multilingual-e5-small';
const legacy = 'gemini-embedding-001';
const userId = randomUUID();
const jobs = [];
const files = new Map();
const documents = [];
const queries = [];
let setting = local;
let beforeBatch = () => {};
const embeddings = {
    configuredEmbeddingModel: () => setting,
    // Deliberately synthetic: this tests indexing and search plumbing, NOT
    // model accuracy or real-world tokenization/latency on a hosting plan.
    countPassageTokens: async text => text.split(/\s+/).length + 5,
    generateEmbeddingBatch: async (texts, model) => {
        await beforeBatch(texts, model);
        documents.push(...texts);
        return texts.map(t => fixtureVector(t, model));
    },
    generateEmbedding: async (text, model) => {
        queries.push(model);
        return fixtureVector(text, model);
    },
};
function fixtureVector(text, model) {
    assert.ok([local, legacy].includes(model));
    const row = Array(model === local ? 384 : 768).fill(0);
    row[text.includes('amber-lantern') ? 0 : 1] = 1;
    return row;
}
const storage = {
    uploadFile: async bytes => {
        const key = 'fixture/' + randomUUID();
        files.set(key, bytes);
        return key;
    },
    downloadFile: async uri => {
        assert.ok(files.has(uri));
        return files.get(uri);
    },
};
class Queue {
    process() {}
    on(event, handler) { if (event === 'failed') this.fail = handler; }
    client = { ping: async () => 'PONG' };
    async isReady() { return this; }
    async add(data) { jobs.push(data); }
}
function worker() {
    return service('ingestion', {
        bull: Queue, '../db': database,
        './storage.service': storage, './embedding.service': embeddings,
        './parser.service': service('parser'), './chunking.service': service('chunking'),
        './character.service': { extractCharacters: async () => 0 },
    });
}
const routes = {};
const register = (path, ...handlers) => { routes[path] = handlers.at(-1); };
source('backend/src/routes/upload.ts', {
    express: { Router: () => ({ get: register, post: register }) },
    '../middleware/auth': { authenticateToken() {} },
    '../db': database, '../services/ingestion.service': worker(),
    '../services/storage.service': storage, '../services/embedding.service': embeddings,
});
const search = service('vectordb', { '../db': database, './embedding.service': embeddings });
async function route(path, { jobId, owner = userId, file } = {}) {
    const response = {
        code: 200,
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; },
    };
    await routes[path]({ params: { jobId }, user: { userId: owner }, file, body: {} }, response);
    assert.ok(response.body);
    return response;
}
async function upload(buffer, originalname) {
    const response = await route('/', { file: { originalname, buffer, size: buffer.length } });
    assert.equal(response.code, 201);
    const job = jobs.shift();
    assert.equal(response.body.ingestionJobId, job.jobId);
    assert.equal(response.body.book.id, job.bookId);
    return job;
}
const run = job => worker().processIngestion(job);
const status = async job => (await route('/status/:jobId', job)).body;
const count = async job => (await sql('SELECT count(*)::int n FROM chunks WHERE book_id=$1', [job.bookId]))[0].n;
async function resume(job) {
    const result = await route('/resume/:jobId', job);
    assert.equal(result.code, 202);
    return jobs.shift();
}

async function check() {
    await migrate({ query: async (q, params) => params ? db.query(q, params) : (await db.exec(q)).at(-1) });
    await db.query('INSERT INTO users (id,email,password_hash) VALUES ($1,$2,$3)', [userId, 'offline@example.test', 'fixture']);
    const epic = await upload(epicPdf(1000), 'river.pdf');
    setting = legacy; // New default must not change an existing book's model.
    beforeBatch = (texts, model) => {
        assert.equal(model, local);
        if (documents.length >= 496) throw new Error('Simulated interruption');
        assert.ok(texts.length <= 8);
    };
    await assert.rejects(run(epic), /Simulated interruption/);
    const partial = await status(epic);
    assert.equal(partial.status, 'failed');
    assert.equal(partial.checkpointedChunks, 496);
    assert.equal(partial.totalChunks, 1000);
    assert.equal(partial.canResume, true);
    assert.equal(await count(epic), 0);
    assert.deepEqual(await search.searchSimilarChunks('river', { bookId: epic.bookId }), []);
    assert.deepEqual(queries, []);
    console.log('PASS 1,000-page PDF parsed; interrupted at 496 rows; partial results remain hidden');
    beforeBatch = () => {};
    const stranger = { ...epic, owner: randomUUID() };
    assert.equal((await route('/status/:jobId', stranger)).code, 404);
    assert.equal((await route('/resume/:jobId', stranger)).code, 409);
    const accepted = await Promise.all([route('/resume/:jobId', epic), route('/resume/:jobId', epic)]);
    assert.deepEqual(accepted.map(x => x.code).sort(), [202, 409]);
    assert.equal(jobs.length, 1);
    const retry = jobs.shift();
    assert.equal(retry.attempt, 1);
    await run(epic);
    // A terminal stall from the *previous* attempt may arrive after manual resume.
    const staleWorker = worker();
    staleWorker.default.fail({ data: epic }, new Error('job stalled more than allowable limit'));
    assert.equal((await status(epic)).status, 'pending');
    console.log('PASS owner-only resume, concurrent click, and stale delivery fencing');
    await run(retry);
    assert.equal(documents.length, 1000);
    assert.equal(new Set(documents).size, 1000);
    const completed = await status(epic);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.checkpointedChunks, 0);
    assert.equal(await count(epic), 1000);
    assert.equal((await sql('SELECT count(*)::int n FROM chunks WHERE embedding_local IS NOT NULL AND embedding IS NULL'))[0].n, 1000);
    assert.equal((await route('/resume/:jobId', epic)).code, 409);
    await run(retry);
    assert.equal(documents.length, 1000);
    console.log('PASS resumed with 504 remaining passages; published 1,000 unique local rows and cleaned staging');
    const q = 'amber-lantern';
    const found = await search.searchAndRerank(q, { bookId: epic.bookId, limit: 1 });
    assert.equal(found[0]?.page, 1000);
    assert.match(found[0].text, /amber-lantern/);
    assert.deepEqual(await search.hybridSearch(q, { bookId: epic.bookId, maxPage: 999 }), []);
    assert.deepEqual(queries, [local, local]);
    console.log('PASS final page retrieval and page-999 spoiler guard with deterministic vectors');

    const old = await upload(Buffer.from('amber-lantern'), 'legacy.txt');
    await run(old);
    assert.equal((await search.searchSimilarChunks(q, { bookId: old.bookId }))[0]?.bookId, old.bookId);
    assert.equal(queries.at(-1), legacy);
    const mixed = await search.searchAndRerank(q, { limit: 4 });
    assert.deepEqual(new Set(mixed.map(c => c.bookId)), new Set([old.bookId, epic.bookId]));
    assert.deepEqual(new Set(queries.slice(-2)), new Set([local, legacy]));
    console.log('PASS 768/384-dimension search isolation and mixed-library retrieval');

    const workingEncoder = embeddings.generateEmbedding;
    embeddings.generateEmbedding = async (text, model) => {
        if (model === legacy) throw new Error('Legacy provider unavailable');
        return workingEncoder(text, model);
    };
    let partialSearch = 0;
    const partialMatches = await search.searchAndRerank(q, { onPartialSearch: () => partialSearch++ });
    assert.equal(partialSearch, 1);
    assert.deepEqual(partialMatches.map(c => c.bookId), [epic.bookId]);
    await assert.rejects(search.searchSimilarChunks(q, { bookId: old.bookId }), /unavailable/i);
    embeddings.generateEmbedding = workingEncoder;
    console.log('PASS a global partial search is flagged; a scoped query never silently switches models');

    const limited = await upload(Buffer.from('word '.repeat(2000)), 'quota.txt');
    let batches = 0;
    beforeBatch = () => { if (++batches === 2) throw new Error('Embedding quota reached.'); };
    await assert.rejects(run(limited), /Embedding quota/);
    assert.equal((await status(limited)).checkpointedChunks, 5);
    assert.equal(await count(limited), 0);
    beforeBatch = () => {};
    files.set(limited.fileUri, Buffer.from('different passage'));
    await run(await resume(limited));
    const fresh = await sql('SELECT text FROM chunks WHERE book_id=$1', [limited.bookId]);
    assert.deepEqual(fresh, [{ text: 'different passage' }]);
    console.log('PASS quota failure preserves checkpoints; changed source invalidates stale vectors');

    const empty = await upload(Buffer.from('   '), 'empty.txt');
    await assert.rejects(run(empty), /readable/i);
    assert.equal((await status(empty)).canResume, false);
    assert.equal((await route('/resume/:jobId', empty)).code, 409);
    console.log('PASS a textless file cannot enter an endless retry cycle');

    setting = local;
    const contested = await upload(Buffer.from('ओस की बूंद'), 'fence.txt');
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    let started;
    const barrier = new Promise(resolve => { started = resolve; });
    beforeBatch = () => { started(); return paused; };
    const slow = run(contested);
    try {
        await Promise.race([barrier, slow.then(() => { throw new Error('Worker did not claim test job'); })]);
        beforeBatch = () => {};
        await run(contested); // A replacement worker sees Bull's stalled job.
        assert.equal((await status(contested)).status, 'completed');
    } finally {
        release();
        await slow;
    }
    assert.equal((await status(contested)).status, 'completed');
    assert.equal(await count(contested), 1);
    assert.equal((await status(contested)).checkpointedChunks, 0);
    console.log('PASS a late worker cannot overwrite a completed replacement run');
}
try { await check(); } finally { await db.close(); }
