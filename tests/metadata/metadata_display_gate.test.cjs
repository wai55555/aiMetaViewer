/*
 * Display-gate regression tests (spec 文書1 §2: REQ-G1〜G7).
 *
 * 表示の根拠は生成シグナルと workflow シグナルだけ、という原則を
 *  - 共有分類器（metadata_classifier.js）
 *  - 動画パーサの parserState
 *  - background の表示ゲート
 *  - Stealth の抑制判定
 * の4か所で固定する。実サンプル（ケース1/2/3/4/8/10/11/13/18/19）の構成を
 * そのままフィクスチャにしてある。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const classifier = require('../../extension/metadata_classifier.js');
const {
    extractVideoMetadata,
    scanMp4VideoMetadata,
    parseWebmTagsElement,
} = require('../../extension/video_parser.js');
const {
    loadScannerContext,
    exactArrayBuffer,
    makePng,
    pngChunk,
    textChunk,
} = require('./phase3_helpers.cjs');

const REPO = path.resolve(__dirname, '../..');

/**
 * not-found のネガティブキャッシュ判定だけを切り出して読み込む。
 * 候補の降格は強制走査でも起きる必要があるため、条件だけでなく書き込みまで動かす。
 */
function loadPngNotFoundCache() {
    const source = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');
    const start = source.indexOf('async function cachePngNotFoundState(');
    const end = source.indexOf('/**\n * キャッシュ済みの結果を、要求されたアニメーション WebP', start);
    if (start < 0 || end < 0) throw new Error('cachePngNotFoundState source not found');
    const context = vm.createContext({
        console,
        STEALTH_CANDIDATE_STATE: 'stealth-candidate',
        PNG_SCANNER_CACHE_VERSION: 'png-scanner-v6',
        metadataCache: null,
    });
    vm.runInContext(source.slice(start, end), context, { filename: 'png-not-found-cache.js' });
    return context.cachePngNotFoundState;
}

//
// background.js の表示ゲートだけを切り出して読み込む。
// （Service Worker 全体は Node では動かないので、関数単位で検証する）
//
function loadBackgroundGate() {
    const source = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');
    const start = source.indexOf('function hasMetadataPayload(metadata) {');
    const end = source.indexOf('function mergeWebpStreamMetadata(metadata, result) {', start);
    if (start < 0 || end < 0) throw new Error('display gate source not found');
    const context = vm.createContext({ console, MetadataClassifier: classifier });
    vm.runInContext(source.slice(start, end), context, { filename: 'background-gate.js' });
    return {
        hasDisplayableMetadata: context.hasDisplayableMetadata,
        applyMetadataDisplayGate: context.applyMetadataDisplayGate,
        resolveAnimatedWebpCacheUse: context.resolveAnimatedWebpCacheUse,
        resolveImageCacheRead: context.resolveImageCacheRead,
    };
}

//
// MP4 フィクスチャ（video_parser.test.cjs と同じ組み立て）
//
const uint32 = value => {
    const result = Buffer.alloc(4);
    result.writeUInt32BE(value);
    return result;
};
const uint64 = value => {
    const result = Buffer.alloc(8);
    result.writeBigUInt64BE(BigInt(value));
    return result;
};
const utf8 = value => Buffer.from(value, 'utf8');

function isoBox(type, payload, extended = false) {
    const body = Buffer.from(payload);
    const typeBytes = Buffer.isBuffer(type) ? type : Buffer.from(type, 'latin1');
    if (extended) return Buffer.concat([uint32(1), typeBytes, uint64(body.length + 16), body]);
    return Buffer.concat([uint32(body.length + 8), typeBytes, body]);
}

/** mdta 方式の ilst 項目を並べた MP4（キー名はそのまま残る）。 */
function makeMdtaMp4(entries) {
    const keys = entries.map(([key]) => utf8(key));
    const keyBoxes = keys.map(keyBytes => Buffer.concat([
        uint32(keyBytes.length + 8),
        Buffer.from('mdta'),
        keyBytes,
    ]));
    const keysBox = isoBox('keys', Buffer.concat([Buffer.alloc(4), uint32(entries.length), ...keyBoxes]));
    const items = entries.map(([, value], index) => {
        const data = isoBox('data', Buffer.concat([uint32(1), uint32(0), utf8(value)]));
        return isoBox(Buffer.from([0, 0, 0, index + 1]), data);
    });
    const ilst = isoBox('ilst', Buffer.concat(items));
    const meta = isoBox('meta', Buffer.concat([Buffer.alloc(4), keysBox, ilst]));
    const moov = isoBox('moov', isoBox('udta', meta), true);
    const ftyp = isoBox('ftyp', Buffer.from('isom\0\0\0\0isom', 'latin1'));
    return Buffer.concat([ftyp, moov]);
}

function extractMp4(bytes) {
    return extractVideoMetadata(bytes, { inputComplete: true, totalSize: bytes.length });
}

const A1111 = 'a fox under snow\nNegative prompt: blurry\nSteps: 20, Sampler: Euler a, CFG scale: 5';

// ---------------------------------------------------------------------------
// REQ-G1: 来歴だけの動画は表示しない
// ---------------------------------------------------------------------------

test('REQ-G1: Lavf encoder tag alone never resolves a video', () => {
    const metadata = extractMp4(makeMdtaMp4([['\u00A9too', 'Lavf62.12.103']]));
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.deepEqual(Object.keys(metadata), []);
});

test('REQ-G1: editing-app encode settings (bitrate/maxrate/hw flag) never resolve a video', () => {
    // ケース1/11: 編集アプリが書き残すエンコード設定だけの動画。
    const metadata = extractMp4(makeMdtaMp4([
        ['bitrate', '12000k'],
        ['maxrate', '14000k'],
        ['encoder', 'h264_nvenc'],
        ['\u00A9too', 'Lavf60.3.100'],
    ]));
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.deepEqual(Object.keys(metadata), []);
});

test('REQ-G1: an editing-app internal-state JSON caption is provenance, not a record', () => {
    const metadata = extractMp4(makeMdtaMp4([
        ['description', '{"project":"timeline.prproj","sequence":4,"export":"h264"}'],
        ['\u00A9too', 'Lavf60.3.100'],
    ]));
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.deepEqual(Object.keys(metadata), []);
});

test('REQ-G1: incomplete input with provenance only stays unresolved (never resolved)', async () => {
    const bytes = makeMdtaMp4([['\u00A9too', 'Lavf58.45.100']]);
    const partial = extractVideoMetadata(bytes, { inputComplete: false, totalSize: bytes.length + 4096 });
    assert.notEqual(partial.parserState, 'resolved');
    assert.deepEqual(Object.keys(partial), []);
});

// ---------------------------------------------------------------------------
// REQ-G2: `Video Tag:` バケットは表示を成立させない
// ---------------------------------------------------------------------------

test('REQ-G2: the Video Tag bucket alone never resolves a video', () => {
    // `model`/`description` のように解釈済みの葉へ落ちるキーではなく、
    // 解釈できない残りだけの動画（未解釈バケット）を使う。
    const metadata = extractMp4(makeMdtaMp4([
        ['com.apple.quicktime.make', 'Apple'],
        ['com.apple.quicktime.location.ISO6709', '+35.6812+139.7671/'],
    ]));
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.deepEqual(Object.keys(metadata), []);
});

test('REQ-G2: case19 shape (brands + encrypted records + encoder) is not displayed', () => {
    // ケース19: ftyp の構造フィールドが mdta へ複写され、復号できない
    // 暗号化レコードが同居する動画。
    const metadata = extractMp4(makeMdtaMp4([
        ['major_brand', 'isom'],
        ['minor_version', '512'],
        ['compatible_brands', 'isomiso2avc1mp41'],
        ['KlingEncryptedMetadata', 'kling:1:0:MTIzNDU2Nzg5MA=='],
        ['KlingSignature', 'MEUCIQDf0f9XbWpQc2FtcGxlU2lnbmF0dXJl'],
        ['encoder', 'Lavf60.16.100'],
    ]));
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.deepEqual(Object.keys(metadata), []);
});

test('REQ-G2: case20 (six editor-specific Video Tags) is the same bucket, so no display', () => {
    // ケース20: vicut 系の編集アプリが書き残す6件。キー名の列挙では際限がない
    // ため、バケット単位で扱う。
    const metadata = extractMp4(makeMdtaMp4([
        ['com.vicut.project', 'sequence-4'],
        ['com.vicut.export.preset', 'YouTube 1080p'],
        ['com.vicut.export.bitrate', '12000k'],
        ['com.vicut.export.fps', '30'],
        ['com.vicut.source', 'timeline.prproj'],
        ['com.vicut.factory', 'vicut 3.2.1'],
    ]));
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.deepEqual(Object.keys(metadata), []);
});

test('REQ-G2: a real prompt next to the Video Tag bucket keeps both entries', () => {
    const metadata = extractMp4(makeMdtaMp4([
        ['prompt', A1111],
        ['com.apple.quicktime.make', 'Apple'],
        ['\u00A9too', 'Lavf62.12.103'],
    ]));
    assert.equal(metadata.parserState, 'resolved');
    assert.equal(metadata.prompt, A1111);
    // 解釈済みメタデータと同居する場合の表示内容は変えない。
    assert.equal(metadata['Video Tag: com.apple.quicktime.make'], 'Apple');
    assert.equal(metadata['Video Tag: \u00A9too'], 'Lavf62.12.103');
});

test('REQ-G2: the already-shipped encoder-only fixtures still confirm empty', async () => {
    const bytes = makeMdtaMp4([['\u00A9too', 'Lavf58.45.100']]);
    const scanned = await scanMp4VideoMetadata(
        async (offset, length) => bytes.subarray(offset, offset + length),
        bytes.length
    );
    assert.equal(scanned.parserState, 'empty-confirmed');

    const tags = Buffer.from([
        0x12, 0x54, 0xC3, 0x67,
    ]);
    void tags;
    const webmTags = makeWebmTags([['ENCODER', 'Lavf58.45.100']]);
    assert.equal(parseWebmTagsElement(webmTags, { inputComplete: true }).parserState, 'empty-confirmed');
});

// WebM（EBML）の Tags 要素だけを組み立てる最小ヘルパー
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
function makeWebmTags(entries) {
    return ebmlElement('1254c367', Buffer.concat(entries.map(([name, value]) =>
        ebmlElement('7373', simpleTag(name, value))
    )));
}

// ---------------------------------------------------------------------------
// REQ-G3: Software は値の形で分類する
// ---------------------------------------------------------------------------

test('REQ-G3: Software alone is never a display signal (named / version / UUID)', () => {
    for (const value of ['Adobe Photoshop 26.4', '26.4', '3f2a0b1c-1111-2222-3333-444455556666']) {
        const metadata = { Software: value };
        assert.equal(classifier.hasDisplaySignal(metadata), false, value);
        const entries = classifier.classifyMetadata(metadata).entries;
        assert.equal(entries.length, 1);
        assert.equal(entries[0].category, classifier.CATEGORY.PROVENANCE);
    }
});

test('REQ-G3: only a named Software value stays active for attribution', () => {
    assert.equal(classifier.classifySoftware('Adobe Photoshop 26.4').active, true);
    assert.equal(classifier.classifySoftware('Adobe Photoshop 26.4').toolName, 'Adobe Photoshop 26.4');
    assert.equal(classifier.classifySoftware('26.4').active, false);
    assert.equal(classifier.classifySoftware('3f2a0b1c-1111-2222-3333-444455556666').active, false);
    assert.doesNotThrow(() => classifier.classifySoftware(undefined));
    assert.equal(classifier.classifySoftware(undefined).active, false);
});

test('REQ-G3: Software plus a valid parameters block is displayed', () => {
    const metadata = { Software: '26.4', parameters: A1111 };
    assert.equal(classifier.hasDisplaySignal(metadata), true);
});

// ---------------------------------------------------------------------------
// REQ-G4: 日時キーは来歴
// ---------------------------------------------------------------------------

test('REQ-G4: date keys are provenance and never a display signal', () => {
    for (const key of ['date:create', 'date:modify', 'CreateDate', 'ModifyDate', 'DateTimeOriginal']) {
        const metadata = { [key]: '2024-05-06T07:08:09+00:00' };
        assert.equal(classifier.hasDisplaySignal(metadata), false, key);
        const entry = classifier.classifyMetadata(metadata).entries[0];
        assert.equal(entry.category, classifier.CATEGORY.PROVENANCE, key);
        assert.equal(entry.reason, 'date', key);
    }
    // 値が日時形式でない場合は日時として扱わない（値の形で判定する）。
    assert.equal(classifier.isDateKey('date:create'), true);
    assert.equal(classifier.isDateValue('yesterday'), false);
});

test('REQ-G4: date keys do not suppress the Stealth scan', () => {
    const context = loadScannerContext();
    const png = stealthPng(context, '{"prompt":"from pixels"}', [
        textChunk(context, 'date:create', '2024-05-06T07:08:09+00:00'),
        textChunk(context, 'date:modify', '2024-05-06T07:09:00+00:00'),
    ]);
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png));
    assert.equal(result.status, 'stealth');
    assert.match(result.metadata['Stealth PNG Info (Alpha)'], /from pixels/);
});

test('REQ-G4: a generation key still suppresses the Stealth scan (U-5)', () => {
    const context = loadScannerContext();
    const png = stealthPng(context, '{"prompt":"from pixels"}', [
        textChunk(context, 'parameters', A1111),
    ]);
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png));
    assert.equal(result.status, 'normal');
    assert.equal(Object.hasOwn(result.metadata, 'Stealth PNG Info (Alpha)'), false);
});

// ---------------------------------------------------------------------------
// REQ-G5: Description の昇格は生成パターンのみ
// ---------------------------------------------------------------------------

test('REQ-G5: a natural-language caption is descriptive, an A1111 text is generation', () => {
    assert.equal(classifier.hasDisplaySignal({ Description: 'a quiet forest at dawn' }), false);
    assert.equal(classifier.hasDisplaySignal({ Description: A1111 }), true);
    assert.equal(classifier.hasDisplaySignal({ Comment: '{"prompt":"cat","steps":20}' }), true);
    assert.equal(classifier.hasDisplaySignal({ Description: 'Job ID: 1234 --ar 2:1' }), true);
});

test('REQ-G5: case13 (ad copy + URL bearing encoder tag) is not displayed', () => {
    const metadata = extractMp4(makeMdtaMp4([
        ['description', 'Create stunning AI videos with our free generator — https://example.test/app'],
        ['encoder', 'Lavf60.16.100 (https://example.test/encoder)'],
    ]));
    assert.equal(metadata.parserState, 'empty-confirmed');
});

test('REQ-G5: case18 (conversion credit + Lavf) is not displayed', () => {
    const metadata = extractMp4(makeMdtaMp4([
        ['description', 'Converted with HandBrake 1.7.2 — video-tool.example'],
        ['\u00A9too', 'Lavf60.16.100'],
    ]));
    assert.equal(metadata.parserState, 'empty-confirmed');
});

test('REQ-G5: a caption next to a generation record is kept in Other Settings', () => {
    const metadata = extractMp4(makeMdtaMp4([
        ['prompt', A1111],
        ['description', 'a quiet forest at dawn'],
    ]));
    assert.equal(metadata.parserState, 'resolved');
    assert.equal(metadata.Description, 'a quiet forest at dawn');
    assert.equal(metadata.prompt, A1111);
});

// ---------------------------------------------------------------------------
// REQ-G7: 署名・不透明レコードは来歴
// ---------------------------------------------------------------------------

test('REQ-G7: signature / hash labels are provenance, not prompts', () => {
    for (const value of ['Signature: MEUCIQD...', 'Hash: 9f2c1a', 'SHA256: 9f2c1a...']) {
        const metadata = { Description: value };
        assert.equal(classifier.hasDisplaySignal(metadata), false, value);
        assert.equal(classifier.authenticityLabel(value) !== '', true, value);
    }
});

test('REQ-G7: a long opaque Base64 token is provenance and is kept verbatim', () => {
    const token = 'A'.repeat(150);
    assert.equal(classifier.isOpaqueToken(token), true);
    assert.equal(classifier.isOpaqueToken('short'), false);
    assert.equal(classifier.isOpaqueToken('has space ' + 'A'.repeat(120)), false);

    const metadata = extractMp4(makeMdtaMp4([
        ['prompt', A1111],
        ['Signature', token],
    ]));
    assert.equal(metadata.parserState, 'resolved');
    // 捨てずに保持し、debug/raw 表示では見えるままにする。
    assert.equal(metadata['Video Tag: Signature'], token);
});

test('REQ-G7: signature plus Lavf alone is not displayed', () => {
    const metadata = extractMp4(makeMdtaMp4([
        ['description', 'Signature: MEUCIQDexample'],
        ['\u00A9too', 'Lavf58.45.100'],
    ]));
    assert.equal(metadata.parserState, 'empty-confirmed');
});

// ---------------------------------------------------------------------------
// background の表示ゲート（画像経路）
// ---------------------------------------------------------------------------

test('background gate keeps a generation record and shows provenance in Other', () => {
    const gate = loadBackgroundGate();
    const metadata = { Software: 'Adobe Photoshop 26.4', parameters: A1111, 'date:create': '2024-05-06T07:08:09+00:00' };
    const result = gate.applyMetadataDisplayGate({
        success: true,
        analysisState: 'resolved',
        parserState: 'resolved',
        metadata,
    });
    assert.equal(result.analysisState, 'resolved');
    assert.equal(result.metadata, metadata);
});

test('background gate downgrades provenance-only images to confirmed-empty', () => {
    const gate = loadBackgroundGate();
    for (const metadata of [
        { Software: 'Paint.NET v5.1' },
        { 'date:create': '2024-05-06T07:08:09+00:00' },
        { Title: 'sunset', Copyright: 'nobody' },
        { 'XML:com.adobe.xmp': '<x:xmpmeta/>' },
    ]) {
        const result = gate.applyMetadataDisplayGate({
            success: true,
            analysisState: 'resolved',
            parserState: 'resolved',
            metadata,
        });
        assert.equal(result.analysisState, 'confirmed-empty', JSON.stringify(metadata));
        assert.equal(Object.keys(result.metadata).length, 0);
        assert.equal(result.parserState, 'empty-confirmed');
    }
});

test('background gate keeps the stealth payload of an on-demand scan', () => {
    const gate = loadBackgroundGate();
    const stealth = { key: 'Stealth PNG Info (Alpha)', value: '{"prompt":"hidden"}', compressed: false };
    const result = gate.applyMetadataDisplayGate({
        success: true,
        analysisState: 'resolved',
        metadata: { Software: 'Paint.NET' },
        stealth,
    });
    assert.equal(result.analysisState, 'confirmed-empty');
    assert.equal(result.stealth, stealth);
});

test('background gate leaves partial results and non-resolved states alone', () => {
    const gate = loadBackgroundGate();
    const partial = gate.applyMetadataDisplayGate({
        success: true,
        analysisState: 'resolved',
        metadata: { Software: 'Paint.NET' },
        metadataPartial: true,
    });
    assert.equal(partial.analysisState, 'resolved');

    const unresolved = gate.applyMetadataDisplayGate({
        success: true,
        analysisState: 'unresolved',
        metadata: {},
    });
    assert.equal(unresolved.analysisState, 'unresolved');
});

test('background gate never treats extraction bookkeeping as metadata', () => {
    const gate = loadBackgroundGate();
    assert.equal(gate.hasDisplayableMetadata({ isIncomplete: true, requiresTailFetch: true }), false);
    assert.equal(gate.hasDisplayableMetadata({ __debugDetection: { enabled: true } }), true);
});

//
// Stealth ペイロード入り PNG（png_stealth_phase5.test.cjs と同じ組み立て）
//
function stealthPng(context, text, beforeIdat = []) {
    const width = 64;
    const height = 64;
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
    return makePng(context, { width, height, colorType: 6, idat: zlib.deflateSync(raw), beforeIdat });
}

void pngChunk;

test('a cached entry without an animation marker is not reused for a skip request', () => {
    const gate = loadBackgroundGate();
    assert.equal(typeof gate.resolveAnimatedWebpCacheUse, 'function');
    const use = gate.resolveAnimatedWebpCacheUse;
    // マーカーの無い旧エントリは「不明」なので取り直す（表示してしまわない）。
    assert.deepEqual({ ...use({}, true) }, { reuse: false, skip: false });
    assert.deepEqual({ ...use({ cacheEntryAnimatedWebp: null }, true) }, { reuse: false, skip: false });
    // アニメーションと分かっている結果は skip で打ち切る。
    assert.deepEqual({ ...use({ cacheEntryAnimatedWebp: true }, true) }, { reuse: false, skip: true });
    // 静止画と分かっている結果は使い回す。
    assert.deepEqual({ ...use({ cacheEntryAnimatedWebp: false }, true) }, { reuse: true, skip: false });
    // skip を要さない要求は、skip 用に作られた空エントリを使い回さない。
    assert.deepEqual(
        { ...use({ cacheEntryAnimatedWebp: true, cacheEntryReason: 'animated-webp-skipped' }, false) },
        { reuse: false, skip: false }
    );
    assert.deepEqual({ ...use({ cacheEntryAnimatedWebp: true }, false) }, { reuse: true, skip: false });
});

test('blank carrier values do not suppress the pixel scan or show a badge', () => {
    for (const value of ['', '   ', '\n\t ', [], {}]) {
        const metadata = { parameters: value };
        assert.equal(classifier.hasDisplaySignal(metadata), false, `no display signal for ${JSON.stringify(value)}`);
        assert.equal(classifier.hasStealthGenerationCarrier(metadata), false, `no suppression for ${JSON.stringify(value)}`);
        const entries = classifier.classifyMetadata(metadata).entries;
        assert.equal(entries[0].reason, 'empty', `classified as empty for ${JSON.stringify(value)}`);
    }
    // 中身のある担体は従来どおり。
    assert.equal(classifier.hasDisplaySignal({ parameters: 'a prompt\nSteps: 20' }), true);
    assert.equal(classifier.hasStealthGenerationCarrier({ parameters: 'a prompt\nSteps: 20' }), true);
});

test('the cache read seam turns the animation decision into reuse, refetch or skip', () => {
    const gate = loadBackgroundGate();
    const read = gate.resolveImageCacheRead;

    // キャッシュ無しはそのまま miss。
    assert.deepEqual({ ...read(undefined, true) }, { cachedMetadata: undefined, skipResult: null });

    // アニメーションと分かっている結果を skip 要求で読むと、空確定を返す。
    const skipped = read({ cacheEntryAnimatedWebp: true }, true);
    assert.equal(skipped.cachedMetadata, undefined);
    const skipResult = skipped.skipResult;
    assert.equal(skipResult.success, true);
    assert.deepEqual(Object.keys(skipResult.metadata), []);
    assert.equal(skipResult.analysisState, 'confirmed-empty');
    assert.equal(skipResult.parserState, 'unsupported-format');
    assert.equal(skipResult.cached, true);

    // 静止画と分かっている結果は使い回す（PNG の空確定 negative も同じ）。
    const entry = { cacheEntryAnimatedWebp: false, cacheEntryState: 'empty-confirmed' };
    assert.equal(read(entry, true).cachedMetadata, entry);

    // 不明な旧エントリは取り直す。
    const unknown = { cacheEntryState: 'empty-confirmed' };
    assert.equal(read(unknown, true).cachedMetadata, undefined);

    // skip を要さない要求では、skip 用の空エントリを取り直す。
    const skippedEntry = { cacheEntryAnimatedWebp: true, cacheEntryReason: 'animated-webp-skipped' };
    assert.equal(read(skippedEntry, false).cachedMetadata, undefined);
    // アニメーションと分かっていても、skip を要さない要求では使い回す。
    assert.equal(read({ cacheEntryAnimatedWebp: true }, false).cachedMetadata !== undefined, true);
});

test('every cache write states the animation state and the gate has one call site', () => {
    const source = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');
    // メタデータキャッシュへの書き込みはすべて対象にする（ヘルパー内の
    // `cache.set` も含む）。
    const callPattern = /(?:metadataCache|cache)\.set\(/g;
    const calls = [];
    let index = source.search(callPattern);
    while (index >= 0) {
        // 呼び出しの実終端（対応する閉じ括弧）までを切り出す。`});` を探すと
        // `},` + `);` で閉じる呼び出しで隣のブロックまで含めてしまう。
        const openIndex = source.indexOf('(', index);
        let depth = 0;
        let end = -1;
        for (let cursor = openIndex; cursor < source.length; cursor += 1) {
            const char = source[cursor];
            if (char === '(') depth += 1;
            else if (char === ')') {
                depth -= 1;
                if (depth === 0) { end = cursor; break; }
            }
        }
        assert.ok(end > openIndex, 'each cache write has a closed argument list');
        calls.push(source.slice(index, end + 1));
        callPattern.lastIndex = end;
        const next = callPattern.exec(source);
        index = next ? next.index : -1;
    }
    assert.ok(calls.length >= 7, `all cache writes are inspected (${calls.length})`);
    for (const call of calls) {
        assert.match(call, /animatedWebp/, `the animation state is written: ${call.slice(0, 70)}`);
    }
    // 下位ヘルパは定義 1 箇所と、判定の入口（通常解析・冷却前キャッシュ）からのみ使う。
    assert.equal((source.match(/resolveAnimatedWebpCacheUse\(/g) || []).length, 2);
    assert.equal((source.match(/resolveImageCacheRead\(/g) || []).length, 3);
});

test('a probe candidate is downgraded when the forced scan finds nothing', async () => {
    const cachePngNotFoundState = loadPngNotFoundCache();
    const writes = [];
    const cache = { set: async (url, value, options) => { writes.push({ url, value, options }); } };

    // 走査前が署名候補で、強制走査が not-found を返した → 空確定へ書き換える。
    const downgraded = await cachePngNotFoundState('https://example.test/a.png', {
        forcedStealthScan: true,
        stealthCandidate: false,
        cachedStateBeforeScan: 'stealth-candidate',
        cache,
    });
    assert.equal(downgraded, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].options.parserState, 'empty-confirmed');
    assert.equal(writes[0].options.parserState === 'stealth-candidate', false, 'the candidate is dropped');

    // 候補でない画像の強制走査は、再走査できるよう何も書かない。
    const kept = await cachePngNotFoundState('https://example.test/b.png', {
        forcedStealthScan: true,
        stealthCandidate: false,
        cachedStateBeforeScan: 'empty-confirmed',
        cache,
    });
    assert.equal(kept, false);
    assert.equal(writes.length, 1);

    // 通常の走査は常に空確定を書く。
    const normal = await cachePngNotFoundState('https://example.test/c.png', {
        forcedStealthScan: false,
        stealthCandidate: false,
        cachedStateBeforeScan: undefined,
        cache,
    });
    assert.equal(normal, true);
    assert.equal(writes.length, 2);

    // not-found の書き込みはこの判定を必ず通す（ハンドラが自前で書かない）。
    const source = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');
    assert.equal((source.match(/cachePngNotFoundState\(/g) || []).length, 2, 'one definition and one call site');
});

test('the display gate drops the three software-only variants', () => {
    const gate = loadBackgroundGate();
    for (const software of ['Adobe Photoshop', 'GIMP', 'Paint.NET']) {
        const metadata = { Software: software };
        assert.equal(gate.hasDisplayableMetadata(metadata), false, `${software} alone is not displayable`);
        const gated = gate.applyMetadataDisplayGate({
            success: true,
            analysisState: 'resolved',
            parserState: 'resolved',
            metadata,
        });
        assert.deepEqual(Object.keys(gated.metadata), [], `${software} alone is emptied`);
        assert.equal(gated.analysisState, 'confirmed-empty');

        // parameters が同居すれば表示できる（Software は来歴に留まる）。
        const withRecord = { Software: software, parameters: 'a prompt\nSteps: 20, Sampler: Euler a' };
        assert.equal(gate.hasDisplayableMetadata(withRecord), true, `${software} with a record is displayable`);
        const kept = gate.applyMetadataDisplayGate({
            success: true,
            analysisState: 'resolved',
            parserState: 'resolved',
            metadata: withRecord,
        });
        assert.equal(kept.metadata.Software, software);
    }
});

test('a free-text EXIF comment alone stays hidden', () => {
    // 生成記録でない UserComment は値を残すが、表示シグナルにはしない。
    const gate = loadBackgroundGate();
    const metadata = { UserComment: 'family photo' };
    assert.equal(gate.hasDisplayableMetadata(metadata), false);
    const gated = gate.applyMetadataDisplayGate({
        success: true,
        analysisState: 'resolved',
        parserState: 'resolved',
        metadata,
    });
    assert.deepEqual(Object.keys(gated.metadata), []);
    assert.equal(gated.analysisState, 'confirmed-empty');
});

test('display gate marks downgraded results so candidate search continues', () => {
    const gate = loadBackgroundGate();
    const gated = gate.applyMetadataDisplayGate({
        success: true,
        analysisState: 'resolved',
        parserState: 'resolved',
        metadata: { Software: 'some editor' },
    });
    assert.equal(gated.analysisState, 'confirmed-empty');
    assert.equal(gated.displaySuppressed, true, 'the production gate emits the suppression marker');
});
