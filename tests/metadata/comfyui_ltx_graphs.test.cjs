/*
 * LTX-style video graphs: the conditioning passes through LTXVConditioning /
 * LTXVCropGuides, the prompt is supplied by a PrimitiveStringMultiline link,
 * and the text encoder is loaded by LTXAVTextEncoderLoader.
 *
 * The summary used to lose the prompts (API format), substitute the encoder
 * file name for the prompt (workflow format), and repeat resolved text as
 * unconnected.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const ComfyUIParser = require('../../extension/comfyui_parser.js');

const summarize = ComfyUIParser.summarize;
const PROMPT = 'a slow camera push through neon rain, cinematic';
const NEGATIVE = 'blurry, low quality, watermark';

/** API-format graph: CFGGuider -> LTXVConditioning -> CLIPTextEncode x2. */
function ltxApiGraph() {
    return {
        '1': { class_type: 'PrimitiveStringMultiline', inputs: { value: PROMPT } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: NEGATIVE } },
        '4': {
            class_type: 'LTXVConditioning',
            inputs: { positive: ['2', 0], negative: ['3', 0] },
        },
        '5': {
            class_type: 'CFGGuider',
            inputs: { positive: ['4', 0], negative: ['4', 1], model: ['6', 0], cfg: 3.5 },
        },
        '6': { class_type: 'LTXAVTextEncoderLoader', inputs: { text_encoder: 'gemma_3_12B_it_fp4_mixed.safetensors' } },
        '7': {
            class_type: 'SamplerCustomAdvanced',
            inputs: { noise: ['8', 0], guider: ['5', 0], sampler: ['9', 0], sigmas: ['10', 0] },
        },
        '8': { class_type: 'RandomNoise', inputs: { noise_seed: 7 } },
        '9': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
        '10': { class_type: 'BasicScheduler', inputs: { steps: 30 } },
        '11': { class_type: 'SaveImage', inputs: { images: ['7', 0] } },
    };
}

/** Same graph in UI workflow format (widgets_values instead of literal inputs). */
function ltxWorkflowGraph() {
    return {
        nodes: [
            { id: 1, type: 'PrimitiveStringMultiline', widgets_values: [PROMPT], inputs: [] },
            { id: 2, type: 'CLIPTextEncode', widgets_values: [''], inputs: [{ name: 'text', link: 1 }] },
            { id: 3, type: 'CLIPTextEncode', widgets_values: [NEGATIVE], inputs: [] },
            {
                id: 4,
                type: 'LTXVConditioning',
                widgets_values: [],
                inputs: [{ name: 'positive', link: 2 }, { name: 'negative', link: 3 }],
            },
            {
                id: 5,
                type: 'CFGGuider',
                widgets_values: [3.5],
                inputs: [{ name: 'positive', link: 4 }, { name: 'negative', link: 5 }, { name: 'model', link: 6 }],
            },
            { id: 6, type: 'LTXAVTextEncoderLoader', widgets_values: ['gemma_3_12B_it_fp4_mixed.safetensors'], inputs: [] },
            {
                id: 7,
                type: 'SamplerCustomAdvanced',
                widgets_values: [],
                inputs: [
                    { name: 'noise', link: 7 },
                    { name: 'guider', link: 8 },
                    { name: 'sampler', link: 9 },
                    { name: 'sigmas', link: 10 },
                ],
            },
            { id: 8, type: 'RandomNoise', widgets_values: [7], inputs: [] },
            { id: 9, type: 'KSamplerSelect', widgets_values: ['euler'], inputs: [] },
            { id: 10, type: 'BasicScheduler', widgets_values: [30], inputs: [] },
            { id: 11, type: 'SaveImage', widgets_values: ['ltx/output'], inputs: [{ name: 'images', link: 11 }] },
        ],
        links: [
            [1, 1, 0, 2, 0, 'STRING'],
            [2, 2, 0, 4, 0, 'CONDITIONING'],
            [3, 3, 0, 4, 1, 'CONDITIONING'],
            [4, 4, 0, 5, 0, 'CONDITIONING'],
            [5, 4, 1, 5, 1, 'CONDITIONING'],
            [6, 6, 0, 5, 2, 'CLIP'],
            [7, 8, 0, 7, 0, 'NOISE'],
            [8, 5, 0, 7, 1, 'GUIDER'],
            [9, 9, 0, 7, 2, 'SAMPLER'],
            [10, 10, 0, 7, 3, 'SIGMAS'],
            [11, 7, 0, 11, 0, 'LATENT'],
        ],
    };
}

function texts(entries) {
    return Array.from(entries || [], entry => entry.text);
}

test('API-format LTX conditioning keeps both prompts in the summary', () => {
    const result = summarize({ prompt: ltxApiGraph() });
    assert.deepEqual(texts(result.positive), [PROMPT]);
    assert.deepEqual(texts(result.negative), [NEGATIVE]);
    assert.equal(result.primary, 'graph');
});

test('UI-format LTX conditioning resolves the linked string widget', () => {
    const result = summarize({ workflow: ltxWorkflowGraph() });
    assert.deepEqual(texts(result.positive), [PROMPT]);
    assert.deepEqual(texts(result.negative), [NEGATIVE]);
    // エンコーダのファイル名はプロンプトではない。
    for (const entry of [...result.positive, ...result.negative, ...result.unconnected]) {
        assert.equal(/safetensors/.test(entry.text), false, entry.label);
    }
});

test('the text encoder loader never becomes a prompt', () => {
    const api = summarize({ prompt: ltxApiGraph() });
    for (const entry of [...api.positive, ...api.negative, ...api.unconnected]) {
        assert.equal(/safetensors/.test(entry.text), false, `API: ${entry.label}`);
    }
    const workflow = summarize({ workflow: ltxWorkflowGraph() });
    for (const entry of [...workflow.positive, ...workflow.negative, ...workflow.unconnected]) {
        assert.equal(/safetensors/.test(entry.text), false, `workflow: ${entry.label}`);
    }
});

test('the loader is not read through the compatibility shim either', () => {
    // 名前に TextEncode を含むだけの未知ノードは、互換読み取りでは読む。
    const shimmed = summarize({ prompt: {
        '1': { class_type: 'Custom TextEncode Node', inputs: { text: 'shim prompt' } },
        '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    } });
    assert.deepEqual(texts(shimmed.positive), ['shim prompt']);

    // しかし Loader 系は対象外。モデルのファイル名もプロンプトにしない。
    const loader = summarize({ prompt: {
        '1': { class_type: 'Some TextEncoderLoader', inputs: { text: 'model.safetensors' } },
        '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    } });
    assert.deepEqual(loader.positive, []);
    assert.deepEqual(loader.unconnected, []);

    // 互換読み取りでファイル名のリテラルが来ても採用しない。
    const fileNameOnly = summarize({ prompt: {
        '1': { class_type: 'Custom TextEncode Node', inputs: { text: 'weights.safetensors' } },
        '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    } });
    assert.deepEqual(fileNameOnly.positive, []);
});

test('a text resolved by one graph is not repeated as unconnected from another', () => {
    const result = summarize({
        prompt: {
            '1': { class_type: 'CLIPTextEncode', inputs: { text: 'shared prompt text' } },
            '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
            '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
        workflow: {
            nodes: [
                { id: 1, type: 'CLIPTextEncode', widgets_values: ['shared prompt text'], inputs: [] },
                // 未接続の複製（別ラベル）も、解決済みの本文なら繰り返さない。
                { id: 2, type: 'CLIPTextEncode', title: 'Draft encoder', widgets_values: ['shared prompt text'], inputs: [] },
                { id: 3, type: 'CLIPTextEncode', title: 'Draft negative', widgets_values: ['unused draft'], inputs: [] },
            ],
            links: [],
        },
    });
    assert.deepEqual(texts(result.positive), ['shared prompt text']);
    assert.deepEqual(
        texts(result.unconnected),
        ['unused draft'],
        'the resolved text is not repeated, the unused draft stays'
    );
});

test('two unconnected drafts with the same text stay separate', () => {
    // 同一本文でも別ノードなら別項目。本文だけを理由に畳むと、二重収集の
    // ような上流の不具合が見えなくなる。
    const result = summarize({ workflow: {
        nodes: [
            { id: 1, type: 'CLIPTextEncode', title: 'A', widgets_values: ['orphan text'], inputs: [] },
            { id: 2, type: 'CLIPTextEncode', title: 'B', widgets_values: ['orphan text'], inputs: [] },
        ],
        links: [],
    } });
    const entries = Array.from(result.unconnected);
    assert.equal(entries.length, 2);
    assert.deepEqual(Array.from(entries, entry => entry.text), ['orphan text', 'orphan text']);
});
test('an unregistered conditioning node is still never split by slot order', () => {
    // 未登録ノードでは出力スロットで片側を選ばない（順序推測の禁止）。両側に
    // 同じ組が並ぶのは安全側の既存挙動であり、LTX の登録で変わらない。
    const unknown = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'unknown positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'unknown negative' } },
        '3': {
            class_type: 'Some Unknown Conditioning Node',
            inputs: { conditioning_1: ['1', 0], conditioning_2: ['2', 0] },
        },
        '4': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0], negative: ['3', 1] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    // 既定スロットは全リンクの和集合、スロット指定側は空のまま（推測しない）。
    assert.deepEqual(new Set(texts(unknown.positive)), new Set(['unknown positive', 'unknown negative']));
    assert.deepEqual(texts(unknown.negative), []);
    // スロット順で片側を選んでいたら、正は 1 件になる（その回帰を防ぐ）。
    assert.notEqual(texts(unknown.positive).length, 1);
});

test('LTXVCropGuides keeps its latent output out of the prompt sides', () => {
    const graph = {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'crop positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'crop negative' } },
        '3': { class_type: 'LTXVConditioning', inputs: { positive: ['1', 0], negative: ['2', 0] } },
        // slot 0=positive / 1=negative / 2=latent
        '4': { class_type: 'LTXVCropGuides', inputs: { positive: ['3', 0], negative: ['3', 1] } },
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 0], negative: ['4', 1] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    };
    const result = summarize({ prompt: graph });
    assert.deepEqual(texts(result.positive), ['crop positive']);
    assert.deepEqual(texts(result.negative), ['crop negative']);

    // latent（slot 2）を conditioning として読むと、本文が混入する。
    const latentAsPositive = summarize({ prompt: {
        ...graph,
        '5': { class_type: 'KSampler', inputs: { seed: 1, positive: ['4', 2], negative: ['4', 1] } },
    } });
    assert.deepEqual(texts(latentAsPositive.positive), [], 'the latent output is not a prompt');
    assert.deepEqual(texts(latentAsPositive.negative), ['crop negative']);
});
