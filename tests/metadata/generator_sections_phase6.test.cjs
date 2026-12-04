const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ComfyUIParser = require('../../extension/comfyui_parser.js');
const MetadataClassifier = require('../../extension/metadata_classifier.js');

const repoRoot = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(repoRoot, 'extension/ui.js'), 'utf8');
const context = { window: { ComfyUIParser, MetadataClassifier }, console };
vm.runInNewContext(uiSource, context);
const { buildSections, buildGrid, detectGenerator } = {
    buildSections: context.window.buildSections,
    buildGrid: context.window.buildGrid,
    detectGenerator: context.window.detectGenerator,
};

test('InvokeAI invokeai_metadata is detected and split into prompt/settings sections', () => {
    const payload = {
        positive_prompt: 'invoke positive',
        negative_prompt: 'invoke negative',
        steps: 30,
        cfg_scale: 6.5,
        scheduler: 'euler',
        seed: 12345,
        width: 512,
        height: 768,
        model: { model_name: 'invoke-model' },
    };
    const metadata = { invokeai_metadata: JSON.stringify(payload) };
    assert.equal(detectGenerator(metadata), 'InvokeAI');
    const sections = buildSections(metadata);
    assert.equal(sections.find(section => section.id === 'positive').text, 'invoke positive');
    assert.equal(sections.find(section => section.id === 'negative').text, 'invoke negative');
    const grid = buildGrid(metadata);
    assert.ok(grid.some(row => row.key === 'Steps' && row.value === '30'));
    assert.ok(grid.some(row => row.key === 'CFG scale' && row.value === '6.5'));
    assert.ok(grid.some(row => row.key === 'Sampler' && row.value === 'euler'));
    assert.ok(grid.some(row => row.key === 'Seed' && row.value === '12345'));
    assert.ok(grid.some(row => row.key === 'Size' && row.value === '512x768'));
    assert.ok(grid.some(row => row.key === 'Model' && row.value === 'invoke-model'));
});

test('InvokeAI prompt fallback and legacy sd-metadata image payload are supported', () => {
    const metadata = { 'sd-metadata': JSON.stringify({ image: { prompt: 'legacy invoke prompt' } }) };
    assert.equal(detectGenerator(metadata), 'InvokeAI');
    const sections = buildSections(metadata);
    assert.equal(sections.find(section => section.id === 'positive').text, 'legacy invoke prompt');

    const promptFallback = buildSections({ invokeai_metadata: JSON.stringify({ prompt: 'plain invoke prompt' }) });
    assert.equal(promptFallback.find(section => section.id === 'positive').text, 'plain invoke prompt');
});

test('SwarmUI sui_image_params is detected and split into prompt/settings sections', () => {
    const payload = {
        prompt: 'swarm positive',
        negativeprompt: 'swarm negative',
        steps: 20,
        sampler: 'dpmpp_2m',
        scheduler: 'karras',
        cfgscale: 7,
        seed: 9876,
        width: 1024,
        height: 1024,
        model: 'swarm-model',
        aspectratio: '1:1',
        swarm_version: '1.2.3',
        loras: ['style-a', 'style-b'],
        loraweights: [0.8, 0.5],
    };
    const metadata = { sui_image_params: JSON.stringify({ sui_image_params: payload }) };
    assert.equal(detectGenerator(metadata), 'SwarmUI');
    const sections = buildSections(metadata);
    assert.equal(sections.find(section => section.id === 'positive').text, 'swarm positive');
    assert.equal(sections.find(section => section.id === 'negative').text, 'swarm negative');
    const grid = buildGrid(metadata);
    assert.ok(grid.some(row => row.key === 'Steps' && row.value === '20'));
    assert.ok(grid.some(row => row.key === 'Sampler' && row.value === 'dpmpp_2m'));
    assert.ok(grid.some(row => row.key === 'Schedule type' && row.value === 'karras'));
    assert.ok(grid.some(row => row.key === 'CFG scale' && row.value === '7'));
    assert.ok(grid.some(row => row.key === 'LoRAs' && row.value === 'style-a:0.8, style-b:0.5'));
    assert.ok(grid.some(row => row.key === 'SwarmUI version' && row.value === '1.2.3'));

    const underscored = buildSections({
        sui_image_params: JSON.stringify({ sui_image_params: { prompt: 'p', negative_prompt: 'n' } }),
    });
    assert.equal(underscored.find(section => section.id === 'negative').text, 'n');
});

test('SwarmUI real PNG parameters carrier is interpreted without a dedicated key', () => {
    const payload = {
        prompt: 'real swarm prompt',
        negativeprompt: 'real swarm negative',
        steps: 24,
        sampler: 'euler',
        scheduler: 'simple',
        cfgscale: 1,
        seed: 42,
        width: 832,
        height: 1216,
        model: 'flux/flux1-dev',
        swarm_version: '0.9.6.0',
    };
    const metadata = { parameters: JSON.stringify({ sui_image_params: payload }) };
    assert.equal(detectGenerator(metadata), 'SwarmUI');
    const sections = buildSections(metadata);
    assert.equal(sections.find(section => section.id === 'positive').text, 'real swarm prompt');
    assert.equal(sections.find(section => section.id === 'negative').text, 'real swarm negative');
    const grid = buildGrid(metadata);
    assert.ok(grid.some(row => row.key === 'Steps' && row.value === '24'));
    assert.ok(grid.some(row => row.key === 'SwarmUI version' && row.value === '0.9.6.0'));
});

test('invalid InvokeAI/SwarmUI JSON falls back to Other without throwing', () => {
    for (const metadata of [
        { invokeai_metadata: '{not valid json' },
        { 'sd-metadata': '{not valid json' },
        { sui_image_params: '{not valid json' },
    ]) {
        assert.doesNotThrow(() => buildSections(metadata));
        const sections = buildSections(metadata);
        assert.ok(Array.isArray(sections));
        assert.ok(sections.some(section => section.id === 'other'));
        assert.doesNotThrow(() => buildGrid(metadata));
    }
});

test('existing generator detection rules remain unchanged', () => {
    // REQ-G5: 生成元が不明な場合の既定帰属（無条件に Stable Diffusion WebUI と
    // 名乗る）をやめた。自然文の Description だけでは帰属しない。
    assert.equal(detectGenerator({ Description: 'plain description' }), '');
    assert.equal(detectGenerator({ Description: 'NovelAI image' }), 'NovelAI');
    assert.equal(detectGenerator({ parameters: 'positive\nSteps: 20, Sampler: Euler a' }), 'Stable Diffusion WebUI');
    assert.equal(detectGenerator({ workflow: '{}' }), 'ComfyUI');
    // 根拠（A1111 の本文）が無い parameters では名乗らない。
    assert.equal(detectGenerator({ parameters: 'Version: ComfyUI' }), 'ComfyUI');
});

test('a non-JSON Comment is not attributed to NovelAI', () => {
    // A1111 の平文 Comment が NovelAI と誤判定されない。
    assert.equal(detectGenerator({ Comment: 'a plain text comment' }), '');
    assert.equal(detectGenerator({ Comment: 'a plain text comment', parameters: 'a\nSteps: 20' }), 'Stable Diffusion WebUI');
    // NovelAI の記録（uc を持つ Comment）は従来どおり。
    assert.match(
        detectGenerator({ Comment: '{"prompt":"cat","uc":"lowres","steps":28,"sampler":"k_euler"}' }),
        /^NovelAI/
    );
    // NovelAI 固有の形を持たない JSON では名乗らない。
    assert.equal(detectGenerator({ Comment: '{"prompt":"cat","steps":28}' }), '');
});

test('structured carriers win over a NovelAI mention in Description', () => {
    assert.equal(detectGenerator({ workflow: '{}', Description: 'exported from NovelAI' }), 'ComfyUI');
    assert.equal(
        detectGenerator({ sui_image_params: { prompt: 'x' }, Description: 'NovelAI' }),
        'SwarmUI'
    );
    assert.equal(detectGenerator({ Description: 'NovelAI image' }), 'NovelAI');
});

test('parameters that merely mention ComfyUI are not attributed to ComfyUI', () => {
    assert.equal(detectGenerator({ parameters: 'a prompt mentioning ComfyUI\nSteps: 20' }), 'Stable Diffusion WebUI');
    assert.equal(detectGenerator({ parameters: 'ComfyUI' }), '');
    // 実際の書き出し（Version: ComfyUI）は従来どおり。
    assert.equal(detectGenerator({ parameters: 'x\nSteps: 20, Version: ComfyUI' }), 'ComfyUI');
});

test('a graph with a non-JSON Comment still fills the grid', () => {
    const metadata = {
        Comment: 'Photo by Alice',
        prompt: {
            '1': { class_type: 'CLIPTextEncode', inputs: { text: 'graph positive' } },
            '2': { class_type: 'KSampler', inputs: { seed: 7, steps: 20, positive: ['1', 0] } },
            '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
    };
    const grid = buildGrid(metadata);
    assert.ok(grid.some(row => row.key === 'Steps' && row.value === '20'), 'grid follows the graph');
    const sections = buildSections(metadata);
    assert.ok(sections.some(section => section.id === 'comfySummaryPositive'));
});

test('a Version: ComfyUI inside the prompt body is not a ComfyUI record', () => {
    // 設定欄（Steps: 以降）に無いので ComfyUI と名乗らない。
    assert.equal(
        detectGenerator({ parameters: 'a poster that says Version: ComfyUI\nSteps: 20, Sampler: Euler a' }),
        'Stable Diffusion WebUI'
    );
    // 設定欄にある場合は従来どおり。
    assert.equal(detectGenerator({ parameters: 'a prompt\nSteps: 20, Version: ComfyUI' }), 'ComfyUI');
});

test('A1111 grid keeps a quoted comma list on one row', () => {
    const grid = buildGrid({
        parameters: 'a prompt\nSteps: 20, Sampler: Euler a, Lora hashes: "a: h1, b: h2", CFG scale: 7',
    });
    const keys = grid.map(row => row.key);
    assert.equal(keys.includes('Lora hashes'), true);
    assert.equal(keys.includes('b'), false, 'a comma inside the quoted value does not become a row');
    const lora = grid.find(row => row.key === 'Lora hashes');
    assert.equal(lora.value, '"a: h1, b: h2"');
    // 番兵値の除外は維持する。
    assert.equal(buildGrid({ parameters: 'a prompt\nSteps: 20, Seed: -1' }).some(row => row.key === 'Seed'), false);
});

test('a record JSON in Comment is not attributed to NovelAI', () => {
    const metadata = {
        Comment: JSON.stringify({ sui_image_params: { prompt: 'swarm prompt', seed: 5, steps: 25 } }),
    };
    assert.equal(detectGenerator(metadata), 'SwarmUI');
    const grid = buildGrid(metadata);
    assert.equal(grid.some(row => row.key === 'Seed' && row.value === '5'), true, 'the grid follows the record');
    const sections = buildSections(metadata);
    assert.equal(sections.some(section => section.id === 'comfySummaryPositive'), true);
});

test('a Steps: line in the prompt body does not open a settings section', () => {
    // 本文の手順書きに `Steps: 1.` があり、その後に Version: ComfyUI の行が続く。
    const metadata = {
        parameters: 'a poster explaining the recipe\nSteps: 1.\nThen add Version: ComfyUI\nSteps: 20, Sampler: Euler a',
    };
    assert.equal(detectGenerator(metadata), 'Stable Diffusion WebUI');
    // 本当の設定欄に Version: ComfyUI がある場合は引き続き ComfyUI。
    assert.equal(
        detectGenerator({ parameters: 'a prompt\nSteps: 20, Sampler: Euler a, Version: ComfyUI' }),
        'ComfyUI'
    );
});

test('an InvokeAI record in Comment is attributed to InvokeAI', () => {
    const metadata = {
        Comment: JSON.stringify({
            invokeai_metadata: {
                positive_prompt: 'invoke comment prompt',
                negative_prompt: 'invoke comment negative',
                seed: 4242,
                steps: 30,
                cfg_scale: 6.5,
                scheduler: 'euler',
            },
        }),
    };
    assert.equal(detectGenerator(metadata), 'InvokeAI');
    const grid = buildGrid(metadata);
    assert.equal(grid.some(row => row.key === 'Seed' && row.value === '4242'), true, 'the grid follows the record');
    assert.equal(grid.some(row => row.key === 'Steps' && row.value === '30'), true);
    const sections = buildSections(metadata);
    assert.equal(sections.some(section => section.id === 'comfySummaryPositive'), true);
});

test('a NovelAI comment uses its own sections instead of the record path', () => {
    const metadata = {
        Comment: JSON.stringify({
            prompt: 'novelai base prompt',
            uc: 'novelai undesired',
            steps: 28,
            seed: 1340544725,
            scale: 6,
            v4_prompt: { caption: { base_caption: 'novelai base prompt', char_captions: [] } },
        }),
        Description: 'novelai base prompt',
        Software: 'NovelAI',
        Source: 'NovelAI Diffusion V4.5 4BDE2A90',
    };
    assert.equal(detectGenerator(metadata), 'NovelAI');
    const sections = buildSections(metadata);
    const ids = Array.from(sections, section => section.id);
    // 記録（ComfyUI）経路の見出しや由来の注記は出さない。
    assert.equal(ids.includes('comfyRecordOrigin'), false);
    assert.equal(ids.includes('comfySummaryPositive'), false);
    assert.equal(ids.includes('other'), false);
    // NovelAI のセクションで表示する。
    assert.equal(ids.includes('positive'), true);
    assert.equal(ids.includes('novelaiParams'), true);
    const grid = buildGrid(metadata);
    assert.equal(grid.some(row => row.key === 'Seed' && row.value === '1340544725'), true);
});

test('the record-origin note sits at the end, above the stealth section', () => {
    const metadata = {
        Comment: JSON.stringify({
            sui_image_params: { prompt: 'swarm prompt', negativePrompt: 'swarm negative', seed: 5, steps: 25 },
        }),
        Software: 'SwarmUI',
    };
    const sections = buildSections(metadata);
    const ids = Array.from(sections, section => section.id);
    assert.equal(ids.includes('comfyRecordOrigin'), true);
    // 本文（positive/negative）より後ろ、Other Settings の後ろに置く。
    assert.ok(ids.indexOf('comfyRecordOrigin') > ids.indexOf('comfySummaryPositive'));
    assert.ok(ids.indexOf('comfyRecordOrigin') > ids.indexOf('other'));
    assert.equal(ids[ids.length - 1], 'comfyRecordOrigin');
});
