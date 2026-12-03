const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ComfyUIParser = require('../../extension/comfyui_parser.js');
const MetadataClassifier = require('../../extension/metadata_classifier.js');

const repoRoot = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(repoRoot, 'extension/ui.js'), 'utf8');
const uiContext = { window: { ComfyUIParser, MetadataClassifier }, console };
vm.runInNewContext(uiSource, uiContext);
uiContext.__uiApi = {
    buildSections: uiContext.window.buildSections,
    buildGrid: uiContext.window.buildGrid,
    detectGenerator: uiContext.window.detectGenerator,
};

test('ComfyUI sections show normalized prompts and preserve complete raw JSON sections', () => {
    const metadata = {
        generator: 'ComfyUI',
        prompt: {
            '1': { class_type: 'CLIPTextEncode', inputs: { text: 'positive prompt' } },
            '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], steps: 12 } },
            '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
        workflow: { nodes: [{ id: 1, type: 'CLIPTextEncode', widgets_values: ['workflow prompt'], inputs: [] }] },
        parameters: 'Version: ComfyUI',
    };
    const sections = uiContext.__uiApi.buildSections(metadata);
    const summary = sections.find(section => section.id === 'comfySummaryPositive');
    const rawPrompt = sections.find(section => section.id === 'rawApiPrompt');
    const rawWorkflow = sections.find(section => section.id === 'workflow');
    assert.equal(summary.children[0].text, 'positive prompt');
    assert.notEqual(rawPrompt.id, 'positive');
    assert.equal(rawPrompt.name, 'Raw API Prompt JSON');
    assert.match(rawPrompt.text, /"class_type": "CLIPTextEncode"/);
    assert.equal(rawWorkflow.name, 'Raw Workflow JSON');
    assert.match(rawWorkflow.text, /"workflow prompt"/);
    assert.ok(uiContext.__uiApi.buildGrid(metadata).some(row => row.key === 'Steps' && row.value === '12'));
});

test('ComfyUI raw JSON strings are preserved exactly in their source sections', () => {
    const rawWorkflow = '{ "nodes" : [ { "id" : 1 } ] }\n';
    const sections = uiContext.__uiApi.buildSections({ generator: 'ComfyUI', workflow: rawWorkflow });
    assert.equal(sections.find(section => section.id === 'workflow').text, rawWorkflow);
});

test('API-only ComfyUI prompt graphs are identified and summarized', () => {
    const metadata = { prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'API-only prompt' } },
        '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], steps: 18 } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    } };
    const sections = uiContext.__uiApi.buildSections(metadata);
    assert.equal(uiContext.__uiApi.detectGenerator(metadata), 'ComfyUI');
    assert.equal(sections.find(section => section.id === 'comfySummaryPositive').children[0].text, 'API-only prompt');
    assert.ok(sections.some(section => section.id === 'rawApiPrompt' && section.name === 'Raw API Prompt JSON'));
});

test('limited workflow summaries keep raw JSON without showing the incomplete-summary notice', () => {
    const graph = {};
    const chainLength = 5000;
    const samplerCount = 500;
    graph.chain0 = { class_type: 'CLIPTextEncode', inputs: { text: 'bounded prompt' } };
    for (let index = 1; index < chainLength; index++) {
        graph[`chain${index}`] = { class_type: 'NoOp', inputs: { input: [`chain${index - 1}`, 0] } };
    }
    for (let index = 0; index < samplerCount; index++) {
        graph[`sampler${index}`] = {
            class_type: 'KSampler',
            inputs: {
                model: [index > 0 ? `sampler${index - 1}` : `chain${chainLength - 1}`, 0],
                positive: [`chain${chainLength - 1}`, 0],
                negative: [`chain${chainLength - 1}`, 0],
            },
        };
    }
    graph.output = { class_type: 'SaveImage', inputs: { images: [`sampler${samplerCount - 1}`, 0] } };
    const sections = uiContext.__uiApi.buildSections({ generator: 'ComfyUI', prompt: graph });
    assert.equal(sections.some(section => section.id === 'comfySummaryNotice'), false);
    assert.ok(sections.some(section => section.id === 'rawApiPrompt' && section.name === 'Raw API Prompt JSON'));
});

test('ComfyUI graph summaries remain read-only and list disconnected prompts separately', () => {
    const sections = uiContext.__uiApi.buildSections({ generator: 'ComfyUI', prompt: {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'connected prompt' } },
        '2': { class_type: 'KSampler', inputs: { positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        '4': { class_type: 'CLIPTextEncode', title: 'Unused prompt', inputs: { text: 'unconnected prompt' } },
    } });
    const positive = sections.find(section => section.id === 'comfySummaryPositive');
    const unconnected = sections.find(section => section.id === 'comfySummaryUnconnected');
    assert.equal(positive.editable, false);
    assert.equal(positive.children[0].text, 'connected prompt');
    assert.equal(unconnected.name, 'Unconnected Prompt Nodes');
    assert.equal(unconnected.editable, false);
    assert.equal(unconnected.children[0].label, 'Unused prompt');
    assert.equal(unconnected.children[0].text, 'unconnected prompt');
});

test('explicit ComfyUI generator is honored for a plain-text video prompt', () => {
    assert.equal(uiContext.__uiApi.detectGenerator({ generator: 'ComfyUI', prompt: 'plain video prompt' }), 'ComfyUI');
});

test('source contract disables video editing and metadata-writing while image flow remains available', () => {
    assert.match(uiSource, /const editingEnabled = mediaType !== 'video' &&/);
    assert.match(uiSource, /if \(mediaType !== 'video' && modalSettings\.advancedModeEnabled/);
    assert.match(uiSource, /async function createModal\(metadata, imageUrl = null, options = \{\}\)/);
    const badgeSource = fs.readFileSync(path.join(repoRoot, 'extension/badge_controller.js'), 'utf8');
    // モーダルに渡す4点は await の前にまとめて読む（待機中の更新で
    // metadata と URL／種別の組が食い違わないようにする）。
    const snapshot = badgeSource.slice(
        badgeSource.indexOf('const currentMetadata = badge._metadata;'),
        badgeSource.indexOf('await ensureLazyUiModule();')
    );
    assert.match(snapshot, /const originalUrl = badge\._originalUrl;/);
    assert.match(snapshot, /const mediaType = badge\._mediaType;/);
    assert.match(snapshot, /const postId = badge\._postId;/);
    assert.match(badgeSource, /createModal\(currentMetadata, originalUrl, \{[\s\S]{0,80}mediaType,[\s\S]{0,60}postId,/);
    assert.match(uiSource, /mediaType !== 'video' && modalSettings\.advancedModeEnabled/);
});


test('debug detections render as a separate raw section without leaking into normal rows', () => {
    const metadata = {
        Description: 'normal metadata',
        __debugDetection: {
            enabled: true,
            carriers: [{ carrier: 'tEXt', key: 'Description', value: 'normal metadata', location: 'body' }],
            limited: null,
        },
    };
    const sections = uiContext.__uiApi.buildSections(metadata);
    const debugSection = sections.find(section => section.id === 'debugDetections');
    assert.ok(debugSection);
    assert.equal(debugSection.name, 'Debug Detections');
    assert.match(debugSection.text, /"carrier": "tEXt"/);
    assert.equal(uiContext.__uiApi.buildGrid(metadata).some(row => row.key === '__debugDetection'), false);
});
