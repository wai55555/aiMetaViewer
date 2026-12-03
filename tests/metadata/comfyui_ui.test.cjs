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
    const snapshotStart = badgeSource.indexOf('const currentMetadata = badge._metadata;');
    const awaitIndex = badgeSource.indexOf('await ensureLazyUiModule();');
    assert.ok(snapshotStart >= 0, 'the click handler reads the metadata');
    assert.ok(awaitIndex > snapshotStart, 'the lazy module is awaited after the snapshot');
    const snapshot = badgeSource.slice(snapshotStart, awaitIndex);
    assert.equal(snapshot.includes('await'), false, 'the snapshot has no await inside it');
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

test('the video identity key keeps the query that selects the video', () => {
    const start = uiSource.indexOf('function videoSourceKey(value) {');
    const end = uiSource.indexOf('async function runVideoAnalysis', start);
    assert.ok(start > 0 && end > start, 'videoSourceKey is defined before runVideoAnalysis');
    const keyContext = vm.createContext({ URL, String });
    vm.runInContext(uiSource.slice(start, end), keyContext, { filename: 'video-source-key.js' });
    const key = keyContext.videoSourceKey;
    // クエリで切り替わる別動画は別キー。
    assert.notEqual(key('https://example.test/play.mp4?id=1'), key('https://example.test/play.mp4?id=2'));
    assert.notEqual(key('https://example.test/play.mp4?token=aaaa'), key('https://example.test/play.mp4?token=bbbb'));
    assert.notEqual(key('https://example.test/play.mp4?e=5'), key('https://example.test/play.mp4?e=6'));
    // 署名の再発行だけではキーが変わらない。
    assert.equal(
        key('https://s.example.test/data/d4/30/abc.mp4?e=1796087410&m=Zm9vYmFyYmF6cXV4LXNpZ25hdHVyZQ'),
        key('https://s.example.test/data/d4/30/abc.mp4?e=1796088999&m=QWxhZGRpbkBhbm90aGVyLXNpZ25hdHVyZQ')
    );
    assert.equal(
        key('https://example.test/clip.mp4?expires=1796087410&signature=AAAABBBBCCCCDDDD'),
        key('https://example.test/clip.mp4?expires=1796088999&signature=EEEEFFFFGGGGHHHH')
    );
    // 長い不透明な値（再発行で変わる署名）は、汎用名でも取り除く。
    // 32 桁 hex の連続を含めない（md5 判定に先取りされない）ための不透明値。
    const opaqueA = 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp';
    const opaqueB = 'Pp0Qq1Rr2Ss3Tt4Uu5Vv6Ww7Xx8Yy9Zz';
    assert.equal(
        key(`https://example.test/play.mp4?token=${opaqueA}`),
        key(`https://example.test/play.mp4?token=${opaqueB}`)
    );
    assert.equal(
        key(`https://example.test/play.mp4?key=${opaqueA}`),
        key(`https://example.test/play.mp4?key=${opaqueB}`)
    );
    assert.equal(
        key(`https://example.test/play.mp4?hash=${opaqueA}`),
        key(`https://example.test/play.mp4?hash=${opaqueB}`)
    );
    // 短い選択値は残るので、同じパスでも別の動画は別キー。
    assert.notEqual(key('https://example.test/play.mp4?token=a'), key('https://example.test/play.mp4?token=b'));

    // md5 を含む URL は従来どおり md5 で比較する。
    const md5 = 'd4308efcd331eb032d2b36b83e48fced';
    assert.equal(
        key(`https://v.example.test/data/preview/d4/30/sample-${md5}.webp?e=1`),
        key(`https://v.example.test/data/d4/30/${md5}.mp4?e=2`)
    );
});
