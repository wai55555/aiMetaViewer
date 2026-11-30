/*
 * ComfyUI graph JSON export.
 *
 * The modal saves the embedded ComfyUI graph as a JSON file. The file name
 * follows the original image/video file name, so the workflow can be dropped
 * back into ComfyUI without renaming it by hand.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ComfyUIParser = require('../../extension/comfyui_parser.js');

const REPO = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');

const uiContext = { window: { ComfyUIParser }, console, URL, JSON, String, Object, Array };
vm.runInNewContext(uiSource, uiContext);
const buildExports = uiContext.window.buildComfyJsonExports;

const apiPrompt = {
    '1': { class_type: 'CLIPTextEncode', inputs: { text: 'positive prompt' } },
    '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], steps: 12 } },
    '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
};
const uiWorkflow = { nodes: [{ id: 1, type: 'KSampler', widgets_values: [12345] }], links: [] };

test('a workflow is exported next to the API prompt, both named after the media file', () => {
    const mediaUrl = 'https://example.com/gallery/posts/2024/foo%20bar.PNG?token=abc#frag';
    const entries = buildExports({ workflow: uiWorkflow, prompt: apiPrompt }, mediaUrl);

    assert.deepEqual(Array.from(entries, entry => entry.id), ['workflow', 'apiPrompt']);
    assert.deepEqual(Array.from(entries, entry => entry.filename), ['foo bar.json', 'foo bar.api-prompt.json']);
    assert.match(entries[0].label, /Workflow JSON/);
    assert.match(entries[1].label, /API Prompt JSON/);
    assert.match(entries[0].text, /"KSampler"/);
    assert.match(entries[1].text, /"class_type": "CLIPTextEncode"/);
    // The exported body must stay parseable JSON.
    assert.deepEqual(JSON.parse(entries[1].text), apiPrompt);
});

test('an API-only ComfyUI image still offers its graph as <media name>.json', () => {
    const entries = buildExports({ prompt: apiPrompt }, 'https://example.com/a/clip.mp4');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, 'apiPrompt');
    assert.equal(entries[0].filename, 'clip.json');
    assert.deepEqual(JSON.parse(entries[0].text), apiPrompt);
});

test('a raw workflow string is exported verbatim instead of being re-serialized', () => {
    const raw = '{ "nodes" : [ { "id" : 1 } ] }\n';
    const entries = buildExports({ workflow: raw }, 'https://example.com/b.png');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, raw);
    assert.equal(entries[0].filename, 'b.json');
});

test('non-JSON workflow carriers and non-ComfyUI metadata produce no download', () => {
    assert.equal(buildExports({ workflow: 'not json at all' }, 'https://example.com/c.png').length, 0);
    assert.equal(buildExports({ parameters: 'Steps: 20, Sampler: Euler a' }, 'https://example.com/c.png').length, 0);
    assert.equal(buildExports(null, null).length, 0);
});

test('the export name follows the original file name but stays filesystem-safe', () => {
    const names = url => buildExports({ workflow: uiWorkflow }, url)[0].filename;
    assert.equal(names('https://example.com/bad%3Fname%3A.png'), 'bad-name-.json');
    assert.equal(names('https://example.com/CON.png'), '_CON.json');
    assert.equal(names('https://example.com/trailing%20.%20.png'), 'trailing.json');
    assert.equal(names('https://example.com/'), 'metadata.json');
    assert.equal(names('blob:https://example.com/1f0c3e4a'), 'metadata.json');
    assert.equal(names('data:image/png;base64,AAAA'), 'metadata.json');
    // ComfyUI の /view エンドポイントは名前をクエリにだけ持つ。
    assert.equal(names('http://127.0.0.1:8188/view?filename=cu130_row2_00006_.png&type=output'), 'cu130_row2_00006_.json');
    assert.equal(names('http://127.0.0.1:8188/view?filename=sub%2Fclip.mp4&type=output'), 'clip.json');

    // Windows のパス長に余裕を持たせるため、バイト長で 200 までに収める。
    const longName = names(`https://example.com/${'あ'.repeat(400)}.png`);
    assert.ok(Buffer.byteLength(longName, 'utf8') <= 205, 'name stays within the byte budget');
    assert.equal(longName.slice(-5), '.json');
});

test('the modal footer offers the download and the worker saves it with a unique name', () => {
    assert.match(uiSource, /buildComfyJsonExports\(metadata, imageUrl\)/);
    assert.match(uiSource, /footer\.appendChild\(jsonBtn\)/);
    assert.match(uiSource, /action: 'downloadMetadataJson'/);
    assert.match(uiSource, /jsonBtn\.dataset\.filename = descriptor\.filename/);

    assert.match(backgroundSource, /if \(request\.action === 'downloadMetadataJson'\)/);
    assert.match(backgroundSource, /async function handleDownloadMetadataJson\(/);
    assert.match(backgroundSource, /conflictAction: 'uniquify'/);
    assert.match(backgroundSource, /data:application\/json;charset=utf-8/);
    assert.match(backgroundSource, /function sanitizeDownloadFilename\(/);
});
