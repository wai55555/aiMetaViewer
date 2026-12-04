/*
 * PR前修正（決定書 2026-12-03）の回帰テスト。
 *
 * 「PR前に直すもの」1 / 1b / 1c / 1d / 2 / 2b / 4 / 6 と、
 * 「再考察で直すに変更」D1 / D2（unwrap 含む）/ D3 / D4 / D5、および
 * 動画取得の Range 検証子の種類分けを固定する。
 *
 * 見送り項目（サブグラフ表示・Software 帰属接続・巨大 IDAT 分割展開など）は
 * 対象外なので、ここには置かない。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const classifier = require('../../extension/metadata_classifier.js');
const ComfyUIParser = require('../../extension/comfyui_parser.js');
const {
    extractWebmVideoMetadata,
    scanWebmVideoMetadata,
} = require('../../extension/video_parser.js');
const {
    loadScannerContext,
    loadParserContext,
    exactArrayBuffer,
    makePng,
    pngChunk,
    textChunk,
    ztxtChunk,
} = require('./phase3_helpers.cjs');

const REPO = path.resolve(__dirname, '../..');
const backgroundSource = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
const scannerSource = fs.readFileSync(path.join(REPO, 'extension/scanner/core.js'), 'utf8');

// ---------------------------------------------------------------------------
// background.js から必要な関数だけを切り出す
// ---------------------------------------------------------------------------

/** 表示ゲート（前回の PR で追加した関数群）。 */
function loadBackgroundGate() {
    const start = backgroundSource.indexOf('function hasMetadataPayload(metadata) {');
    const end = backgroundSource.indexOf('function mergeWebpStreamMetadata(metadata, result) {', start);
    if (start < 0 || end < 0) throw new Error('display gate source not found');
    const context = vm.createContext({ console, MetadataClassifier: classifier });
    vm.runInContext(backgroundSource.slice(start, end), context, { filename: 'background-gate.js' });
    return {
        hasDisplayableMetadata: context.hasDisplayableMetadata,
        applyMetadataDisplayGate: context.applyMetadataDisplayGate,
    };
}

/** stream の先頭バイトを控えるラッパー（項目1）。 */
function loadHeadTap() {
    const start = backgroundSource.indexOf('// stealth 署名プローブ用に控える先頭バイトの上限');
    const end = backgroundSource.indexOf('/**\n * 全body stream の PNG 解析を集約ゲート配下で実行する。', start);
    if (start < 0 || end < 0) throw new Error('head tap source not found');
    const context = vm.createContext({ console, Uint8Array, Number, Math, Promise });
    vm.runInContext(backgroundSource.slice(start, end), context, { filename: 'head-tap.js' });
    return {
        createHeadTapStream: vm.runInContext('createHeadTapStream', context),
        capacity: vm.runInContext('PNG_STREAM_PROBE_TAP_BYTES', context),
    };
}

/** 永続キャッシュ（版数と候補状態の往復）。 */
function loadCache() {
    const start = backgroundSource.indexOf('class PersistentLRUCache');
    const end = backgroundSource.indexOf('// 永続キャッシュインスタンス', start);
    if (start < 0 || end < 0) throw new Error('cache source not found');
    const store = new Map();
    const storage = {
        async get(keys) {
            if (typeof keys === 'string') return store.has(keys) ? { [keys]: store.get(keys) } : {};
            return {};
        },
        async set(items) { for (const [key, value] of Object.entries(items)) store.set(key, value); },
        async remove(keys) { for (const key of [].concat(keys)) store.delete(key); },
        async clear() { store.clear(); },
        async getKeys() { return Array.from(store.keys()); },
    };
    const context = vm.createContext({
        console,
        TextEncoder,
        Map,
        Object,
        Array,
        Set,
        JSON,
        Number,
        String,
        Promise,
        Error,
        Date,
        setTimeout: () => 0,
        clearTimeout: () => {},
        CACHE_ENTRY_MARKER: 'aiMetaViewerCacheEntry',
        PNG_SCANNER_CACHE_VERSION: 'png-scanner-v6',
        PARSER_CACHE_VERSION: 'parser-v4',
        VIDEO_PARSER_CACHE_VERSION: 'video-parser-v3',
        STEALTH_CANDIDATE_STATE: 'stealth-candidate',
        debugLog: () => {},
        browserAPI: { storage: { local: storage } },
        settings: {},
    });
    vm.runInContext(backgroundSource.slice(start, end), context, { filename: 'cache.js' });
    vm.runInContext('settings = { debugAllDetections: false }', context);
    const PersistentLRUCache = vm.runInContext('PersistentLRUCache', context);
    return { PersistentLRUCache, store };
}

// ---------------------------------------------------------------------------
// 項目1: stealth 署名プローブが stream 経路でも発動する
// ---------------------------------------------------------------------------

test('項目1: the stream tap keeps a bounded copy of the leading bytes', async () => {
    const { createHeadTapStream, capacity } = loadHeadTap();
    assert.equal(capacity, 1024 * 1024);
    const first = new Uint8Array(capacity).fill(0x41);
    const second = new Uint8Array(capacity).fill(0x42);
    const chunks = [first, second];
    let index = 0;
    const tap = createHeadTapStream({
        getReader: () => ({
            read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
            cancel: async () => {},
            releaseLock: () => {},
        }),
        cancel: async () => {},
        cleanup: async () => {},
    }, capacity);

    const reader = tap.getReader();
    const seen = [];
    for (;;) {
        const record = await reader.read();
        if (record.done) break;
        seen.push(record.value.length);
    }
    // 読み出しは素通し（呼び出し側の挙動を変えない）。
    assert.deepEqual(seen, [capacity, capacity]);
    const head = tap.headBytes();
    assert.equal(head.length, capacity, 'only the first cap is kept');
    assert.equal(head[0], 0x41);
});

test('項目1: the probe matches a head captured from a streamed body', async () => {
    const context = loadScannerContext();
    const png = stealthPng(context, '{"prompt":"stream path"}');
    const { createHeadTapStream, capacity } = loadHeadTap();
    // 実ブラウザの body read と同じく、細かい chunk で流れてくる。
    const chunks = [];
    for (let offset = 0; offset < png.length; offset += 1024) {
        chunks.push(new Uint8Array(png.subarray(offset, offset + 1024)));
    }
    let index = 0;
    const tap = createHeadTapStream({
        getReader: () => ({
            read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
            cancel: async () => {},
            releaseLock: () => {},
        }),
    }, capacity);
    const reader = tap.getReader();
    for (;;) {
        const record = await reader.read();
        if (record.done) break;
    }
    const probe = context.probeStealthSignature(tap.headBytes());
    assert.ok(probe);
    assert.equal(probe.signature, 'stealth_pnginfo');
});

test('項目1: the PNG stream scan passes the tapped head to the probe and drops it again', () => {
    assert.match(backgroundSource, /const tap = createHeadTapStream\(stream, PNG_STREAM_PROBE_TAP_BYTES\);/);
    assert.match(backgroundSource, /result\.streamHead = tap\.headBytes\(\);/);
    assert.match(backgroundSource, /const probeBytes = buffer \|\| scanResult\.streamHead \|\| null;/);
    // 控えたバイトを応答・キャッシュへ持ち込まない。
    assert.match(backgroundSource, /delete scanResult\.streamHead;/);
});

// ---------------------------------------------------------------------------
// 項目1b / 1d / 2 / 2b: 候補の永続化と版上げ
// ---------------------------------------------------------------------------

test('項目1b: the candidate state survives a persistent cache round-trip', async () => {
    const { PersistentLRUCache, store } = loadCache();
    const cache = new PersistentLRUCache();
    await cache.set('https://example.test/a.png', {}, { parserState: 'stealth-candidate' });
    assert.ok(store.size > 0);
    const cached = await cache.get('https://example.test/a.png');
    assert.equal(cached.cacheEntryState, 'stealth-candidate');
});

test('項目1b: the handler returns a candidate hit as a resolved candidate', () => {
    // キャッシュヒットで candidate を empty に潰すと、2 回目以降の表示で
    // バッジが消える。ヒット経路で候補として返すこと。
    assert.match(backgroundSource, /const STEALTH_CANDIDATE_STATE = 'stealth-candidate';/);
    assert.match(backgroundSource, /if \(cachedMetadata\.cacheEntryState === STEALTH_CANDIDATE_STATE\) \{/);
    assert.match(backgroundSource, /stealthCandidate: true,[\s\S]{0,500}cached: true,/);
    // 部分復号・復号不能の状態も候補ヒットで返す。
    assert.match(backgroundSource, /stealthState: candidateState/);
    assert.match(backgroundSource, /stealthSignature: candidateSignature/);
    // 候補は負キャッシュ（empty-confirmed）として保存しない。
    assert.match(backgroundSource, /parserState: STEALTH_CANDIDATE_STATE,/);
});

test('項目1b: the content page cache keeps the candidate flag', () => {
    assert.match(contentSource, /Object\.defineProperty\(metadata, 'stealthCandidate', \{/);
    assert.match(contentSource, /cachedMetadata\.stealthCandidate === true/);
});

test('項目1d: the scan list treats a candidate as present, not as confirmed-empty', () => {
    assert.match(scannerSource, /const stealthCandidate = response\?\.success === true && response\?\.stealthCandidate === true;/);
    assert.match(scannerSource, /const verifiedNotFound = !stealthCandidate/);
    assert.match(scannerSource, /meta\.stealthCandidate === true/);
});

test('項目2 / 2b: cache versions are bumped for the new gate rules', () => {
    assert.match(backgroundSource, /const VIDEO_PARSER_CACHE_VERSION = 'video-parser-v3';/);
    assert.match(backgroundSource, /const PNG_SCANNER_CACHE_VERSION = 'png-scanner-v6';/);
    assert.match(backgroundSource, /const PARSER_CACHE_VERSION = 'parser-v4';/);
});

test('項目2: an entry saved by the old version is not reused', async () => {
    const { PersistentLRUCache, store } = loadCache();
    const cache = new PersistentLRUCache();
    await cache.set('https://example.test/old.mp4', { 'Video Tag: \u00A9too': 'Lavf60' }, {
        videoParserVersion: 'video-parser-v2',
    });
    assert.ok(store.size > 0);
    assert.equal(await cache.get('https://example.test/old.mp4'), undefined);
});

// ---------------------------------------------------------------------------
// 項目1c: 旧 InvokeAI の `Dream` キー
// ---------------------------------------------------------------------------

test('項目1c: Dream is a platform record key and reaches the classifier', () => {
    assert.equal(classifier.hasDisplaySignal({ Dream: 'a fox\nSteps: 20, Sampler: Euler a' }), true);
    const entry = classifier.classifyMetadata({ Dream: 'a fox' }).entries[0];
    assert.equal(entry.category, classifier.CATEGORY.GENERATION);
});

test('項目1c: a zTXt Dream chunk is decompressed and kept', () => {
    const context = loadScannerContext();
    const png = makePng(context, {
        width: 8,
        height: 8,
        colorType: 6,
        idat: zlib.deflateSync(Buffer.alloc(8 * (8 * 4 + 1))),
        beforeIdat: [ztxtChunk(context, 'Dream', 'a fox\nSteps: 20, Sampler: Euler a')],
    });
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png));
    assert.equal(result.status, 'normal');
    assert.equal(result.metadata.Dream, 'a fox\nSteps: 20, Sampler: Euler a');
    assert.equal(classifier.hasDisplaySignal(result.metadata), true);
});

test('項目1c: the Dream record is interpreted by the record reader', () => {
    const record = ComfyUIParser.parsePlatformRecord({ prompt: 'old invokeai prompt', steps: 20, seed: 5 });
    assert.ok(record);
    assert.equal(record.positive, 'old invokeai prompt');
});

// ---------------------------------------------------------------------------
// 追加: ローカルファイルの PNG probe は拡張子で打ち切る（バッジ経路は不変）
// ---------------------------------------------------------------------------

test('the PNG header probe is not attempted for a local non-PNG file', async () => {
    const { probePngInfo, fetches } = loadPngProbe();
    const result = await probePngInfo('file:///C:/Users/y/Downloads/D5KRXNKS1H13FWP5WREVH3SMZ0.jfif');
    assert.equal(result.format, 'not-png');
    // 取得しないので、Chrome のローカル読込拒否メッセージも出ない。
    assert.deepEqual(fetches, []);
    // 2 回目はキャッシュから返る（同じ判定）。
    const again = await probePngInfo('file:///C:/Users/y/Downloads/D5KRXNKS1H13FWP5WREVH3SMZ0.jfif');
    assert.equal(again.format, 'not-png');
    assert.deepEqual(fetches, []);
});

test('the PNG header probe reports a PNG for a local PNG', async () => {
    const { probePngInfo, fetches } = loadPngProbe();
    const result = await probePngInfo('file:///C:/Users/y/Downloads/stealth.png');
    assert.equal(fetches.length, 1);
    assert.equal(result.success, true);
    // 実際に PNG と識別できていること（識別が壊れれば not-png になる）。
    assert.equal(result.format, 'png');
    assert.equal(result.colorType, 6);
    assert.equal(result.stealthEligible, true);
});

test('the PNG header probe keeps HTTP URLs on the Range path', async () => {
    const { probePngInfo, fetches } = loadPngProbe();
    await probePngInfo('https://example.test/a.jfif');
    assert.equal(fetches.length, 1, 'remote URLs are still probed (the server decides the type)');
    assert.equal(fetches[0].options.headers.Range, 'bytes=0-63');
});

test('the probe cache follows a replaced local file but reuses a remote answer', async () => {
    // ローカルファイルは同じパスのまま差し替わり得る。キャッシュすると
    // 差し替え後も古い判定が残る。
    let content = 'not-a-png';
    const local = loadPngProbe({
        head: () => (content === 'png' ? pngHeaderBytes() : new Uint8Array(0)),
    });
    const first = await local.probePngInfo('file:///C:/Users/y/Downloads/a.png');
    assert.equal(first.format, 'not-png');
    content = 'png';
    const second = await local.probePngInfo('file:///C:/Users/y/Downloads/a.png');
    assert.equal(second.format, 'png');
    assert.equal(local.fetches.length, 2, 'the replaced file is probed again');

    // リモートは同じ判定を使い回す（毎回 Range を投げない）。
    const remote = loadPngProbe();
    await remote.probePngInfo('https://example.test/a.png');
    await remote.probePngInfo('https://example.test/a.png');
    assert.equal(remote.fetches.length, 1);
});

test('a remote non-PNG never costs a probe request (analysis primed the answer)', async () => {
    const { probePngInfo, rememberPngInfoProbe, fetches } = loadPngProbe();
    // 解析で jpeg と分かった時点で、probe の答えも決まっている。
    rememberPngInfoProbe('https://example.test/gallery/a.jpeg', { success: true, format: 'not-png' });
    const result = await probePngInfo('https://example.test/gallery/a.jpeg');
    assert.equal(result.format, 'not-png');
    assert.deepEqual(fetches, [], 'no Range request is issued for an image already known to be non-PNG');
});

test('the analysis primes the probe cache for every non-PNG format', () => {
    // 解析直後（detectedFormat 確定後）に同じ判定を先置きしていること。
    assert.match(
        backgroundSource,
        /if \(detectedFormat && detectedFormat !== 'png'\) \{\s*rememberPngInfoProbe\(imageUrl, \{ success: true, format: 'not-png' \}\);/
    );
});

// ---------------------------------------------------------------------------
// 未決2: プローブの展開は 4KB ずつ区切り、必要行に達したら止める
// ---------------------------------------------------------------------------

test('the probe feeds pako in small slices and stops once the rows are read', () => {
    const { context, pushes } = loadInstrumentedScanner();
    // 64x64 の RGBA。IDAT は 64MB のゼロ（約 65KB に圧縮）で、必要行は先頭だけ。
    const width = 64;
    const height = 64;
    const png = makePng(context, {
        width,
        height,
        colorType: 6,
        idat: zlib.deflateSync(Buffer.alloc(64 * 1024 * 1024)),
    });
    const probe = context.probeStealthSignature(exactArrayBuffer(png));
    assert.equal(probe, null);
    // 1 回に渡すのは 4KB 以下。
    for (const size of pushes) assert.ok(size <= 4096, `pushed ${size} bytes at once`);
    // 必要行（64 行 = 16,448 bytes）に達した時点で止まる。圧縮データ全体を
    // 展開しないので、push は数回に収まる。
    assert.ok(pushes.length <= 4, `stopped early (${pushes.length} pushes)`);
});

// ---------------------------------------------------------------------------
// 項目4: WebM の未完了時の状態
// ---------------------------------------------------------------------------

test('項目4: an incomplete WebM with provenance only stays unresolved', async () => {
    const bytes = webmFile([['ENCODER', 'Lavf60.16.100'], ['DURATION', '10.125']], { declareSegmentSize: 4096 });
    const bufferResult = extractWebmVideoMetadata(bytes, { inputComplete: false });
    assert.equal(bufferResult.parserState, 'unresolved');
    const streamResult = await scanWebmVideoMetadata(
        async (offset, length) => bytes.subarray(offset, offset + length),
        bytes.length,
    );
    assert.equal(streamResult.parserState, 'unresolved');
});

test('項目4: a complete WebM with provenance only confirms empty', async () => {
    const bytes = webmFile([['ENCODER', 'Lavf60.16.100'], ['DURATION', '10.125']]);
    assert.equal(extractWebmVideoMetadata(bytes, { inputComplete: true }).parserState, 'empty-confirmed');
    const streamResult = await scanWebmVideoMetadata(
        async (offset, length) => bytes.subarray(offset, offset + length),
        bytes.length,
    );
    assert.equal(streamResult.parserState, 'empty-confirmed');
});

test('項目4: a real prompt still resolves in both paths', async () => {
    const bytes = webmFile([['PROMPT', 'a fox under snow'], ['ENCODER', 'Lavf60.16.100']]);
    const bufferResult = extractWebmVideoMetadata(bytes, { inputComplete: false });
    assert.equal(bufferResult.parserState, 'resolved');
    const streamResult = await scanWebmVideoMetadata(
        async (offset, length) => bytes.subarray(offset, offset + length),
        bytes.length,
    );
    assert.equal(streamResult.parserState, 'resolved');
    assert.equal(streamResult.prompt, 'a fox under snow');
});

// ---------------------------------------------------------------------------
// 項目6: EXIF のサブIFDポインタ検証
// ---------------------------------------------------------------------------

test('項目6: a bogus sub-IFD pointer that is the only path is not treated as normal', () => {
    const extract = loadExif();
    const bogus = extract(tiffWithSubIfdPointer({ pointer: 0x4000 }));
    assert.notEqual(bogus.parserState, 'empty-confirmed');
    assert.notEqual(bogus.parserState, 'resolved');
    assert.equal(bogus.parserState, 'invalid');
    assert.equal(bogus.parserReason, 'invalid-ifd-pointer-range');
});

test('項目6: a bogus pointer after a readable IFD is ignored', () => {
    const extract = loadExif();
    const result = extract(tiffWithSubIfdPointer({ pointer: 0x4000, description: 'a quiet forest' }));
    assert.equal(result.parserState, 'resolved');
    assert.equal(result.Description, 'a quiet forest');
});

test('項目6: a valid sub-IFD pointer is still followed', () => {
    const extract = loadExif();
    const result = extract(tiffWithSubIfdPointer({ pointer: null, subIfdDescription: 'nested description' }));
    assert.equal(result.parserState, 'resolved');
    assert.equal(result.Description, 'nested description');
});

// ---------------------------------------------------------------------------
// D1: Director / Guide 鎖のプロンプト帰属
// ---------------------------------------------------------------------------

test('D1: a Director prompt behind a guider chain is attributed to the positive side', () => {
    const graph = {
        '1': { class_type: 'MiniMaxH3Director', inputs: { prompt: 'integrated_multimodal_description:\na fox under snow' } },
        '2': { class_type: 'MiniMaxH3DirectorGuide', inputs: { conditioning: ['1', 0], image: ['5', 0] } },
        '3': { class_type: 'BasicGuider', inputs: { model: ['4', 0], conditioning: ['2', 0] } },
        '4': { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev.safetensors' } },
        '5': { class_type: 'LoadImage', inputs: { image: 'x.png' } },
        '6': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['7', 0], guider: ['3', 0], sampler: ['8', 0], sigmas: ['9', 0], latent_image: ['10', 0] } },
        '11': { class_type: 'SaveImage', inputs: { images: ['6', 0] } },
    };
    const summary = ComfyUIParser.summarize({ prompt: graph });
    assert.deepEqual(summary.positive.map(entry => entry.text),
        ['integrated_multimodal_description:\na fox under snow']);
    // 本物のプロンプトが Unconnected へ落ちない。
    assert.deepEqual(summary.unconnected, []);
});

test('D1: a guider chain with explicit positive/negative keeps both sides', () => {
    const graph = {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'positive prompt' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'negative prompt' } },
        '3': { class_type: 'CFGGuider', inputs: { model: ['4', 0], positive: ['1', 0], negative: ['2', 0] } },
        '4': { class_type: 'UNETLoader', inputs: { unet_name: 'sd3.safetensors' } },
        '5': { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['3', 0], latent_image: ['6', 0] } },
        '6': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024 } },
        '7': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    };
    const summary = ComfyUIParser.summarize({ prompt: graph });
    assert.deepEqual(summary.positive.map(entry => entry.text), ['positive prompt']);
    assert.deepEqual(summary.negative.map(entry => entry.text), ['negative prompt']);
});

test('D1: graphs without a guider chain keep the previous route', () => {
    const graph = {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'plain prompt' } },
        '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], seed: 1, steps: 20 } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    };
    const summary = ComfyUIParser.summarize({ prompt: graph });
    assert.deepEqual(summary.positive.map(entry => entry.text), ['plain prompt']);
});

// ---------------------------------------------------------------------------
// D2: プロンプト取得の残り（完全なペア優先 / 記録優先 / models の範囲）
// ---------------------------------------------------------------------------

test('D2: a record with a complete pair wins over one with a single side', () => {
    const summary = ComfyUIParser.summarize({
        extraMetadata: { prompt: 'single side only', seed: 1 },
        generation_data: { prompt: 'pair positive', negativePrompt: 'pair negative', seed: 2 },
    });
    assert.equal(summary.primary, 'record');
    assert.deepEqual(summary.positive.map(entry => entry.text), ['pair positive']);
    assert.deepEqual(summary.negative.map(entry => entry.text), ['pair negative']);
    assert.equal(summary.platform.source, 'generation_data');
});

test('D2: a record pair beats a container prompt when both exist', () => {
    const summary = ComfyUIParser.summarize({
        prompt: 'container prompt',
        generation_data: { prompt: 'record positive', negativePrompt: 'record negative' },
    });
    assert.equal(summary.primary, 'record');
    assert.deepEqual(summary.positive.map(entry => entry.text), ['record positive']);
    assert.deepEqual(summary.negative.map(entry => entry.text), ['record negative']);
});

test('D2: models and LoRAs come from the authoritative record and graphs only', () => {
    const summary = ComfyUIParser.summarize({
        generation_data: {
            prompt: 'record positive',
            negativePrompt: 'record negative',
            model: 'record-model.safetensors',
            lora: 'record-lora.safetensors',
        },
        // 正ではない記録（extraMetadata）のモデル名・LoRA は混ぜない。
        extraMetadata: {
            prompt: 'other positive',
            model: 'stray-model.safetensors',
            lora: 'stray-lora.safetensors',
        },
    });
    assert.equal(summary.primary, 'record');
    const texts = summary.models.map(entry => entry.text);
    assert.ok(texts.includes('record-model.safetensors'));
    assert.equal(texts.includes('stray-model.safetensors'), false);
    // LoRA も正の記録だけを採る（欠落も漏洩も検出できるようにする）。
    const loras = summary.loras.map(entry => entry.text);
    assert.deepEqual(loras, ['record-lora.safetensors']);
});

test('D2: the platform wrapper is not unwrapped when the top level has record fields', () => {
    const record = ComfyUIParser.parsePlatformRecord({
        prompt: 'top level prompt',
        negativePrompt: 'top level negative',
        parameters: { prompt: 'nested prompt', steps: 5 },
    });
    assert.ok(record);
    assert.equal(record.positive, 'top level prompt');
});

test('D2: a double-encoded wrapper value is unwrapped', () => {
    const record = ComfyUIParser.parsePlatformRecord({
        sui_image_params: JSON.stringify({ prompt: 'double encoded', negativeprompt: 'neg', steps: 12 }),
    });
    assert.ok(record);
    assert.equal(record.positive, 'double encoded');
    assert.equal(record.grid.find(row => row.key === 'Steps').value, '12');
});

// ---------------------------------------------------------------------------
// D3: Generator は来歴 / 弱いキーの JSON 昇格を止める
// ---------------------------------------------------------------------------

test('D3: the Generator key is provenance, not a generation record', () => {
    const entry = classifier.classifyMetadata({ Generator: 'Stable Diffusion' }).entries[0];
    assert.equal(entry.category, classifier.CATEGORY.PROVENANCE);
    assert.equal(classifier.hasDisplaySignal({ Generator: 'Stable Diffusion' }), false);
    assert.equal(classifier.hasDisplaySignal({ Generator: 'Stable Diffusion', prompt: 'a fox' }), true);
});

test('D3: a single weak JSON key never promotes a caption', () => {
    for (const value of [
        '{"prompt":"a cat on a sofa"}',
        '{"seed":1234}',
        '{"steps":20}',
    ]) {
        assert.equal(classifier.hasGenerationText(value), false, value);
    }
    // パース済みの object も同じ規則。
    assert.equal(classifier.hasGenerationText({ prompt: 'a cat on a sofa' }), false);
});

test('D3: two weak keys or one strong key promote', () => {
    assert.equal(classifier.hasGenerationText('{"prompt":"a cat","steps":20}'), true);
    assert.equal(classifier.hasGenerationText('{"seed":1,"sampler":"euler"}'), true);
    for (const value of [
        '{"v4_prompt":{"caption":{}}}',
        '{"v4_negative_prompt":{}}',
        '{"uc":"lowres"}',
        '{"1":{"class_type":"CLIPTextEncode"}}',
        '{"nodes":[],"links":[]}',
    ]) {
        assert.equal(classifier.hasGenerationText(value), true, value);
    }
    // NovelAI の Comment は強い固有キーで昇格する（正規の記録を落とさない）。
    assert.equal(classifier.hasGenerationText({ prompt: 'x', uc: 'y' }), true);
});

// ---------------------------------------------------------------------------
// D4: 番兵の適用範囲 / WebM 昇格タグのサイズ
// ---------------------------------------------------------------------------

test('D4: seed sentinels are dropped in every numeric spelling', () => {
    for (const value of [-1, '-1', '-1.0', '-1.00']) {
        assert.equal(ComfyUIParser.isSentinelValue('Seed', value), true, String(value));
    }
    assert.equal(ComfyUIParser.isSentinelValue('Seed', 1234), false);
});

test('D4: negative values of other fields are kept', () => {
    // LoRA 強度などの正当な -1 は落とさない。
    assert.equal(ComfyUIParser.isSentinelValue('LoRA', '-1'), false);
    assert.equal(ComfyUIParser.isSentinelValue('Denoise', '-1'), false);
    assert.equal(ComfyUIParser.isSentinelValue('CFG', '-1'), false);
});

test('D4: a seed sentinel never reaches the grid', () => {
    const summary = ComfyUIParser.summarize({ parameters: 'a fox\nSteps: 20, Sampler: Euler a, Seed: -1.00' });
    assert.equal(summary.grid.some(row => row.key === 'Seed'), false);
});

test('D4: a promoted WebM tag keeps its size instead of the duplicated value', () => {
    // 実サンプル同様、空白を含む本文（空白なし1トークンは既知の制限で来歴に落ちる）。
    const prompt = 'a fox under snow '.repeat(18).trim();
    const bytes = webmFile([['PROMPT', prompt]]);
    const metadata = extractWebmVideoMetadata(bytes, { inputComplete: true });
    const tag = metadata['WebM Tags'].find(entry => entry.name === 'PROMPT');
    assert.equal(tag.value, undefined);
    assert.equal(tag.promoted, true);
    assert.equal(tag.length, prompt.length);
    assert.equal(metadata.prompt, prompt);
});

test('D4: the ui grid routes apply the same sentinel rule', () => {
    const ui = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
    const context = vm.createContext({
        console,
        window: { ComfyUIParser, MetadataClassifier: classifier },
    });
    context.window.window = context.window;
    vm.runInContext(ui, context, { filename: 'ui.js' });
    const buildGrid = context.window.buildGrid;

    // A1111 の parameters 直読み経路（parseA1111Grid）。
    const a1111 = buildGrid({ parameters: 'a fox\nSteps: 20, Sampler: Euler a, Seed: -1' });
    assert.equal(a1111.some(row => row.key === 'Seed'), false);
    assert.equal(a1111.some(row => row.key === 'Steps' && row.value === '20'), true);

    // グラフ直読み経路（buildComfyGrid）。summarize の Grid が空になる形で通す。
    const graph = buildGrid({
        prompt: JSON.stringify({
            '1': { class_type: 'KSampler', inputs: { seed: -1, steps: 20, sampler_name: 'euler' } },
        }),
    });
    assert.equal(graph.some(row => row.key === 'seed' && String(row.value) === '-1'), false);
    // LoRA 強度などの負値は落とさない。
    assert.equal(ComfyUIParser.isSentinelValue('LoRA', '-1'), false);
});

// ---------------------------------------------------------------------------
// D5: 前作業分の残り
// ---------------------------------------------------------------------------

test('D5: the video pending queue compares identity keys, not full URLs', () => {
    const ui = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
    const drain = ui.slice(ui.indexOf('function drainVideoAnalyses()'), ui.indexOf('function videoAnalysisCandidates'));
    assert.equal(drain.includes('videoSelectedSources.get(element) !== entry.url'), false);
    assert.equal(drain.includes('videoSourceKey(videoSelectedSources.get(element)) !== videoSourceKey(entry.url)'), true);
    assert.equal(drain.includes('videoSourceKey(videoSelectedSources.get(element)) === videoSourceKey(entry.url)'), true);
});

test('D5: the media board alias writes are guarded like the primary key', () => {
    const { store, cache } = loadMediaBoardStore();
    const md5 = 'a'.repeat(32);
    const now = Date.now();
    const first = { id: '1', md5, fileUrl: 'https://example.test/a.png?sig=1', at: now };
    assert.equal(store(`md5:${md5}`, first), true);
    // 生きている同じ内容のレコードは、再署名 URL では置き換えない。
    const resigned = { id: '1', md5, fileUrl: 'https://example.test/a.png?sig=2', at: now + 1 };
    assert.equal(store('id:1', resigned), false);
    assert.equal(cache.get(`md5:${md5}`), first);

    // 一次キーが空でも、生きた別名（md5:）は上書きしない。
    const freshCache = loadMediaBoardStore();
    freshCache.cache.set(`md5:${md5}`, first);
    assert.equal(freshCache.store('id:9', resigned), true);
    assert.equal(freshCache.cache.get(`md5:${md5}`), first, 'the alias keeps the live record');
});

test('D5: the analysis-pending state does not stick while the API is rate limited', () => {
    const adapters = fs.readFileSync(path.join(REPO, 'extension/adapters.js'), 'utf8');
    assert.match(adapters, /mediaBoardDebug\('api gated', \{ key, waitMs: mediaBoardGate\('api'\) \}\);/);
});

test('D5: the permanent diagnostics logging is gone', () => {
    assert.equal(contentSource.includes('diag-v2'), false);
    assert.equal(contentSource.includes('[AI Meta Viewer] file response'), false);
});

test('D5: the range validator keeps its kind and compares the matching header', () => {
    assert.match(backgroundSource, /rangeValidator = \{ kind: 'etag', value: strongEtag \};/);
    assert.match(backgroundSource, /rangeValidator = \{ kind: 'last-modified', value: dateValidator \};/);
    assert.match(backgroundSource, /const observedValidator = response\.headers\.get\(rangeValidator\.kind\);/);
    // 検証子が無い場合は同一性なしとして扱う（取得は続行する）。
    assert.match(backgroundSource, /rangeIdentityUnavailable = true;/);
});

// ---------------------------------------------------------------------------
// フィクスチャ用ヘルパー
// ---------------------------------------------------------------------------

/** 画素 LSB に stealth ペイロードを埋め込んだ PNG。 */
function stealthPng(context, text, { width = 64, height = 64 } = {}) {
    const rowBytes = width * 4;
    const raw = Buffer.alloc(height * (rowBytes + 1));
    const signature = Buffer.from('stealth_pnginfo', 'ascii');
    const payload = Buffer.from(text, 'utf8');
    const header = Buffer.alloc(signature.length + 4);
    signature.copy(header, 0);
    header.writeUInt32BE(payload.length * 8, signature.length);
    const full = Buffer.concat([header, payload]);
    for (let bit = 0; bit < full.length * 8; bit += 1) {
        const value = (full[bit >>> 3] >>> (7 - (bit & 7))) & 1;
        const x = Math.floor(bit / height);
        const y = bit % height;
        if (x >= width) break;
        const offset = y * (rowBytes + 1) + 1 + x * 4 + 3;
        raw[offset] = (raw[offset] & 0xfe) | value;
    }
    return makePng(context, { width, height, colorType: 6, idat: zlib.deflateSync(raw) });
}

const utf8 = value => Buffer.from(value, 'utf8');
function ebmlId(hex) { return Buffer.from(hex, 'hex'); }
function ebmlSize(size) {
    for (let length = 1; length <= 8; length++) {
        const maxValue = 2 ** (7 * length) - 1;
        if (size >= maxValue) continue;
        const bytes = Buffer.alloc(length);
        let value = size;
        for (let index = length - 1; index >= 0; index--) {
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
/**
 * WebM（EBML）フィクスチャ。
 * @param {Array<[string,string]>} tagEntries
 * @param {{declareSegmentSize?:number}} [options] - 宣言サイズを実体より大きくする
 */
function webmFile(tagEntries, options = {}) {
    const tags = ebmlElement('1254c367', Buffer.concat(
        tagEntries.map(([name, value]) => ebmlElement('7373', simpleTag(name, value)))
    ));
    const segmentPayload = Buffer.concat([ebmlElement('1549a966', Buffer.alloc(0)), tags]);
    const declared = Number.isSafeInteger(options.declareSegmentSize)
        ? options.declareSegmentSize
        : segmentPayload.length;
    return Buffer.concat([
        ebmlElement('1a45dfa3', ebmlElement('4282', utf8('webm'))),
        Buffer.concat([ebmlId('18538067'), ebmlSize(declared), segmentPayload]),
    ]);
}

/**
 * pako へ渡した量を計測できるスキャナコンテキストを作る。
 * 署名プローブが「必要行で止まる」ことを実測するため。
 */
function loadInstrumentedScanner() {
    const context = vm.createContext({
        console,
        TextDecoder,
        TextEncoder,
        Uint8Array,
        ArrayBuffer,
        DataView,
    });
    context.window = context;
    vm.runInContext(fs.readFileSync(path.join(REPO, 'extension/parser.js'), 'utf8'), context, { filename: 'parser.js' });
    vm.runInContext(fs.readFileSync(path.join(REPO, 'extension/pako.js'), 'utf8'), context, { filename: 'pako.js' });
    vm.runInContext(`
        globalThis.__probePushes = [];
        (function () {
            const Original = pako.Inflate;
            pako.Inflate = function (options) {
                const instance = new Original(options);
                const originalPush = instance.push.bind(instance);
                instance.push = function (data, final) {
                    if (data && typeof data.length === 'number') globalThis.__probePushes.push(data.length);
                    return originalPush(data, final);
                };
                return instance;
            };
        })();
    `, context, { filename: 'instrument-pako.js' });
    vm.runInContext(fs.readFileSync(path.join(REPO, 'extension/png_metadata_scanner.js'), 'utf8'), context, { filename: 'png_metadata_scanner.js' });
    return { context, pushes: context.__probePushes };
}

/**
 * background.js の probePngInfo とその依存だけを切り出し、fetch を差し替えて読む。
 * ローカル非PNGファイルで取得を試みないこと（＝拒否メッセージを出さないこと）を
 * 実物のコードで検証するため。
 */
/** 最小の PNG ヘッダ（signature + IHDR）を組み立てる。 */
function pngHeaderBytes({ width = 8, height = 8, bitDepth = 8, colorType = 6 } = {}) {
    const bytes = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
    bytes.writeUInt32BE(13, 8);
    bytes.write('IHDR', 12, 'ascii');
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    bytes[24] = bitDepth;
    bytes[25] = colorType;
    return new Uint8Array(bytes);
}

function loadPngProbe(options = {}) {
    const start = backgroundSource.indexOf('const PNG_INFO_PROBE_BYTES = 64;');
    const end = backgroundSource.indexOf('/**\n * レスポンス先頭の必要 bytes だけを読み、残りは破棄する。', start);
    if (start < 0 || end < 0) throw new Error('probePngInfo source not found');
    const fetches = [];
    const head = options.head || pngHeaderBytes();
    const parserContext = loadParserContext();
    const clock = options.now || { value: Date.now() };
    class DateStub extends Date {
        static now() { return clock.value; }
    }
    const context = vm.createContext({
        Date: DateStub,
        console,
        Map,
        Object,
        Array,
        String,
        Number,
        Boolean,
        JSON,
        RegExp,
        Error,
        URL,
        AbortController,
        setTimeout,
        clearTimeout,
        Response,
        Uint8Array,
        HTTP_PARTIAL_CONTENT_STATUS: 206,
        // 実物の判定を通す（PNG の識別が壊れればここで落ちる）。
        parsePngIhdrInfo: options.parsePngIhdrInfo || parserContext.parsePngIhdrInfo,
        readHeadBytes: async () => (typeof options.head === 'function' ? options.head() : head),
        fetch: async (url, fetchOptions) => {
            fetches.push({ url, options: fetchOptions });
            if (options.fetch) return options.fetch(url, fetchOptions);
            return { ok: true, status: 200, url };
        },
    });
    vm.runInContext(backgroundSource.slice(start, end), context, { filename: 'png-probe.js' });
    return {
        probePngInfo: vm.runInContext('probePngInfo', context),
        rememberPngInfoProbe: vm.runInContext('rememberPngInfoProbe', context),
        fetches,
        clock,
    };
}

/**
 * adapters.js の mediaBoardStoreRecord だけを切り出して読み込む。
 * エイリアス書き込みのガード（D5）を実物で検証するため。
 */
function loadMediaBoardStore() {
    const source = fs.readFileSync(path.join(REPO, 'extension/adapters.js'), 'utf8');
    const start = source.indexOf('/** レコードを ID / MD5 の両方で引けるように保存する */');
    const end = source.indexOf('/** 一覧ページの tags', start);
    if (start < 0 || end < 0) throw new Error('mediaBoardStoreRecord source not found');
    const cache = new Map();
    const context = vm.createContext({
        console,
        Map,
        Object,
        String,
        Number,
        Boolean,
        JSON,
        Error,
        mediaBoardCache: cache,
        mediaBoardCacheSet: (key, value) => cache.set(key, value),
        mediaBoardCachedFresh: record => Boolean(record) && (Date.now() - record.at) < 3600_000,
    });
    vm.runInContext(source.slice(start, end), context, { filename: 'media-board-store.js' });
    return { store: context.mediaBoardStoreRecord, cache };
}

/** extractExifPayload を読み込む（parser.js は classic script）。 */
function loadExif() {
    const context = vm.createContext({ console, TextDecoder, TextEncoder, Uint8Array, ArrayBuffer, DataView });
    context.window = context;
    vm.runInContext(fs.readFileSync(path.join(REPO, 'extension/parser.js'), 'utf8'), context, { filename: 'parser.js' });
    return context.extractExifPayload;
}

/**
 * サブIFDポインタ（0x8769）を持つ最小 TIFF。
 * pointer=null なら、正しい位置を指すサブIFD（説明文入り）を作る。
 */
function tiffWithSubIfdPointer({ pointer = null, description = null, subIfdDescription = null } = {}) {
    const LE = true;
    const write16 = (buffer, value, offset) => LE ? buffer.writeUInt16LE(value, offset) : buffer.writeUInt16BE(value, offset);
    const write32 = (buffer, value, offset) => LE ? buffer.writeUInt32LE(value, offset) : buffer.writeUInt32BE(value, offset);

    const mainEntries = [];
    const mainValues = [];
    // 0x010E Description（値は IFD の後ろに置く）
    if (description !== null) mainEntries.push({ tag: 0x010E, type: 2, count: description.length + 1, value: utf8(`${description}\0`) });
    // 0x8769 Exif IFD pointer（type 4 = LONG, count 1 → 4 bytes は値そのもの）
    mainEntries.push({ tag: 0x8769, type: 4, count: 1, pointer: true });

    const mainIfdOffset = 8;
    const mainIfdSize = 2 + mainEntries.length * 12 + 4;
    let valueCursor = mainIfdOffset + mainIfdSize;
    for (const entry of mainEntries) {
        if (entry.pointer) continue;
        entry.offset = valueCursor;
        valueCursor += entry.value.length;
        mainValues.push(entry.value);
    }
    // サブIFDは main IFD の後ろ（値の後ろ）に置く。
    const subIfdOffset = valueCursor;
    const subEntries = [];
    if (subIfdDescription !== null) subEntries.push({ tag: 0x010E, type: 2, count: subIfdDescription.length + 1 });
    const subIfdSize = 2 + subEntries.length * 12 + 4;
    let subValueCursor = subIfdOffset + subIfdSize;
    for (const entry of subEntries) {
        entry.value = utf8(`${subIfdDescription}\0`);
        entry.offset = subValueCursor;
        subValueCursor += entry.value.length;
    }
    const totalSize = Number.isSafeInteger(pointer) ? Math.max(valueCursor, 32) : subValueCursor;
    const tiff = Buffer.alloc(totalSize);
    tiff.write('II', 0, 'ascii');
    write16(tiff, 42, 2);
    write32(tiff, mainIfdOffset, 4);
    write16(tiff, mainEntries.length, mainIfdOffset);
    mainEntries.forEach((entry, index) => {
        const offset = mainIfdOffset + 2 + index * 12;
        write16(tiff, entry.tag, offset);
        write16(tiff, entry.type, offset + 2);
        write32(tiff, entry.count, offset + 4);
        if (entry.pointer) {
            const target = Number.isSafeInteger(pointer) ? pointer : subIfdOffset;
            write32(tiff, target, offset + 8);
            return;
        }
        write32(tiff, entry.offset, offset + 8);
        entry.value.copy(tiff, entry.offset);
    });
    write32(tiff, 0, mainIfdOffset + 2 + mainEntries.length * 12);

    if (Number.isSafeInteger(pointer)) return tiff;
    write16(tiff, subEntries.length, subIfdOffset);
    subEntries.forEach((entry, index) => {
        const offset = subIfdOffset + 2 + index * 12;
        write16(tiff, entry.tag, offset);
        write16(tiff, entry.type, offset + 2);
        write32(tiff, entry.count, offset + 4);
        write32(tiff, entry.offset, offset + 8);
        entry.value.copy(tiff, entry.offset);
    });
    write32(tiff, 0, subIfdOffset + 2 + subEntries.length * 12);
    return tiff;
}

void pngChunk;
void textChunk;

test('a failed probe is remembered briefly instead of refetched on every open', async () => {
    let status = 403;
    const probe = loadPngProbe({
        fetch: async () => ({ ok: false, status }),
    });
    const url = 'https://example.test/denied.png';
    const first = await probe.probePngInfo(url);
    assert.equal(first.success, false);
    assert.equal(first.status, 403);

    // 開き直しても、しばらくは再取得しない。
    const second = await probe.probePngInfo(url);
    assert.equal(second.status, 403);
    assert.equal(probe.fetches.length, 1, 'the failure is reused while it is fresh');

    // 期限が切れたら取り直す（権限や配信が回復した場合に備える）。
    probe.clock.value += 31 * 1000;
    status = 401;
    const third = await probe.probePngInfo(url);
    assert.equal(probe.fetches.length, 2, 'the failure expires and is probed again');
    assert.equal(third.success, false, 'the refetch reports its own result');
    assert.equal(third.status, 401, 'the new failure is returned instead of the cached one');
});
