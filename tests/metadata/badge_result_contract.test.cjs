/*
 * バッジのラベルは「設定（Level 2 のみ）＋結果の表示シグナル」で決める。
 * 取得経路（画像・動画・リンク・アダプター）がフラグを渡したかどうかには
 * 依存しない。あわせて動画の取得経路にも Level 2 を効かせる。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const read = name => fs.readFileSync(path.join(REPO, 'extension', name), 'utf8');
const badgeSource = read('badge_controller.js');
const uiSource = read('ui.js');
const contentSource = read('content.js');
const adaptersSource = read('adapters.js');
const backgroundSource = read('background.js');
const videoParserSource = read('video_parser.js');
const MetadataClassifier = require('../../extension/metadata_classifier.js');
const videoParser = require('../../extension/video_parser.js');

/* --------------------------------------------------------------- harness */

function fakeClassList() {
    const set = new Set();
    return {
        add: (...names) => names.forEach(name => set.add(name)),
        remove: (...names) => names.forEach(name => set.delete(name)),
        contains: name => set.has(name),
        toggle: name => (set.has(name) ? (set.delete(name), false) : (set.add(name), true)),
    };
}

function loadBadgeController(settings = {}) {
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
            body: {
                children: [],
                appendChild(node) { this.children.push(node); node.isConnected = true; node.parentNode = this; return node; },
                removeChild(node) {
                    const index = this.children.indexOf(node);
                    if (index >= 0) this.children.splice(index, 1);
                    node.isConnected = false;
                    node.parentNode = null;
                    return node;
                },
            },
            addEventListener: () => {},
            removeEventListener: () => {},
            createElement: tag => makeNode(tag),
        },
        MetadataClassifier,
        navigator: { userAgent: 'node' },
        location: { hostname: 'example.test' },
        getComputedStyle: () => ({ position: 'static' }),
        addEventListener: () => {},
        removeEventListener: () => {},
        innerWidth: 1280,
        innerHeight: 800,
        settings,
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(badgeSource, context, { filename: 'badge_controller.js' });
    return context;
}

function makeNode(tag = 'div') {
    const node = {
        tagName: String(tag).toUpperCase(),
        style: {},
        dataset: {},
        attributes: {},
        children: [],
        textContent: '',
        isConnected: false,
        parentNode: null,
        classList: fakeClassList(),
        addEventListener() {},
        removeEventListener() {},
        appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
        removeChild(child) {
            const index = this.children.indexOf(child);
            if (index >= 0) this.children.splice(index, 1);
            child.parentNode = null;
            return child;
        },
        setAttribute(name, value) { this.attributes[name] = value; },
        getAttribute(name) { return this.attributes[name] ?? null; },
        removeAttribute(name) { delete this.attributes[name]; },
        closest() { return null; },
        querySelector() { return null; },
        matches() { return false; },
        getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 100, right: 100, bottom: 100 }; },
        remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    };
    return node;
}

const GENERATION_METADATA = () => ({
    prompt: { '1': { class_type: 'KSampler', inputs: { seed: 7, steps: 20 } } },
});

function makeBadge(metadata, { fullFetch = null } = {}) {
    const badge = {
        textContent: '',
        title: '',
        dataset: {},
        setAttribute(name, value) { this.dataset[name] = value; },
        removeAttribute(name) { delete this.dataset[name]; },
        _metadata: metadata,
    };
    if (fullFetch !== null) badge._fullFetch = fullFetch;
    return badge;
}

/* ------------------------------------------------- REQ-B1: label contract */

test('Level 2 labels a result with a display signal as View Metadata without a caller flag', () => {
    const context = loadBadgeController({ debugForceFullFetch: true });
    const badge = makeBadge(GENERATION_METADATA());
    context.applyDebugBadgeLabel(badge);
    assert.equal(badge.textContent, 'View Metadata');
    assert.equal(badge.dataset.debug, undefined);
    assert.match(badge.title, /view image metadata/i);
});

test('Level 2 keeps the camera paths identical (fullFetch flag is not the condition)', () => {
    const context = loadBadgeController({ debugForceFullFetch: true });
    for (const fullFetch of [true, false, undefined]) {
        const badge = makeBadge(GENERATION_METADATA(), { fullFetch });
        context.applyDebugBadgeLabel(badge);
        assert.equal(badge.textContent, 'View Metadata', `fullFetch=${String(fullFetch)}`);
    }
    // 強制取得の印は色分けだけに使う。
    const marked = makeBadge(GENERATION_METADATA(), { fullFetch: true });
    context.applyFullFetchBadgeMark(marked);
    assert.equal(marked.dataset.fullFetch, 'true');
    context.applyDebugBadgeLabel(marked);
    assert.equal(marked.textContent, 'View Metadata');
});

test('Level 2 keeps a workflow-signal-only result at View Metadata', () => {
    const context = loadBadgeController({ debugForceFullFetch: true });
    // 生成記録（プロンプト）ではなく workflow だけを持つ結果。
    const badge = makeBadge({ workflow: { nodes: [{ id: 1, type: 'KSampler', widgets_values: [1, 20] }], links: [] } });
    context.applyDebugBadgeLabel(badge);
    assert.equal(badge.textContent, 'View Metadata');
    assert.equal(badge.dataset.debug, undefined);
});

test('Level 2 keeps a result without a display signal at DEBUG', () => {
    const context = loadBadgeController({ debugForceFullFetch: true });
    const noSignal = makeBadge({ Software: 'some encoder' }, { fullFetch: true });
    context.applyDebugBadgeLabel(noSignal);
    assert.equal(noSignal.textContent, 'DEBUG');
    assert.equal(noSignal.dataset.debug, 'true');

    // デバッグ時だけ付く検出の生ログは表示の根拠にしない。
    const debugOnly = makeBadge({ __debugDetection: { 'PNG: tEXt': 'x' } }, { fullFetch: true });
    context.applyDebugBadgeLabel(debugOnly);
    assert.equal(debugOnly.textContent, 'DEBUG');
});

test('Level 1 keeps every badge at DEBUG even with a display signal', () => {
    const context = loadBadgeController({ debugForceFullFetch: true, debugAllDetections: true });
    const badge = makeBadge(GENERATION_METADATA(), { fullFetch: true });
    context.applyDebugBadgeLabel(badge);
    assert.equal(badge.textContent, 'DEBUG');
    assert.equal(badge.dataset.debug, 'true');
});

test('debug off leaves the badge label untouched', () => {
    const context = loadBadgeController({});
    const badge = makeBadge(GENERATION_METADATA(), { fullFetch: true });
    badge.textContent = 'View Metadata';
    context.applyDebugBadgeLabel(badge);
    assert.equal(badge.textContent, 'View Metadata');
    assert.equal(badge.dataset.debug, undefined);
});

/* ------------------------------------------- REQ-B2: shared result helper */

test('the shared classifier keeps every response shape the paths relied on', () => {
    const context = loadBadgeController();
    const classify = context.classifyMetadataResponse;
    assert.equal(classify({ success: true, analysisState: 'resolved', metadata: { A: 'b' } }), 'resolved');
    assert.equal(classify({ success: true, analysisState: 'confirmed-empty', metadata: {} }), 'confirmed-empty');
    assert.equal(classify({ success: false, analysisState: 'unresolved' }), 'unresolved');
    assert.equal(classify({ success: false, analysisState: 'failure' }), 'failure');
    // 途中までしか読めていない結果は resolved にしない。
    assert.equal(classify({ success: true, analysisState: 'resolved', metadataPartial: true, metadata: { A: 'b' } }), 'unresolved');
    // 署名候補だけの応答はバッジを出す。
    assert.equal(classify({ success: true, analysisState: 'resolved', metadata: {}, stealthCandidate: true }), 'resolved');
    assert.equal(classify(null), 'failure');
});

test('the shared helper carries the Level 2 mark from the response to the badge', () => {
    const context = loadBadgeController({ debugForceFullFetch: true });
    const element = makeNode('img');
    element.src = 'https://example.test/a.png';
    const applied = context.applyMetadataResultToBadge(element, {
        success: true,
        analysisState: 'resolved',
        metadata: GENERATION_METADATA(),
        fullFetch: true,
    });
    assert.equal(applied.state, 'resolved');
    assert.equal(applied.added, true);
    assert.equal(applied.fullFetch, true);
    const badge = context.processedImages.get(element)?.badge;
    assert.ok(badge, 'the badge is registered');
    assert.equal(badge._fullFetch, true);
    assert.equal(badge.textContent, 'View Metadata');
});

test('the shared helper removes the badge for a confirmed-empty result', () => {
    const context = loadBadgeController();
    const element = makeNode('a');
    element.href = 'https://example.test/model.safetensors';
    context.applyMetadataResultToBadge(element, {
        success: true,
        analysisState: 'resolved',
        metadata: { A: 'b' },
    });
    assert.ok(context.processedImages.get(element)?.badge);
    const applied = context.applyMetadataResultToBadge(element, {
        success: true,
        analysisState: 'confirmed-empty',
        metadata: {},
    });
    assert.equal(applied.state, 'confirmed-empty');
    assert.equal(applied.added, false);
    // 除去そのものを確認する（戻り値だけでは呼び忘れを検出できない）。
    assert.equal(context.processedImages.get(element), undefined, 'the badge is removed from the registry');
    const remaining = context.document.body.children.filter(node =>
        String(node.className || '').includes('ai-meta-badge'));
    assert.deepEqual(remaining.length, 0, 'no badge element is left on the page');
});

test('all four badge paths go through the shared helper', () => {
    // 画像（content.js）
    assert.match(contentSource, /const classifyResponse = classifyMetadataResponse;/);
    assert.match(contentSource, /applyMetadataResultToBadge\(img, \{ \.\.\.resolvedResponse, metadata \}/);
    // リンク要素（ui.js）
    assert.match(uiSource, /applyMetadataResultToBadge\(el, response, \{ originalUrl: url \}\)/);
    // 動画（ui.js）
    assert.match(uiSource, /applyMetadataResultToBadge\(element, response, \{\s*originalUrl: candidate,\s*mediaType: 'video',/);
    // Civitai deep scan（adapters.js）
    assert.match(adaptersSource, /applyMetadataResultToBadge\(matchedElement, response, \{\s*originalUrl: candidate\.url,/);

    // 経路ごとに分類を複製していない。
    for (const source of [uiSource, contentSource, adaptersSource]) {
        assert.doesNotMatch(source, /analysisState === 'resolved'\s*&&\s*hasMetadata/, 'no local classifier copy');
    }
});

test('the adapter callback keeps the response so the Level 2 mark survives', () => {
    assert.match(adaptersSource, /return response;\n\s*\}\n\s*debugLog\('\[AI Meta Viewer\] Metadata fetch returned empty or failed for:'/);
    assert.match(adaptersSource, /function toMetadataResponse\(value\)/);
    // 素のメタデータを返す実装も受けられる。
    const vmContext = { console, Object, Array, String, Number, Boolean };
    vmContext.globalThis = vmContext;
    vm.createContext(vmContext);
    const fnSource = adaptersSource.slice(
        adaptersSource.indexOf('function toMetadataResponse('),
        adaptersSource.indexOf('/**\n * 各アダプターの deepScan を実行し')
    );
    vm.runInContext(`${fnSource}\nglobalThis.__toMetadataResponse = toMetadataResponse;`, vmContext);
    const wrapped = vmContext.__toMetadataResponse({ prompt: { '1': {} } }, );
    assert.equal(wrapped.analysisState, 'resolved');
    assert.deepEqual(wrapped.metadata, { prompt: { '1': {} } });
    const passthrough = vmContext.__toMetadataResponse({ success: true, analysisState: 'resolved', metadata: { A: 'b' }, fullFetch: true });
    assert.equal(passthrough.fullFetch, true);
    assert.equal(passthrough.metadata.A, 'b');
    assert.equal(vmContext.__toMetadataResponse(null), null);
});

/* ------------------------------------------------- REQ-B3: video Level 2 */

function extractConst(source, name) {
    const pattern = new RegExp(`const\\s+${name}\\s*=\\s*[^;]+;`);
    const match = source.match(pattern);
    if (!match) throw new Error(`const ${name} not found`);
    return match[0];
}

function extractFunction(source, name) {
    const start = source.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`function ${name} not found`);
    const paramsStart = source.indexOf('(', start);
    let parenDepth = 0;
    let bodyStart = -1;
    for (let index = paramsStart; index < source.length; index += 1) {
        const character = source[index];
        if (character === '(') parenDepth += 1;
        else if (character === ')') {
            parenDepth -= 1;
            if (parenDepth === 0) { bodyStart = source.indexOf('{', index); break; }
        }
    }
    if (bodyStart < 0) throw new Error(`function ${name} body not found`);
    let depth = 0;
    for (let index = bodyStart; index < source.length; index += 1) {
        const character = source[index];
        if (character === '{') depth += 1;
        else if (character === '}') {
            depth -= 1;
            if (depth === 0) return source.slice(start, index + 1);
        }
    }
    throw new Error(`function ${name} is not closed`);
}

function loadVideoLimits() {
    const names = [
        'VIDEO_METADATA_MAX_BYTES',
        'VIDEO_METADATA_HEAD_BYTES',
        'WEBM_MAX_RANGE_READS',
        'WEBM_MAX_TAG_BYTES',
        'VIDEO_METADATA_LEVEL2_MAX_BYTES',
        'VIDEO_METADATA_LEVEL2_HEAD_BYTES',
        'WEBM_LEVEL2_MAX_TAG_BYTES',
        'WEBM_LEVEL2_MAX_RANGE_READS',
        'VIDEO_LEVEL2_MAX_BOXES',
    ];
    const parts = [
        ...names.map(name => extractConst(videoParserSource, name)),
        extractFunction(backgroundSource, 'videoMetadataLimits'),
        'globalThis.videoMetadataLimits = videoMetadataLimits;',
    ];
    const context = { console, Object, Array, String, Number, Boolean, Math };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(parts.join('\n'), context, { filename: 'video-limits.js' });
    return context;
}

test('the normal video limits are the baseline', () => {
    const { videoMetadataLimits } = loadVideoLimits();
    const normal = videoMetadataLimits(false);
    assert.deepEqual({ ...normal }, {
        maxBytes: 8 * 1024 * 1024,
        headBytes: 256 * 1024,
        maxReads: 64,
        maxTagBytes: 4 * 1024 * 1024,
        maxBoxes: 64,
        debugAllDetections: false,
    });
    // undefined でも通常経路として扱う。
    assert.deepEqual({ ...videoMetadataLimits(undefined) }, { ...normal });
});

test('Level 2 widens every video budget and lifts the suppression', () => {
    const { videoMetadataLimits } = loadVideoLimits();
    const normal = videoMetadataLimits(false);
    const full = videoMetadataLimits(true);
    assert.equal(full.maxBytes > normal.maxBytes, true);
    assert.equal(full.headBytes > normal.headBytes, true);
    assert.equal(full.maxReads > normal.maxReads, true);
    assert.equal(full.maxTagBytes > normal.maxTagBytes, true);
    assert.equal(full.maxBoxes > normal.maxBoxes, true);
    assert.equal(full.debugAllDetections, true);
    assert.equal(full.maxBytes, 64 * 1024 * 1024);
});

/* WebM/MP4 fixtures (same shapes as the parser tests) */

const utf8 = value => Buffer.from(value, 'utf8');
const uint32 = value => { const result = Buffer.alloc(4); result.writeUInt32BE(value); return result; };
function isoBox(type, payload) {
    const body = Buffer.from(payload);
    const typeBytes = Buffer.isBuffer(type) ? type : Buffer.from(type, 'latin1');
    return Buffer.concat([uint32(body.length + 8), typeBytes, body]);
}
function ebmlId(hex) { return Buffer.from(hex, 'hex'); }
function ebmlSize(size) {
    for (let length = 1; length <= 8; length += 1) {
        const maxValue = 2 ** (7 * length) - 1;
        if (size >= maxValue) continue;
        const bytes = Buffer.alloc(length);
        let value = size;
        for (let index = length - 1; index >= 0; index -= 1) {
            bytes[index] = value & 0xFF;
            value = Math.floor(value / 256);
        }
        bytes[0] |= 1 << (8 - length);
        return bytes;
    }
    throw new RangeError('test EBML size is too large');
}
function ebmlElement(id, payload) {
    const body = Buffer.from(payload);
    return Buffer.concat([ebmlId(id), ebmlSize(body.length), body]);
}
function simpleTag(name, value) {
    return ebmlElement('67c8', Buffer.concat([
        ebmlElement('45a3', utf8(name)),
        ebmlElement('4487', utf8(value)),
    ]));
}
function webmTags(name, value) {
    return ebmlElement('1254c367', ebmlElement('7373', simpleTag(name, value)));
}
function encoderOnlyWebm() {
    const tags = webmTags('ENCODER', 'Lavf58.45.100');
    const info = ebmlElement('1549a966', Buffer.alloc(0));
    const segment = ebmlElement('18538067', Buffer.concat([info, tags]));
    const header = ebmlElement('1a45dfa3', ebmlElement('4282', utf8('webm')));
    return Buffer.concat([header, segment]);
}
function makeMp4(comment) {
    const data = isoBox('data', Buffer.concat([uint32(1), uint32(0), utf8(comment)]));
    const item = isoBox('\u00A9cmt', data);
    const ilst = isoBox('ilst', item);
    const meta = isoBox('meta', Buffer.concat([Buffer.alloc(4), ilst]));
    const udta = isoBox('udta', meta);
    const moov = isoBox('moov', udta);
    const ftyp = isoBox('ftyp', Buffer.from('isom\0\0\0\0isom', 'latin1'));
    return Buffer.concat([ftyp, moov]);
}

test('the forced video path returns suppression-free metadata', async () => {
    const bytes = encoderOnlyWebm();
    // 通常経路はベースラインのまま（来歴だけの動画は「メタデータなし」）。
    assert.equal(videoParser.extractWebmVideoMetadata(bytes, { inputComplete: true }).parserState, 'empty-confirmed');
    const normalScan = await videoParser.scanWebmVideoMetadata(
        async (offset, length) => bytes.subarray(offset, offset + length), bytes.length);
    assert.equal(normalScan.parserState, 'empty-confirmed');

    // Level 2 は検知抑制を外すので、来歴も resolved として返す。
    const forced = videoParser.extractWebmVideoMetadata(bytes, { inputComplete: true, debugAllDetections: true });
    assert.equal(forced.parserState, 'resolved');
    assert.equal(forced['Video Tag: ENCODER'], 'Lavf58.45.100');
    const forcedScan = await videoParser.scanWebmVideoMetadata(
        async (offset, length) => bytes.subarray(offset, offset + length), bytes.length,
        { debugAllDetections: true });
    assert.equal(forcedScan.parserState, 'resolved');
    assert.equal(forcedScan['Video Tag: ENCODER'], 'Lavf58.45.100');
});

test('the forced MP4 path keeps the encoder-only comment', () => {
    const bytes = makeMp4('Lavf58.45.100');
    const normal = videoParser.extractMp4VideoMetadata(bytes, { inputComplete: true });
    assert.equal(normal.parserState, 'empty-confirmed');
    const forced = videoParser.extractMp4VideoMetadata(bytes, { inputComplete: true, debugAllDetections: true });
    assert.equal(forced.parserState, 'resolved');
    // 値まで固定する（欠落・切り詰め・別キーへの移動を検出できるように）。
    assert.equal(forced.Description, 'Lavf58.45.100');
    assert.deepEqual(Object.keys(forced), ['Description']);
});

test('the widened caps are honoured and stay opt-in', async () => {
    const bytes = encoderOnlyWebm();
    // 通常の上限を超える要求でも、上限を渡さなければ従来の値で頭打ちになる。
    const tight = videoParser.extractWebmVideoMetadata(bytes, {
        inputComplete: true,
        maxBytesCap: bytes.length - 1,
    });
    assert.equal(tight.parserState, 'resource-limit');
    // 通常の上限（8MiB）を超えるサイズは、Level 2 の上限を渡したときだけ読める。
    const big = Buffer.concat([bytes, Buffer.alloc(9 * 1024 * 1024)]);
    assert.equal(videoParser.extractWebmVideoMetadata(big, { inputComplete: true }).parserState, 'resource-limit');
    // Level 2 の上限を渡すと予算では止まらない（末尾の詰め物は EBML として
    // 不正なので unresolved になる）。state まで固定して、パースが壊れて
    // 別の状態になる回帰も検出する。
    assert.equal(
        videoParser.extractWebmVideoMetadata(big, {
            inputComplete: true,
            maxBytesCap: 64 * 1024 * 1024,
        }).parserState,
        'unresolved'
    );
    // タグ単体の上限も同じ（未指定なら従来の 4MiB）。
    const tags = webmTags('ENCODER', 'Lavf58.45.100');
    assert.equal(videoParser.parseWebmTagsElement(tags, { inputComplete: true, maxTagBytesCap: 8 }).parserState, 'resource-limit');
    assert.equal(videoParser.parseWebmTagsElement(tags, { inputComplete: true }).parserState, 'empty-confirmed');
    // MP4 の箱の走査上限は Level 2 でだけ広がる。
    const mp4 = makeMp4('Lavf58.45.100');
    const scanTight = await videoParser.scanMp4VideoMetadata(
        async (offset, length) => mp4.subarray(offset, offset + length), mp4.length, { maxBoxesCap: 1 });
    assert.equal(scanTight.parserState, 'resource-limit');
});

test('the background video request carries the Level 2 setting and marks the result', () => {
    assert.match(backgroundSource, /const limits = videoMetadataLimits\(options\.fullFetch === true\);/);
    assert.match(backgroundSource, /maxBytesCap: limits\.maxBytes,/);
    assert.match(backgroundSource, /debugAllDetections: limits\.debugAllDetections,/);
    assert.match(backgroundSource, /fullFetch: settings\?\.debugForceFullFetch === true,/);
    assert.match(backgroundSource, /const cacheUrl = videoMetadataCacheUrl\(videoUrl, fullFetch\);/);
    assert.match(backgroundSource, /return `video-metadata-v2:\$\{fullFetch === true \? 'full:' : ''\}\$\{videoUrl\}`;/);
    // 取り消しも同じモードのキーを先に見る（同じ URL でも別エントリ）。
    assert.match(backgroundSource, /cancelVideoMetadata\(request\.videoUrl, \{\s*fullFetch: settings\?\.debugForceFullFetch === true,/);
    assert.match(backgroundSource, /if \(entry\.fullFetch === true && result && typeof result === 'object'\) \{\s*result\.fullFetch = true;/);
});

test('cancelling a Level 2 video fetch does not touch the normal entry', () => {
    // 開始時と同じキーで対象を探す（同じ URL でも Level 2 は別エントリ）。
    const cacheUrlSource = backgroundSource.slice(
        backgroundSource.indexOf('function videoMetadataCacheUrl('),
        backgroundSource.indexOf('function cancelVideoMetadata(')
    );
    const cancelStart = backgroundSource.indexOf('function cancelVideoMetadata(');
    const cancelSource = backgroundSource.slice(cancelStart, backgroundSource.indexOf('\n}\n', cancelStart) + 3);
    assert.match(cancelSource, /videoMetadataCacheUrl\(videoUrl, fullFetch\)/);

    const makeEntry = () => ({
        activeRefs: 1,
        settled: false,
        controller: { signal: { aborted: false }, abort() { this.signal.aborted = true; } },
    });
    const normal = makeEntry();
    const level2 = makeEntry();
    const inFlightVideoAnalyses = new Map([
        ['video-metadata-v2:https://example.test/a.mp4', normal],
        ['video-metadata-v2:full:https://example.test/a.mp4', level2],
    ]);
    const context = { console, Map, Object, String, Boolean, inFlightVideoAnalyses };
    vm.createContext(context);
    vm.runInContext(
        `${cacheUrlSource}\n${cancelSource}\nglobalThis.__cancel = cancelVideoMetadata;`,
        context
    );
    assert.equal(context.__cancel('https://example.test/a.mp4', { fullFetch: true }), true);
    assert.equal(normal.activeRefs, 1, 'the normal entry is untouched');
    assert.equal(normal.controller.signal.aborted, false, 'the normal request keeps running');
    assert.equal(level2.activeRefs, 0);
    assert.equal(level2.controller.signal.aborted, true);
});
