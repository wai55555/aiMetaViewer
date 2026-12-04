/*
 * 画素 LSB の Stealth ペイロードの解釈と、Level 2 のバッジ判定。
 *
 * テキストチャンクが来歴だけ（Software／Comment）で、Stealth が完全復号でき、
 * 中身が A1111 形式の完全な記録、という画像がある。本文が読めている以上、
 * 表示シグナルあり（View Metadata）として扱い、セクションも通常の担体と同じに
 * 組む必要がある。部分復号・復号不能・署名だけの候補は従来どおり DEBUG。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const {
    loadScannerContext,
    exactArrayBuffer,
    makePng,
    textChunk,
} = require('./phase3_helpers.cjs');

const REPO = path.resolve(__dirname, '../..');
const ComfyUIParser = require('../../extension/comfyui_parser.js');
const MetadataClassifier = require('../../extension/metadata_classifier.js');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
const badgeSource = fs.readFileSync(path.join(REPO, 'extension/badge_controller.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');

const A1111 = [
    'a fox under snow, cinematic',
    'Negative prompt: lowres, blurry',
    'Steps: 28, Sampler: Euler a, CFG scale: 6, Seed: 1234, Size: 832x1216, Model: animagineXL',
].join('\n');
const NOVELAI = JSON.stringify({
    model_name: 'NovelAI Diffusion V5',
    signed_hash: 'ngqCWNg1sZTAqv5Dyrrb0udDy/zErfXFedMRmLJPqMjmvL/vv2P3cSrHHjz0GTDsoH0N4tQuLjWvFjUZqMtTBg==',
    prompt: 'template positive',
    uc: 'template negative',
    steps: 28,
    seed: 1340544725,
    scale: 6,
    v4_prompt: { caption: { base_caption: 'v4 positive', char_captions: [] } },
    v4_negative_prompt: { caption: { base_caption: 'v4 negative' } },
});
const COMFY = JSON.stringify({
    '1': { class_type: 'CLIPTextEncode', inputs: { text: 'graph positive' } },
    '2': { class_type: 'KSampler', inputs: { seed: 1, steps: 20, cfg: 7, positive: ['1', 0] } },
    '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
});

function loadUi() {
    const context = { window: { ComfyUIParser, MetadataClassifier }, console };
    vm.runInNewContext(uiSource, context);
    return context.window;
}

function loadBadge(settings) {
    const context = {
        console,
        Map, Set, WeakMap, WeakSet, Promise, JSON, Math, Object, Array,
        String, Number, Boolean, RegExp, Error, Date, Uint8Array, ArrayBuffer,
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        IntersectionObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
        chrome: {
            runtime: { onMessage: { addListener: () => {} }, sendMessage: () => {}, lastError: null },
            storage: {
                local: { get: () => {}, set: () => {} },
                sync: { get: () => {}, set: () => {} },
                onChanged: { addListener: () => {} },
            },
        },
        document: {
            body: { appendChild() {}, removeChild() {} },
            addEventListener: () => {},
            removeEventListener: () => {},
            createElement: () => ({
                classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
                style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, appendChild() {},
            }),
            documentElement: { style: {} },
        },
        MetadataClassifier,
        navigator: { userAgent: 'node' },
        location: { hostname: 'chan.sankakucomplex.com' },
        settings,
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(badgeSource, context, { filename: 'badge_controller.js' });
    return context;
}

function badgeLabel(metadata) {
    const context = loadBadge({ debugForceFullFetch: true });
    const badge = { textContent: '', title: '', dataset: {}, _metadata: metadata };
    context.applyDebugBadgeLabel(badge);
    return badge.textContent;
}

/* ------------------------------------------------------ REQ-S1: 解釈 */

test('a fully decoded stealth payload is read like any other carrier', () => {
    const ui = loadUi();
    for (const [payload, generator] of [
        [A1111, 'Stable Diffusion WebUI'],
        [NOVELAI, 'NovelAI V5'],
        [COMFY, 'ComfyUI'],
    ]) {
        const viaCarrier = ui.buildSections({ parameters: payload }).map(section => section.id);
        const viaStealth = ui.buildSections({ 'Stealth PNG Info (Alpha)': payload }).map(section => section.id);
        assert.deepEqual(viaStealth, viaCarrier, `${generator}: same sections as the parameters carrier`);
        assert.equal(ui.detectGenerator({ 'Stealth PNG Info (Alpha)': payload }), generator);
    }

    // A1111 の本文は正・負・設定に分かれる。
    const sections = ui.buildSections({ 'Stealth PNG Info (Alpha)': A1111 });
    const positive = sections.find(section => section.id === 'positive');
    const negative = sections.find(section => section.id === 'negative');
    const settings = sections.find(section => section.id === 'genSettings');
    assert.equal(positive.text, 'a fox under snow, cinematic');
    assert.equal(negative.text, 'lowres, blurry');
    assert.match(settings.text, /Steps: 28/);
});

test('an uninterpretable stealth payload stays raw text', () => {
    const ui = loadUi();
    const sections = ui.buildSections({ 'Stealth PNG Info (Alpha)': 'not a record at all' });
    assert.equal(sections.some(section => section.id === 'positive'), false, 'no prompt is invented');
    assert.equal(sections.some(section => section.id === 'other'), true, 'shown as a raw section');
    assert.equal(ui.detectGenerator({ 'Stealth PNG Info (Alpha)': 'not a record at all' }), '');
});

test('partial and undecodable payloads are not treated as records', () => {
    const ui = loadUi();
    for (const key of ['Stealth PNG Info (Alpha) · partial', 'Stealth PNG Info (Alpha) · undecodable']) {
        const metadata = { Software: 'ezgif.com', Comment: 'edited', [key]: A1111 };
        assert.equal(MetadataClassifier.hasDisplaySignal(metadata), false, key);
        assert.equal(ui.buildSections(metadata).some(section => section.id === 'positive'), false, key);
        assert.equal(ui.detectGenerator(metadata), '');
    }
});

/* -------------------------------------- REQ-S2: Level 2 のバッジ判定 */

/** 来歴だけのテキストチャンク＋画素 LSB の Stealth（Alpha／gzip）。 */
function stealthImage({ payload = A1111, state = 'full' } = {}) {
    const context = loadScannerContext();
    const width = 64;
    const height = 64;
    const bytesPerPixel = 4;
    const rowBytes = width * bytesPerPixel;
    const raw = Buffer.alloc(height * (rowBytes + 1));
    const body = state === 'full'
        ? zlib.gzipSync(Buffer.from(payload, 'utf8'))
        // 途中で壊した圧縮データ（部分復号・復号不能の再現）。
        : Buffer.concat([zlib.gzipSync(Buffer.from(payload, 'utf8')).subarray(0, 10), Buffer.from([0xff, 0xff, 0xff, 0xff])]);
    const signature = Buffer.from('stealth_pngcomp', 'ascii');
    const header = Buffer.alloc(signature.length + 4);
    signature.copy(header, 0);
    header.writeUInt32BE(body.length * 8, signature.length);
    const full = Buffer.concat([header, body]);
    for (let bit = 0; bit < full.length * 8; bit += 1) {
        const value = (full[bit >>> 3] >>> (7 - (bit & 7))) & 1;
        const x = Math.floor(bit / height);
        const y = bit % height;
        if (x >= width) break;
        raw[y * (rowBytes + 1) + 1 + x * bytesPerPixel + (bytesPerPixel - 1)] |= value;
    }
    const png = makePng(context, {
        width,
        height,
        colorType: 6,
        idat: zlib.deflateSync(raw),
        beforeIdat: [
            textChunk(context, 'Software', 'ezgif.com'),
            textChunk(context, 'Comment', 'edited with an online tool'),
        ],
    });
    return { context, png };
}

test('a Level 2 scan of the reported shape produces a View Metadata badge', () => {
    const { context, png } = stealthImage();
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        debugAllDetections: true,
        salvage: true,
    });
    const metadata = result.metadata || {};
    const stealthKey = Object.keys(metadata).find(key => key.startsWith('Stealth PNG Info'));
    assert.ok(stealthKey, 'the decoded payload is part of the scan result');
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), true, 'it counts as a display signal');
    assert.equal(badgeLabel(metadata), 'View Metadata');
});

test('a signature-only candidate keeps the DEBUG label', () => {
    const metadata = { Software: 'ezgif.com', Comment: 'edited' };
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), false);
    assert.equal(badgeLabel(metadata), 'DEBUG');
});

test('a partial or undecodable payload keeps the DEBUG label', () => {
    const { context, png } = stealthImage({ state: 'broken' });
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        debugAllDetections: true,
        salvage: true,
    });
    const metadata = result.metadata || {};
    const stealthKey = Object.keys(metadata).find(key => key.startsWith('Stealth PNG Info'));
    assert.ok(stealthKey, 'the unreadable payload is still reported');
    assert.match(stealthKey, /partial|undecodable/);
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), false);
    assert.equal(badgeLabel(metadata), 'DEBUG');
});

test('the normal path keeps its baseline result', () => {
    const { context, png } = stealthImage();
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), {});
    const metadata = result.metadata || {};
    assert.equal(Object.keys(metadata).some(key => key.startsWith('Stealth PNG Info')), false, 'no full decode without Level 2');
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), false);
});

/* --------------------------- 全文復号の結果をバッジの材料へ届ける経路 */

function loadAttachHelper() {
    const start = contentSource.indexOf('function attachFullStealthPayload(metadata, stealth)');
    assert.ok(start > 0, 'attachFullStealthPayload is present');
    let depth = 0;
    let end = -1;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') {
            depth -= 1;
            if (depth === 0) { end = index + 1; break; }
        }
    }
    assert.ok(end > start, 'the helper is closed');
    const context = { Object, String, Array, Boolean, RegExp };
    vm.createContext(context);
    vm.runInContext(`${contentSource.slice(start, end)}\nglobalThis.__attach = attachFullStealthPayload;`, context);
    return context.__attach;
}

test('a full decode reaches the badge metadata, an unreadable one does not', () => {
    const attach = loadAttachHelper();
    const metadata = { Software: 'ezgif.com', Comment: 'edited' };
    assert.equal(attach(metadata, { state: 'full', mode: 'Alpha', value: A1111 }), true);
    assert.equal(metadata['Stealth PNG Info (Alpha)'], A1111);
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), true);
    assert.equal(badgeLabel(metadata), 'View Metadata');

    // 2 回目は何もしない（同じキーを増やさない）。
    assert.equal(attach(metadata, { state: 'full', mode: 'Alpha', value: A1111 }), false);

    // 部分復号・復号不能・空は載せない。
    for (const stealth of [
        { state: 'partial', mode: 'Alpha', value: 'a fox' },
        { state: 'undecodable', mode: 'Alpha', value: '' },
        { state: 'full', mode: 'Alpha', value: '   ' },
        null,
    ]) {
        const fresh = { Software: 'ezgif.com' };
        assert.equal(attach(fresh, stealth), false);
        assert.deepEqual(Object.keys(fresh), ['Software']);
    }
});
