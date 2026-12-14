import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { service, source } from './source.mjs';

const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
const chunk = text => frame({type: 'chunk', text});
const done = frame({type: 'done'});

async function stream(body) {
    const bytes = new TextEncoder().encode(body);
    const fetch = async () => new Response(new ReadableStream({
        start(controller) {
            // Split inside JSON tokens, UTF-8 characters and event delimiters.
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
        }
    }), { headers: { 'Content-Type': 'text/event-stream' } });
    const { modeAPI } = source('app/lib/api.ts', {}, { fetch });
    const chunks = [], metadata = [];
    await modeAPI.companion({bookId: '1', query: 'Where?'}, c => chunks.push(c), m => metadata.push(m));
    return { text: chunks.join(''), metadata };
}

for (const newline of ['LF', 'CRLF']) {
    test('fragmented ' + newline + ' stream keeps citations and Unicode text', async () => {
        const info = { type: 'metadata', citations: [{ page: 2 }] };
        const body = frame(info) + chunk('एक ') + chunk('📚') + done;
        const answer = await stream(newline === 'LF' ? body : body.replaceAll('\n', '\r\n'));
        assert.deepEqual(answer, { text: 'एक 📚', metadata: [info] });
    });
}

test('server error after partial output rejects with the server message', async () => {
    const body = chunk('We') + frame({type: 'error', message: 'Please retry.'});
    await assert.rejects(stream(body), /Please retry/);
});
test('missing final done is not a successful turn', async () => {
    await assert.rejects(stream(chunk('First sentence.')));
});
test('done without text is not a successful turn', async () => {
    await assert.rejects(stream(chunk('   ') + done));
});
test('a damaged event cannot silently drop a sentence', async () => {
    await assert.rejects(stream(chunk('First') + 'data: {bad}\n\n' + done));
});

for (const partial of [false, true]) {
    test('LLM fallback ' + (partial ? 'never appends a second answer after partial output' : 'works before first token'), async () => {
        let attempts = 0;
        async function* generateContentStream() {
            if (++attempts === 1) {
                if (partial) yield { text: 'Partial' };
                throw new Error('Connection closed');
            }
            yield { text: 'Fresh answer' };
        }
        const { generateStructuredResponseStream } = service('llm', {
            dotenv: { config() {} },
            '@google/genai': { GoogleGenAI: class { models = { generateContentStream }; } },
        });
        const chunks = [];
        const result = generateStructuredResponseStream('Where?', 'Here.', [], c => chunks.push(c));
        if (partial) {
            await assert.rejects(result);
            assert.deepEqual(chunks, ['Partial']);
            assert.equal(attempts, 1);
        } else {
            assert.equal((await result).answerText, 'Fresh answer');
            assert.deepEqual(chunks, ['Fresh answer']);
        }
    });
}

// Test the published prompt and the renderer against the same response contract.
// Render the first frame with real React; no browser, model or keys required.
const { getModePrompt } = service('prompts');
const characters = ['Anna', 'Ben'].map(name => ({name, description: 'Sailor', traits: {}}));
const promptFor = mode => getModePrompt(mode, {bookTitle: 'Crossing', characters, character: characters[0]});

function render(mode, content) {
    const name = mode + 'StreamRenderer';
    const Component = source('components/chat/' + name + '.tsx', { 'react-markdown': ReactMarkdown })[name];
    return renderToStaticMarkup(createElement(Component, {content, characterName: 'Anna'}));
}

test('Multi-POV produces two selectable perspectives, including prior-format answers', () => {
    assert.match(promptFor('multi_pov'), /^### POV: /m);
    for (const heading of [name => '### POV: ' + name, name => "### Through " + name + "'s Eyes"]) {
        const html = render('MultiPov', heading('Anna') + '\nI left.\n\n' + heading('Ben') + '\nI stayed.');
        assert.match(html, />Anna<\/button>/);
        assert.match(html, />Ben<\/button>/);
        assert.match(html, /I left\./);
        assert.doesNotMatch(html, /I stayed\./);
    }
});
test('Motive exposes both the motive and its textual support', () => {
    const prompt = promptFor('motive_decoder');
    for (const field of ['### PSYCH PROFILE', 'Core Motivation:', 'Traits:', '### EVIDENCE', 'Claim:', 'Support:', 'Strength:']) {
        assert.ok(prompt.includes(field), 'Motive prompt missing ' + field);
    }
    const html = render('Motive', '### PSYCH PROFILE\nCore Motivation: Find shelter\nTraits: vigilant, brave\n\n### EVIDENCE\nClaim: She expected rain\nSupport: She packed an umbrella\nStrength: Strong');
    assert.match(html, /Find shelter/);
    assert.match(html, /She expected rain/);
    assert.match(html, /She packed an umbrella/);
    assert.doesNotMatch(html, /Core Motivation:/);
});
test('What-If separates canon and alternate text', () => {
    const prompt = promptFor('what_if');
    assert.match(prompt, /^### CANON$/m);
    assert.match(prompt, /^### ALTERNATE$/m);
    const html = render('WhatIf', '### CANON\nThe boat left.\n\n### ALTERNATE\nThe boat stayed.');
    assert.match(html, /The boat left\./);
    assert.match(html, /The boat stayed\./);
    assert.doesNotMatch(html, /CANON|ALTERNATE/);
});
for (const mode of ['Motive', 'MultiPov', 'WhatIf']) {
    test(mode + ' keeps a plain answer visible without special headers', () => {
        const html = render(mode, 'No passage describes the crossing.');
        assert.match(html, /No passage describes the crossing\./);
    });
}
