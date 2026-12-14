import { test } from 'node:test';
import assert from 'node:assert/strict';
import { service, source } from './source.mjs';

const bookId = '00000000-0000-4000-8000-000000000001';
const userId = '00000000-0000-4000-8000-000000000002';

async function companion({ saved, maxPage, page = 1, history, interrupt = false }) {
    let post, search;
    const generations = [], events = [], appends = [];
    const conversationId = history ? 'reader-1' : undefined;
    const db = {
        async query(sql, args) {
            if (/FROM reading_progress/i.test(sql)) {
                assert.deepEqual(args, [userId, bookId]);
                return { rows: saved ? [{ current_page: saved, total_pages: 30 }] : [] };
            }
            if (/FROM books/i.test(sql)) return { rows: [{ id: bookId, title: 'Crossing', total_pages: 30 }] };
            if (/INSERT INTO conversations/i.test(sql)) return { rows: [], rowCount: 0 };
            if (/FROM conversations/i.test(sql)) return { rows: [{ id: conversationId, messages: history }] };
            if (/UPDATE conversations/i.test(sql)) {
                appends.push(JSON.parse(args.find(value => value?.startsWith('['))));
                return { rows: [], rowCount: 1 };
            }
            throw new Error('Unexpected query: ' + sql);
        }
    };
    const router = {
        get() {},
        post(path, ...handlers) { if (path === '/companion') post = handlers.at(-1); },
    };
    source('backend/src/routes/mode.ts', {
        express: { Router: () => router },
        '../middleware/auth': { authenticateToken() {} },
        '../db': db,
        '../services/character.service': {},
        '../services/progress.service': service('progress', { '../db': db }),
        '../services/prompts.service': service('prompts'),
        '../services/vectordb.service': {
            async searchAndRerank(_, options) {
                search = options;
                return [{ bookId, bookTitle: 'Crossing', page, text: 'The ship sailed.' }];
            }
        },
        '../services/llm.service': {
            async generateStructuredResponseStream(_, context, citations, emit, prompt) {
                generations.push({ context, citations, prompt });
                emit('She sailed.');
                if (interrupt) throw new Error('Interrupted stream');
                return { answerText: 'She sailed.' };
            }
        }
    });
    const response = {
        setHeader() {}, end() {},
        write(frame) {
            this.headersSent = true;
            events.push(JSON.parse(frame.slice(6)));
        },
        status(code) { throw new Error('Unexpected HTTP status: ' + code); },
    };
    await post({ user: {userId}, body: {bookId, query: 'What happened?', maxPage, conversationId} }, response);
    assert.equal(events.at(-1)?.type, interrupt ? 'error' : 'done');
    return { search, generations, events, appends };
}

for (const [name, saved, maxPage, expected] of [
    ['new reader', undefined, undefined, 1],
    ['returning reader', 9, undefined, 9],
    ['reader revisiting an earlier page', 9, 4, 4],
    ['reader with stale client ahead of saved page', 9, 15, 9],
]) {
    test('Companion scopes retrieval and prompt for ' + name, async () => {
        const { search, generations } = await companion({ saved, maxPage, page: expected });
        assert.equal(search.bookId, bookId);
        assert.equal(search.maxPage, expected);
        assert.equal(generations.length, 1);
        assert.ok(generations[0].prompt.includes('page ' + expected));
        assert.equal(generations[0].citations[0].page, expected);
        assert.match(generations[0].context, /The ship sailed/);
    });
}

for (const page of [null, 10]) {
    test('Companion withholds unverified or later passages (page: ' + page + ')', async () => {
        const { generations, events } = await companion({ saved: 9, page });
        assert.equal(generations.length, 0);
        assert.ok(!events.some(e => e.citations?.length));
        assert.ok(events.some(e => e.type === 'chunk' && e.text.trim()));
    });
}

test('rewinding a conversation retains earlier context but not future or unscoped turns', async () => {
    const history = [
        {role: 'assistant', content: 'Anna boards.', maxPage: 2},
        {role: 'assistant', content: 'Ben vanishes.', maxPage: 12},
        {role: 'assistant', content: 'Unknown reading position.'},
    ];
    const { generations, appends } = await companion({ saved: 12, maxPage: 4, history });
    assert.match(generations[0].prompt, /Anna boards/);
    assert.doesNotMatch(generations[0].prompt, /Ben vanishes|Unknown reading position/);
    assert.deepEqual(appends, [[
        { role: 'user', content: 'What happened?', maxPage: 4 },
        { role: 'assistant', content: 'She sailed.', maxPage: 4 },
    ]]);
});

test('interrupted generations terminate with an error and save no incomplete turn', async () => {
    const { events, appends } = await companion({ saved: 3, history: [], interrupt: true });
    assert.deepEqual(events.map(e => e.type), ['metadata', 'chunk', 'error']);
    assert.deepEqual(appends, []);
});
