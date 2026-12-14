/* eslint-disable @typescript-eslint/no-require-imports -- This route fixture loads the compiled CommonJS backend. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');

// Drive the compiled Express router against disposable fixture dependencies.
const requireBackend = createRequire(resolve(__dirname, '../backend/package.json'));
const express = requireBackend('express');
const bookId = 'a29e57fe-3663-4ebc-aeda-e03fa955a127';
const userId = '9ea09bab-2802-44d2-ba07-7a53a2a9d75e';
const missingId = '31ebf565-c8df-441f-bdb6-2b44c1a4646d';
let downloads = 0;
let extracts = 0;
let server;
let base;
const sqlCalls = [];

function mock(path, exports) {
    const id = requireBackend.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
}

before(async () => {
    mock('./dist/db', { query: async (sql, params) => {
        sqlCalls.push([sql, params]);
        if (sql.includes('WHERE b.id = $1')) {
            return { rows: params[0] === bookId ? [{ file_uri: 'fixture.epub', file_type: 'epub', title: 'Café' }] : [] };
        }
        if (sql.includes('LEFT JOIN LATERAL')) {
            return { rows: [
                { id: bookId, title: 'Café', file_type: 'epub', uploaded_by: userId,
                    total_pages: 2, ingestion_status: 'processing', character_count: 3 },
            ] };
        }
        throw new Error('Unexpected query in reader test');
    }});
    mock('./dist/middleware/auth', { authenticateToken: (req, res, next) => {
        if (req.get('authorization') !== 'Bearer local-fixture') return res.status(401).json({ error: 'Sign in required' });
        req.user = { userId, email: 'fixture@example.test' };
        next();
    }});
    mock('./dist/services/storage.service', { downloadFile: async () => {
        downloads++;
        return Buffer.from('fixture-bytes');
    }});
    mock('./dist/services/parser.service', { parseDocument: async (file, type) => {
        extracts++;
        assert.equal(file.toString(), 'fixture-bytes');
        assert.equal(type, 'epub');
        return { pages: [{ pageNumber: 1, text: 'First chapter' }, { pageNumber: 2, text: 'Second chapter' }] };
    }});

    const app = express();
    const routes = requireBackend('./dist/routes/user').default;
    app.use('/api/book', routes);
    app.use('/api/user', routes);
    await new Promise((resolveListen, reject) => {
        server = app.listen(0, '127.0.0.1', resolveListen);
        server.once('error', reject);
    });
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server?.listening) await new Promise((resolveClose, reject) => {
        server.close(error => error ? reject(error) : resolveClose());
    });
});

const request = (path, signedIn = true) => fetch(base + path, {
    headers: signedIn ? { authorization: 'Bearer local-fixture' } : {},
});

test('reader pages and original files require a signed-in reader', async () => {
    assert.equal((await request(`/api/book/${bookId}/pages/1`, false)).status, 401);
    assert.equal((await request(`/api/book/${bookId}/file`, false)).status, 401);
});

test('EPUB reader uses extracted chapters, authenticates access and reuses the small cache', async () => {
    const first = await request(`/api/book/${bookId}/pages/1`);
    const second = await request(`/api/book/${bookId}/pages/2`);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await first.json(), { text: 'First chapter', page: 1, totalPages: 2 });
    assert.deepEqual(await second.json(), { text: 'Second chapter', page: 2, totalPages: 2 });
    assert.equal(extracts, 1);
    assert.equal(downloads, 1);
    assert.deepEqual(sqlCalls.at(-1)[1], [bookId, userId]);
});

test('reader reports missing or invalid page numbers without giving a false success', async () => {
    assert.equal((await request(`/api/book/${bookId}/pages/0`)).status, 400);
    assert.equal((await request(`/api/book/${bookId}/pages/3`)).status, 404);
    assert.equal((await request(`/api/book/${missingId}/pages/1`)).status, 404);
});

test('download preserves original bytes and uses an attachment header for EPUB', async () => {
    const response = await request(`/api/book/${bookId}/file`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/epub+zip');
    assert.match(response.headers.get('content-disposition'), /^attachment/);
    assert.equal(await response.text(), 'fixture-bytes');
});

test('library gives owners status and cast count for their book', async () => {
    const response = await request('/api/user/library');
    assert.equal(response.status, 200);
    const { books } = await response.json();
    assert.equal(books[0].ingestionStatus, 'processing');
    assert.equal(books[0].characterCount, 3);
    assert.equal(books[0].isOwner, true);
});
