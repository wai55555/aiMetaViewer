/*
 * Graph shapes beyond the plain KSampler graph.
 *
 *  - sampler-role nodes that are not named KSampler (UltimateSDUpscale,
 *    FaceDetailer) still own the prompt and the grid values,
 *  - the classifier can use "a sampler plus extracted parameters" as a
 *    generation signal even when the graph carries no prompt text,
 *  - post-processing graphs get a small set of facts instead of an empty
 *    summary,
 *  - prompt compositors show their field texts (or the recorded preview),
 *  - a Director/Guide chain keeps its prompt attributed, and an unregistered
 *    relay is reported as connected-but-unattributed,
 *  - a NovelAI record carried by `parameters` is interpreted like a Comment.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ComfyUIParser = require('../../extension/comfyui_parser.js');
const MetadataClassifier = require('../../extension/metadata_classifier.js');

const REPO = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');

function loadUi() {
    const context = { window: { ComfyUIParser, MetadataClassifier }, console };
    vm.runInNewContext(uiSource, context);
    return context.window;
}

const summarize = ComfyUIParser.summarize;

function texts(entries) {
    return Array.from(entries || [], entry => entry.text);
}

/* ------------------------------------------------------------ REQ-R2-1 */

function anchorGraph(type, { seed = 777, steps = 22, cfg = 5.5 } = {}) {
    return {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'anchor positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'anchor negative' } },
        '3': {
            class_type: type,
            inputs: {
                positive: ['1', 0],
                negative: ['2', 0],
                seed,
                steps,
                cfg,
            },
        },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    };
}

test('a sampler-role node without the KSampler name still owns prompts and grid values', () => {
    for (const type of ['UltimateSDUpscale', 'FaceDetailer']) {
        const result = summarize({ prompt: anchorGraph(type) });
        assert.deepEqual(texts(result.positive), ['anchor positive'], type);
        assert.deepEqual(texts(result.negative), ['anchor negative'], type);
        assert.deepEqual(result.unconnected, [], `${type} prompts are not unconnected`);
        const rows = Object.fromEntries(result.grid.map(row => [row.key, row.value]));
        assert.equal(rows.Seed, '777', type);
        assert.equal(rows.Steps, '22', type);
        assert.equal(rows.CFG, '5.5', type);
    }
});

test('a named sampler keeps its priority for the grid', () => {
    const graph = anchorGraph('UltimateSDUpscale', { seed: 999, steps: 44 });
    graph['5'] = {
        class_type: 'KSampler',
        inputs: { seed: 111, steps: 20, cfg: 7, positive: ['1', 0], negative: ['2', 0] },
    };
    graph['6'] = { class_type: 'SaveImage', inputs: { images: ['5', 0] } };
    const result = summarize({ prompt: graph });
    const rows = Object.fromEntries(result.grid.map(row => [row.key, row.value]));
    assert.equal(rows.Seed, '111', 'the named sampler wins');
    assert.equal(rows.Steps, '20');
});

test('a plain KSampler graph keeps its existing behaviour', () => {
    const graph = {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'plain positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'plain negative' } },
        '3': {
            class_type: 'KSampler',
            inputs: { seed: 5, steps: 20, cfg: 8, sampler_name: 'euler', positive: ['1', 0], negative: ['2', 0] },
        },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    };
    const result = summarize({ prompt: graph });
    assert.deepEqual(texts(result.positive), ['plain positive']);
    assert.deepEqual(texts(result.negative), ['plain negative']);
    const rows = Object.fromEntries(result.grid.map(row => [row.key, row.value]));
    assert.equal(rows.Seed, '5');
    assert.equal(rows.Steps, '20');
    assert.equal(rows.CFG, '8');
});

/* ------------------------------------------------------------ REQ-R2-2 */

test('a sampler with parameters is a generation signal even without prompt text', () => {
    const generationGraph = {
        '1': { class_type: 'SeedVR2Conditioning', inputs: { seed: 42 } },
        '2': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    };
    assert.equal(MetadataClassifier.hasGraphGenerationSignal({ nodes: Object.values(generationGraph) }), true);
    const classified = MetadataClassifier.classifyMetadata({ workflow: generationGraph });
    assert.equal(classified.hasGeneration, true);
    assert.equal(classified.entries[0].reason, 'graph-generation-signal');

    // 後処理グラフは workflow シグナルのまま（生成記録にはしない）。
    const postProcess = {
        '1': { class_type: 'LoadImage', inputs: { image: 'in.png' } },
        '2': { class_type: 'ImageScale', inputs: { image: ['1', 0], upscale_method: 'lanczos', width: 2048 } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    };
    assert.equal(MetadataClassifier.hasGraphGenerationSignal(postProcess), false);
    const postClassified = MetadataClassifier.classifyMetadata({ workflow: postProcess });
    assert.equal(postClassified.hasGeneration, false);
    assert.equal(postClassified.hasWorkflow, true);
    assert.equal(postClassified.hasDisplaySignal, true);
});

/* ------------------------------------------------------------ REQ-R2-3 */

test('a post-processing graph reports its facts instead of an empty summary', () => {
    const postProcess = {
        '1': { class_type: 'LoadImage', inputs: { image: 'source.png' } },
        '2': { class_type: 'UltralyticsDetectorProvider', inputs: { model_name: 'bbox/face_yolov8m.pt' } },
        '3': { class_type: 'UpscaleModelLoader', inputs: { model_name: '4x-UltraSharp.pth' } },
        '4': {
            class_type: 'ImageUpscaleWithModel',
            inputs: { upscale_model: ['3', 0], image: ['1', 0] },
        },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0], filename_prefix: 'upscaled/output' } },
    };
    const summary = summarize({ prompt: postProcess });
    const facts = Object.fromEntries(summary.facts.map(fact => [fact.key, fact.value]));
    assert.equal(facts.Detector, 'bbox/face_yolov8m.pt');
    assert.equal(facts['Upscale model'], '4x-UltraSharp.pth');
    assert.equal(facts['Input file'], 'source.png');
    assert.equal(facts['Output file'], 'upscaled/output');
    // 全ノードの列挙はしない（プロンプトも Unconnected も無い）。
    assert.deepEqual(summary.positive, []);
    assert.deepEqual(summary.unconnected, []);
    assert.equal(summary.facts.length <= 5, true);

    const ui = loadUi();
    const sections = ui.buildSections({ prompt: postProcess });
    const factsSection = sections.find(section => section.id === 'comfySummaryFacts');
    assert.ok(factsSection, 'the facts are rendered as a section');
    assert.equal(factsSection.children.some(child => child.text === 'bbox/face_yolov8m.pt'), true);
});

test('a generation graph does not get post-processing facts', () => {
    const summary = summarize({ prompt: anchorGraph('UltimateSDUpscale') });
    assert.deepEqual(summary.facts, []);
});

/* ------------------------------------------------------------ REQ-R2-4 */

function danbooruGraph({ preview = '' } = {}) {
    return {
        '1': {
            class_type: 'DanbooruPositivePromptEncode',
            title: 'Danbooru Positive',
            inputs: {
                quality_and_style: 'best quality, absurdres',
                danbooru_tags: '1girl, solo, cat ears',
                ...(preview ? { converted_prompt_preview: preview } : {}),
            },
        },
        '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    };
}

test('a prompt compositor shows its field texts under the node label', () => {
    const result = summarize({ prompt: danbooruGraph() });
    assert.equal(result.positive.length, 1);
    assert.equal(result.positive[0].label, 'Danbooru Positive');
    assert.match(result.positive[0].text, /best quality, absurdres/);
    assert.match(result.positive[0].text, /1girl, solo, cat ears/);
});

test('a recorded preview wins over the field texts', () => {
    const result = summarize({ prompt: danbooruGraph({ preview: 'converted: 1girl, solo, cat ears' }) });
    assert.deepEqual(texts(result.positive), ['converted: 1girl, solo, cat ears']);
});

/* ------------------------------------------------------------ REQ-R2-5 */

test('a Director/Guide chain keeps its prompt attributed', () => {
    const graph = {
        '1': { class_type: 'MiniMaxH3Director', inputs: { prompt: 'director prompt' } },
        '2': { class_type: 'MiniMaxH3DirectorGuide', inputs: { conditioning: ['1', 0] } },
        '3': { class_type: 'BasicGuider', inputs: { conditioning: ['2', 0], model: ['4', 0] } },
        '4': { class_type: 'UNETLoader', inputs: { unet_name: 'model.safetensors' } },
        '5': {
            class_type: 'SamplerCustomAdvanced',
            inputs: { noise: ['6', 0], guider: ['3', 0], sampler: ['7', 0], sigmas: ['8', 0], latent_image: ['9', 0] },
        },
        '6': { class_type: 'RandomNoise', inputs: { noise_seed: 1 } },
        '7': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
        '8': { class_type: 'BasicScheduler', inputs: { steps: 20 } },
        '9': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024 } },
        '10': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    };
    const result = summarize({ prompt: graph });
    assert.deepEqual(texts(result.positive), ['director prompt']);
    assert.deepEqual(result.unconnected, []);
    assert.deepEqual(result.unattributed, []);
});

test('an unregistered relay on the guider chain is reported as unattributed', () => {
    const graph = {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'relay positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'relay negative' } },
        '3': {
            class_type: 'Some Conditioning Pair Node',
            inputs: { conditioning_1: ['1', 0], conditioning_2: ['2', 0] },
        },
        '4': { class_type: 'BasicGuider', inputs: { conditioning: ['3', 0] } },
        '5': { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    };
    const result = summarize({ prompt: graph });
    assert.deepEqual(result.positive, [], 'the side is not guessed');
    assert.deepEqual(result.negative, []);
    assert.deepEqual(result.unconnected, [], 'connected prompts are not drafts');
    assert.deepEqual(
        new Set(texts(result.unattributed)),
        new Set(['relay positive', 'relay negative'])
    );

    const ui = loadUi();
    const sections = ui.buildSections({ prompt: graph });
    assert.ok(sections.some(section => section.id === 'comfySummaryUnattributed'));
});

/* ------------------------------------------------------------ REQ-R2-7 */

function novelAiRecord(extra = {}) {
    return {
        model_name: 'NovelAI Diffusion V5',
        signed_hash: 'ngqCWNg1sZTAqv5Dyrrb0udDy/zErfXFedMRmLJPqMjmvL/vv2P3cSrHHjz0GTDsoH0N4tQuLjWvFjUZqMtTBg==',
        prompt: 'template positive',
        uc: 'template negative',
        steps: 28,
        seed: 1340544725,
        scale: 6,
        v4_prompt: { caption: { base_caption: 'v4 positive', char_captions: [] } },
        v4_negative_prompt: { caption: { base_caption: 'v4 negative' } },
        ...extra,
    };
}

test('a NovelAI record carried by parameters is interpreted like a Comment', () => {
    const record = novelAiRecord();
    const fromComment = loadUi().buildSections({ Comment: JSON.stringify(record), Description: 'v4 positive' });
    const fromParameters = loadUi().buildSections({
        parameters: JSON.stringify(record),
        Description: 'v4 positive',
    });
    const ids = sections => Array.from(sections, section => section.id);
    assert.deepEqual(ids(fromParameters), ids(fromComment), 'same sections as the Comment carrier');
    assert.equal(ids(fromParameters).includes('positive'), true);
    assert.equal(ids(fromParameters).includes('negative'), true);
    assert.equal(ids(fromParameters).includes('novelaiParams'), true);

    const ui = loadUi();
    assert.match(ui.detectGenerator({ parameters: JSON.stringify(record) }), /^NovelAI/);

    // 書き戻し先は parameters 側を指す。
    const positive = fromParameters.find(section => section.id === 'positive');
    assert.equal(positive.dataFields.every(field => field.startsWith('parameters.') || field === 'description'), true);
    const negative = fromParameters.find(section => section.id === 'negative');
    assert.equal(negative.dataFields.some(field => field.startsWith('parameters.')), true);
});

test('actual_prompts wins over the template prompts', () => {
    const record = novelAiRecord({
        actual_prompts: { positive: 'actual positive', negative: 'actual negative' },
    });
    const sections = loadUi().buildSections({ parameters: JSON.stringify(record) });
    const positive = sections.find(section => section.id === 'positive');
    const negative = sections.find(section => section.id === 'negative');
    assert.equal(positive.text, 'actual positive');
    assert.equal(negative.text, 'actual negative');
    assert.deepEqual(Array.from(positive.dataFields), ['parameters.actual_prompts']);
    assert.deepEqual(Array.from(negative.dataFields), ['parameters.actual_prompts']);
});

test('a V5 record without v4_prompt still shows the actual prompts', () => {
    // V5 は v4_prompt を持たない。旧形式の分岐へ流すとテンプレート側の prompt が出る。
    const record = novelAiRecord({
        actual_prompts: { positive: 'actual positive' },
    });
    delete record.v4_prompt;
    delete record.v4_negative_prompt;
    const sections = loadUi().buildSections({ parameters: JSON.stringify(record) });
    const positive = sections.find(section => section.id === 'positive');
    assert.equal(positive.text, 'actual positive', 'the used prompt wins over the template prompt');
    assert.deepEqual(Array.from(positive.dataFields), ['parameters.actual_prompts']);
    // 負プロンプトは従来どおりテンプレート側（uc）から読む。
    const negative = sections.find(section => section.id === 'negative');
    assert.equal(negative.text, 'template negative');
});

test('a NovelAI record in parameters is not read as a platform record', () => {
    assert.equal(ComfyUIParser.parsePlatformRecord(novelAiRecord()), null);
});

/* ------------------------------------------- レビュー指摘（継ぎ目と担体の解釈） */

test('a shape anchor is recognised in a UI workflow as well as in an API prompt', () => {
    const api = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'api positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'api negative' } },
        '3': {
            class_type: 'FaceDetailer',
            inputs: { positive: ['1', 0], negative: ['2', 0], seed: 7, steps: 20, cfg: 5 },
        },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(api.positive), ['api positive']);
    assert.equal(api.grid.some(row => row.key === 'Steps' && row.value === '20'), true);

    // UI 形式: リンクは graph.links にしか無く、widget は inputs の名前付き値。
    const workflow = summarize({ workflow: {
        nodes: [
            { id: 1, type: 'CLIPTextEncode', widgets_values: ['ui positive'], inputs: [] },
            { id: 2, type: 'CLIPTextEncode', widgets_values: ['ui negative'], inputs: [] },
            {
                id: 3,
                type: 'FaceDetailer',
                inputs: [
                    { name: 'positive', link: 1 },
                    { name: 'negative', link: 2 },
                    { name: 'seed', value: 7 },
                    { name: 'steps', value: 20 },
                ],
            },
            { id: 4, type: 'SaveImage', inputs: [{ name: 'images', link: 3 }] },
        ],
        links: [
            [1, 1, 0, 3, 0, 'CONDITIONING'],
            [2, 2, 0, 3, 1, 'CONDITIONING'],
            [3, 3, 0, 4, 0, 'IMAGE'],
        ],
    } });
    assert.deepEqual(texts(workflow.positive), ['ui positive']);
    assert.deepEqual(texts(workflow.negative), ['ui negative']);
    assert.equal(workflow.grid.some(row => row.key === 'Steps' && row.value === '20'), true);
});

test('a zeroed conditioning on the guider chain is not an effective prompt', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'discarded prompt' } },
        '2': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['1', 0] } },
        '3': { class_type: 'BasicGuider', inputs: { conditioning: ['2', 0] } },
        '4': { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), [], 'the zeroed prompt is not a positive prompt');
    assert.equal(
        result.unconnected.some(entry => entry.text === 'discarded prompt' && /ConditioningZeroOut/.test(entry.label)),
        true,
        'it stays visible as a zeroed branch'
    );
});

test('a guider chain keeps the side of a verified output slot', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'slot positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'slot negative' } },
        '3': {
            class_type: 'LTXVConditioning',
            inputs: { positive: ['1', 0], negative: ['2', 0] },
        },
        // 中継は conditioning だけを持ち、どのスロットから来たかはリンクが持つ。
        '4': { class_type: 'Some Guider Relay', inputs: { conditioning: ['3', 1] } },
        '5': { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(result.negative), ['slot negative'], 'slot 1 is the negative side');
    assert.deepEqual(texts(result.positive), []);
});

test('a NovelAI record in generation_data keeps its structured display', () => {
    const record = JSON.stringify({
        prompt: 'a cat on a windowsill',
        uc: 'blurry, lowres',
        seed: 42,
        steps: 28,
        sampler: 'k_euler',
    });
    const result = summarize({ extraMetadata: record });
    assert.deepEqual(texts(result.positive), ['a cat on a windowsill']);
    assert.deepEqual(texts(result.negative), ['blurry, lowres']);
    assert.equal(result.grid.some(row => row.key === 'Seed' && row.value === '42'), true);
    assert.equal(result.grid.some(row => row.key === 'Steps' && row.value === '28'), true);

    // Comment 担体は UI 側の専用解釈が扱うため、ここでは記録にしない。
    const comment = summarize({ Comment: record });
    assert.deepEqual(comment.positive, []);
});

test('a sampler selector alone is not a generation signal', () => {
    const classifier = require('../../extension/metadata_classifier.js');
    const selectorOnly = {
        prompt: {
            '1': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
            '2': { class_type: 'BasicScheduler', inputs: { steps: 30 } },
        },
    };
    assert.equal(classifier.hasGraphGenerationSignal(selectorOnly.prompt), false);
    const real = { prompt: { '1': { class_type: 'KSampler', inputs: { seed: 1, steps: 20 } } } };
    assert.equal(classifier.hasGraphGenerationSignal(real.prompt), true);
    const advanced = { prompt: { '1': { class_type: 'SamplerCustomAdvanced', inputs: { noise_seed: 3, steps: 12 } } } };
    assert.equal(classifier.hasGraphGenerationSignal(advanced.prompt), true);
    // seed / steps / cfg をすべてリンクで受けているサンプラーは、抽出できる
    // パラメータが無いので生成シグナルにしない。
    const linkedOnly = { prompt: { '1': { class_type: 'KSampler', inputs: {
        positive: ['2', 0], negative: ['3', 0], seed: ['4', 0], steps: ['4', 1], cfg: ['4', 2],
    } } } };
    assert.equal(classifier.hasGraphGenerationSignal(linkedOnly.prompt), false);
});

test('a workflow-format anchor with parameters is a generation signal', () => {
    const classifier = require('../../extension/metadata_classifier.js');
    const workflow = {
        nodes: [
            { id: 3, type: 'FaceDetailer', inputs: [
                { name: 'positive', link: 1 },
                { name: 'negative', link: 2 },
                { name: 'seed', value: 7 },
                { name: 'steps', value: 20 },
            ] },
        ],
        links: [],
    };
    assert.equal(classifier.hasGraphGenerationSignal(workflow), true);
    // パラメータを持たない選択ノードだけでは生成シグナルにしない。
    const selector = { nodes: [{ id: 1, type: 'KSamplerSelect', widgets_values: ['euler'], inputs: [] }], links: [] };
    assert.equal(classifier.hasGraphGenerationSignal(selector), false);
});

test('a sampler on a dead branch does not hide the anchor values of the output', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'anchor positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'anchor negative' } },
        '3': {
            class_type: 'FaceDetailer',
            inputs: { positive: ['1', 0], negative: ['2', 0], seed: 11, steps: 22, cfg: 4 },
        },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
        // 出力に繋がらない枯れ枝のサンプラー。
        '9': { class_type: 'KSampler', inputs: { seed: 999, steps: 1, cfg: 1, positive: ['1', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['anchor positive']);
    assert.equal(result.grid.some(row => row.key === 'Seed' && row.value === '11'), true);
    assert.equal(result.grid.some(row => row.key === 'Seed' && row.value === '999'), false);
});

test('a UI-format upscaler anchor attributes its connected prompts', () => {
    // SaveImage が直接読むノード（末端）は、widget の位置から seed を読めなくても
    // 正負のプロンプトの帰属先として扱う。
    const result = summarize({ workflow: {
        nodes: [
            { id: 1, type: 'CLIPTextEncode', widgets_values: ['ui positive'], inputs: [] },
            { id: 2, type: 'CLIPTextEncode', widgets_values: ['ui negative'], inputs: [] },
            {
                id: 3,
                type: 'UltimateSDUpscale',
                widgets_values: [2, 7, 'fixed', 20, 4, 'euler', 'normal', 0.2],
                inputs: [{ name: 'positive', link: 1 }, { name: 'negative', link: 2 }],
            },
            { id: 4, type: 'SaveImage', inputs: [{ name: 'images', link: 3 }] },
        ],
        links: [
            [1, 1, 0, 3, 0, 'CONDITIONING'],
            [2, 2, 0, 3, 1, 'CONDITIONING'],
            [3, 3, 0, 4, 0, 'IMAGE'],
        ],
    } });
    assert.deepEqual(texts(result.positive), ['ui positive']);
    assert.deepEqual(texts(result.negative), ['ui negative']);
    assert.equal(result.unconnected.length, 0, 'nothing is left unconnected');
});

test('a V4 record without Description shows the v4 captions on both sides', () => {
    // テンプレート（prompt / uc）と v4 caption を別の値にして、表示が
    // v4 caption 側であることを固定する。
    const record = novelAiRecord();
    assert.notEqual(record.prompt, record.v4_prompt.caption.base_caption);
    assert.notEqual(record.uc, record.v4_negative_prompt.caption.base_caption);
    const sections = loadUi().buildSections({ Comment: JSON.stringify(record) });
    const positive = sections.find(section => section.id === 'positive');
    const negative = sections.find(section => section.id === 'negative');
    assert.equal(positive.text, 'v4 positive');
    assert.equal(negative.text, 'v4 negative');
});

test('a post-processing graph reports the upscale target size', () => {
    const result = summarize({ prompt: {
        '1': { class_type: 'LoadImage', inputs: { image: 'input.png' } },
        '2': { class_type: 'ImageScale', inputs: { image: ['1', 0], upscale_method: 'lanczos', width: 2048, height: 2048 } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0], filename_prefix: 'upscaled' } },
    } });
    const facts = Object.fromEntries(Array.from(result.facts || [], fact => [fact.key, fact.value]));
    assert.equal(facts.Upscaler, 'lanczos');
    // 拡大先サイズも同じ事実として読む。
    assert.equal(facts['Upscaler size'], '2048 × 2048');
});

test('a prompt compositor with empty fields still shows its preview', () => {
    const result = summarize({ prompt: {
        '1': {
            class_type: 'DanbooruPositivePromptEncode',
            inputs: { quality_and_style: '', danbooru_tags: '', converted_prompt_preview: '1girl, best quality' },
        },
        '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['1girl, best quality']);
});

/* ---------------------- ガイダー辿りの先にある条件付け生成ノード（出所） */

test('a conditioning producer reached through the guider chain owns its prompt', () => {
    // SamplerCustomAdvanced → BasicGuider（単一 conditioning）→ MiniMaxH3ImageToVideo。
    // このノードは prompt フィールドに本文を持ち、条件付けを出力する。
    const result = summarize({ prompt: {
        '1': { class_type: 'MiniMaxH3ImageToVideo', inputs: { prompt: 'a cat surfing at dusk', image: 'x.png' } },
        '2': { class_type: 'BasicGuider', inputs: { conditioning: ['1', 0], model: ['3', 0] } },
        '3': { class_type: 'SomeCheckpointLoader', inputs: { ckpt_name: 'model.safetensors' } },
        '4': { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['2', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['a cat surfing at dusk']);
    assert.deepEqual(texts(result.unconnected), []);
});

test('the working guider and sampler shapes keep their baseline result', () => {
    const carrierThroughBasicGuider = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'clip positive' } },
        '2': { class_type: 'BasicGuider', inputs: { conditioning: ['1', 0] } },
        '3': { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    } });
    assert.deepEqual(texts(carrierThroughBasicGuider.positive), ['clip positive']);

    const cfgGuider = summarize({ prompt: {
        '1': { class_type: 'MiniMaxH3ImageToVideo', inputs: { prompt: 'cfg positive' } },
        '2': { class_type: 'BasicGuider', inputs: { conditioning: ['1', 0] } },
        '4': { class_type: 'CFGGuider', inputs: { positive: ['1', 0], negative: ['1', 0] } },
        '5': { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['4', 0] } },
        '6': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    } });
    assert.deepEqual(texts(cfgGuider.positive), ['cfg positive']);

    const direct = summarize({ prompt: {
        '1': { class_type: 'MiniMaxH3ImageToVideo', inputs: { prompt: 'direct positive' } },
        '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    } });
    assert.deepEqual(texts(direct.positive), ['direct positive']);
});

test('a relay with both a prompt field and conditioning inputs keeps relaying', () => {
    // 中継ノードはフィールドではなく、辿った先の本文を正とする。
    const result = summarize({ prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'real prompt' } },
        '2': {
            class_type: 'Some Conditioning Relay',
            inputs: { prompt: 'stale relay field', conditioning: ['1', 0] },
        },
        '3': { class_type: 'BasicGuider', inputs: { conditioning: ['2', 0] } },
        '4': { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
    } });
    assert.deepEqual(texts(result.positive), ['real prompt']);
});
