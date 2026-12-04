/*
 * Conditioning semantics: verified output slots, bypass-free literals and the
 * zeroed branch.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { summarize } = require('../../extension/comfyui_parser.js');

function samplerGraph(extraNodes) {
    return {
        '10': { class_type: 'CLIPTextEncode', inputs: { text: 'kept positive' } },
        '11': { class_type: 'CLIPTextEncode', inputs: { text: 'zeroed text' } },
        '12': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['11', 0] } },
        '13': {
            class_type: 'KSampler',
            inputs: { seed: 1, positive: ['10', 0], negative: ['12', 0] },
        },
        '14': { class_type: 'SaveImage', inputs: { images: ['13', 0] } },
        ...extraNodes,
    };
}

test('a zeroed conditioning branch is not shown as an effective prompt', () => {
    const result = summarize({ prompt: samplerGraph() });
    assert.deepEqual(result.positive.map(entry => entry.text), ['kept positive']);
    assert.deepEqual(result.negative, [], 'the zeroed branch is not a negative prompt');
    const zeroed = result.unconnected.find(entry => entry.text === 'zeroed text');
    assert.ok(zeroed, 'the text is still visible');
    assert.match(zeroed.label, /ConditioningZeroOut/);
});

test('a zeroed recipient keeps the upstream text out of the summary for that port', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'discarded' } },
        '2': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['1', 0] } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(result.positive, []);
    assert.equal(result.unconnected.some(entry => entry.text === 'discarded'), true);
});

test('ControlNetApplyAdvanced output slots resolve positive and negative in API format', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'source positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'source negative' } },
        '3': {
            class_type: 'ControlNetApplyAdvanced',
            inputs: { positive: ['1', 0], negative: ['2', 0] },
        },
        '4': {
            class_type: 'KSampler',
            inputs: { seed: 1, positive: ['3', 0], negative: ['3', 1] },
        },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(result.positive.map(entry => entry.text), ['source positive']);
    assert.deepEqual(result.negative.map(entry => entry.text), ['source negative']);
});

test('ControlNetApplyAdvanced in UI format uses its declared slot meaning', () => {
    const result = summarize({ workflow: {
        nodes: [
            { id: 1, type: 'CLIPTextEncode', title: 'Positive', widgets_values: ['ui positive'], inputs: [] },
            { id: 2, type: 'CLIPTextEncode', title: 'Negative', widgets_values: ['ui negative'], inputs: [] },
            {
                id: 3,
                type: 'ControlNetApplyAdvanced',
                inputs: [{ name: 'positive', link: 1 }, { name: 'negative', link: 2 }],
                outputs: [{ name: 'CONDITIONING', slot_index: 0 }, { name: 'CONDITIONING', slot_index: 1 }],
            },
            {
                id: 4,
                type: 'KSampler',
                widgets_values: [1, 'fixed', 20, 5, 'euler', 'normal', 1],
                inputs: [{ name: 'positive', link: 3 }, { name: 'negative', link: 4 }],
            },
            { id: 5, type: 'SaveImage', inputs: [{ name: 'images', link: 5 }] },
        ],
        links: [
            [1, 1, 0, 3, 0, 'CONDITIONING'],
            [2, 2, 0, 3, 1, 'CONDITIONING'],
            [3, 3, 0, 4, 0, 'CONDITIONING'],
            [4, 3, 1, 4, 1, 'CONDITIONING'],
            [5, 4, 0, 5, 0, 'IMAGE'],
        ],
    } });
    assert.deepEqual(result.positive.map(entry => entry.text), ['ui positive']);
    assert.deepEqual(result.negative.map(entry => entry.text), ['ui negative']);
});

test('an unverified CONDITIONING node is not split by link position', () => {
    const result = summarize({ workflow: {
        nodes: [
            { id: 1, type: 'CLIPTextEncode', widgets_values: ['first input'] },
            { id: 2, type: 'CLIPTextEncode', widgets_values: ['second input'] },
            {
                id: 3,
                type: 'Some Unknown Conditioning Node',
                inputs: [{ name: 'conditioning_1', link: 1 }, { name: 'conditioning_2', link: 2 }],
                outputs: [{ name: 'CONDITIONING', slot_index: 0 }, { name: 'CONDITIONING', slot_index: 1 }],
            },
            {
                id: 4,
                type: 'KSampler',
                widgets_values: [1, 'fixed', 20, 5, 'euler', 'normal', 1],
                inputs: [{ name: 'positive', link: 3 }],
            },
            { id: 5, type: 'SaveImage', inputs: [{ name: 'images', link: 4 }] },
        ],
        links: [
            [1, 1, 0, 3, 0, 'CONDITIONING'],
            [2, 2, 0, 3, 1, 'CONDITIONING'],
            [3, 3, 0, 4, 0, 'CONDITIONING'],
            [4, 4, 0, 5, 0, 'IMAGE'],
        ],
    } });
    // Either every conditioning input is reported or none is; what must never
    // happen is a single one picked because of its link position.
    const texts = result.positive.map(entry => entry.text);
    assert.notDeepEqual(texts, ['first input']);
    assert.notDeepEqual(texts, ['second input']);
});

test('UI-format Flux/SD3/HunyuanDiT encoders read their widget prompts', () => {
    const cases = [
        { type: 'CLIPTextEncodeFlux', widgets: ['flux clip text', 'flux t5 text', 3.5], prompts: ['flux clip text', 'flux t5 text'] },
        { type: 'CLIPTextEncodeSD3', widgets: ['sd3 clip text', 'sd3 clip g', 'sd3 t5', 'none'], prompts: ['sd3 clip text', 'sd3 clip g', 'sd3 t5'] },
        { type: 'CLIPTextEncodeHunyuanDiT', widgets: ['hunyuan bert', 'hunyuan mt5'], prompts: ['hunyuan bert', 'hunyuan mt5'] },
    ];
    for (const item of cases) {
        const result = summarize({ workflow: {
            nodes: [
                { id: 1, type: item.type, widgets_values: item.widgets, inputs: [] },
                {
                    id: 2,
                    type: 'KSampler',
                    widgets_values: [1, 'fixed', 20, 5, 'euler', 'normal', 1],
                    inputs: [{ name: 'positive', link: 1 }],
                },
                { id: 3, type: 'SaveImage', inputs: [{ name: 'images', link: 2 }] },
            ],
            links: [[1, 1, 0, 2, 0, 'CONDITIONING'], [2, 2, 0, 3, 0, 'IMAGE']],
        } });
        const shown = result.positive.map(entry => entry.text).join('\n');
        for (const prompt of item.prompts) {
            assert.equal(shown.includes(prompt), true, `${item.type} shows ${prompt}`);
        }
    }
});
