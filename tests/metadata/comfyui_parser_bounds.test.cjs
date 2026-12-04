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
    // 9007199254740991 は Number.MAX_SAFE_INTEGER。引用符化の対象外。
    const result = summarize({
        prompt: json({
            '1': { class_type: 'KSampler', inputs: { seed: 9007199254740991, steps: 20, cfg: 7.5, positive: ['2', 0] } },
            '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a prompt' } },
        }),
    });
    const rows = Object.fromEntries(result.grid.map(row => [row.key, row.value]));
    assert.equal(rows.Seed, '9007199254740991');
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
    // 14 段の 5 分岐を 'seed text' の空白連結で解いた結果。
    assert.equal(result.positive.length, 1);
    const text = result.positive[0].text;
    assert.equal(text.length, 62499);
    assert.equal(text.split(' ').every(word => word === 'seed' || word === 'text'), true);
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
    // 4000 → 8000 → ... → 64000 で止まる（次は 128000 で上限を超える）。
    assert.equal(positive.length, 64000);
    assert.equal(/^x+$/.test(positive), true);
});

test('an apostrophe inside a value does not stop the settings split', () => {
    const rows = a1111GridRows("Steps: 20, Sampler: Euler, Hires prompt: it's a cat, Hires steps: 10, CFG scale: 7");
    assert.deepEqual(rows.map(row => row.key), ['Steps', 'Sampler', 'Hires prompt', 'Hires steps', 'CFG scale']);
    assert.equal(rows[2].value, "it's a cat");
    assert.equal(rows[3].value, '10');
    // 単一引用符で囲まれた値の中のカンマは一体のまま。
    const quoted = a1111GridRows("Steps: 20, Hires prompt: 'a, b', CFG scale: 7");
    assert.deepEqual(quoted.map(row => row.key), ['Steps', 'Hires prompt', 'CFG scale']);
    assert.equal(quoted[1].value, "'a, b'");
});

test('an escaped double quote does not close the quoted value', () => {
    const rows = a1111GridRows('Steps: 20, Lora hashes: "a\\"b: h1, c: h2", CFG scale: 7');
    assert.deepEqual(rows.map(row => row.key), ['Steps', 'Lora hashes', 'CFG scale']);
    assert.equal(rows[1].value, '"a\\"b: h1, c: h2"');
});

test('UI-format loaders read the literal positive/negative from their widgets', () => {
    const cases = [
        {
            type: 'Efficient Loader',
            positiveSlot: 1,
            negativeSlot: 2,
            outputs: [
                { name: 'MODEL', slot_index: 0 },
                { name: 'CONDITIONING+', slot_index: 1 },
                { name: 'CONDITIONING-', slot_index: 2 },
                { name: 'LATENT', slot_index: 3 },
            ],
            widgets: ['model.safetensors', 'Baked VAE', -2, 'None', 1, 1, 'literal positive', 'literal negative',
                'none', 'comfy', 1024, 1024, 1],
        },
        {
            type: 'easy fullLoader',
            positiveSlot: 4,
            negativeSlot: 5,
            outputs: [
                { name: 'pipe', slot_index: 0 },
                { name: 'model', slot_index: 1 },
                { name: 'vae', slot_index: 2 },
                { name: 'clip', slot_index: 3 },
                { name: 'positive', slot_index: 4 },
                { name: 'negative', slot_index: 5 },
                { name: 'latent', slot_index: 6 },
            ],
            widgets: ['model.safetensors', 'Default', 'Baked VAE', -2, 'None', 1, 1, '512 x 512',
                512, 512, 'literal positive', 'none', 'comfy', 'literal negative', 'none', 'comfy', 1, false],
        },
    ];

    for (const item of cases) {
        const result = summarize({ workflow: {
            nodes: [
                { id: 1, type: item.type, widgets_values: item.widgets, inputs: [], outputs: item.outputs },
                {
                    id: 2,
                    type: 'KSampler',
                    widgets_values: [1, 'fixed', 20, 5, 'euler', 'normal', 1],
                    inputs: [{ name: 'positive', link: 1 }, { name: 'negative', link: 2 }],
                },
                { id: 3, type: 'SaveImage', inputs: [{ name: 'images', link: 3 }] },
            ],
            links: [
                [1, 1, item.positiveSlot, 2, 0, 'CONDITIONING'],
                [2, 1, item.negativeSlot, 2, 1, 'CONDITIONING'],
                [3, 2, 0, 3, 0, 'LATENT'],
            ],
        } });
        assert.deepEqual(result.positive.map(entry => entry.text), ['literal positive'], item.type);
        assert.deepEqual(result.negative.map(entry => entry.text), ['literal negative'], item.type);
    }
});

test('a concatenation result is capped at the same length as a direct encoder', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'StringConcatenate', inputs: { string_a: 'y'.repeat(100000), string_b: '', delimiter: '' } },
        '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    } });
    const text = result.positive[0].text;
    assert.equal(text.length, 65536);
    assert.equal(/^y+$/.test(text), true, 'the concatenation content is kept');
});

test('a depth-limited result is not reused by a shallower path', () => {
    // positive 側は 16 段の鎖で、深さ上限 16 にちょうど達した位置の '1' が ''
    // になる。鎖の各段は 'tail' を持つので、打ち切られた結果がメモ化されると
    // negative 側（'1' へ直結）でも '' が返り、取得できる文字列が消える。
    const nodes = { '1': { class_type: 'Text Prompt (JPS)', inputs: { text: 'shared prompt' } } };
    let previous = '1';
    for (let level = 0; level < 16; level += 1) {
        const id = String(10 + level);
        nodes[id] = {
            class_type: 'StringConcatenate',
            inputs: { string_a: [previous, 0], string_b: 'tail', delimiter: ' ' },
        };
        previous = id;
    }
    nodes['50'] = { class_type: 'KSampler', inputs: { seed: 1, positive: [previous, 0], negative: ['1', 0] } };
    nodes['51'] = { class_type: 'SaveImage', inputs: { images: ['50', 0] } };

    const result = summarize({ prompt: nodes });
    assert.deepEqual(result.negative.map(entry => entry.text), ['shared prompt']);
    // positive は深さ上限で打ち切られ、'tail' 16 個（79 文字）になる。
    assert.equal(result.positive.length, 1);
    const truncated = result.positive[0].text;
    assert.equal(truncated, Array.from({ length: 16 }, () => 'tail').join(' '));
    assert.equal(truncated.length, 79);
});

test('a long fractional part does not hide a large integer', () => {
    // 小数部が 16 桁以上あっても、数値全体を 1 トークンとして読む。
    const result = summarize({
        prompt: '{"1":{"class_type":"KSampler","inputs":{"seed":9007199254740993,"cfg":0.123456789012345678,"positive":["2",0]}},'
            + '"2":{"class_type":"CLIPTextEncode","inputs":{"text":"a prompt"}}}',
    });
    assert.equal(result.grid.find(row => row.key === 'Seed').value, '9007199254740993');
    assert.equal(result.grid.find(row => row.key === 'CFG').value, '0.12345678901234568');
});

test('a UI-format seed linked to a value node reaches the grid', () => {
    const result = summarize({ workflow: {
        nodes: [
            { id: 1, type: 'PrimitiveInt', widgets_values: [424242], inputs: [] },
            {
                id: 2,
                type: 'KSampler',
                widgets_values: [7, 'fixed', 20, 5, 'euler', 'normal', 1],
                inputs: [
                    { name: 'seed', type: 'INT', link: 1 },
                    { name: 'positive', type: 'CONDITIONING', link: 2 },
                ],
            },
            { id: 3, type: 'CLIPTextEncode', widgets_values: ['a prompt'], inputs: [] },
            { id: 4, type: 'SaveImage', inputs: [{ name: 'images', link: 3 }] },
        ],
        links: [
            [1, 1, 0, 2, 0, 'INT'],
            [2, 3, 0, 2, 1, 'CONDITIONING'],
            [3, 2, 0, 4, 0, 'LATENT'],
        ],
    } });
    // ウィジェット値（リンク作成時の控え）ではなく、リンク先の値を使う。
    assert.equal(result.grid.find(row => row.key === 'Seed').value, '424242');
});

test('a merged value graph is bounded by the shared scalar budget', () => {
    // 値を持たない上流へ、深さ 7 の菱形で 40 本のサンプラーが合流する。
    // メモ化が無いと 1 サンプラーあたり 2^7 回たどり、共有予算（2000）を
    // 使い切る。壁時計ではなく、その上限に当たったかで判定する。
    const nodes = { '1': { class_type: 'Note', inputs: { note: 'no numeric value here' } } };
    let previous = '1';
    for (let level = 0; level < 7; level += 1) {
        const id = String(10 + level);
        nodes[id] = {
            class_type: 'PrimitiveFloat',
            inputs: { a: [previous, 0], b: [previous, 0] },
        };
        previous = id;
    }
    nodes['900'] = { class_type: 'CLIPTextEncode', inputs: { text: 'shared positive' } };
    for (let index = 0; index < 40; index += 1) {
        const samplerId = String(100 + index);
        nodes[samplerId] = {
            class_type: 'KSampler',
            inputs: { seed: [previous, 0], steps: 20, positive: ['900', 0] },
        };
        nodes[String(200 + index)] = { class_type: 'SaveImage', inputs: { images: [samplerId, 0] } };
    }

    const result = summarize({ prompt: nodes });
    // 値は無いので Seed 行は出ないが、探索は予算内で終わる。
    assert.equal(result.grid.some(row => row.key === 'Seed'), false);
    assert.equal(result.limited, false, 'the shared budget is not exhausted');
});

test('a zeroed branch does not hide the same encoder reached directly', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'shared prompt' } },
        '2': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['1', 0] } },
        '3': {
            class_type: 'ConditioningCombine',
            inputs: { conditioning_1: ['1', 0], conditioning_2: ['2', 0] },
        },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(result.positive.map(entry => entry.text), ['shared prompt']);
    assert.equal(
        result.unconnected.some(entry => entry.text === 'shared prompt' && /ConditioningZeroOut/.test(entry.label)),
        true,
        'the zeroed path stays visible as such'
    );
});

test('a graph whose text is cut short reports the limit', () => {
    // 深さ上限に当たる鎖（16 段）で本文が欠ける。
    const nodes = { '1': { class_type: 'Text Prompt (JPS)', inputs: { text: 'shared prompt' } } };
    let previous = '1';
    for (let level = 0; level < 16; level += 1) {
        const id = String(10 + level);
        nodes[id] = { class_type: 'StringConcatenate', inputs: { string_a: [previous, 0], string_b: 'tail', delimiter: ' ' } };
        previous = id;
    }
    nodes['50'] = { class_type: 'KSampler', inputs: { seed: 1, positive: [previous, 0], negative: ['1', 0] } };
    nodes['51'] = { class_type: 'SaveImage', inputs: { images: ['50', 0] } };

    const result = summarize({ prompt: nodes });
    assert.equal(result.limited, true, 'a truncated resolution is reported as limited');
});

test('a long literal from a direct encoder is kept in full', () => {
    const literal = 'p'.repeat(70000);
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: literal } },
        '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    } });
    // 直接書かれた本文は切り詰めない（表示側が上限を当て、コピーは全文）。
    assert.equal(result.positive[0].text.length, 70000);
});

test('a loader literal follows the verified output slot, not the consumer name', () => {
    // Efficient Loader の負側出力（slot 2）をサンプラーの positive へ繋ぐ。
    const result = summarize({ prompt: {
        '1': {
            class_type: 'Efficient Loader',
            inputs: { ckpt_name: 'model.safetensors', positive: 'loader positive', negative: 'loader negative' },
        },
        '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 2] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    } });
    assert.deepEqual(result.positive.map(entry => entry.text), ['loader negative']);
});

test('a widget value is used when the linked input cannot be resolved', () => {
    // seed は、値を持たないノードへリンクされている（ウィジェットは 7）。
    const result = summarize({ workflow: {
        nodes: [
            { id: 1, type: 'VAEDecode', inputs: [] },
            {
                id: 2,
                type: 'KSampler',
                widgets_values: [7, 'fixed', 20, 5, 'euler', 'normal', 1],
                inputs: [
                    { name: 'seed', type: 'INT', link: 1 },
                    { name: 'positive', type: 'CONDITIONING', link: 2 },
                ],
            },
            { id: 3, type: 'CLIPTextEncode', widgets_values: ['a prompt'], inputs: [] },
            { id: 4, type: 'SaveImage', inputs: [{ name: 'images', link: 3 }] },
        ],
        links: [
            [1, 1, 0, 2, 0, 'INT'],
            [2, 3, 0, 2, 1, 'CONDITIONING'],
            [3, 2, 0, 4, 0, 'LATENT'],
        ],
    } });
    assert.equal(result.grid.find(row => row.key === 'Seed').value, '7', 'the widget value is the fallback');
});
