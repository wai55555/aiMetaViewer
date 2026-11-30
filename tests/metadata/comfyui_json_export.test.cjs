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

test('the export is handed to the browser download attribute with the media-derived name', () => {
    // 疑似 DOM: <a> の download 属性とクリック、Blob の中身だけを見る。
    const created = [];
    class FakeLink {
        constructor() {
            this.style = {};
            this.attributes = {};
            this.clicked = 0;
            this.parent = null;
        }
        set download(value) { this.attributes.download = String(value); }
        get download() { return this.attributes.download; }
        set href(value) { this.attributes.href = String(value); }
        get href() { return this.attributes.href; }
        click() { this.clicked += 1; }
        remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); }
    }
    const body = {
        children: [],
        appendChild(node) { node.parent = this; this.children.push(node); return node; },
    };
    const revoked = [];
    const scheduled = [];
    let blobArgs = null;
    // URL のコンストラクタはそのまま（保存名の算出に使う）、静的メソッドだけ差し替える。
    class DownloadURL extends URL {}
    DownloadURL.createObjectURL = blob => { blobArgs = blob; return 'blob:https://example.com/fake'; };
    DownloadURL.revokeObjectURL = url => { revoked.push(url); };
    const context = {
        console,
        window: { ComfyUIParser },
        URL: DownloadURL,
        Blob,
        setTimeout: (callback, delay) => { scheduled.push({ callback, delay }); return 0; },
        JSON,
        String,
        Object,
        Array,
        document: {
            body,
            documentElement: body,
            createElement(tag) { const link = new FakeLink(); link.tag = tag; created.push(link); return link; },
        },
    };
    vm.createContext(context);
    vm.runInContext(uiSource, context);

    const [entry] = context.window.buildComfyJsonExports({ workflow: uiWorkflow }, 'https://example.com/foo.png');
    const blobUrl = context.window.saveTextFileWithDownloadAttribute(entry.text, entry.filename);

    assert.equal(blobUrl, 'blob:https://example.com/fake');
    assert.equal(created.length, 1);
    const [anchor] = created;
    assert.equal(anchor.tag, 'a');
    // Chrome ignores `filename` for data: URLs in chrome.downloads.download(),
    // so the name must travel through the anchor's download attribute.
    assert.equal(anchor.download, 'foo.json');
    assert.equal(anchor.href, 'blob:https://example.com/fake');
    assert.equal(anchor.clicked, 1);
    assert.equal(anchor.style.display, 'none');
    assert.equal(body.children.length, 0, 'the temporary anchor is removed again');
    assert.equal(blobArgs.type, 'application/json');
    assert.equal(scheduled.length, 1, 'the blob URL is released later, not immediately');
    scheduled[0].callback();
    assert.deepEqual(revoked, ['blob:https://example.com/fake']);
});

test('the footer wiring names the button, the payload and the saved file', () => {
    assert.match(uiSource, /buildComfyJsonExports\(metadata, imageUrl\)/);
    assert.match(uiSource, /footer\.appendChild\(jsonBtn\)/);
    assert.match(uiSource, /jsonBtn\.dataset\.filename = descriptor\.filename/);
    assert.match(uiSource, /saveTextFileWithDownloadAttribute\(descriptor\.text, descriptor\.filename\)/);
    // data URL + downloads API の組み合わせは現行 Chrome で名前が捨てられるため使わない。
    assert.doesNotMatch(uiSource, /action: 'downloadMetadataJson'/);
    assert.doesNotMatch(backgroundSource, /downloadMetadataJson/);
});
