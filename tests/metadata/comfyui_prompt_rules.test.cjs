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
