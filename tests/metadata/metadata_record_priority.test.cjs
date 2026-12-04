/*
 * Carrier-shape interpretation and record priority (spec 文書1 §3〜§5).
 *
 * REQ-C1 parameters に埋め込まれたグラフ / REQ-C2 生成記録の優先とペア同一性 /
 * REQ-C3 プラットフォーム記録の形統一 / REQ-L1 経路はラベルでなく解釈可能性 /
 * REQ-L2 番兵値 / REQ-S1 Unconnected の誤分類。
 *
 * 実サンプル（ケース3/5/6/7/9）の構成をそのままフィクスチャにしている。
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
const uiContext = { window: { ComfyUIParser, MetadataClassifier }, console };
vm.runInNewContext(uiSource, uiContext);
const buildSections = uiContext.window.buildSections;
const buildGrid = uiContext.window.buildGrid;
const { summarize, parsePlatformRecord, isSentinelValue } = ComfyUIParser;

/** 要約系セクション（raw 以外）のテキストを1本にまとめる（誤表示の検出用）。 */
function summaryText(sections) {
    return allSectionText(sections.filter(section => section.kind !== 'raw'));
}

/** グラフの全セクションテキストを1本にまとめる。 */
function allSectionText(sections) {
    return sections.map(section => {
        const children = section.children ? section.children.map(child => child.text).join('\n') : '';
        return `${section.name}\n${section.text || ''}\n${children}`;
    }).join('\n\n');
}

function sectionById(sections, id) {
    return sections.find(section => section.id === id) || null;
}

/** 最小の生成グラフ（プロンプト → サンプラー → 保存）。 */
function generationGraph({ positive = 'a fox under snow', negative = 'blurry', seed = 42, steps = 20 } = {}) {
    return {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: positive } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: negative } },
        '3': {
            class_type: 'KSampler',
            inputs: { positive: ['1', 0], negative: ['2', 0], seed, steps, cfg: 7, sampler_name: 'euler' },
        },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    };
}

// ---------------------------------------------------------------------------
// REQ-C1: parameters に埋め込まれたグラフ
// ---------------------------------------------------------------------------

test('REQ-C1: a ComfyUI graph embedded in parameters is interpreted, not dumped', () => {
    // ケース3/5/7: 外側の Software が UUID でも影響させない。
    const metadata = {
        Software: '3f2a0b1c-1111-2222-3333-444455556666',
        parameters: JSON.stringify(generationGraph({ positive: 'graph prompt from parameters' })),
    };
    const summary = summarize(metadata);
    assert.equal(summary.positive[0].text, 'graph prompt from parameters');
    assert.equal(summary.negative[0].text, 'blurry');

    const sections = buildSections(metadata);
    const positive = sectionById(sections, 'comfySummaryPositive');
    assert.ok(positive, 'graph summary is rendered');
    assert.equal(positive.children[0].text, 'graph prompt from parameters');
    // JSON 文字列がプロンプト本文として出ない（raw には残る）。
    const body = allSectionText(sections);
    assert.equal(body.includes('class_type'), true, 'raw carrier stays available');
    assert.equal(sections.some(section => section.kind === 'positive' && section.text === metadata.parameters), false);
    assert.equal(buildGrid(metadata).some(row => row.key === 'Steps' && row.value === '20'), true);
});

// ---------------------------------------------------------------------------
// REQ-C2: 生成記録の優先とペアの同一性
// ---------------------------------------------------------------------------

test('REQ-C2: sampler-connected graph wins over the platform record (case 5)', () => {
    // ケース5: グラフの seed とプラットフォーム記録の seed が 1 ずれる。
    const graph = generationGraph({ positive: 'graph positive', negative: 'graph negative', seed: 1126793481 });
    const record = {
        prompt: 'record positive',
        negativePrompt: 'record negative',
        seed: 1126793480,
        steps: 30,
        sampler: 'dpmpp_2m',
        cfg: 5,
    };
    const metadata = { prompt: JSON.stringify(graph), generation_data: record };
    const summary = summarize(metadata);
    assert.equal(summary.primary, 'graph');
    // 正／負は同一の記録から取る（混ぜない）。
    assert.deepEqual(summary.positive.map(entry => entry.text), ['graph positive']);
    assert.deepEqual(summary.negative.map(entry => entry.text), ['graph negative']);
    // seed は正の記録の値。番兵でなく、記録側の値でもない。
    const seedRow = summary.grid.find(row => row.key === 'Seed');
    assert.equal(seedRow.value, '1126793481');
    // 欠けた項目だけ他記録で補完する。
    assert.equal(summary.grid.find(row => row.key === 'Sampler').value, 'euler');
    assert.equal(summary.grid.find(row => row.key === 'Steps').value, '20');
});

test('REQ-C2: the platform record keeps the pair together when it is authoritative', () => {
    const record = {
        prompt: 'record positive',
        negativePrompt: 'record negative',
        seed: 7,
        steps: 28,
        sampler: 'euler_a',
        cfg: 6.5,
    };
    const metadata = { generation_data: record };
    const summary = summarize(metadata);
    assert.equal(summary.primary, 'record');
    assert.deepEqual(summary.positive.map(entry => entry.text), ['record positive']);
    assert.deepEqual(summary.negative.map(entry => entry.text), ['record negative']);
    assert.equal(summary.platform.source, 'generation_data');
    assert.equal(summary.grid.find(row => row.key === 'Seed').value, '7');

    const sections = buildSections(metadata);
    const origin = sectionById(sections, 'comfyRecordOrigin');
    assert.ok(origin, 'the record origin is stated explicitly');
    assert.match(origin.text, /generation_data/);
    assert.equal(sectionById(sections, 'comfySummaryPositive').children[0].text, 'record positive');
});

test('REQ-C2: the graph stays available as a raw workflow section', () => {
    // ケース7: グラフがアップスケール鎖だけで生成記録は記録側にしかない。
    const upscaleOnlyGraph = {
        '1': { class_type: 'LoadImage', inputs: { image: 'input.png' } },
        '2': { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['3', 0], image: ['1', 0] } },
        '3': { class_type: 'UpscaleModelLoader', inputs: { model_name: '4x-UltraSharp.pth' } },
        '4': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    };
    const metadata = {
        prompt: JSON.stringify(upscaleOnlyGraph),
        generation_data: { prompt: 'record only positive', negativePrompt: 'record only negative', seed: 5 },
    };
    const summary = summarize(metadata);
    assert.equal(summary.primary, 'record');
    const sections = buildSections(metadata);
    assert.ok(sectionById(sections, 'rawApiPrompt'), 'the graph is not discarded');
    assert.match(sectionById(sections, 'rawApiPrompt').text, /UpscaleModelLoader/);
});

test('REQ-C2: a graph without a sampler does not pretend to own the prompts', () => {
    const postProcess = {
        '1': { class_type: 'LoadImage', inputs: { image: 'x.png' } },
        '2': { class_type: 'VHS_VideoCombine', inputs: { images: ['1', 0], frame_rate: 12 } },
    };
    const summary = summarize({ prompt: JSON.stringify(postProcess), parameters: 'a fox\nNegative prompt: blur\nSteps: 20' });
    assert.equal(summary.primary, 'parameters');
    assert.equal(summary.fallback.positive, 'a fox');
});

// ---------------------------------------------------------------------------
// REQ-C3: プラットフォーム記録の解釈器を形で統一する
// ---------------------------------------------------------------------------

test('REQ-C3: extraMetadata and generation_data are interpreted by shape, not by name', () => {
    const record = {
        prompt: 'same positive',
        negativePrompt: 'same negative',
        samplerName: 'dpmpp_2m',
        cfgScale: 6,
        seed: 11,
        steps: 24,
        model: 'juggernaut_xl.safetensors',
        vae: 'sdxl_vae.safetensors',
        lora: 'detail_tweaker.safetensors',
    };
    const fromGenerationData = summarize({ generation_data: record });
    const fromExtraMetadata = summarize({ extraMetadata: record });
    assert.deepEqual(
        fromGenerationData.positive.map(entry => entry.text),
        fromExtraMetadata.positive.map(entry => entry.text)
    );
    assert.deepEqual(fromGenerationData.grid, fromExtraMetadata.grid);
    // LoRA は Grid 行だけでなく loras 配列にも同じ内容で載る（別々に組み立てている）。
    assert.deepEqual(
        fromGenerationData.loras.map(entry => entry.text),
        fromExtraMetadata.loras.map(entry => entry.text)
    );
    assert.deepEqual(fromGenerationData.loras.map(entry => entry.text), ['detail_tweaker.safetensors']);
    // チェックポイント／VAE／LoRA が記録側にしかない場合は記録を優先する。
    const grid = fromGenerationData.grid;
    assert.equal(grid.find(row => row.key === 'Model').value, 'juggernaut_xl.safetensors');
    assert.equal(grid.find(row => row.key === 'VAE').value, 'sdxl_vae.safetensors');
    assert.equal(grid.find(row => row.key === 'LoRA').value, 'detail_tweaker.safetensors');
    assert.equal(grid.find(row => row.key === 'CFG').value, '6');
    assert.deepEqual(fromGenerationData.models.map(entry => entry.text), ['juggernaut_xl.safetensors', 'sdxl_vae.safetensors']);
});

test('REQ-C3: the same field aliases are read from a JSON string record', () => {
    const record = parsePlatformRecord('{"prompt":"p","negativePrompt":"n","sampler":"euler","cfg_scale":4.5}');
    assert.equal(record.positive, 'p');
    assert.equal(record.negative, 'n');
    assert.equal(record.grid.find(row => row.key === 'Sampler').value, 'euler');
    assert.equal(record.grid.find(row => row.key === 'CFG').value, '4.5');
    // グラフ形の値は記録としては解釈しない（グラフ段へ委ねる）。
    assert.equal(parsePlatformRecord(JSON.stringify(generationGraph())), null);
    // NovelAI の Comment は独自形式なので、この解釈器の対象にしない
    // （専用のセクション／Grid 経路が扱う）。
    assert.equal(parsePlatformRecord('{"prompt":"p","uc":"n","steps":28}'), null);
    assert.equal(parsePlatformRecord({ prompt: 'p', v4_prompt: { caption: {} } }), null);
});

// ---------------------------------------------------------------------------
// REQ-L1: 経路はラベルでなく解釈可能性で決める
// ---------------------------------------------------------------------------

test('REQ-L1: case 9 (graph in prompt + generation_data) is not shown as a JSON dump', () => {
    const graph = generationGraph({ positive: 'graph prompt', negative: 'graph negative' });
    const metadata = {
        generation_data: { prompt: 'record prompt', negativePrompt: 'record negative', steps: 30, sampler: 'euler_a' },
        prompt: JSON.stringify(graph),
        // Tensor.art の目印（ECHOCheckpointLoaderSimple）を含むグラフでも同じ。
    };
    const sections = buildSections(metadata);
    const positive = sectionById(sections, 'comfySummaryPositive');
    assert.ok(positive);
    assert.equal(positive.children[0].text, 'graph prompt');
    assert.equal(sectionById(sections, 'comfySummaryNegative').children[0].text, 'graph negative');
    assert.equal(buildGrid(metadata).some(row => row.key === 'Steps' && row.value === '20'), true);
    // JSON 文字列がプロンプト本文として表示されない。
    for (const section of sections) {
        if (section.kind !== 'positive') continue;
        assert.equal(String(section.text || '').includes('class_type'), false);
        for (const child of section.children || []) {
            assert.equal(child.text.includes('class_type'), false);
        }
    }
});

test('REQ-L1: generation_data alone becomes the authoritative record with its origin', () => {
    const metadata = { generation_data: { prompt: 'only record prompt', steps: 12 } };
    const sections = buildSections(metadata);
    assert.ok(sectionById(sections, 'comfyRecordOrigin'));
    assert.equal(sectionById(sections, 'comfySummaryPositive').children[0].text, 'only record prompt');
});

test('REQ-L1: a Tensor.art label does not hijack the route', () => {
    const graph = generationGraph();
    graph['9'] = { class_type: 'ECHOCheckpointLoaderSimple', inputs: { ckpt_name: 'echo.safetensors' } };
    const metadata = {
        prompt: JSON.stringify(graph),
        generation_data: { prompt: 'platform prompt' },
    };
    const sections = buildSections(metadata);
    assert.ok(sectionById(sections, 'comfySummaryPositive'));
    assert.equal(sectionById(sections, 'comfySummaryPositive').children[0].text, 'a fox under snow');
});

// ---------------------------------------------------------------------------
// REQ-L2: 番兵値
// ---------------------------------------------------------------------------

test('REQ-L2: seed -1 is not displayed', () => {
    const summary = summarize({ prompt: JSON.stringify(generationGraph({ seed: -1 })) });
    assert.equal(summary.grid.some(row => row.key === 'Seed'), false);
    assert.equal(buildGrid({ prompt: JSON.stringify(generationGraph({ seed: -1 })) })
        .some(row => row.key === 'Seed'), false);
});

test('REQ-L2: seed -1 never overwrites another record value', () => {
    const summary = summarize({
        prompt: JSON.stringify(generationGraph({ seed: -1 })),
        generation_data: { prompt: 'p', seed: 1234 },
    });
    const seedRow = summary.grid.find(row => row.key === 'Seed');
    assert.ok(seedRow, 'the real value from the other record survives');
    assert.equal(seedRow.value, '1234');
    assert.equal(isSentinelValue('Seed', '-1'), true);
    assert.equal(isSentinelValue('Seed', '-2'), false);
    assert.equal(isSentinelValue('Steps', '20'), false);
});

// ---------------------------------------------------------------------------
// REQ-S1: Unconnected Prompt Nodes の誤分類
// ---------------------------------------------------------------------------

test('REQ-S1: a post-processing graph shows raw sections and no Unconnected section', () => {
    // ケース6: VHS_VideoCombine を出力にする後処理グラフ。数式ノードの値が
    // プロンプトのように表示されていた。
    const postProcess = {
        '1': { class_type: 'LoadImage', inputs: { image: 'clip.png' } },
        '2': { class_type: 'PrimitiveInt', inputs: { value: 1920 } },
        '3': { class_type: 'SimpleMath+', inputs: { value: 4096, expression: 'a * b' } },
        '4': { class_type: 'VHS_VideoCombine', inputs: { images: ['1', 0], frame_rate: 12, pingpong: false } },
    };
    const sections = buildSections({ prompt: postProcess });
    assert.ok(sectionById(sections, 'rawApiPrompt'), 'the workflow signal still shows the raw graph');
    const unconnected = sectionById(sections, 'comfySummaryUnconnected');
    assert.equal(unconnected, null);
    const body = summaryText(sections);
    assert.equal(body.includes('1920'), false);
    assert.equal(body.includes('4096'), false);
    assert.equal(body.includes('a * b'), false);
});

test('REQ-S1: dimension math nodes in a generation graph never become prompts', () => {
    const graph = generationGraph({ positive: 'real prompt' });
    graph['5'] = { class_type: 'PrimitiveInt', inputs: { value: 2048 } };
    graph['6'] = { class_type: 'MathExpression', inputs: { expression: 'width * 2', value: 4096 } };
    const sections = buildSections({ prompt: graph });
    assert.equal(sectionById(sections, 'comfySummaryPositive').children[0].text, 'real prompt');
    const body = summaryText(sections);
    assert.equal(body.includes('2048'), false);
    assert.equal(body.includes('4096'), false);
    assert.equal(body.includes('width * 2'), false);
});

test('REQ-S1: a disconnected text encoder is still reported as Unconnected', () => {
    const graph = generationGraph({ positive: 'wired prompt' });
    graph['7'] = { class_type: 'CLIPTextEncode', inputs: { text: 'spare prompt box' } };
    const sections = buildSections({ prompt: graph });
    const unconnected = sectionById(sections, 'comfySummaryUnconnected');
    assert.ok(unconnected, 'the spare prompt box is still surfaced');
    assert.deepEqual(unconnected.children.map(child => child.text), ['spare prompt box']);
    assert.equal(sectionById(sections, 'comfySummaryPositive').children[0].text, 'wired prompt');
});

test('REQ-S1: verified value nodes still resolve through the resolver table', () => {
    // `value` を汎用キーから外しても、検証済みの値ノードは接続経由で解決する。
    const graph = generationGraph({ positive: '' });
    graph['1'] = { class_type: 'PrimitiveString', inputs: { value: 'prompt via PrimitiveString' } };
    graph['8'] = { class_type: 'CLIPTextEncode', inputs: { text: ['1', 0] } };
    graph['3'].inputs.positive = ['8', 0];
    const summary = summarize({ prompt: graph });
    assert.deepEqual(summary.positive.map(entry => entry.text), ['prompt via PrimitiveString']);
});

test('REQ-C2: the record fills a grid field the graph does not carry', () => {
    // グラフは seed と steps を持つが cfg を持たない。記録の cfg で補完する。
    const summary = summarize({
        prompt: {
            '1': { class_type: 'CLIPTextEncode', inputs: { text: 'graph positive' } },
            '2': { class_type: 'CLIPTextEncode', inputs: { text: 'graph negative' } },
            '3': {
                class_type: 'KSampler',
                inputs: { seed: 7, steps: 20, positive: ['1', 0], negative: ['2', 0] },
            },
            '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
        },
        generation_data: { prompt: 'record positive', negativePrompt: 'record negative', cfg: 6.5, steps: 30 },
    });
    const rows = Object.fromEntries(summary.grid.map(row => [row.key, row.value]));
    assert.equal(rows.Steps, '20', 'the graph wins for a field it has');
    assert.equal(rows.CFG, '6.5', 'the record fills the field the graph lacks');
    assert.equal(rows.Seed, '7');
    // 本文はグラフが正（記録の prompt で上書きしない）。
    assert.deepEqual(Array.from(summary.positive, entry => entry.text), ['graph positive']);
    assert.deepEqual(Array.from(summary.negative, entry => entry.text), ['graph negative']);
    assert.equal(summary.primary, 'graph');
});

test('REQ-L2: sentinel detection covers the seed-family keys, not just seed', () => {
    assert.equal(ComfyUIParser.isSentinelValue('seed', '-1'), true);
    assert.equal(ComfyUIParser.isSentinelValue('Seed', '-1'), true, 'case does not matter');
    assert.equal(ComfyUIParser.isSentinelValue('noise_seed', -1), true);
    assert.equal(ComfyUIParser.isSentinelValue('seedvalue', '-1'), true);
    // -1 以外の値は従来どおり表示する。
    assert.equal(ComfyUIParser.isSentinelValue('seed', '-2'), false);
    assert.equal(ComfyUIParser.isSentinelValue('seed', '0'), false);
    // seed 系以外の -1 は正当な値（LoRA 強度など）。
    assert.equal(ComfyUIParser.isSentinelValue('CFG', '-1'), false);
    assert.equal(ComfyUIParser.isSentinelValue('LoRA', '-1'), false);
});

test('REQ-S1: an image with both carriers shows exactly two raw sections', () => {
    // API prompt と workflow を持つ後処理グラフ。生の表示は複製を作らず 2 つだけ。
    const postProcess = {
        '1': { class_type: 'LoadImage', inputs: { image: 'clip.png' } },
        '2': { class_type: 'VHS_VideoCombine', inputs: { images: ['1', 0], frame_rate: 12 } },
    };
    const workflow = {
        nodes: [
            { id: 1, type: 'LoadImage', widgets_values: ['clip.png'], inputs: [] },
            { id: 2, type: 'VHS_VideoCombine', widgets_values: [12], inputs: [{ name: 'images', link: 1 }] },
        ],
        links: [[1, 1, 0, 2, 0, 'IMAGE']],
    };
    const sections = buildSections({ prompt: postProcess, workflow });
    const rawSections = sections.filter(section => /^raw/.test(section.id) || section.id === 'workflow');
    // vm 側の配列なので、こちらの Array へ写してから比較する。
    assert.deepEqual(
        Array.from(rawSections, section => section.id).sort(),
        ['rawApiPrompt', 'workflow'],
        'one section per carrier, nothing else'
    );
    // どちらも表示の根拠になる（workflow シグナル）。
    assert.equal(MetadataClassifier.hasDisplaySignal({ workflow }), true);
});
