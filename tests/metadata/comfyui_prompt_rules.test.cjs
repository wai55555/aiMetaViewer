/*
 * ComfyUI の pos/neg 抽出規則（Comfyroll の連結・条件付け結合・テンプレート・
 * 複数サンプラーの段階ラベル）。
 *
 * 期待値は実装側で決めた裏取り結果に基づく:
 *  - CR Combine Prompt: part1..part4 を separator（既定 ','）で連結
 *    （nodes/nodes_core.py の CR_CombinePrompt）。
 *  - CR Text Concatenate: text1 + separator + text2。text1/text2 は forceInput
 *    なので widget は separator のみ（nodes/nodes_utils_text.py）。
 *  - ConditioningConcat / ConditioningCombine / ImpactConcatConditionings は
 *    入力順に区切りなしで連結する。
 *  - DPRandomGenerator はテンプレートであり生成文ではない。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const ComfyUIParser = require('../../extension/comfyui_parser.js');

const summarize = ComfyUIParser.summarize;

function texts(entries) {
    return Array.from(entries || [], entry => entry.text);
}

function labels(entries) {
    return Array.from(entries || [], entry => entry.label);
}

/* ------------------------------------------------------- D-A1: CR の連結 */

test('CR Combine Prompt joins its parts with the default separator', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: 'a', part2: 'b', part3: 'c', part4: 'd' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['a,b,c,d']);
});

test('CR Combine Prompt notes a missing part instead of dropping the text', () => {
    const result = summarize({ prompt: {
        // part3 は空リテラル（キーとして存在する）ので欠け。
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: 'a', part2: 'b', part3: '', part4: 'd', separator: ' / ' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['a / b / d']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
});

test('CR Combine Prompt shows nothing when every part is missing', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: '', part2: '' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), []);
});

test('CR Text Concatenate joins two linked texts with its separator', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'PrimitiveString', inputs: { value: 'first' } },
        '2': { class_type: 'PrimitiveString', inputs: { value: 'second' } },
        '3': { class_type: 'CR Text Concatenate', inputs: { text1: ['1', 0], text2: ['2', 0], separator: ' + ' } },
        '4': { class_type: 'CLIPTextEncode', inputs: { text: ['3', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['first + second']);
});

test('CR Text Concatenate with one unconnected input is noted as incomplete', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'PrimitiveString', inputs: { value: 'only' } },
        // text2 はキーとして存在するが未接続。
        '3': { class_type: 'CR Text Concatenate', inputs: { text1: ['1', 0], text2: null } },
        '4': { class_type: 'CLIPTextEncode', inputs: { text: ['3', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['only']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
});

test('CR nodes read their widgets in UI workflow format', () => {
    // CR Combine Prompt: part1..part4 + separator の順に widget が並ぶ。
    const combine = summarize({ workflow: {
        nodes: [
            { id: 1, type: 'CR Combine Prompt', widgets_values: ['ui-a', 'ui-b', 'ui-c', 'ui-d', ' | '], inputs: [] },
            { id: 2, type: 'CLIPTextEncode', widgets_values: [''], inputs: [{ name: 'text', link: 1 }] },
            { id: 3, type: 'KSampler', widgets_values: [1], inputs: [{ name: 'positive', link: 2 }] },
            { id: 4, type: 'SaveImage', widgets_values: ['x'], inputs: [{ name: 'images', link: 3 }] },
        ],
        links: [
            [1, 1, 0, 2, 0, 'STRING'],
            [2, 2, 0, 3, 0, 'CONDITIONING'],
            [3, 3, 0, 4, 0, 'LATENT'],
        ],
    } });
    assert.deepEqual(texts(combine.positive), ['ui-a | ui-b | ui-c | ui-d']);

    // CR Text Concatenate: widget は separator のみ（text1/text2 は forceInput）。
    const concat = summarize({ workflow: {
        nodes: [
            { id: 1, type: 'PrimitiveString', widgets_values: ['left'], inputs: [] },
            { id: 2, type: 'PrimitiveString', widgets_values: ['right'], inputs: [] },
            { id: 3, type: 'CR Text Concatenate', widgets_values: ['-'], inputs: [{ name: 'text1', link: 1 }, { name: 'text2', link: 2 }] },
            { id: 4, type: 'CLIPTextEncode', widgets_values: [''], inputs: [{ name: 'text', link: 3 }] },
            { id: 5, type: 'KSampler', widgets_values: [1], inputs: [{ name: 'positive', link: 4 }] },
            { id: 6, type: 'SaveImage', widgets_values: ['x'], inputs: [{ name: 'images', link: 5 }] },
        ],
        links: [
            [1, 1, 0, 3, 0, 'STRING'],
            [2, 2, 0, 3, 1, 'STRING'],
            [3, 3, 0, 4, 0, 'STRING'],
            [4, 4, 0, 5, 0, 'CONDITIONING'],
            [5, 5, 0, 6, 0, 'LATENT'],
        ],
    } });
    assert.deepEqual(texts(concat.positive), ['left-right']);
});

/* -------------------------------------------------- D-A2: 条件付けの結合 */

test('ConditioningConcat joins both sides without a separator', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'first part' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'second part' } },
        '3': { class_type: 'ConditioningConcat', inputs: { conditioning_to: ['1', 0], conditioning_from: ['2', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['first partsecond part']);
});

test('a combine with an unresolved input falls back to a parts listing', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'resolved part' } },
        // conditioning_2 は存在するが未接続。
        '3': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['1', 0], conditioning_2: null } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['resolved part']);
    assert.match(labels(result.positive)[0], /\(parts\)$/);
});

test('a combine with a zeroed input lists parts and keeps the zeroed text unconnected', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'kept part' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'discarded part' } },
        '3': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['2', 0] } },
        '4': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['1', 0], conditioning_2: ['3', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['kept part']);
    assert.match(labels(result.positive)[0], /\(parts\)$/);
    assert.equal(
        result.unconnected.some(entry => entry.text === 'discarded part' && /ConditioningZeroOut/.test(entry.label)),
        true,
        'the zeroed branch stays visible as such'
    );
});

/* --------------------------------------------------- D-A6: テンプレート */

test('DPRandomGenerator is a template, not a generated prompt', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'DPRandomGenerator', inputs: { text: '{artist}, {quality}' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), [], 'the template is not a prompt');
    assert.deepEqual(labels(result.unattributed), ['DPRandomGenerator (template)']);
    assert.deepEqual(texts(result.unattributed), ['{artist}, {quality}']);
});

test('a template inside a concat is a missing part and is noted', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'DPRandomGenerator', inputs: { text: 'template text' } },
        '2': { class_type: 'CR Combine Prompt', inputs: { part1: ['1', 0], part2: 'literal part' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: ['2', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['literal part']);
    assert.match(labels(result.positive)[0], /\(incomplete, template\)$/);
    assert.deepEqual(labels(result.unattributed), ['DPRandomGenerator (template)']);
});

/* --------------------------------------------- D-A4: 複数サンプラーの段階 */

test('multiple samplers with different prompts get a stage label', () => {
    // 多段生成: 2 つのサンプラーが同じ出力の祖先に並ぶ。
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'stage one' } },
        '2': { class_type: 'KSampler', inputs: { seed: 1, steps: 20, positive: ['1', 0] } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'stage two' } },
        '4': { class_type: 'KSampler', inputs: { seed: 2, steps: 20, positive: ['3', 0], latent_image: ['2', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive).sort(), ['stage one', 'stage two']);
    assert.deepEqual(labels(result.positive).sort(), ['KSampler #2', 'KSampler #4']);
});

test('multiple samplers with the same prompt stay a single entry', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'shared prompt' } },
        '2': { class_type: 'KSampler', inputs: { seed: 1, steps: 20, positive: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 2, steps: 20, positive: ['1', 0], latent_image: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['shared prompt']);
    assert.equal(labels(result.positive).length, 1);
    assert.equal(/KSampler #/.test(labels(result.positive)[0]), false, 'no stage label when they agree');
});

/* --------------------------------------- 未接続テキストは positive に混ざらない */

test('text that no sampler port reaches stays unconnected', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'orphan prompt' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'used prompt' } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['used prompt']);
    assert.deepEqual(texts(result.unconnected), ['orphan prompt']);
});

/* ------------------------------------- 結合の再帰・予算（例外を投げない） */

function samplerWithPositive(positiveLink, extra = {}) {
    return {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'body' } },
        '2': { class_type: 'ConditioningConcat', inputs: positiveLink },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
        ...extra,
    };
}

test('a self-referencing combine returns without throwing and is marked limited', () => {
    const result = summarize({ prompt: {
        '2': { class_type: 'ConditioningConcat', inputs: { conditioning_to: ['2', 0], conditioning_from: ['2', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), []);
    assert.equal(result.limited, true);
});

test('a mutually recursive combine keeps the resolved part instead of throwing', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'ConditioningConcat', inputs: { conditioning_to: ['2', 0], conditioning_from: ['3', 0] } },
        '2': { class_type: 'ConditioningConcat', inputs: { conditioning_to: ['1', 0], conditioning_from: ['3', 0] } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'hello' } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['hellohello']);
    assert.equal(result.limited, true);
});

test('a long combine chain stops at the nesting limit instead of recursing forever', () => {
    const prompt = { '0': { class_type: 'CLIPTextEncode', inputs: { text: 'q' } } };
    for (let index = 1; index <= 40; index += 1) {
        prompt[String(index)] = {
            class_type: 'ConditioningConcat',
            inputs: {
                conditioning_to: [index === 1 ? '0' : String(index - 1), 0],
                conditioning_from: ['0', 0],
            },
        };
    }
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['40', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    assert.equal(result.limited, true);
    assert.equal(result.positive.length, 1);
    // 途中までの連結を返す（何も出さないより部分結果を優先する）。
    assert.ok(texts(result.positive)[0].length > 0);
});

test('repeated diamond reuse stays bounded by the resolved text limit', () => {
    const prompt = { '0': { class_type: 'CLIPTextEncode', inputs: { text: 'p' } } };
    for (let index = 1; index <= 20; index += 1) {
        const source = index === 1 ? '0' : String(index - 1);
        prompt[String(index)] = {
            class_type: 'ConditioningCombine',
            inputs: { conditioning_1: [source, 0], conditioning_2: [source, 0] },
        };
    }
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['20', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    const text = texts(result.positive)[0] || '';
    assert.ok(text.length > 0 && text.length <= 65536, `bounded: ${text.length}`);
    // 長さ上限か作業予算のどちらかで打ち切られ、部分結果＋limited で返る。
    assert.match(labels(result.positive)[0], /\((?:incomplete|parts)\)$/);
    assert.equal(result.limited, true);
});

test('a nesting-limited diamond subtree does not starve later combine parts', () => {
    // 入れ子上限で打ち切られる深いダイヤモンドを先に評価しても、後続の部品が
    // 作業予算の枯渇で消えない（切り方は残り段数で決まるため再評価しない）。
    const prompt = { base: { class_type: 'CLIPTextEncode', inputs: { text: 'p' } } };
    let previous = 'base';
    for (let index = 1; index <= 40; index += 1) {
        prompt[`d${index}`] = {
            class_type: 'ConditioningCombine',
            inputs: { conditioning_1: [previous, 0], conditioning_2: [previous, 0] },
        };
        previous = `d${index}`;
    }
    prompt.after = { class_type: 'CLIPTextEncode', inputs: { text: 'after prompt' } };
    prompt.top = {
        class_type: 'ConditioningCombine',
        inputs: { conditioning_1: ['d40', 0], conditioning_2: ['after', 0] },
    };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const started = Date.now();
    const result = summarize({ prompt });
    const elapsed = Date.now() - started;
    assert.deepEqual(texts(result.positive), ['after prompt']);
    assert.ok(elapsed < 2000, `elapsed ${elapsed}ms`);
});

/* ------------------------------------------- D-A2 の細部（空・欠け・注記） */

test('an empty encoder inside a combine is concatenated as empty, not as parts', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'first' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
        '3': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['1', 0], conditioning_2: ['2', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['first']);
    assert.equal(/\(parts\)/.test(labels(result.positive)[0]), false);
});

test('a combine whose required input is missing degrades to a parts listing', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'only' } },
        '3': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['1', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['only']);
    assert.match(labels(result.positive)[0], /\(parts\)$/);
});

test('a zeroed combine keeps the parts visible but not as an effective prompt', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'aaa' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'bbb' } },
        '3': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['1', 0], conditioning_2: ['2', 0] } },
        '4': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['3', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.positive), []);
    assert.deepEqual(texts(result.unconnected), ['aaabbb']);
});

test('an inner note merges into the parts listing as one parenthesised suffix', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: 'x', part2: '' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['2', 0] } },
        '4': { class_type: 'ConditioningConcat', inputs: { conditioning_to: ['2', 0], conditioning_from: ['3', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['x']);
    assert.match(labels(result.positive)[0], /^CLIPTextEncode \(incomplete, parts\)$/);
});

test('a template mixed into a combine adds the template note to the parts listing', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'DPRandomGenerator', inputs: { text: '{t}' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'body' } },
        '3': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['2', 0], conditioning_2: ['1', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['body']);
    assert.match(labels(result.positive)[0], /\(parts, template\)$/);
    assert.deepEqual(texts(result.unattributed), ['{t}']);
});

test('a template behind an empty combine part is noted on the joined entry', () => {
    // 空の部品の先にテンプレートがある場合も連結は成功するが、その事実は
    // 連結結果の注記に残る（テンプレート自体は帰属不明側に残る）。
    const result = summarize({ prompt: {
        e1: { class_type: 'CLIPTextEncode', inputs: { text: 'first' } },
        tpl: { class_type: 'DPRandomGenerator', inputs: { text: '{artist}, {quality}' } },
        e2: { class_type: 'CLIPTextEncode', inputs: { text: ['tpl', 0] } },
        comb: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['e1', 0], conditioning_2: ['e2', 0] } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['comb', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['first']);
    assert.match(labels(result.positive)[0], /\(template\)$/);
    assert.deepEqual(texts(result.unattributed), ['{artist}, {quality}']);
});

test('an annotated empty combine part keeps its note on the joined entry', () => {
    // 部品のエンコーダが更にエンコーダ経由でテンプレートを指す空の部品でも、
    // 連結結果の注記にテンプレートであることが残る。
    const result = summarize({ prompt: {
        e1: { class_type: 'CLIPTextEncode', inputs: { text: 'first' } },
        tpl: { class_type: 'DPRandomGenerator', inputs: { text: '{t}' } },
        inner: { class_type: 'CLIPTextEncode', inputs: { text: ['tpl', 0] } },
        e2: { class_type: 'CLIPTextEncode', inputs: { text: ['inner', 0] } },
        comb: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['e1', 0], conditioning_2: ['e2', 0] } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['comb', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['first']);
    assert.match(labels(result.positive)[0], /\(template\)$/);
    assert.deepEqual(texts(result.unattributed), ['{t}']);
});

/* --------------------------------- 区切りの三状態（無し・空・解決不能） */

function crConcat(separatorInput, widgets = {}) {
    return { prompt: {
        '1': { class_type: 'PrimitiveString', inputs: { value: 'a' } },
        '2': { class_type: 'PrimitiveString', inputs: { value: 'b' } },
        '3': { class_type: 'CR Text Concatenate', inputs: { text1: ['1', 0], text2: ['2', 0], ...separatorInput, ...widgets } },
        '4': { class_type: 'CLIPTextEncode', inputs: { text: ['3', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } };
}

test('a missing separator input falls back to the node default', () => {
    const result = summarize(crConcat({}));
    assert.deepEqual(texts(result.positive), ['ab']);
    assert.equal(/\(incomplete\)/.test(labels(result.positive)[0]), false);
});

test('a separator that resolves to empty keeps the parts glued without a note', () => {
    const result = summarize(crConcat({ separator: '' }));
    assert.deepEqual(texts(result.positive), ['ab']);
    assert.equal(/\(incomplete\)/.test(labels(result.positive)[0]), false);
});

test('a separator whose link cannot be resolved is a missing part', () => {
    const result = summarize(crConcat({ separator: ['99', 0] }));
    assert.deepEqual(texts(result.positive), ['ab']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
});

test('a separator provided by a linked node is read from the link', () => {
    const graph = crConcat({ separator: ['7', 0] });
    graph.prompt['7'] = { class_type: 'PrimitiveString', inputs: { value: ' / ' } };
    const result = summarize(graph);
    assert.deepEqual(texts(result.positive), ['a / b']);
});

test('part boundaries keep their spaces (no trimming at the join)', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: ' a ', part2: 'b', separator: '|' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), [' a |b']);
});

/* ------------------------------- workflow（UI）形式の結合と未接続スロット */

function uiWorkflow(nodes, links) {
    return { workflow: { nodes, links } };
}

test('a workflow-format combine joins its inputs in input order', () => {
    const result = summarize(uiWorkflow([
        { id: 1, type: 'CLIPTextEncode', widgets_values: ['first'], inputs: [] },
        { id: 2, type: 'CLIPTextEncode', widgets_values: ['second'], inputs: [] },
        { id: 3, type: 'ConditioningConcat', inputs: [{ name: 'conditioning_to', link: 1 }, { name: 'conditioning_from', link: 2 }] },
        { id: 4, type: 'KSampler', widgets_values: [1, 'fixed', 20, 5, 'euler', 'normal', 1], inputs: [{ name: 'positive', link: 3 }] },
        { id: 5, type: 'SaveImage', inputs: [{ name: 'images', link: 4 }] },
    ], [
        [1, 1, 0, 3, 0, 'CONDITIONING'],
        [2, 2, 0, 3, 1, 'CONDITIONING'],
        [3, 3, 0, 4, 0, 'CONDITIONING'],
        [4, 4, 0, 5, 0, 'IMAGE'],
    ]));
    assert.deepEqual(texts(result.positive), ['firstsecond']);
});

test('a workflow-format combine with a link:null slot degrades to parts', () => {
    const result = summarize(uiWorkflow([
        { id: 1, type: 'CLIPTextEncode', widgets_values: ['first'], inputs: [] },
        { id: 3, type: 'ConditioningConcat', inputs: [{ name: 'conditioning_to', link: 1 }, { name: 'conditioning_from', link: null }] },
        { id: 4, type: 'KSampler', widgets_values: [1, 'fixed', 20, 5, 'euler', 'normal', 1], inputs: [{ name: 'positive', link: 3 }] },
        { id: 5, type: 'SaveImage', inputs: [{ name: 'images', link: 4 }] },
    ], [
        [1, 1, 0, 3, 0, 'CONDITIONING'],
        [3, 3, 0, 4, 0, 'CONDITIONING'],
        [4, 4, 0, 5, 0, 'IMAGE'],
    ]));
    assert.deepEqual(texts(result.positive), ['first']);
    assert.match(labels(result.positive)[0], /\(parts\)$/);
});

test('a workflow-format CR node counts a link:null slot as a missing part', () => {
    const result = summarize(uiWorkflow([
        { id: 1, type: 'CR Combine Prompt', widgets_values: ['a', 'b', '', '', ','], inputs: [{ name: 'part3', link: null }] },
        { id: 2, type: 'CLIPTextEncode', inputs: [{ name: 'text', link: 2 }] },
        { id: 3, type: 'KSampler', widgets_values: [1, 'fixed', 20, 5, 'euler', 'normal', 1], inputs: [{ name: 'positive', link: 3 }] },
        { id: 4, type: 'SaveImage', inputs: [{ name: 'images', link: 4 }] },
    ], [
        [2, 1, 0, 2, 0, 'STRING'],
        [3, 2, 0, 3, 0, 'CONDITIONING'],
        [4, 3, 0, 4, 0, 'IMAGE'],
    ]));
    assert.deepEqual(texts(result.positive), ['a,b']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
});

/* ------------------------------------------------ guider 鎖経由の結合 */

test('a combine reached through the guider chain is shown concatenated', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'guiderpos' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'guiderneg' } },
        '3': { class_type: 'ConditioningConcat', inputs: { conditioning_to: ['1', 0], conditioning_from: ['2', 0] } },
        '4': { class_type: 'BasicGuider', inputs: { model: ['9', 0], conditioning: ['3', 0] } },
        '5': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['8', 0], guider: ['4', 0], sampler: ['7', 0], sigmas: ['6', 0], latent_image: ['10', 0] } },
        '6': { class_type: 'BasicScheduler', inputs: { model: ['9', 0], scheduler: 'normal', steps: 20, denoise: 1 } },
        '7': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
        '8': { class_type: 'RandomNoise', inputs: { noise_seed: 7 } },
        '9': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'm.safetensors' } },
        '10': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
        '11': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['guiderposguiderneg']);
});

/* -------------------------------------- テンプレートと Unconnected の整合 */

test('a template used as a concatenation part is not repeated as plain text', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'DPRandomGenerator', inputs: { text: '{artist}, {quality}' } },
        '2': { class_type: 'CR Text Concatenate', inputs: { text1: ['1', 0], text2: ['3', 0], separator: ' ' } },
        '3': { class_type: 'PrimitiveString', inputs: { value: 'real' } },
        '4': { class_type: 'CLIPTextEncode', inputs: { text: ['2', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
        '7': { class_type: 'DPRandomGenerator', inputs: { text: 'orphan template' } },
    } });
    assert.deepEqual(texts(result.positive), ['real']);
    assert.match(labels(result.positive)[0], /\(incomplete, template\)$/);
    assert.deepEqual(texts(result.unattributed), ['{artist}, {quality}', 'orphan template']);
    assert.deepEqual(texts(result.unconnected), []);
});

test('an unconnected encoder pointing at a template surfaces the template once', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'DPRandomGenerator', inputs: { text: '{style}' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '4': { class_type: 'CLIPTextEncode', inputs: { text: 'used' } },
        '5': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['used']);
    assert.deepEqual(texts(result.unattributed), ['{style}']);
    assert.deepEqual(texts(result.unconnected), []);
});

/* ------------------------------------------------ 段階ラベルとリンク解決 */

test('stage labels are not attached to sampler outputs of a multi-output graph', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'one' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'two' } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 2, positive: ['2', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['3', 0] }, title: 'Out A' },
        '6': { class_type: 'SaveImage', inputs: { images: ['4', 0] }, title: 'Out B' },
    } });
    assert.deepEqual(labels(result.positive), ['Out A', 'Out B']);
});

test('same text with different notes does not steal the other sampler label', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'same' } },
        '2': { class_type: 'CR Combine Prompt', inputs: { part1: 'same', part2: '' } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 2, positive: ['2', 0], latent_image: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(labels(result.positive), ['CR Combine Prompt (incomplete)', 'CLIPTextEncode']);
});

test('scalar inputs linked with a different letter case still resolve', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'PrimitiveInt', inputs: { value: 12345 } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'x' } },
        '3': { class_type: 'KSampler', inputs: { SEED: ['1', 0], positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    const seed = Array.from(result.grid || []).find(item => item.key === 'Seed');
    assert.equal(seed && seed.value, '12345');
});

test('a memoised node does not inherit notes from another resolution', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: 'a', part2: '' } },
        '2': { class_type: 'CR Text Concatenate', inputs: { text1: ['1', 0], text2: ['3', 0], separator: ' ' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'b' } },
        '4': { class_type: 'CR Text Concatenate', inputs: { text1: ['3', 0], text2: ['3', 0], separator: '-' } },
        '5': { class_type: 'CLIPTextEncode', inputs: { text: ['2', 0] } },
        '6': { class_type: 'CLIPTextEncode', inputs: { text: ['4', 0] } },
        '7': { class_type: 'KSampler', inputs: { seed: 1, positive: ['5', 0], negative: ['6', 0] } },
        '8': { class_type: 'SaveImage', inputs: { images: ['7', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['a b']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
    assert.deepEqual(texts(result.negative), ['b-b']);
    assert.equal(/\(incomplete\)/.test(labels(result.negative)[0]), false);
});

/* ------------------------------- 注記の引き継ぎとメモの範囲（追加規則） */

test('a resolved combine keeps the notes of its parts', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: 'x', part2: '' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'y' } },
        '4': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['2', 0], conditioning_2: ['3', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['xy']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
});

test('a node resolved inside another keeps its own note when shown alone', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: 'a', part2: '' } },
        '2': { class_type: 'CR Combine Prompt', inputs: { part1: 'b', part2: '' } },
        '3': { class_type: 'CR Text Concatenate', inputs: { text1: ['1', 0], text2: ['2', 0], separator: ' ' } },
        '4': { class_type: 'CLIPTextEncode', inputs: { text: ['3', 0] } },
        '5': { class_type: 'CLIPTextEncode', inputs: { text: ['2', 0] } },
        '6': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0], negative: ['5', 0] } },
        '7': { class_type: 'SaveImage', inputs: { images: ['6', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['a b']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
    assert.deepEqual(texts(result.negative), ['b']);
    assert.match(labels(result.negative)[0], /\(incomplete\)$/);
});

test('an unconnected encoder and its upstream concat are reported once', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: 'dup', part2: '' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'used' } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['used']);
    assert.deepEqual(texts(result.unconnected), ['dup']);
});

/* ----------------------------------------- 上限に当たったときの部分結果 */

const LONG_TEXT = 'z'.repeat(70000);

test('a combine whose first part exceeds the limit still returns a partial result', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: LONG_TEXT } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'second' } },
        '3': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['1', 0], conditioning_2: ['2', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.equal(result.positive.length, 1);
    assert.equal(texts(result.positive)[0].length, 65536);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
    assert.equal(result.limited, true);
});

test('a concat whose first part exceeds the limit is marked incomplete and limited', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: LONG_TEXT, part2: 'tail' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.equal(texts(result.positive)[0].length, 65536);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
    assert.equal(result.limited, true);
});

test('a numeric value node is not adopted as a text part', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'PrimitiveInt', inputs: { value: 12345 } },
        '2': { class_type: 'CR Combine Prompt', inputs: { part1: ['1', 0], part2: 'cat' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: ['2', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['cat']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
});

/* --------------------------------- partsPattern 型の workflow 形式の部品 */

test('a partsPattern concat reads its workflow slots in numeric order', () => {
    const result = summarize(uiWorkflow([
        { id: 1, type: 'JoinStringMulti', widgets_values: [' ', 2, true], inputs: [{ name: 'string_1', link: 1 }, { name: 'string_2', link: 2 }, { name: 'string_3', link: null }] },
        { id: 2, type: 'PrimitiveString', widgets_values: ['alpha'], inputs: [] },
        { id: 3, type: 'PrimitiveString', widgets_values: ['beta'], inputs: [] },
        { id: 4, type: 'CLIPTextEncode', inputs: [{ name: 'text', link: 3 }] },
        { id: 5, type: 'KSampler', widgets_values: [1, 'fixed', 20, 5, 'euler', 'normal', 1], inputs: [{ name: 'positive', link: 4 }] },
        { id: 6, type: 'SaveImage', inputs: [{ name: 'images', link: 5 }] },
    ], [
        [1, 2, 0, 1, 0, 'STRING'],
        [2, 3, 0, 1, 1, 'STRING'],
        [3, 1, 0, 4, 0, 'STRING'],
        [4, 4, 0, 5, 0, 'CONDITIONING'],
        [5, 5, 0, 6, 0, 'IMAGE'],
    ]));
    assert.deepEqual(texts(result.positive), ['alpha beta']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
});

/* --------------------------- 同じ本文を共有する複数サンプラーの帰属表示 */

test('samplers that share a prompt are both named in the stage label', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'shared prompt' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'neg one' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'neg two' } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0], negative: ['2', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 2, positive: ['1', 0], negative: ['3', 0], latent_image: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['shared prompt']);
    assert.match(labels(result.positive)[0], /KSampler #4/);
    assert.match(labels(result.positive)[0], /KSampler #5/);
    assert.deepEqual(texts(result.negative), ['neg two', 'neg one']);
});

/* ------------------------- 長さ上限の切り詰めと作業予算の打ち切り */

test('a chain of concatenating pairs keeps the later prompts visible', () => {
    // 各段に相異なる 2 ノードがあり、どちらも前段の 2 ノードを部品に持つ。
    // 全段が長さ上限の切り詰め対象になる構成。
    const prompt = {
        '0a': { class_type: 'CLIPTextEncode', inputs: { text: 'alpha '.repeat(400) } },
        '0b': { class_type: 'CLIPTextEncode', inputs: { text: 'beta '.repeat(400) } },
    };
    for (let stage = 1; stage <= 15; stage += 1) {
        const prev = stage === 1 ? ['0a', '0b'] : [`${stage - 1}a`, `${stage - 1}b`];
        for (const tag of ['a', 'b']) {
            prompt[`${stage}${tag}`] = {
                class_type: 'CR Text Concatenate',
                inputs: { text1: [prev[0], 0], text2: [prev[1], 0], separator: ' ' },
            };
        }
    }
    prompt.p = { class_type: 'CLIPTextEncode', inputs: { text: ['15a', 0] } };
    prompt.n = { class_type: 'CLIPTextEncode', inputs: { text: 'negative prompt' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['p', 0], negative: ['n', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    assert.equal(result.positive.length, 1);
    assert.ok(texts(result.positive)[0].length > 0);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
    // 後続の negative が作業量の枯渇で消えない。
    assert.deepEqual(texts(result.negative), ['negative prompt']);
    assert.equal(result.limited, true);
});

test('an unknown value node with a numeric-looking string is text, not a gap', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'SomeStringHolder', inputs: { value: '2024' } },
        '2': { class_type: 'CR Combine Prompt', inputs: { part1: ['1', 0], part2: 'cat' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: ['2', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['2024,cat']);
    assert.equal(/\(incomplete\)/.test(labels(result.positive)[0]), false);
});

test('mutually referencing unconnected nodes keep both distinct texts', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Text Concatenate', inputs: { text1: ['2', 0], text2: ['4', 0], separator: ' ' } },
        '2': { class_type: 'CR Text Concatenate', inputs: { text1: ['1', 0], text2: ['5', 0], separator: ' ' } },
        '4': { class_type: 'PrimitiveString', inputs: { value: 'alpha' } },
        '5': { class_type: 'PrimitiveString', inputs: { value: 'beta' } },
        '6': { class_type: 'CLIPTextEncode', inputs: { text: 'used' } },
        '7': { class_type: 'KSampler', inputs: { seed: 1, positive: ['6', 0] } },
        '8': { class_type: 'SaveImage', inputs: { images: ['7', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['used']);
    // 相互参照はどちらも抑止しない（本文が異なるので 2 件残る）。
    assert.deepEqual(texts(result.unconnected), ['beta alpha', 'alpha beta']);
});

/* --------------------- 部分結果の再利用と未接続収集の規模・表示上限 */

function combineChain(order) {
    // d0 = combine(e0, e0) / di = combine(d(i-1), ei) を 40 段。
    // top は深い側（d40）と浅い側（d10）を結合する。
    const prompt = { e0: { class_type: 'CLIPTextEncode', inputs: { text: 'x' } } };
    for (let index = 1; index <= 40; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: 'y' } };
    }
    prompt.d0 = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['e0', 0], conditioning_2: ['e0', 0] } };
    prompt.d1 = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['d0', 0], conditioning_2: ['e1', 0] } };
    for (let index = 2; index <= 40; index += 1) {
        prompt[`d${index}`] = {
            class_type: 'ConditioningCombine',
            inputs: { conditioning_1: [`d${index - 1}`, 0], conditioning_2: [`e${index}`, 0] },
        };
    }
    const [first, second] = order === 'deep' ? ['d40', 'd10'] : ['d10', 'd40'];
    prompt.top = { class_type: 'ConditioningCombine', inputs: { conditioning_1: [first, 0], conditioning_2: [second, 0] } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    return { prompt };
}

test('a partially resolved deep branch is not reused by a shallower branch', () => {
    const deepFirst = summarize(combineChain('deep'));
    const shallowFirst = summarize(combineChain('shallow'));
    const deepText = texts(deepFirst.positive)[0] || '';
    const shallowText = texts(shallowFirst.positive)[0] || '';
    // 評価順で結果が変わらない（浅い側 d10 は常に全文 "x" + "y"×10）。
    assert.equal(deepText.length, shallowText.length);
    assert.ok(deepText.includes(`x${'y'.repeat(10)}`), 'the shallow branch keeps its full text');
    assert.ok(shallowText.includes(`x${'y'.repeat(10)}`), 'the shallow branch keeps its full text');
    assert.equal(deepFirst.limited, shallowFirst.limited);
});

test('thousands of unconnected prompts are collected in linear time', () => {
    const prompt = {};
    for (let index = 0; index < 8000; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `prompt ${index}` } };
    }
    prompt.u = { class_type: 'CLIPTextEncode', inputs: { text: 'used' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const started = Date.now();
    const result = summarize({ prompt });
    const elapsed = Date.now() - started;
    assert.equal(result.unconnected.length, 200);
    // 二次時間（数秒）に戻っていないこと。線形実装では数十ミリ秒。
    assert.ok(elapsed < 2000, `elapsed ${elapsed}ms`);
});

test('suppression respects the display cap instead of hiding both sides', () => {
    const prompt = {};
    for (let index = 0; index < 210; index += 1) {
        prompt[`c${index}`] = { class_type: 'CR Combine Prompt', inputs: { part1: `text${index}`, part2: '' } };
    }
    for (let index = 0; index < 210; index += 1) {
        prompt[`z${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: [`c${index}`, 0] } };
    }
    prompt.u = { class_type: 'CLIPTextEncode', inputs: { text: 'used' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    // 消費側が表示上限の後ろに回っても、本文がどちらからも消えない。
    assert.ok(result.unconnected.length > 0);
    assert.ok(texts(result.unconnected).some(text => /^text\d+$/.test(text)));
});

test('a consumed candidate is not suppressed by a consumer past the display cap', () => {
    // 消費された側が先頭、表示候補 200 件が続き、消費した側が上限の後ろ。
    // 消費した側は上限で表示されないので、消費された側は抑止されず残る。
    const prompt = {};
    prompt.victim = { class_type: 'CLIPTextEncode', inputs: { text: 'victim text' } };
    for (let index = 0; index < 200; index += 1) {
        prompt[`f${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `filler${index}` } };
    }
    prompt.consumer = { class_type: 'CLIPTextEncode', inputs: { text: ['victim', 0] } };
    prompt.u = { class_type: 'CLIPTextEncode', inputs: { text: 'used' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    assert.equal(result.unconnected.length, 200);
    // 救済された本文は先頭に出て、positive 側へは漏れない。
    assert.equal(texts(result.unconnected)[0], 'victim text');
    // 救済は Unconnected の内側だけ（サンプラーの positive は変わらない）。
    assert.deepEqual(texts(result.positive), ['used']);
    assert.deepEqual(result.negative, []);
});

test('a third consumer of one side of a mutual pair does not duplicate its text', () => {
    // A と B は相互参照。C が A を消費して同じ本文を持つとき、A は C に
    // 消費されたものとして抑止され、同じ本文は重複しない。B は残る。
    const result = summarize({ prompt: {
        a: { class_type: 'CR Text Concatenate', inputs: { text1: ['b', 0], text2: ['alpha', 0], separator: ' ' } },
        b: { class_type: 'CR Text Concatenate', inputs: { text1: ['a', 0], text2: ['beta', 0], separator: ' ' } },
        alpha: { class_type: 'PrimitiveString', inputs: { value: 'alpha' } },
        beta: { class_type: 'PrimitiveString', inputs: { value: 'beta' } },
        c: { class_type: 'CLIPTextEncode', inputs: { text: ['a', 0] } },
        used: { class_type: 'CLIPTextEncode', inputs: { text: 'used' } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['used', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    } });
    assert.deepEqual(texts(result.unconnected), ['alpha beta', 'beta alpha']);
    assert.deepEqual(labels(result.unconnected), ['CR Text Concatenate (incomplete)', 'CLIPTextEncode (incomplete)']);
    assert.deepEqual(texts(result.positive), ['used']);
});

/* ------------------------------- 役割混在（両側接続）と空白のみのパーツ */

test('a combine wired to both sides of one sampler is shown on both sides', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'first' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'second' } },
        '3': { class_type: 'ConditioningConcat', inputs: { conditioning_to: ['1', 0], conditioning_from: ['2', 0] } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0], negative: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    // 役割混在は格下げしない（両側に連結本文を出す）。
    assert.deepEqual(texts(result.positive), ['firstsecond']);
    assert.deepEqual(texts(result.negative), ['firstsecond']);
    assert.equal(/\(parts\)/.test(labels(result.positive)[0]), false);
    assert.equal(/\(parts\)/.test(labels(result.negative)[0]), false);
});

test('a whitespace-only part counts as missing', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: ' ', part2: 'b', part3: '\t', part4: 'd' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['b,d']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
});

test('a whitespace-only part in a linked concat is missing as well', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'PrimitiveString', inputs: { value: '   ' } },
        '2': { class_type: 'PrimitiveString', inputs: { value: 'tail' } },
        '3': { class_type: 'CR Text Concatenate', inputs: { text1: ['1', 0], text2: ['2', 0], separator: ' | ' } },
        '4': { class_type: 'CLIPTextEncode', inputs: { text: ['3', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['tail']);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
});

test('parts made only of whitespace produce no entry at all', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: ' ', part2: '  ' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(result.positive), []);
});

/* ------------------------------- 打ち切りと後続ポート・空部品・再利用 */

test('a cut-off positive does not swallow the negative prompt', () => {
    const prompt = { '0': { class_type: 'CLIPTextEncode', inputs: { text: 'q' } } };
    for (let index = 1; index <= 40; index += 1) {
        prompt[String(index)] = {
            class_type: 'ConditioningConcat',
            inputs: { conditioning_to: [index === 1 ? '0' : String(index - 1), 0], conditioning_from: ['0', 0] },
        };
    }
    prompt.n = { class_type: 'CLIPTextEncode', inputs: { text: 'negtext' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['40', 0], negative: ['n', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    assert.equal(result.limited, true);
    assert.equal(result.positive.length, 1);
    assert.match(labels(result.positive)[0], /\(incomplete/);
    assert.deepEqual(texts(result.negative), ['negtext']);
    assert.deepEqual(texts(result.unconnected), []);
});

test('a cyclic positive does not swallow the negative prompt', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'ConditioningConcat', inputs: { conditioning_to: ['1', 0], conditioning_from: ['2', 0] } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'body' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'neggy' } },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0], negative: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.equal(result.limited, true);
    assert.deepEqual(texts(result.positive), ['body']);
    assert.deepEqual(texts(result.negative), ['neggy']);
    assert.deepEqual(texts(result.unconnected), []);
});

test('a combine of empty parts is an empty part of the outer combine', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'first' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
        '4': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['2', 0], conditioning_2: ['3', 0] } },
        '5': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['1', 0], conditioning_2: ['4', 0] } },
        '6': { class_type: 'KSampler', inputs: { seed: 1, positive: ['5', 0] } },
        '7': { class_type: 'SaveImage', inputs: { images: ['6', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['first']);
    assert.equal(/\(parts\)/.test(labels(result.positive)[0]), false);
});

test('a template wrapped in a combine stays an empty part with its note', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'DPRandomGenerator', inputs: { text: '{t}' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'body' } },
        '4': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['1', 0], conditioning_2: ['2', 0] } },
        '5': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['3', 0], conditioning_2: ['4', 0] } },
        '6': { class_type: 'KSampler', inputs: { seed: 1, positive: ['5', 0] } },
        '7': { class_type: 'SaveImage', inputs: { images: ['6', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['body']);
    assert.match(labels(result.positive)[0], /\(template\)$/);
    assert.equal(/\(parts\)/.test(labels(result.positive)[0]), false);
    assert.deepEqual(texts(result.unattributed), ['{t}']);
});

test('an all-missing concat keeps the missing fact as a note for its parent', () => {
    const viaCombine = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: '', part2: ' ' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'body' } },
        '4': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['3', 0], conditioning_2: ['2', 0] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(viaCombine.positive), ['body']);
    assert.match(labels(viaCombine.positive)[0], /\(incomplete\)$/);

    const standalone = summarize({ prompt: {
        '1': { class_type: 'CR Combine Prompt', inputs: { part1: '' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(standalone.positive, []);
});

test('a part lost to the item cap marks the joined prompt incomplete', () => {
    const prompt = {};
    // 250 個の本文入力を持つ中継（件数上限 200 を超える部品）
    const relayInputs = {};
    for (let index = 0; index < 250; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `part${index}` } };
        relayInputs[`text_${index}`] = [`e${index}`, 0];
    }
    prompt.relay = { class_type: 'Text Concatenate', inputs: { ...relayInputs, delimiter: ' ' } };
    prompt.enc = { class_type: 'CLIPTextEncode', inputs: { text: ['relay', 0] } };
    prompt.k = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['enc', 0], conditioning_2: ['relay', 0] } };
    prompt.s = { class_type: 'KSampler', inputs: { seed: 1, positive: ['k', 0] } };
    prompt.o = { class_type: 'SaveImage', inputs: { images: ['s', 0] } };
    const result = summarize({ prompt });
    const entry = result.positive[0];
    assert.ok(entry, 'a partial prompt is still shown');
    assert.match(entry.label, /\(incomplete\)$/);
    assert.equal(result.limited, true);
    // 件数上限で部品の一部が落ちている（全 500 個にはならない）。
    const partCount = (entry.text.match(/part\d+/g) || []).length;
    assert.ok(partCount > 0 && partCount < 500, `parts ${partCount}`);
});

test('a shared part reused by many parents stays within the work budget', () => {
    const prompt = {};
    for (let index = 0; index < 200; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: (`t${index}-`).repeat(2500) } };
    }
    prompt.relay = { class_type: 'CLIPTextEncode', inputs: {} };
    for (let index = 0; index < 200; index += 1) prompt.relay.inputs[`f${index}`] = [`e${index}`, 0];
    const parents = [];
    for (let index = 0; index < 256; index += 1) {
        prompt[`o${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `own${index}` } };
        prompt[`p${index}`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0], conditioning_2: [`o${index}`, 0] } };
        parents.push(`p${index}`);
    }
    let level = parents;
    let round = 0;
    while (level.length > 1) {
        const next = [];
        for (let index = 0; index < level.length; index += 2) {
            const id = `x${round}_${index}`;
            prompt[id] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: [level[index], 0], conditioning_2: [level[index + 1], 0] } };
            next.push(id);
        }
        level = next;
        round += 1;
    }
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: [level[0], 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const started = Date.now();
    const result = summarize({ prompt });
    const elapsed = Date.now() - started;
    assert.equal(result.limited, true);
    assert.ok(texts(result.positive)[0].length <= 65536);
    assert.ok(elapsed < 2000, `elapsed ${elapsed}ms`);
});

/* ------------------- 未接続抑止: 固定点・中間消費者・重複トークン・直接辺 */

test('a mutual pair rescued at the cap is not duplicated with them', () => {
    const prompt = {
        w1: { class_type: 'CR Text Concatenate', inputs: { text1: ['w2', 0], text2: ['alpha', 0], separator: ' ' } },
        w2: { class_type: 'CR Text Concatenate', inputs: { text1: ['w1', 0], text2: ['beta', 0], separator: ' ' } },
        alpha: { class_type: 'PrimitiveString', inputs: { value: 'alpha' } },
        beta: { class_type: 'PrimitiveString', inputs: { value: 'beta' } },
        r: { class_type: 'CLIPTextEncode', inputs: { text: ['w1', 0] } },
        s: { class_type: 'CLIPTextEncode', inputs: { text: ['r', 0] } },
        u: { class_type: 'CLIPTextEncode', inputs: { text: 'used' } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } },
        sav: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    for (let index = 0; index < 198; index += 1) {
        prompt[`f${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `filler${index}` } };
    }
    const result = summarize({ prompt });
    // 上限内に収まり、相互参照の本文が断片と全文で重複しない（同じ本文は
    // ちょうど 1 件ずつ。以前は CLIPTextEncode 側の断片が余分に残っていた）。
    assert.ok(result.unconnected.length <= 200);
    const textsSeen = texts(result.unconnected);
    assert.equal(textsSeen.filter(text => text === 'alpha beta').length, 1);
    assert.equal(textsSeen.filter(text => text === 'beta alpha').length, 1);
});

/* ----------------------------- 評価順に依存しない再利用（循環と入れ子） */

test('a cycle reached from two outputs resolves the same way in both orders', () => {
    // 2 つの出力（深い結合・循環）を同じグラフで宣言順だけ入れ替える。
    const build = (deepFirst) => {
        const prompt = {
            a: { class_type: 'CR Text Concatenate', inputs: { text1: ['b', 0], text2: ['alpha', 0], separator: ' ' } },
            b: { class_type: 'CR Text Concatenate', inputs: { text1: ['a', 0], text2: ['beta', 0], separator: ' ' } },
            alpha: { class_type: 'PrimitiveString', inputs: { value: 'alpha' } },
            beta: { class_type: 'PrimitiveString', inputs: { value: 'beta' } },
            deep0: { class_type: 'CLIPTextEncode', inputs: { text: 'deep' } },
        };
        for (let index = 1; index <= 30; index += 1) {
            prompt[`deep${index}`] = {
                class_type: 'ConditioningCombine',
                inputs: { conditioning_1: [`deep${index - 1}`, 0], conditioning_2: ['deep0', 0] },
            };
        }
        const deepSampler = { class_type: 'KSampler', inputs: { seed: 1, positive: ['deep30', 0] } };
        const cycleSampler = { class_type: 'KSampler', inputs: { seed: 2, positive: ['a', 0] } };
        const deepSave = { class_type: 'SaveImage', inputs: { images: ['s1', 0] }, title: 'Out Deep' };
        const cycleSave = { class_type: 'SaveImage', inputs: { images: ['s2', 0] }, title: 'Out Cycle' };
        prompt.s1 = deepSampler;
        prompt.s2 = cycleSampler;
        prompt.v1 = deepSave;
        prompt.v2 = cycleSave;
        if (!deepFirst) {
            // 宣言順を入れ替える（評価順だけが変わる）。
            const reordered = {};
            for (const key of Object.keys(prompt)) {
                if (key === 's1') { reordered.s2 = prompt.s2; continue; }
                if (key === 's2') { reordered.s1 = prompt.s1; continue; }
                if (key === 'v1') { reordered.v2 = prompt.v2; continue; }
                if (key === 'v2') { reordered.v1 = prompt.v1; continue; }
                reordered[key] = prompt[key];
            }
            return { prompt: reordered };
        }
        return { prompt };
    };
    const shape = result => [...result.positive, ...result.negative]
        .map(entry => `${entry.label}::${entry.text}`)
        .sort();
    const deepFirst = summarize(build(true));
    const cycleFirst = summarize(build(false));
    assert.deepEqual(shape(deepFirst), shape(cycleFirst));
    assert.equal(deepFirst.limited, cycleFirst.limited);
});

/* --------------------------- 件数上限と作業量枯渇の切り分け */

function relayPromptFor(posCount, negCount) {
    const prompt = {
        pos: { class_type: 'MysteryRelay', inputs: {} },
        neg: { class_type: 'MysteryRelay', inputs: {} },
    };
    for (let index = 0; index < posCount; index += 1) {
        prompt[`p${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `pos${index}` } };
        prompt.pos.inputs[`in${index}`] = [`p${index}`, 0];
    }
    for (let index = 0; index < negCount; index += 1) {
        prompt[`n${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `neg${index}` } };
        prompt.neg.inputs[`in${index}`] = [`n${index}`, 0];
    }
    prompt.k1 = { class_type: 'KSampler', inputs: { seed: 1, positive: ['pos', 0], negative: ['neg', 0] } };
    prompt.k2 = { class_type: 'KSampler', inputs: { seed: 2, positive: ['pos', 0], negative: ['neg', 0], latent_image: ['k1', 0] } };
    prompt.s1 = { class_type: 'SaveImage', inputs: { images: ['k1', 0] }, title: 'A' };
    prompt.s2 = { class_type: 'SaveImage', inputs: { images: ['k2', 0] }, title: 'B' };
    return { prompt };
}

test('the item cap stops one list, not the next port or the next sampler', () => {
    const result = summarize(relayPromptFor(250, 5));
    // positive は表示上限まで（200 件）で正常。
    assert.equal(result.positive.length, 200);
    // negative は両方のサンプラー分そろって出る。
    assert.deepEqual(labels(result.negative).sort(), ['A', 'A', 'A', 'A', 'A', 'B', 'B', 'B', 'B', 'B']);
    assert.deepEqual(texts(result.negative).sort(), [
        'neg0', 'neg0', 'neg1', 'neg1', 'neg2', 'neg2', 'neg3', 'neg3', 'neg4', 'neg4',
    ]);
    assert.equal(result.limited, true);
});

test('a shared template-heavy part exhausts the budget instead of running unbounded', () => {
    const prompt = {};
    const innerInputs = {};
    for (let index = 0; index < 200; index += 1) {
        prompt[`t${index}`] = { class_type: 'DPRandomGenerator', inputs: { text: (`tpl${index}-`).repeat(2000) } };
        innerInputs[`string_${index + 1}`] = [`t${index}`, 0];
    }
    prompt.inner = { class_type: 'JoinStringMulti', inputs: { ...innerInputs, delimiter: ' ' } };
    prompt.innerEnc = { class_type: 'CLIPTextEncode', inputs: { text: ['inner', 0] } };
    prompt.shared = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['innerEnc', 0], conditioning_2: ['innerEnc', 0] } };
    const parents = [];
    for (let index = 0; index < 256; index += 1) {
        prompt[`o${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `own${index}` } };
        prompt[`p${index}`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['shared', 0], conditioning_2: [`o${index}`, 0] } };
        parents.push(`p${index}`);
    }
    let level = parents;
    let round = 0;
    while (level.length > 1) {
        const next = [];
        for (let index = 0; index < level.length; index += 2) {
            const id = `x${round}_${index}`;
            prompt[id] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: [level[index], 0], conditioning_2: [level[index + 1], 0] } };
            next.push(id);
        }
        level = next;
        round += 1;
    }
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: [level[0], 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    // 共有部品の再利用が予算に計上され、上限に当たったことが分かる。
    assert.equal(result.limited, true);
    const entry = result.positive[0];
    assert.ok(entry);
    assert.match(entry.label, /parts/);
    assert.ok(entry.text.length > 0);
});

test('a sliced linked carrier is marked incomplete and limited', () => {
    const result = summarize({ prompt: {
        g: { class_type: 'CLIPTextEncode', inputs: { text: 'g'.repeat(40000) } },
        l: { class_type: 'CLIPTextEncode', inputs: { text: 'l'.repeat(40000) } },
        sdxl: { class_type: 'CLIPTextEncodeSDXL', inputs: { text_g: ['g', 0], text_l: ['l', 0], width: 1024, height: 1024 } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['sdxl', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    } });
    assert.equal(texts(result.positive)[0].length, 65536);
    assert.match(labels(result.positive)[0], /\(incomplete\)$/);
    assert.equal(result.limited, true);
});

/* --------------- 未接続抑止の部品分割と評価順（強連結成分・空の判定） */

test('a consumed chain is suppressed the same way in both declaration orders', () => {
    // n5 -> n0 -> {n2 -> n4 -> n6 -> n1 -> n3} の一直線。全部 n5 に消費されて
    // いるので、n5 だけが残る。強連結成分を推移閉包の逆辺で作ると n1 とその
    // 祖先が同じ成分に併合され、宣言順によって余分な本文が残っていた。
    const build = reversed => {
        const prompt = {
            n3: { class_type: 'CLIPTextEncode', inputs: { text: 'body' } },
            n1: { class_type: 'CR Text Concatenate', inputs: { text1: ['n3', 0], text2: ['n1', 0], separator: ' ' } },
            n6: { class_type: 'CR Text Concatenate', inputs: { text1: ['n1', 0], separator: ' ' } },
            n4: { class_type: 'CR Text Concatenate', inputs: { text1: ['n6', 0], separator: ' ' } },
            n2: { class_type: 'CR Text Concatenate', inputs: { text1: ['n4', 0], separator: ' ' } },
            n0: { class_type: 'CR Text Concatenate', inputs: { text1: ['n2', 0], text2: ['n3', 0], separator: ' ' } },
            n5: { class_type: 'CLIPTextEncode', inputs: { text: ['n0', 0] } },
            u: { class_type: 'CLIPTextEncode', inputs: { text: 'used' } },
            k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } },
            sv: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
        };
        if (!reversed) return { prompt };
        const reordered = {};
        for (const key of Object.keys(prompt).reverse()) reordered[key] = prompt[key];
        return { prompt: reordered };
    };
    const expected = ['CLIPTextEncode (incomplete)::body body'];
    for (const reversed of [false, true]) {
        const result = summarize(build(reversed));
        assert.deepEqual(
            Array.from(result.unconnected, entry => `${entry.label}::${entry.text}`).sort(),
            expected,
            `reversed=${reversed}`,
        );
    }
});

test('an unresolved sibling keeps the parts note whatever the input order is', () => {
    // 中継ノードの 2 入力の片方は解決済みの空（空エンコーダ同士の結合）、
    // もう片方は未解決（存在しないノードへのリンク）。どちらを先に辿っても
    // 未解決があるので部品列挙（parts）に格下げする。
    const build = emptyLast => {
        const prompt = {
            tpl: { class_type: 'DPRandomGenerator', inputs: { text: '{t}' } },
            tenc: { class_type: 'CLIPTextEncode', inputs: { text: ['tpl', 0] } },
            e1: { class_type: 'CLIPTextEncode', inputs: { text: '' } },
            e2: { class_type: 'CLIPTextEncode', inputs: { text: '' } },
            emptyComb: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['e1', 0], conditioning_2: ['e2', 0] } },
            ghost: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['missingNode', 0], conditioning_2: ['tenc', 0] } },
            txt: { class_type: 'CLIPTextEncode', inputs: { text: 'body' } },
            k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0] } },
            s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
        };
        prompt.relay = emptyLast
            ? { class_type: 'MysteryPass', inputs: { a: ['ghost', 0], b: ['emptyComb', 0] } }
            : { class_type: 'MysteryPass', inputs: { a: ['emptyComb', 0], b: ['ghost', 0] } };
        prompt.top = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['txt', 0], conditioning_2: ['relay', 0] } };
        return { prompt };
    };
    for (const emptyLast of [false, true]) {
        const result = summarize(build(emptyLast));
        assert.deepEqual(texts(result.positive), ['body'], `emptyLast=${emptyLast}`);
        // 空の結合を「解決済みの空」と取り違えると parts が落ちる。
        assert.match(labels(result.positive)[0], /\(parts, template\)$/, `emptyLast=${emptyLast}`);
    }
});

test('a duplicate template at the item cap does not hide later unconnected text', () => {
    // 帰属不明の一覧が上限（200 件）に達した後、同じ本文のテンプレートが
    // 続いても、その後の未接続エンコーダの収集は止めない。
    const prompt = {};
    for (let index = 0; index < 200; index += 1) {
        prompt[`t${index}`] = { class_type: 'DPRandomGenerator', inputs: { text: `{t${index}}` } };
    }
    prompt.dup = { class_type: 'DPRandomGenerator', inputs: { text: '{t0}' } };
    prompt.lonely = { class_type: 'CLIPTextEncode', inputs: { text: 'lonely prompt' } };
    prompt.u = { class_type: 'CLIPTextEncode', inputs: { text: 'used' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } };
    prompt.sv = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    assert.equal(result.unattributed.length, 200);
    assert.deepEqual(texts(result.unconnected), ['lonely prompt']);
    // 上限ちょうどで後から来たのは重複だけなので、欠落は無く limited は立たない。
    assert.equal(result.limited, false);
});

/* --------------- ゼロ化の洪水と未接続収集（順序依存・表示枠の奪い合い） */

function zeroedFlood(count, extraInputs = {}) {
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        u: { class_type: 'CLIPTextEncode', inputs: { text: 'used' } },
    };
    // LIFO の走査で通常の本文が最後に処理されるよう、先に入力として並べる。
    prompt.normal = { class_type: 'CLIPTextEncode', inputs: { text: 'normal positive' } };
    prompt.relay.inputs.normal = ['normal', 0];
    for (let index = 0; index < count; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `zeroed${index}` } };
        prompt[`z${index}`] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: [`e${index}`, 0] } };
        prompt.relay.inputs[`in${index}`] = [`z${index}`, 0];
    }
    for (const [key, value] of Object.entries(extraInputs)) prompt.relay.inputs[key] = value;
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['relay', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    return { prompt };
}

test('a zeroed flood does not drop the effective prompt that follows it', () => {
    for (const count of [3, 199, 205]) {
        const result = summarize(zeroedFlood(count));
        assert.deepEqual(texts(result.positive), ['normal positive'], `count=${count}`);
    }
});

test('a zeroed flood does not hide later unconnected prompts', () => {
    const graph = zeroedFlood(205);
    graph.prompt.orphan = { class_type: 'CLIPTextEncode', inputs: { text: 'orphan prompt' } };
    const result = summarize(graph);
    assert.deepEqual(texts(result.positive), ['normal positive']);
    // ゼロ化の印は有効な本文の後ろに回り、孤立プロンプトが消えない。
    assert.ok(texts(result.unconnected).includes('orphan prompt'));
    assert.equal(result.unconnected.length, 200);
});

test('a full unattributed list does not stop unconnected collection', () => {
    const prompt = {};
    for (let index = 0; index < 205; index += 1) {
        prompt[`t${index}`] = { class_type: 'DPRandomGenerator', inputs: { text: `{t${index}}` } };
    }
    prompt.tpl2 = { class_type: 'DPRandomGenerator', inputs: { text: '{extra}' } };
    prompt.encTpl = { class_type: 'CLIPTextEncode', inputs: { text: ['tpl2', 0] } };
    prompt.orphan = { class_type: 'CLIPTextEncode', inputs: { text: 'orphan prompt' } };
    prompt.u = { class_type: 'CLIPTextEncode', inputs: { text: 'used' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    assert.equal(result.unattributed.length, 200);
    assert.deepEqual(texts(result.unconnected), ['orphan prompt']);
});

/* ------------------------- 予算計上と limited 申告（共有部品の再利用） */

test('reusing a shared part charges the merge work to the budget', () => {
    // 200 件の部品（各 1 万文字）を 256 の親が共有する。visitedIds の併合と
    // 本文の連結がすべて予算に入り、有限時間で limited として申告される。
    const prompt = {};
    for (let index = 0; index < 200; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: (`t${index}-`).repeat(2500) } };
    }
    prompt.shared = { class_type: 'CLIPTextEncode', inputs: {} };
    for (let index = 0; index < 200; index += 1) prompt.shared.inputs[`f${index}`] = [`e${index}`, 0];
    prompt.part = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['shared', 0], conditioning_2: ['shared', 0] } };
    const parents = [];
    for (let index = 0; index < 256; index += 1) {
        prompt[`o${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `own${index}` } };
        prompt[`p${index}`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['part', 0], conditioning_2: [`o${index}`, 0] } };
        parents.push(`p${index}`);
    }
    let level = parents;
    let round = 0;
    while (level.length > 1) {
        const next = [];
        for (let index = 0; index < level.length; index += 2) {
            const id = `x${round}_${index}`;
            prompt[id] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: [level[index], 0], conditioning_2: [level[index + 1], 0] } };
            next.push(id);
        }
        level = next;
        round += 1;
    }
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: [level[0], 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const started = Date.now();
    const result = summarize({ prompt });
    const elapsed = Date.now() - started;
    assert.equal(result.limited, true);
    assert.ok(elapsed < 2000, `elapsed ${elapsed}ms`);
});

test('a full list of duplicates does not report missing data', () => {
    const prompt = {};
    for (let index = 0; index < 200; index += 1) {
        prompt[`t${index}`] = { class_type: 'DPRandomGenerator', inputs: { text: `{t${index}}` } };
    }
    for (let index = 0; index < 10; index += 1) {
        prompt[`d${index}`] = { class_type: 'DPRandomGenerator', inputs: { text: `{t${index}}` } };
    }
    prompt.u = { class_type: 'CLIPTextEncode', inputs: { text: 'used' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    assert.equal(result.unattributed.length, 200);
    assert.equal(result.limited, false);
});

/* ------------------- 打ち切り（truncated）と予算フォールバックの保持 */

test('a node-capped positive does not stop the negative port', () => {
    const prompt = {
        part: { class_type: 'MysteryRelay', inputs: {} },
        own: { class_type: 'CLIPTextEncode', inputs: { text: 'own text' } },
        neg: { class_type: 'CLIPTextEncode', inputs: { text: 'negative text' } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0], negative: ['neg', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
        top: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['part', 0], conditioning_2: ['own', 0] } },
    };
    // ノード上限（MAX_NODES）を超える鎖を positive 側だけに置く。
    for (let index = 0; index < 30; index += 1) {
        prompt[`t${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `part${index}` } };
        prompt.part.inputs[`in${index}`] = [`t${index}`, 0];
    }
    for (let index = 0; index < 10600; index += 1) prompt[`x${index}`] = { class_type: 'NoOp', inputs: {} };
    prompt.part.inputs.chain = ['x0', 0];
    for (let index = 0; index < 10599; index += 1) prompt[`x${index}`].inputs.next = [`x${index + 1}`, 0];
    const result = summarize({ prompt });
    // ノード上限は「走査範囲の打ち切り」であり、作業量の枯渇ではない。
    assert.equal(result.limited, true);
    assert.deepEqual(texts(result.negative), ['negative text']);
});

test('a budget fallback for a cached part keeps the template note', () => {
    const prompt = {};
    const innerInputs = {};
    for (let index = 0; index < 200; index += 1) {
        prompt[`t${index}`] = { class_type: 'DPRandomGenerator', inputs: { text: (`tpl${index}-`).repeat(2000) } };
        innerInputs[`string_${index + 1}`] = [`t${index}`, 0];
    }
    prompt.inner = { class_type: 'JoinStringMulti', inputs: { ...innerInputs, delimiter: ' ' } };
    prompt.enc = { class_type: 'CLIPTextEncode', inputs: { text: ['inner', 0] } };
    prompt.shared = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['enc', 0], conditioning_2: ['enc', 0] } };
    const parents = [];
    for (let index = 0; index < 256; index += 1) {
        prompt[`o${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `own${index}` } };
        prompt[`p${index}`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['shared', 0], conditioning_2: [`o${index}`, 0] } };
        parents.push(`p${index}`);
    }
    let level = parents;
    let round = 0;
    while (level.length > 1) {
        const next = [];
        for (let index = 0; index < level.length; index += 2) {
            const id = `x${round}_${index}`;
            prompt[id] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: [level[index], 0], conditioning_2: [level[index + 1], 0] } };
            next.push(id);
        }
        level = next;
        round += 1;
    }
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: [level[0], 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    assert.equal(result.limited, true);
    // 予算切れで連結できない部品は部品列挙に落ち、テンプレートの注記も残る。
    // 予算切れでは大きな複製（テンプレート本文の転記）を続けないため、帰属不明側へ
    // 載せないのが意図した挙動。保持した項目には template 注記が残る。
    assert.equal(result.unattributed.length, 0);
    assert.ok(labels(result.positive).some(label => /parts/.test(label)), labels(result.positive).join(','));
    assert.ok(labels(result.positive).some(label => /template/.test(label)), labels(result.positive).join(','));
});

/* --------------- ゼロ化の洪水（全経路）と満杯時の完全一致判定 */

function zeroedFloodRoute(route, count) {
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        normal: { class_type: 'CLIPTextEncode', inputs: { text: 'normal positive' } },
        u: { class_type: 'CLIPTextEncode', inputs: { text: 'used' } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    prompt.relay.inputs.normal = ['normal', 0];
    for (let index = 0; index < count; index += 1) {
        prompt[`a${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `pa${index}` } };
        prompt[`b${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `pb${index}` } };
        prompt[`c${index}`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: [`a${index}`, 0], conditioning_2: [`b${index}`, 0] } };
        prompt[`z${index}`] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: [`c${index}`, 0] } };
        prompt.relay.inputs[`in${index}`] = [`z${index}`, 0];
    }
    if (route === 'carrier') {
        prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['relay', 0] } };
    } else if (route === 'parts') {
        prompt.broken = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0] } };
        prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['broken', 0] } };
    } else if (route === 'joined') {
        prompt.wrap = { class_type: 'ConditioningCombine', inputs: {} };
        prompt.enc = { class_type: 'CLIPTextEncode', inputs: { text: ['relay', 0] } };
        prompt.own = { class_type: 'CLIPTextEncode', inputs: { text: 'own text' } };
        prompt.wrap.inputs.conditioning_1 = ['enc', 0];
        prompt.wrap.inputs.conditioning_2 = ['own', 0];
        prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['wrap', 0] } };
    } else {
        // ポートリテラル経路: 検証済みの出力スロット（0=positive）を持つノードの
        // positive リテラルを、ゼロ化された枝から拾う。
        for (let index = 0; index < count; index += 1) {
            prompt[`lit${index}`] = { class_type: 'ControlNetApplyAdvanced', inputs: { positive: `ml${index}` } };
            prompt[`lz${index}`] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: [`lit${index}`, 0] } };
            prompt.relay.inputs[`m${index}`] = [`lz${index}`, 0];
        }
        prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['relay', 0] } };
    }
    return { prompt };
}

test('a zeroed flood keeps the effective prompt on every route', () => {
    for (const route of ['carrier', 'parts', 'joined', 'literal']) {
        const flooded = summarize(zeroedFloodRoute(route, 205));
        assert.ok(
            texts(flooded.positive).some(text => /normal positive/.test(text)),
            `${route}: positive=${JSON.stringify(texts(flooded.positive).slice(0, 3))}`,
        );
        // ゼロ化の印は未接続側に残り、上限は 200 件のまま。
        assert.equal(flooded.unconnected.length, 200, `${route}: unconnected`);
        assert.equal(flooded.limited, true, `${route}: limited`);
        // 同じグラフを順序違い（通常本文を先に積む）でも同じ結果になる。
        const small = summarize(zeroedFloodRoute(route, 3));
        assert.ok(texts(small.positive).some(text => /normal positive/.test(text)), `${route}: small`);
        if (route === 'literal') {
            // ポートリテラル抽出が空になると（ml が読まれないと）ここで落ちる。
            assert.ok(
                texts(small.unconnected).includes('ml0'),
                `literal: ${JSON.stringify(texts(small.unconnected))}`,
            );
            assert.ok(labels(small.unconnected).includes('ControlNetApplyAdvanced (ConditioningZeroOut)'));
        }
    }
});

test('a part cut by the zeroed list is marked incomplete and not reused', () => {
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        normal: { class_type: 'CLIPTextEncode', inputs: { text: 'body' } },
        own: { class_type: 'CLIPTextEncode', inputs: { text: 'own text' } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
        top: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0], conditioning_2: ['own', 0] } },
    };
    prompt.relay.inputs.normal = ['normal', 0];
    for (let index = 0; index < 205; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `z${index}` } };
        prompt[`z${index}`] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: [`e${index}`, 0] } };
        prompt.relay.inputs[`in${index}`] = [`z${index}`, 0];
    }
    // 同じ打ち切り部品を 2 つの親が使っても、どちらも欠落を伴って同じ本文になる
    // （打ち切られた結果をキャッシュして共有しない）。
    prompt.own2 = { class_type: 'CLIPTextEncode', inputs: { text: 'second own' } };
    prompt.top2 = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0], conditioning_2: ['own2', 0] } };
    prompt.outer = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['top', 0], conditioning_2: ['top2', 0] } };
    prompt.k.inputs.positive = ['outer', 0];
    const result = summarize({ prompt });
    const all = labels(result.positive);
    assert.ok(all.length > 0, 'a partial prompt is still shown');
    assert.ok(all.every(label => /\(incomplete, parts\)$/.test(label)), all.join(' | '));
    assert.ok(texts(result.positive).some(text => /body/.test(text)));
    assert.ok(texts(result.positive).some(text => /second own/.test(text)));
});


/* ---------------- 満杯時の完全一致比較の予算と、部分列挙での欠落表示 */

test('a collision-heavy full list stays bounded and reports the loss', () => {
    const prefix = 'p'.repeat(50);
    const suffix = 's'.repeat(50);
    const body = index => `${prefix}${String(index).padStart(8, '0')}${'m'.repeat(16384 - 108)}${suffix}`;
    const prompt = {};
    for (let index = 0; index < 200; index += 1) {
        prompt[`t${index}`] = { class_type: 'DPRandomGenerator', inputs: { text: body(index) } };
    }
    for (let index = 0; index < 2000; index += 1) {
        // ラベル・長さ・先頭/末尾が同じで中間だけ違う＝代理キーが衝突する項目。
        prompt[`c${index}`] = {
            class_type: 'DPRandomGenerator',
            inputs: { text: `${prefix}${'z'.repeat(8)}${'m'.repeat(16384 - 108)}${suffix}` },
        };
    }
    prompt.u = { class_type: 'CLIPTextEncode', inputs: { text: 'used' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const started = Date.now();
    const result = summarize({ prompt });
    const elapsed = Date.now() - started;
    assert.equal(result.unattributed.length, 200);
    // 衝突した別項目は「既にある項目」ではないので欠落として報告する。
    assert.equal(result.limited, true);
    assert.ok(elapsed < 2000, `elapsed ${elapsed}ms`);
});

test('a colliding item at a full list is not judged a duplicate', () => {
    const prefix = 'p'.repeat(100);
    const suffix = 's'.repeat(100);
    const prompt = {};
    for (let index = 0; index < 200; index += 1) {
        prompt[`t${index}`] = {
            class_type: 'DPRandomGenerator',
            inputs: { text: `${prefix}${String(index).padStart(8, '0')}${suffix}` },
        };
    }
    prompt.collide = { class_type: 'DPRandomGenerator', inputs: { text: `${prefix}${'z'.repeat(8)}${suffix}` } };
    prompt.u = { class_type: 'CLIPTextEncode', inputs: { text: 'used' } };
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['u', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    assert.equal(result.unattributed.length, 200);
    assert.equal(result.limited, true);
});

test('a zeroed overflow while listing parts marks the kept entries incomplete', () => {
    const prompt = {
        top: { class_type: 'ConditioningCombine', inputs: {} },
        u: { class_type: 'CLIPTextEncode', inputs: { text: 'used' } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    for (const [tag, body, zeroed] of [['a', 'body a', 150], ['b', 'body b', 100]]) {
        prompt[`${tag}relay`] = { class_type: 'MysteryRelay', inputs: {} };
        prompt[`${tag}enc`] = { class_type: 'CLIPTextEncode', inputs: { text: body } };
        prompt[`${tag}relay`].inputs.normal = [`${tag}enc`, 0];
        for (let index = 0; index < zeroed; index += 1) {
            prompt[`${tag}e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `${tag}z${index}` } };
            prompt[`${tag}z${index}`] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: [`${tag}e${index}`, 0] } };
            prompt[`${tag}relay`].inputs[`in${index}`] = [`${tag}z${index}`, 0];
        }
        prompt[`${tag}broken`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: [`${tag}relay`, 0] } };
    }
    prompt.top.inputs.conditioning_1 = ['abroken', 0];
    prompt.top.inputs.conditioning_2 = ['bbroken', 0];
    const result = summarize({ prompt });
    const kept = labels(result.positive);
    assert.ok(kept.length > 0);
    // 合算でゼロ化一覧があふれるため、保持した項目にも欠落を伝える。
    assert.ok(kept.every(label => /\(incomplete, parts\)$/.test(label)), kept.join(' | '));
});

test('a node-capped walk still processes the negative port', () => {
    const prompt = {
        part: { class_type: 'MysteryRelay', inputs: {} },
        own: { class_type: 'CLIPTextEncode', inputs: { text: 'own text' } },
        neg: { class_type: 'CLIPTextEncode', inputs: { text: 'negative text' } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0], negative: ['neg', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
        top: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['part', 0], conditioning_2: ['own', 0] } },
    };
    // スロット違いのリンクで訪問数がノード上限（MAX_NODES）を超える。
    for (let index = 0; index < 6000; index += 1) {
        prompt[`x${index}`] = { class_type: 'NoOp', inputs: {} };
        prompt.part.inputs[`in${index}_0`] = [`x${index}`, 0];
        prompt.part.inputs[`in${index}_1`] = [`x${index}`, 1];
        if (index > 0) prompt[`x${index}`].inputs.prev = [`x${index - 1}`, 0];
    }
    const result = summarize({ prompt });
    assert.equal(result.limited, true);
    // ノード上限は走査範囲の打ち切り。作業量の枯渇として扱うと negative が消える。
    assert.deepEqual(texts(result.negative), ['negative text']);
});

/* ------------------ 部品列挙の欠落注記は実際の欠落に合わせる */


test('a parts listing with duplicate zeroed entries does not claim a loss', () => {
    // 同じ部品を 2 つの入力に持ち、もう 1 つを未解決にする。合算の生件数は 300 だが
    // 実体は 150 種なので欠落ではない。
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        part: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['inner', 0] } },
        inner: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['zenc', 0] } },
        zenc: { class_type: 'CLIPTextEncode', inputs: { text: 'body text' } },
        broken: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0] } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['broken', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    for (let index = 0; index < 150; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `same${index}` } };
        prompt[`z${index}`] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: [`e${index}`, 0] } };
        prompt.inner.inputs[`extra${index}`] = [`z${index}`, 0];
        prompt.inner.inputs.conditioning_1 = ['zenc', 0];
    }
    // 同じ part を 2 つの入力に置き、3 つ目を未解決にする。
    prompt.relay.inputs.a = ['part', 0];
    prompt.relay.inputs.b = ['part', 0];
    prompt.relay.inputs.c = ['missingNode', 0];
    const result = summarize({ prompt });
    const all = labels(result.positive);
    assert.ok(all.length > 0);
    // 重複は欠落ではないので (incomplete) を付けない。
    assert.ok(all.every(label => /\(parts\)$/.test(label)), all.join(' | '));
    assert.equal(result.limited, false);
});

test('a parts listing that loses effective bodies is marked incomplete', () => {
    // 相異なる有効本文を 2 組（合算 300 > 200）並べる。
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        broken: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0] } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['broken', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    let slot = 0;
    for (let group = 0; group < 2; group += 1) {
        for (let index = 0; index < 150; index += 1) {
            prompt[`b${group}_${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `body${group}_${index}` } };
            prompt.relay.inputs[`in${slot}`] = [`b${group}_${index}`, 0];
            slot += 1;
        }
    }
    const result = summarize({ prompt });
    const all = labels(result.positive);
    assert.ok(all.length > 0);
    assert.ok(all.every(label => /\(incomplete, parts\)$/.test(label)), all.join(' | '));
});

/* ---------- 共有部品の visitedIds 併合が予算に効いていること ---------- */

test('merging visited ids of a shared part is charged to the budget', () => {
    // 本文はごく短いが訪問済み id が多い共有部品を 16 親が使う。併合の計上が
    // 無いと limited が立たない規模に調整している。
    const prompt = {};
    for (let index = 0; index < 5000; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: 'x' } };
    }
    prompt.shared = { class_type: 'CLIPTextEncode', inputs: {} };
    for (let index = 0; index < 5000; index += 1) prompt.shared.inputs[`f${index}`] = [`e${index}`, 0];
    prompt.part = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['shared', 0], conditioning_2: ['shared', 0] } };
    const parents = [];
    for (let index = 0; index < 16; index += 1) {
        prompt[`o${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `own${index}` } };
        prompt[`p${index}`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['part', 0], conditioning_2: [`o${index}`, 0] } };
        parents.push(`p${index}`);
    }
    let level = parents;
    let round = 0;
    while (level.length > 1) {
        const next = [];
        for (let index = 0; index < level.length; index += 2) {
            const id = `x${round}_${index}`;
            prompt[id] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: [level[index], 0], conditioning_2: [level[index + 1], 0] } };
            next.push(id);
        }
        level = next;
        round += 1;
    }
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: [level[0], 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const result = summarize({ prompt });
    // 併合の計上が外れると（`.length` 参照でも）ここが false になる。
    assert.equal(result.limited, true);
    assert.ok(result.positive.length > 0);
});

test('filling both buckets and dropping more items is reported as a loss', () => {
    // 有効 200 件＋ゼロ化 200 件で両方の入れ物をちょうど満たし、さらに新規を並べる。
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        broken: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0] } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['broken', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    for (let index = 0; index < 200; index += 1) {
        prompt[`b${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `body${index}` } };
        prompt.relay.inputs[`b${index}`] = [`b${index}`, 0];
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `zeroed${index}` } };
        prompt[`z${index}`] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: [`e${index}`, 0] } };
        prompt.relay.inputs[`z${index}`] = [`z${index}`, 0];
    }
    prompt.extraBody = { class_type: 'CLIPTextEncode', inputs: { text: 'extra body' } };
    prompt.relay.inputs.extraBody = ['extraBody', 0];
    prompt.extraZero = { class_type: 'CLIPTextEncode', inputs: { text: 'extra zeroed' } };
    prompt.extraZeroOut = { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['extraZero', 0] } };
    prompt.relay.inputs.extraZero = ['extraZeroOut', 0];
    const result = summarize({ prompt });
    assert.equal(result.limited, true);
    // 入れ物が両方満杯で積めなかった項目は欠落として伝える。
    assert.ok(labels(result.positive).every(label => /incomplete/.test(label)), labels(result.positive).slice(0, 3).join(' | '));
});

/* ------------- 部品列挙の予測（最終形のみ）と大きな部品の課金 ------------- */

test('a large parts listing keeps the effective prompts and the negative port', () => {
    // 有効 201 件（各 65,536 字）＋ゼロ化 1 件。予測を二重に課金すると予算が尽きて
    // positive が 1 件に減り、negative も処理されなくなる。
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        broken: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0] } },
        neg: { class_type: 'CLIPTextEncode', inputs: { text: 'negative text' } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['broken', 0], negative: ['neg', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    const body = 'b'.repeat(65536);
    for (let index = 0; index < 201; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `${String(index).padStart(4, '0')}${body}` } };
        prompt.relay.inputs[`in${index}`] = [`e${index}`, 0];
    }
    prompt.z = { class_type: 'CLIPTextEncode', inputs: { text: 'zeroed text' } };
    prompt.zo = { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['z', 0] } };
    prompt.relay.inputs.zz = ['zo', 0];
    const result = summarize({ prompt });
    assert.equal(result.positive.length, 200);
    assert.deepEqual(texts(result.negative), ['negative text']);
    assert.equal(result.limited, true);
});

test('a parts listing with colliding bodies still reports the loss', () => {
    // ラベル・長さ・先頭/末尾が同じで中間だけ違う 201 件。
    const prefix = 'p'.repeat(40);
    const suffix = 's'.repeat(40);
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        broken: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0] } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['broken', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    for (let index = 0; index < 201; index += 1) {
        prompt[`b${index}`] = {
            class_type: 'CLIPTextEncode',
            inputs: { text: `${prefix}${String(index).padStart(4, '0')}${'m'.repeat(20)}${suffix}` },
        };
        prompt.relay.inputs[`in${index}`] = [`b${index}`, 0];
    }
    const result = summarize({ prompt });
    assert.equal(result.positive.length, 200);
    assert.ok(labels(result.positive).every(label => /\(incomplete, parts\)$/.test(label)), labels(result.positive)[0]);
});

/* ------- 大きな部品の分割接続と衝突本文（予測・追記の課金を 1 回に） ------- */

function splitRelayListing(counts, size) {
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        relay2: { class_type: 'MysteryRelay', inputs: {} },
        part1: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0] } },
        part2: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay2', 0] } },
        top: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['part1', 0], conditioning_2: ['part2', 0] } },
        neg: { class_type: 'CLIPTextEncode', inputs: { text: 'negative text' } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0], negative: ['neg', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    const body = 'x'.repeat(size);
    let index = 0;
    counts.forEach((count, group) => {
        const relayId = group === 0 ? 'relay' : 'relay2';
        for (let item = 0; item < count; item += 1) {
            prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `${String(index).padStart(4, '0')}${body}` } };
            prompt[relayId].inputs[`in${index}`] = [`e${index}`, 0];
            index += 1;
        }
    });
    return { prompt };
}

test('a split listing of large bodies keeps the effective prompts and the negative', () => {
    // 有効 150 件＋51 件（各 65,536 字）を 2 入力に分けて接続する。予測の課金を
    // 2 回払うと予算が尽きて positive が 1 件になり negative も消える。
    const result = summarize(splitRelayListing([150, 51], 65536));
    assert.ok(result.positive.length >= 1);
    // 予測の課金を 2 回払うと、ここで negative が消える。
    assert.deepEqual(texts(result.negative), ['negative text']);
});

test('colliding large bodies do not lose the effective prompts', () => {
    // ラベル・長さ・先頭/末尾が同じで中間だけ違う 201 件（各 65,536 字）。
    const prefix = 'p'.repeat(32);
    const suffix = 's'.repeat(32);
    const prompt = {
        relay: { class_type: 'MysteryRelay', inputs: {} },
        broken: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relay', 0] } },
        neg: { class_type: 'CLIPTextEncode', inputs: { text: 'negative text' } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['broken', 0], negative: ['neg', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    for (let index = 0; index < 201; index += 1) {
        const middle = `${String(index).padStart(4, '0')}${'m'.repeat(65536 - 68)}`;
        prompt[`b${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `${prefix}${middle}${suffix}` } };
        prompt.relay.inputs[`in${index}`] = [`b${index}`, 0];
    }
    prompt.z = { class_type: 'CLIPTextEncode', inputs: { text: 'zeroed' } };
    prompt.zo = { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['z', 0] } };
    prompt.relay.inputs.zz = ['zo', 0];
    const result = summarize({ prompt });
    assert.equal(result.positive.length, 200);
    assert.deepEqual(texts(result.negative), ['negative text']);
});

test('a large split listing keeps the negative port usable', () => {
    const result = summarize(splitRelayListing([200, 200], 65536));
    assert.ok(result.positive.length >= 1);
    assert.deepEqual(texts(result.negative), ['negative text']);
});

/* ---------- 部品列挙の上限近傍（重複・順序・素形/注記形の混在） ---------- */

function listingGraph(groups) {
    // 未解決入りの中継で部品列挙を強制し、複数の中継から同じ本文を重複提示する。
    const prompt = {
        container: { class_type: 'MysteryRelay', inputs: {} },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['container', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    groups.forEach((texts, group) => {
        prompt[`relay${group}`] = { class_type: 'MysteryRelay', inputs: {} };
        texts.forEach((text, index) => {
            prompt[`g${group}e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text } };
            prompt[`relay${group}`].inputs[`i${index}`] = [`g${group}e${index}`, 0];
        });
        prompt.container.inputs[`g${group}`] = [`relay${group}`, 0];
    });
    prompt.container.inputs.unresolved = ['missingNode', 0];
    return { prompt };
}

test('a duplicate re-presentation does not push out a new item near the cap', () => {
    // 先行 199 件＋既出項目 t0 の再提示＋新規 NEW。
    const distinct = Array.from({ length: 199 }, (unused, index) => `t${index}`);
    const result = summarize(listingGraph([distinct, ['t0', 'NEW']]));
    const all = texts(result.positive);
    assert.equal(new Set(all).size, 200);
    assert.ok(all.includes('NEW'), 'the new item is kept');
    assert.equal(result.limited, false);
});

test('re-listing the same items reports no loss', () => {
    const distinct = Array.from({ length: 199 }, (unused, index) => `t${index}`);
    const result = summarize(listingGraph([distinct, ['t199']]));
    assert.equal(new Set(texts(result.positive)).size, 200);
    assert.equal(result.limited, false);
});

test('listing invariants hold for generated combinations near the cap', () => {
    // 決定的な乱数で重複・順序・件数（上限未満／ちょうど／超過）を混ぜる。
    let seed = 20240613;
    const rand = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
    };
    const shuffle = list => {
        const copy = list.slice();
        for (let index = copy.length - 1; index > 0; index -= 1) {
            const swap = Math.floor(rand() * (index + 1));
            [copy[index], copy[swap]] = [copy[swap], copy[index]];
        }
        return copy;
    };
    for (let round = 0; round < 12; round += 1) {
        const total = [150, 199, 200, 201, 250][round % 5];
        const poolSize = 1 + Math.floor(rand() * total);
        const pool = Array.from({ length: poolSize }, (unused, index) => `p${index}`);
        const items = Array.from({ length: total }, () => pool[Math.floor(rand() * poolSize)]);
        const groups = [];
        let offset = 0;
        while (offset < items.length) {
            const size = Math.min(items.length - offset, 40 + Math.floor(rand() * 80));
            groups.push(shuffle(items.slice(offset, offset + size)));
            offset += size;
        }
        const result = summarize(listingGraph(groups));
        const kept = texts(result.positive);
        const distinctPool = new Set(items);
        // 参照実装: distinct を上限まで保持し、超過した distinct があれば実欠落。
        const expectedKept = Math.min(distinctPool.size, 200);
        const expectedLost = distinctPool.size > 200;
        assert.equal(new Set(kept).size, expectedKept, `round ${round} (${total} items, pool ${poolSize})`);
        assert.equal(result.limited, expectedLost, `round ${round} (${total} items, pool ${poolSize})`);
    }
});

/* ------- 部品列挙での素形／注記形の混在（emitParts 経路） ------- */

function mixedPartsGraph(relayAItems, relayBItems) {
    // ゼロ化入りの部品を混ぜて部品列挙（(parts) ラベル）を強制する。
    const prompt = {
        relayA: { class_type: 'MysteryRelay', inputs: {} },
        relayB: { class_type: 'MysteryRelay', inputs: {} },
        broken: { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['relayA', 0], conditioning_2: ['relayB', 0] } },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['broken', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
        zb: { class_type: 'CLIPTextEncode', inputs: { text: 'zeroed' } },
        zbo: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['zb', 0] } },
    };
    relayAItems.forEach(([title, text], index) => {
        prompt[`a${index}`] = { class_type: 'CLIPTextEncode', title, inputs: { text } };
        prompt.relayA.inputs[`i${index}`] = [`a${index}`, 0];
    });
    relayBItems.forEach(([title, text], index) => {
        prompt[`b${index}`] = { class_type: 'CLIPTextEncode', title, inputs: { text } };
        prompt.relayB.inputs[`i${index}`] = [`b${index}`, 0];
    });
    prompt.relayB.inputs.zz = ['zbo', 0];
    return { prompt };
}

test('an annotated duplicate does not consume a slot (annotated first)', () => {
    const plain = Array.from({ length: 199 }, (unused, index) => [`t${index}`, `v${index}`]);
    const result = summarize(mixedPartsGraph([['t0 (incomplete)', 'v0'], ...plain], [['NEWNODE', 'NEW']]));
    const all = texts(result.positive);
    assert.equal(new Set(all).size, 200);
    assert.ok(all.includes('NEW'));
    assert.equal(result.limited, false);
    assert.ok(labels(result.positive).every(label => /\(parts\)$/.test(label)));
});

test('an annotated duplicate does not consume a slot (annotated last)', () => {
    const plain = Array.from({ length: 199 }, (unused, index) => [`t${index}`, `v${index}`]);
    const result = summarize(mixedPartsGraph([...plain, ['t0 (incomplete)', 'v0']], [['NEWNODE', 'NEW']]));
    const all = texts(result.positive);
    assert.equal(new Set(all).size, 200);
    assert.ok(all.includes('NEW'));
    assert.equal(result.limited, false);
});

test('mixed-form listing invariants hold for generated combinations', () => {
    let seed = 987654321;
    const rand = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
    };
    const shuffle = list => {
        const copy = list.slice();
        for (let index = copy.length - 1; index > 0; index -= 1) {
            const swap = Math.floor(rand() * (index + 1));
            [copy[index], copy[swap]] = [copy[swap], copy[index]];
        }
        return copy;
    };
    for (let round = 0; round < 10; round += 1) {
        // 上限（200）に到達する件数を中心に、未満・ちょうど・超過を作る。
        const distinctCount = [150, 199, 200, 201, 240][round % 5];
        const items = [];
        for (let index = 0; index < distinctCount; index += 1) {
            const annotated = rand() < 0.3;
            items.push([annotated ? `d${index} (incomplete)` : `d${index}`, `v${index}`]);
        }
        // 重複（素形・注記形の混合）をいくつか足す。
        const duplicates = 1 + Math.floor(rand() * 5);
        for (let index = 0; index < duplicates; index += 1) {
            const source = Math.floor(rand() * distinctCount);
            items.push([rand() < 0.5 ? `d${source} (incomplete)` : `d${source}`, `v${source}`]);
        }
        const shuffled = shuffle(items);
        const half = Math.ceil(shuffled.length / 2);
        const result = summarize(mixedPartsGraph(shuffled.slice(0, half), shuffled.slice(half)));
        const kept = texts(result.positive);
        // 参照実装: 注記を落とした同一性で distinct を数え、上限まで保持。
        const expectedKept = Math.min(distinctCount, 200);
        const expectedLost = distinctCount > 200;
        assert.equal(new Set(kept).size, expectedKept, `round ${round}: distinct ${distinctCount}`);
        assert.equal(result.limited, expectedLost, `round ${round}: distinct ${distinctCount}`);
    }
});

test('repeated listings of a shared part stay bounded by the work budget', () => {
    // 共有部品（200 件×10,000 字）を 200 回再列挙する。重複の処理も課金されるので
    // 実作業は予算で頭打ちになる。
    const prompt = {};
    for (let index = 0; index < 200; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `b${index}-${'x'.repeat(10000)}` } };
    }
    prompt.shared = { class_type: 'CLIPTextEncode', inputs: {} };
    for (let index = 0; index < 200; index += 1) prompt.shared.inputs[`f${index}`] = [`e${index}`, 0];
    prompt.zb = { class_type: 'CLIPTextEncode', inputs: { text: 'zeroed' } };
    prompt.zbo = { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['zb', 0] } };
    const parents = [];
    for (let index = 0; index < 200; index += 1) {
        prompt[`p${index}`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['shared', 0], conditioning_2: ['zbo', 0] } };
        parents.push(`p${index}`);
    }
    prompt.top = { class_type: 'MysteryRelay', inputs: {} };
    parents.forEach((id, index) => { prompt.top.inputs[`p${index}`] = [id, 0]; });
    prompt.k = { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0] } };
    prompt.s = { class_type: 'SaveImage', inputs: { images: ['k', 0] } };
    const started = Date.now();
    const result = summarize({ prompt });
    const elapsed = Date.now() - started;
    assert.equal(result.limited, true);
    assert.ok(elapsed < 3000, `elapsed ${elapsed}ms`);
});

/* ---------- 予算枯渇時にも収集済みの部品列挙を崩壊させない ---------- */

function sharedListing(parents, extraDistinct = 0) {
    const prompt = {
        zb: { class_type: 'CLIPTextEncode', inputs: { text: 'zeroed' } },
        zbo: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['zb', 0] } },
        neg: { class_type: 'CLIPTextEncode', inputs: { text: 'negative text' } },
        top: { class_type: 'MysteryRelay', inputs: {} },
        k: { class_type: 'KSampler', inputs: { seed: 1, positive: ['top', 0], negative: ['neg', 0] } },
        s: { class_type: 'SaveImage', inputs: { images: ['k', 0] } },
    };
    for (let index = 0; index < 200; index += 1) {
        prompt[`e${index}`] = { class_type: 'CLIPTextEncode', inputs: { text: `b${index}-${'x'.repeat(10000)}` } };
    }
    prompt.shared = { class_type: 'CLIPTextEncode', inputs: {} };
    for (let index = 0; index < 200; index += 1) prompt.shared.inputs[`f${index}`] = [`e${index}`, 0];
    // 実欠落を作るための追加 distinct（共有部品の入力に足す）。
    for (let extra = 0; extra < extraDistinct; extra += 1) {
        prompt[`x${extra}`] = { class_type: 'CLIPTextEncode', inputs: { text: `extra${extra}` } };
        prompt.shared.inputs[`g${extra}`] = [`x${extra}`, 0];
    }
    for (let parent = 0; parent < parents; parent += 1) {
        prompt[`p${parent}`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['shared', 0], conditioning_2: ['zbo', 0] } };
        prompt.top.inputs[`p${parent}`] = [`p${parent}`, 0];
    }
    return { prompt };
}

test('budget exhaustion does not collapse a collected parts listing', () => {
    const result = summarize(sharedListing(60));
    const kept = texts(result.positive);
    // 収集済みの distinct 200 件が保持され、negative も残る。
    assert.equal(kept.length, 200);
    assert.equal(new Set(kept).size, 200);
    assert.deepEqual(texts(result.negative), ['negative text']);
    // 実欠落は無いので注記は付かない。
    assert.ok(labels(result.positive).every(label => !/incomplete/.test(label)), labels(result.positive)[0]);
});

test('budget exhaustion with a real loss is reported as limited and incomplete', () => {
    // 201 件目の distinct を足し、上限超過の実欠落を作る。
    const result = summarize(sharedListing(60, 5));
    const kept = texts(result.positive);
    assert.equal(new Set(kept).size, 200);
    assert.deepEqual(texts(result.negative), ['negative text']);
    assert.equal(result.limited, true);
    assert.ok(labels(result.positive).every(label => /\(incomplete/.test(label)), labels(result.positive)[0]);
});

test('an annotated duplicate already seen in plain form does not take a slot', () => {
    // 先に素形 199 件を保持し、その後に注記形の既出項目＋新規項目が来る。
    const plain = Array.from({ length: 199 }, (unused, index) => [`t${index}`, `v${index}`]);
    const result = summarize(mixedPartsGraph(plain, [['t0 (incomplete)', 'v0'], ['NEWNODE', 'NEW']]));
    const all = texts(result.positive);
    assert.equal(new Set(all).size, 200);
    assert.ok(all.includes('NEW'));
    assert.equal(result.limited, false);
    assert.ok(labels(result.positive).every(label => /\(parts\)$/.test(label)));
});

test('a failed prediction charge does not mark a duplicate as lost', () => {
    // 繰り返し列挙で予測枠を使い切っても、既出項目の再提示は欠落ではない。
    const result = summarize(sharedListing(120));
    const kept = texts(result.positive);
    assert.equal(new Set(kept).size, 200);
    assert.deepEqual(texts(result.negative), ['negative text']);
    // 実欠落が無いので (incomplete) は付かない（予測枠の枯渇は limited のみ）。
    assert.ok(labels(result.positive).every(label => !/incomplete/.test(label)), labels(result.positive)[0]);
    assert.equal(result.limited, true);
});
