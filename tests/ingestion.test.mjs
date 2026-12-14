import { test } from 'node:test';
import assert from 'node:assert/strict';
import { service } from './source.mjs';

// Tiny, valid, ASCII-only PDF: offsets and stream lengths are byte counts.
// The short first page is intentional: splitting the total text evenly leaks page 2.
function pdf(first, second) {
    const page = id => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' + id + ' 0 R >>';
    function stream(text) {
        const data = 'BT /F1 10 Tf 48 700 Td (' + text + ') Tj ET\n';
        return '<< /Length ' + data.length + ' >>\nstream\n' + data + 'endstream';
    }
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count 2 /Kids [4 0 R 6 0 R] >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        page(5), stream(first), page(7), stream(second),
    ];
    let body = '%PDF-1.4\n';
    let xref = 'xref\n0 8\n0000000000 65535 f \n';
    objects.forEach((object, i) => {
        xref += String(body.length).padStart(10, '0') + ' 00000 n \n';
        body += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
    });
    return Buffer.from(body + xref + 'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + body.length + '\n%%EOF\n');
}

const parser = service('parser');
const chunking = service('chunking');

test('a short PDF first page never contains the ending from page 2', async () => {
    const ending = 'The ship returns safely at last. Only the captain knows the secret.';
    const parsed = await parser.parseDocument(pdf('Prologue', ending), 'pdf');
    assert.equal(parsed.metadata.totalPages, 2);
    const chunks = chunking.chunkDocument(parsed.pages);
    assert.deepEqual(chunks.map(c => [c.page, c.text]), [[1, 'Prologue'], [2, ending]]);
});

function ingestionFixture(buffer, fileType) {
    let run;
    class Queue {
        process(handler) { run = handler; }
        on() {}
    }
    const statuses = [];
    const embedded = [];
    const query = async (sql, params = []) => {
        const status = /UPDATE\s+ingestion_jobs\s+SET\s+status\s*=\s*'([a-z]+)'/i.exec(sql);
        if (status) statuses.push(status[1]);
        if (/status\s*=\s*\$1/i.test(sql)) statuses.push(params[0]);
        return { rows: [{ id: '1', status: 'processing', embedding_model: 'gemini-embedding-001',
            file_type: fileType, file_uri: 'fixture.' + fileType, attempt: 0 }], rowCount: 1 };
    };
    const worker = service('ingestion', {
        bull: Queue, '../db': { query, transaction: callback => callback({query}) },
        './storage.service': { downloadFile: async () => buffer },
        './parser.service': parser, './chunking.service': chunking,
        './character.service': { extractCharacters: async () => [] },
        './embedding.service': {
            generateEmbeddingBatch: async (texts, model) => {
                assert.equal(model, 'gemini-embedding-001');
                embedded.push(...texts);
                return texts.map(() => Array(768).fill(0.1));
            }
        },
    });
    return { run, statuses, embedded, worker };
}

test('Gemini pacing accepts only whole numbers from 500 to 60000 milliseconds', () => {
    const { worker: { geminiBatchDelayMs } } = ingestionFixture();
    for (const invalid of [undefined, '', '499', '60001', '-1', '750.5', '1e3', '1000ms', ' 1000']) {
        assert.equal(geminiBatchDelayMs(invalid), 500);
    }
    for (const valid of ['500', '750', '1250', '60000']) {
        assert.equal(geminiBatchDelayMs(valid), Number(valid));
    }
});

async function ingest(buffer, fileType) {
    const { run, statuses, embedded } = ingestionFixture(buffer, fileType);
    const data = { jobId: '1', bookId: '2', fileUri: 'fixture.' + fileType, fileType };
    const [outcome] = await Promise.allSettled([run({ data })]);
    return { outcome, statuses, embedded };
}

test('nonempty text can still be ingested and embedded', async () => {
    const { outcome, statuses, embedded } = await ingest(Buffer.from('The ship sailed.'), 'txt');
    if (outcome.status === 'rejected') throw outcome.reason;
    assert.deepEqual(embedded, ['The ship sailed.']);
    assert.equal(statuses.at(-1), 'completed');
});

for (const [type, buffer] of [['txt', Buffer.from('  \n\t ')], ['pdf', pdf('', '')]]) {
    test('textless ' + type + ' fails instead of showing ready with zero chunks', async () => {
        const { outcome, statuses, embedded } = await ingest(buffer, type);
        assert.equal(outcome.status, 'rejected');
        assert.match(outcome.reason.message, /text|readable|scan|ocr/i);
        assert.equal(statuses.at(-1), 'failed');
        assert.ok(!statuses.includes('completed'));
        assert.deepEqual(embedded, []);
    });
}

function embedWith(embedContent) {
    return service('embedding', {
        dotenv: { config() {} },
        '@google/genai': { GoogleGenAI: class { models = { embedContent }; } },
    }, { setTimeout: callback => queueMicrotask(callback) }).generateEmbeddings;
}

const rateLimit = () => Object.assign(new Error('Rate limited'), { status: 429 });

test('transient rate limit retries only the unfinished input and preserves order', async () => {
    const texts = ['1', '2', '3', '4', '5', '6'];
    const calls = [];
    const embed = embedWith(async ({ contents }) => {
        const firstTry = !calls.includes(contents);
        calls.push(contents);
        if (contents === '6' && firstTry) throw rateLimit();
        return { embeddings: [{ values: Array(768).fill(Number(contents)) }] };
    });
    const vectors = await embed(texts);
    assert.deepEqual(vectors.map(v => v[0]), [1, 2, 3, 4, 5, 6]);
    assert.equal(calls.length, 7);
});

test('persistent rate limit terminates without an unbounded retry loop', async () => {
    let calls = 0;
    const embed = embedWith(async () => {
        // Cap even an unfixed worker so this regression never hangs the suite.
        if (++calls > 10) throw new Error('test retry fuse');
        throw rateLimit();
    });
    await assert.rejects(embed(['one']));
    assert.equal(calls, 3);
});

test('wrong-size or nonfinite provider vectors never reach pgvector', async () => {
    for (const values of [[0.5, 0.5], [...Array(767).fill(0.5), NaN]]) {
        const embed = embedWith(async () => ({ embeddings: [{ values }] }));
        await assert.rejects(embed(['one']));
    }
});
