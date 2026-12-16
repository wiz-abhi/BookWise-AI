import { test } from 'node:test';
import assert from 'node:assert/strict';
import { source } from './source.mjs';

function createWatcher(replies) {
    const timers = [];
    const get = async (url, { signal }) => {
        assert.ok(!signal.aborted);
        assert.equal(url, '/ingest/status/job');
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        return { data: { jobId: 'job', bookId: 'book', status: 'processing', ...reply } };
    };
    const helpers = source('components/library/ingestion.ts', { '@/lib/api': { get } }, {
        setTimeout(fn) { timers.push(fn); return timers.length; },
        clearTimeout() {},
    });
    const states = [];
    const abort = helpers.watchIngestion('job', state => states.push(state));
    return {
        ...helpers, states, timers, abort,
        async run() {
            await Promise.resolve();
            for (let i = 0; i < 10 && timers.length; i++) await timers.shift()();
            assert.equal(timers.length, 0, 'polling should stop at a terminal state or pause');
        }
    };
}

test('indexing progress uses confirmed passage counts, not percentages, and waits for completion', async () => {
    const { run, states, ingestionTitle, savedPassages } = createWatcher([
        { status: 'pending', progress: 0 },
        { progress: 50, totalChunks: 2000, checkpointedChunks: 5, canResume: true },
        { progress: 100, totalChunks: 2000, checkpointedChunks: 0 },
        { status: 'completed' },
    ]);
    await run();
    assert.deepEqual(states.map(ingestionTitle), [
        'Waiting to start', 'Building the search index', 'Finishing book details', 'Your book is ready'
    ]);
    assert.equal(savedPassages(states[1]), '5 of 2,000 passages saved');
    assert.equal(states[1].canResume, false);
    assert.equal(savedPassages(states[2]), null);
    assert.equal(states[2].progress, 99);
    assert.equal(states[3].progress, 100);
});

test('manual indexing retry requires explicit API permission; unrecognized server errors stay private', async () => {
    for (const allowed of [true, false, 'false', undefined]) {
        const { run, states } = createWatcher([
            { status: 'failed', errorMessage: 'internal/private details', canResume: allowed }
        ]);
        await run();
        assert.equal(states[0].canResume, allowed === true);
        assert.equal(states[0].errorMessage, undefined);
    }
});

test('legacy backend progress and malformed counts do not invent saved passages or a resume control', async () => {
    const { run, states, savedPassages } = createWatcher([
        { progress: 55, totalChunks: 100 },
        { progress: 65, totalChunks: 10, checkpointedChunks: 11 },
        { progress: 70, totalChunks: 10, checkpointedChunks: -3 },
        { status: 'failed', errorMessage: 'No readable text found in this PDF.' }
    ]);
    await run();
    assert.deepEqual(states.map(savedPassages), [null, null, null, null]);
    assert.equal(states[3].errorMessage, 'No readable text found in this PDF.');
    assert.ok(states.every(state => !state.canResume));
});

test('polling pause preserves the last confirmed counts and does not imply a server failure', async () => {
    const { run, states, ingestionTitle, savedPassages } = createWatcher([
        { progress: 73, totalChunks: 1000, checkpointedChunks: 510 },
        ...Array(4).fill(new Error('offline'))
    ]);
    await run();
    assert.equal(states.length, 2);
    assert.equal(ingestionTitle(states[1]), 'Status checks paused');
    assert.equal(savedPassages(states[1]), '510 of 1,000 passages saved');
    assert.equal(states[1].canResume, false);
});

test('cancelling status checks on navigation or logout drops later responses', async () => {
    const { run, states, abort } = createWatcher([{ status: 'completed' }]);
    abort();
    await run();
    assert.deepEqual(states, []);
});

test('only the owner of an unready book with a job can see the indexing link', () => {
    const { indexingLink } = source('components/library/listing.ts', { '@/lib/api': {} });
    const failed = { isOwner: true, ingestionStatus: 'failed', ingestionJobId: 'job' };
    assert.equal(indexingLink(failed), '/upload?job=job');
    assert.equal(indexingLink({ ...failed, isOwner: false }), undefined);
    assert.equal(indexingLink({ ...failed, ingestionStatus: 'completed' }), undefined);
    assert.equal(indexingLink({ ...failed, ingestionJobId: undefined }), undefined);
});

test('resume sends no file and rejects a response tied to another book', async () => {
    let returnedBookId = 'book';
    const client = {
        interceptors: { request: { use() {} }, response: { use() {} } },
        async post(path, body, config) {
            assert.equal(path, '/upload/resume/job');
            assert.equal(body, undefined);
            assert.equal(config.timeout, 20_000);
            return { data: { ingestionJobId: 'job', book: { id: returnedBookId } } };
        }
    };
    const { uploadAPI } = source('lib/api.ts', { axios: { create: () => client } });
    assert.equal(await uploadAPI.resumeIndexing('job', 'book'), 'job');
    returnedBookId = 'another';
    await assert.rejects(uploadAPI.resumeIndexing('job', 'book'), /Unexpected resume response/);
});
