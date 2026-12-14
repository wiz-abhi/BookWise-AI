import { test } from 'node:test';
import assert from 'node:assert/strict';
import { source } from './source.mjs';

test('unavailable embedding model rejects the upload before writing a file or creating a job', async () => {
    const routes = {};
    const calls = [];
    source('backend/src/routes/upload.ts', {
        express: { Router: () => ({
            get() {},
            post(path, ...handlers) { routes[path] = handlers.at(-1); },
        }) },
        '../middleware/auth': { authenticateToken() {} },
        '../services/embedding.service': { configuredEmbeddingModel() { throw new Error('sensitive host details'); } },
        '../services/ingestion.service': {
            assertIngestionReady() {},
            enqueueIngestion() { calls.push('enqueue'); },
        },
        '../services/storage.service': { uploadFile() { calls.push('store'); } },
        '../db': { transaction() { calls.push('db'); } },
    });
    const response = {
        status(status) { this.code = status; return this; },
        json(body) { this.body = body; },
    };
    await routes['/']({
        user: { userId: 'u' }, body: {},
        file: { originalname: 'book.txt', buffer: Buffer.from('book'), size: 4 },
    }, response);
    assert.equal(response.code, 503);
    assert.match(response.body.message, /indexing is unavailable/i);
    assert.doesNotMatch(JSON.stringify(response.body), /sensitive host details/);
    assert.deepEqual(calls, []);
});
