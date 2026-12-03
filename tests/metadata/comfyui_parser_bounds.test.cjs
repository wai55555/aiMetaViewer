/*
 * ComfyUI parser hardening: number fidelity, loader literals, linked values,
 * quoted settings and bounded text resolution.
 *
 * These cases pin behaviour that used to depend on JSON number precision, on
 * link-order guesses, on a quote-blind settings split, and on unbounded
 * recursive text resolution.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { summarize, a1111GridRows } = require('../../extension/comfyui_parser.js');

function json(value) {
    return JSON.stringify(value);
}

test('a seed above the safe-integer range keeps every digit', () => {
    const result = summarize({
        prompt: '{"1":{"class_type":"KSampler","inputs":{"seed":9007199254740993,"positive":["2",0]}},'
            + '"2":{"class_type":"CLIPTextEncode","inputs":{"text":"a prompt"}}}',
    });
    const seed = result.grid.find(row => row.key === 'Seed');
    assert.ok(seed, 'the seed row is rendered');
    assert.equal(seed.value, '9007199254740993');
});

test('a negative seed keeps its sign and digits', () => {
    const result = summarize({
        prompt: '{"1":{"class_type":"KSampler","inputs":{"seed":-9007199254740993,"positive":["2",0]}},'
            + '"2":{"class_type":"CLIPTextEncode","inputs":{"text":"a prompt"}}}',
    });
    assert.equal(result.grid.find(row => row.key === 'Seed').value, '-9007199254740993');
});

test('safe integers and floats inside the same graph are untouched', () => {
    const result = summarize({
        prompt: json({
            '1': { class_type: 'KSampler', inputs: { seed: 9007199254740992, steps: 20, cfg: 7.5, positive: ['2', 0] } },
            '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a prompt' } },
        }),
    });
    const rows = Object.fromEntries(result.grid.map(row => [row.key, row.value]));
    assert.equal(rows.Seed, '9007199254740992');
    assert.equal(rows.Steps, '20');
    assert.equal(rows.CFG, '7.5');
});

test('Efficient Loader literal positive/negative are read as prompts', () => {
    const result = summarize({
        prompt: {
            '1': {
                class_type: 'Efficient Loader',
                inputs: { ckpt_name: 'model.safetensors', positive: 'a red fox', negative: 'blurry' },
            },
            '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 1], negative: ['1', 2] } },
            '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
    });
    assert.deepEqual(result.positive.map(entry => entry.text), ['a red fox']);
    assert.deepEqual(result.negative.map(entry => entry.text), ['blurry']);
});

test('easy fullLoader literal positive/negative are read as prompts', () => {
    const result = summarize({
        prompt: {
            '1': {
                class_type: 'easy fullLoader',
                inputs: { ckpt_name: 'model.safetensors', positive: 'a grey wolf', negative: 'noise' },
            },
            '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 4], negative: ['1', 5] } },
            '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
    });
    assert.deepEqual(result.positive.map(entry => entry.text), ['a grey wolf']);
    assert.deepEqual(result.negative.map(entry => entry.text), ['noise']);
});

test('a loader literal is not reused for the opposite port', () => {
    const result = summarize({
        prompt: {
            '1': { class_type: 'Efficient Loader', inputs: { positive: 'only positive text' } },
            '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 1], negative: ['1', 2] } },
            '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
    });
    assert.deepEqual(result.positive.map(entry => entry.text), ['only positive text']);
    assert.deepEqual(result.negative, []);
});

test('a seed passed through a link to a value node is shown in the grid', () => {
    const result = summarize({
        prompt: {
            '1': { class_type: 'PrimitiveInt', inputs: { value: 424242 } },
            '2': {
                class_type: 'KSampler',
                inputs: { seed: ['1', 0], steps: 20, positive: ['3', 0], negative: ['4', 0] },
            },
            '3': { class_type: 'CLIPTextEncode', inputs: { text: 'positive text' } },
            '4': { class_type: 'CLIPTextEncode', inputs: { text: 'negative text' } },
            '5': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
    });
    assert.equal(result.grid.find(row => row.key === 'Seed').value, '424242');
});

test('a linked seed keeps the digits of a large value node', () => {
    const result = summarize({
        prompt: '{"1":{"class_type":"PrimitiveInt","inputs":{"value":9007199254740993}},'
            + '"2":{"class_type":"KSampler","inputs":{"seed":["1",0],"positive":["3",0],"negative":["4",0]}},'
            + '"3":{"class_type":"CLIPTextEncode","inputs":{"text":"positive text"}},'
            + '"4":{"class_type":"CLIPTextEncode","inputs":{"text":"negative text"}},'
            + '"5":{"class_type":"SaveImage","inputs":{"images":["2",0]}}}',
    });
    assert.equal(result.grid.find(row => row.key === 'Seed').value, '9007199254740993');
});

test('A1111 settings keep a quoted comma list on one row', () => {
    const rows = a1111GridRows('Steps: 20, Sampler: euler, Lora hashes: "a: h1, b: h2", CFG scale: 7');
    assert.deepEqual(rows.map(row => row.key), ['Steps', 'Sampler', 'Lora hashes', 'CFG scale']);
    assert.equal(rows[2].value, '"a: h1, b: h2"');
});

test('A1111 settings still split unquoted fields', () => {
    const rows = a1111GridRows('Steps: 20, Sampler: euler, CFG scale: 7, Seed: 1, Size: 512x512');
    assert.deepEqual(rows.map(row => row.key), ['Steps', 'Sampler', 'CFG scale', 'Seed', 'Size']);
    assert.equal(rows[4].value, '512 × 512');
});

test('a repeated concatenation graph resolves in bounded time', () => {
    // Every level fans the same subtree into five inputs, so an unmemoised
    // resolver would evaluate 5^14 nodes. The bound is far above the real cost
    // of a memoised pass and far below the cost of the unmemoised one.
    const nodes = {
        '0': { class_type: 'Text Prompt (JPS)', inputs: { text: 'seed text' } },
    };
    let previous = '0';
    for (let level = 1; level <= 14; level += 1) {
        nodes[String(level)] = {
            class_type: 'Text Concatenate (JPS)',
            inputs: {
                delimiter: 'space',
                text1: [previous, 0],
                text2: [previous, 0],
                text3: [previous, 0],
                text4: [previous, 0],
                text5: [previous, 0],
            },
        };
        previous = String(level);
    }
    nodes['100'] = { class_type: 'CLIPTextEncode', inputs: { text: [previous, 0] } };
    nodes['101'] = {
        class_type: 'KSampler',
        inputs: { seed: 1, positive: ['100', 0], negative: ['100', 0] },
    };
    nodes['102'] = { class_type: 'SaveImage', inputs: { images: ['101', 0] } };

    const started = Date.now();
    const result = summarize({ prompt: nodes });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `resolution took ${elapsed}ms`);
    assert.equal(result.positive.length >= 1, true);
});

test('concatenated text stays under the rendering bound', () => {
    const chunk = 'x'.repeat(4000);
    const nodes = {
        '0': { class_type: 'Text Prompt (JPS)', inputs: { text: chunk } },
    };
    let previous = '0';
    for (let level = 1; level <= 8; level += 1) {
        nodes[String(level)] = {
            class_type: 'StringConcatenate',
            inputs: { string_a: [previous, 0], string_b: [previous, 0], delimiter: '' },
        };
        previous = String(level);
    }
    nodes['100'] = { class_type: 'CLIPTextEncode', inputs: { text: [previous, 0] } };
    nodes['101'] = {
        class_type: 'KSampler',
        inputs: { seed: 1, positive: ['100', 0], negative: ['100', 0] },
    };
    nodes['102'] = { class_type: 'SaveImage', inputs: { images: ['101', 0] } };

    const result = summarize({ prompt: nodes });
    const positive = result.positive[0].text;
    assert.equal(positive.length <= 65536, true, `resolved text is ${positive.length} characters`);
});
