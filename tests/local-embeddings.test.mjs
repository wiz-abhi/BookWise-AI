import { test } from 'node:test';
import assert from 'node:assert/strict';
import { service } from './source.mjs';

const { chunkForEmbedding } = service('chunking');
const local = 'multilingual-e5-small';
const legacy = 'gemini-embedding-001';
const bookId = '00000000-0000-4000-8000-000000000002';

test('mixed Hindi and English windows respect the token budget and retain every word and page', async () => {
    // Simulate a tokenizer counting subwords plus the passage prefix and specials.
    const words = Array.from({ length: 920 }, (_, index) => (index % 3 ? 'अभियान' : 'river') + index);
    const count = async text => text.split(/\s+/).reduce((n, word) => n + (/^\p{Script=Devanagari}/u.test(word) ? 4 : 2), 5);
    const pages = [
        { pageNumber: 3, chapter: 'आदि', text: words.join(' ') },
        { pageNumber: 4, text: '  ' },
        { pageNumber: 5, chapter: 'अंत', text: 'केवल अंतिम पृष्ठ' },
    ];
    const chunks = await chunkForEmbedding(pages, count);
    assert.ok(chunks.length > 3, 'the old 400-word windows overflow this tokenizer');
    assert.deepEqual(chunks.map(c => c.chunkIndex), chunks.map((_, i) => i));
    assert.deepEqual([...new Set(chunks.slice(0, -1).flatMap(c => c.text.split(' ')))], words);
    for (const chunk of chunks) {
        assert.ok(await count(chunk.text) <= 512);
        assert.ok(chunk.text.length > 0);
        assert.equal(chunk.page, chunk === chunks.at(-1) ? 5 : 3);
        assert.equal(chunk.chapter, chunk.page === 5 ? 'अंत' : 'आदि');
    }
    assert.equal(chunks.at(-1).text, pages[2].text);
});

test('a whitespace-free chapter is never sent as a huge input or split between surrogate pairs', async () => {
    const text = '📖किताब'.repeat(3100) + 'शीर्षक';
    const count = async value => {
        assert.ok(value.length <= 8192);
        return 5 + [...value].length;
    };
    const chunks = await chunkForEmbedding([{ pageNumber: 8, text }], count);
    assert.equal(chunks.map(c => c.text).join(''), text);
    for (const c of chunks) {
        assert.ok(c.text.isWellFormed());
        assert.equal(c.page, 8);
        assert.ok(await count(c.text) <= 512);
    }
});

test('512 tokens fit exactly, tokenizer failures never silently disable token budgeting', async () => {
    const page = [{ pageNumber: 10, text: 'सूर्योदय के पहले' }];
    assert.equal((await chunkForEmbedding(page, async () => 512)).length, 1);
    await assert.rejects(chunkForEmbedding(page, async () => { throw new Error('Tokenizer unavailable'); }), /Tokenizer/);
});

for (const method of ['searchSimilarChunks', 'hybridSearch']) {
    for (const [model, dimensions] of [[local, 384], [legacy, 768]]) {
        test(method + ' routes a book query to only ' + model + ' and preserves the reading boundary', async () => {
            const calls = [];
            const queries = [];
            const search = service('vectordb', {
                './embedding.service': { generateEmbedding: async (text, selected) => {
                    calls.push([text, selected]);
                    return Array(dimensions).fill(0.1);
                } },
                '../db': { query: async (sql, params) => {
                    assert.ok(params.includes(bookId));
                    if (sql.includes('FROM books')) return { rows: [{ embedding_model: model }] };
                    queries.push([sql, params]);
                    return { rows: [] };
                } },
            });
            await search[method]('सूर्य', { bookId, maxPage: 13, limit: 3 });
            assert.deepEqual(calls, [['सूर्य', model]]);
            assert.equal(queries.length, 1);
            const [sql, params] = queries[0];
            assert.equal(JSON.parse(params[0]).length, dimensions);
            assert.ok(params.includes(model) && params.includes(13));
            assert.match(sql, /BETWEEN 1 AND/i);
            assert.match(sql, model === local ? /c\.embedding_local\s*<=>/ : /c\.embedding\s*<=>/);
            assert.doesNotMatch(sql, model === local ? /c\.embedding\s*<=>/ : /c\.embedding_local\s*<=>/);
        });
    }
}

test('missing or unready books do not trigger paid or local embedding work', async () => {
    const search = service('vectordb', {
        '../db': { query: async () => ({ rows: [] }) },
        './embedding.service': { generateEmbedding: async () => assert.fail('unexpected provider call') },
    });
    assert.deepEqual(await search.searchAndRerank('question', { bookId }), []);
});

test('local mode uses passage/query roles and never sends a local embedding to Gemini', async () => {
    const calls = [];
    const localProvider = {
        countPassageTokens: async () => 19,
        localEmbeddings: async (texts, kind) => {
            calls.push([texts, kind]);
            return texts.map(() => Array(384).fill(0.1));
        },
    };
    const embeddings = service('embedding', {
        dotenv: { config() {} },
        '@google/genai': { GoogleGenAI: class {
            models = { embedContent: async () => assert.fail('Gemini request in local mode') };
        } },
        './local-embedding.service': localProvider,
    });
    assert.equal(embeddings.configuredEmbeddingModel(), legacy);
    assert.equal((await embeddings.generateEmbeddingBatch(['नदी', 'lake'], local)).length, 2);
    assert.equal((await embeddings.generateEmbedding('पानी', local)).length, 384);
    assert.deepEqual(calls, [[['नदी', 'lake'], 'passage'], [['पानी'], 'query']]);
    localProvider.localEmbeddings = async () => { throw new Error('Local runtime unavailable'); };
    await assert.rejects(embeddings.generateEmbedding('नदी', local), /unavailable/i);
});

for (const [kind, vector] of [
    ['wrong width', Array(768).fill(1)],
    ['non-finite', [...Array(383).fill(0.1), NaN]],
]) {
    test('local query vectors with ' + kind + ' values never reach SQL', async () => {
        const search = service('vectordb', {
            '../db': { query: async sql => {
                assert.match(sql, /SELECT DISTINCT b\.embedding_model/);
                return { rows: [{ embedding_model: local }] };
            } },
            './embedding.service': { generateEmbedding: async () => vector },
        });
        await assert.rejects(search.searchSimilarChunks('query', { bookId }), /embedding/i);
    });
}

for (const matches of [[], [{ bookId, text: 'The lake', page: 1, bookTitle: 'A tale' }]]) {
    test('partial library warning reaches the reader with ' + matches.length + ' matches', async () => {
        const rag = service('rag', {
            './vectordb.service': { searchAndRerank: async (text, options) => {
                options.onPartialSearch();
                return matches;
            } },
            './llm.service': {
                classifyQueryIntent: async () => 'SEARCH',
                generateStructuredResponse: async () => ({ answerText: 'A lake.' }),
            },
        });
        const result = await rag.ragQuery('water');
        assert.match(result.answerText, /part of the library/i);
        if (matches.length) assert.match(result.answerText, /A lake\./);
    });
}

test('E5 retries a failed load, prefixes and normalizes inputs, and rejects overlong passages before inference', async () => {
    let loads = 0;
    let disposed = 0;
    const inputs = [];
    const extract = async (batch, options) => {
        assert.deepEqual(options, { pooling: 'mean', normalize: true });
        inputs.push(...batch);
        return {
            tolist: () => batch.map(() => [1, ...Array(383).fill(0)]),
            dispose: () => disposed++,
        };
    };
    extract.tokenizer = { encode: text => Array(text === 'passage: long' ? 513 : 512) };
    const { localEmbeddings, countPassageTokens } = service('local-embedding', {
        '@huggingface/transformers': { pipeline: async (task, name, options) => {
            if (++loads === 1) throw new Error('Download interrupted');
            assert.equal(options.device, 'cpu');
            assert.match(options.revision, /^[a-f0-9]{40}$/);
            return extract;
        } },
    });
    await assert.rejects(countPassageTokens('short'), /unavailable/i);
    assert.equal(await countPassageTokens('long'), 513);
    await assert.rejects(localEmbeddings(['long'], 'passage'), /512/);
    await localEmbeddings(['नदी'], 'passage');
    await localEmbeddings(['river'], 'query');
    assert.deepEqual(inputs, ['passage: नदी', 'query: river']);
    assert.equal(loads, 2);
    assert.equal(disposed, 2);
});

test('E5 disposes invalid output tensors and releases the inference queue on failure', async () => {
    let disposed = 0;
    const extract = async () => ({
        tolist: () => [[disposed ? 1 : 0, ...Array(383).fill(0)]],
        dispose: () => disposed++,
    });
    extract.tokenizer = { encode: () => [1] };
    const { localEmbeddings } = service('local-embedding', {
        '@huggingface/transformers': { pipeline: async () => extract },
    });
    await assert.rejects(localEmbeddings(['first'], 'query'), /invalid/i);
    const [result] = await localEmbeddings(['second'], 'query');
    assert.equal(result[0], 1);
    assert.equal(disposed, 2);
});

test('a known 512 MiB host refuses E5 before loading it but can still query a Gemini book', async () => {
    const env = { BOOKWISE_EMBEDDING_MODEL: local };
    const embeddings = service('embedding', {
        dotenv: { config() {} },
        '@google/genai': { GoogleGenAI: class {
            models = { embedContent: async () => ({ embeddings: [{ values: Array(768).fill(0.1) }] }) };
        } },
    }, { process: { env, constrainedMemory: () => 512 * 1024 ** 2 } });
    assert.throws(embeddings.configuredEmbeddingModel, /1 GiB/);
    delete env.BOOKWISE_EMBEDDING_MODEL;
    assert.equal(embeddings.configuredEmbeddingModel(), legacy);
    await assert.rejects(embeddings.generateEmbedding('query', local), /1 GiB/);
    await assert.rejects(embeddings.generateEmbeddingBatch(['passage'], local), /1 GiB/);
    assert.equal((await embeddings.generateEmbedding('query', legacy)).length, 768);
});
