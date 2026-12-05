/*
 * 追補（ケース20〜33）の回帰テスト。
 *
 * 追補1 WebM Tags はバケットに含む（ケース23）
 * 追補2 担体の形解釈を動画経路にも適用（ケース25）
 * 追補3 WebM Tags の値の重複排除（ケース27。条件付け鎖の帰属は記録のみ）
 * 追補4 表示述語の固定（未知キー・カメラ EXIF は表示しない）
 * 追補5 正ゲート化と stealth の到達可能性（署名プローブ A'、ケース32）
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
    parseWebmTagsElement,
} = require('../../extension/video_parser.js');
const { loadScannerContext, exactArrayBuffer, makePng, textChunk } = require('./phase3_helpers.cjs');

const REPO = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');

//
// WebM（EBML）フィクスチャ
//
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
function webmFile(tagEntries) {
    const tags = ebmlElement('1254c367', Buffer.concat(
        tagEntries.map(([name, value]) => ebmlElement('7373', simpleTag(name, value)))
    ));
    return Buffer.concat([
        ebmlElement('1a45dfa3', ebmlElement('4282', utf8('webm'))),
        ebmlElement('18538067', Buffer.concat([
            ebmlElement('1549a966', Buffer.alloc(0)),
            tags,
        ])),
    ]);
}

/** ケース25 の SwarmUI 記録（WebM COMMENT タグに入る）。 */
const SWARM_RECORD = JSON.stringify({
    sui_image_params: {
        prompt: 'a swarm prompt from the comment tag',
        negativeprompt: 'swarm negative',
        steps: 26,
        cfgscale: 6.5,
        sampler: 'euler_a',
        seed: 12345,
        model: 'OfficialStableDiffusion/sd_xl_base_1.0',
    },
});

// ---------------------------------------------------------------------------
// 追補1: WebM Tags はバケット（ケース23）
// ---------------------------------------------------------------------------

test('追補1: WebM tags made of brands, VIDEOAI, encoders and duration are not displayed', () => {
    // ケース23: brand 3件＋Topaz Video AI の処理記録＋ENCODER 2件＋HANDLER_NAME＋
    // DURATION。AI 処理の記録だが、プロンプトでも生成パラメータでもない。
    const bytes = webmFile([
        ['major_brand', 'isom'],
        ['minor_version', '512'],
        ['compatible_brands', 'isomiso2avc1mp41'],
        ['VIDEOAI', 'Topaz Video AI 5.2.1 (enhance: 4x upscale)'],
        ['ENCODER', 'Lavf60.16.100'],
        ['ENCODER', 'Lavc60.31.102 hevc'],
        ['HANDLER_NAME', 'VideoHandler'],
        ['DURATION', '00:00:12.480000000'],
    ]);
    const metadata = extractWebmVideoMetadata(bytes, { inputComplete: true });
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.deepEqual(Object.keys(metadata), []);
});

test('追補1: the WebM Tags key alone never establishes a display', () => {
    // タグ配列そのものは未解釈タグの集合であり、単独では表示の根拠にならない。
    assert.equal(classifier.hasDisplaySignal({ 'WebM Tags': [{ name: 'ENCODER', value: 'Lavf60' }] }), false);
    assert.equal(classifier.hasDisplaySignal({ 'WebM Tags': [{ name: 'PROMPT', value: 'a fox' }] }), true);
});

// ---------------------------------------------------------------------------
// 追補2: 担体の形解釈を動画経路にも適用する（ケース25）
// ---------------------------------------------------------------------------

test('追補2: a SwarmUI record in a WebM COMMENT tag is interpreted, not dumped', () => {
    const bytes = webmFile([
        ['COMMENT', SWARM_RECORD],
        ['ENCODER', 'Lavf60.16.100'],
        ['DURATION', '00:00:12.480000000'],
    ]);
    const metadata = extractWebmVideoMetadata(bytes, { inputComplete: true });
    // 陽性対照: バケット要素と同居していても、解釈可能な記録があれば表示が成立する。
    assert.equal(metadata.parserState, 'resolved');
    assert.equal(metadata.Description, SWARM_RECORD);

    const record = ComfyUIParser.parsePlatformRecord(metadata.Description);
    assert.ok(record, 'the record shape is recognised');
    assert.equal(record.positive, 'a swarm prompt from the comment tag');
    assert.equal(record.negative, 'swarm negative');
    assert.equal(record.grid.find(row => row.key === 'Steps').value, '26');
});

test('追補2: the record-shaped Description is a generation signal for the display gate', () => {
    const metadata = extractWebmVideoMetadata(webmFile([['COMMENT', SWARM_RECORD]]), { inputComplete: true });
    assert.equal(classifier.hasDisplaySignal(metadata), true);
});

test('追補2: the modal shows the record prompts with their origin instead of the JSON', () => {
    const context = { window: { ComfyUIParser, MetadataClassifier: classifier }, console };
    vm.runInNewContext(uiSource, context, { filename: 'ui.js' });
    const metadata = { Description: SWARM_RECORD, 'WebM Tags': [{ name: 'COMMENT', value: SWARM_RECORD, promoted: true }] };
    const sections = context.window.buildSections(metadata);
    const origin = sections.find(section => section.id === 'comfyRecordOrigin');
    assert.ok(origin, 'the origin of the prompts is stated');
    const positive = sections.find(section => section.id === 'comfySummaryPositive');
    assert.equal(positive.children[0].text, 'a swarm prompt from the comment tag');
    for (const section of sections) {
        if (section.kind !== 'positive') continue;
        assert.equal(String(section.text || '').includes('sui_image_params'), false);
        for (const child of section.children || []) {
            assert.equal(child.text.includes('sui_image_params'), false);
        }
    }
    assert.equal(context.window.detectGenerator({ Description: SWARM_RECORD }), 'SwarmUI');
});

// ---------------------------------------------------------------------------
// 追補3: WebM Tags の値の重複排除（ケース27）
// ---------------------------------------------------------------------------

test('追補3: promoted WebM tags keep their name and drop the duplicated value', () => {
    const prompt = 'p'.repeat(31 * 1024);
    const workflow = `{"nodes":[],"padding":"${'w'.repeat(80 * 1024)}"}`;
    const metadata = extractWebmVideoMetadata(webmFile([
        ['PROMPT', prompt],
        ['WORKFLOW', workflow],
        ['DURATION', '10.125'],
        ['DURATION', '10.133'],
        ['ENCODER', 'Lavf60.16.100'],
    ]), { inputComplete: true });
    assert.equal(metadata.parserState, 'resolved');
    // 名前付きフィールド側には全文が残る。
    assert.equal(metadata.prompt, prompt);
    assert.equal(metadata.workflow, workflow);

    const names = metadata['WebM Tags'].map(tag => tag.name);
    // 同名タグの重複は1件へ畳む。
    assert.equal(names.filter(name => name === 'DURATION').length, 1);
    // 昇格したタグは値を持たない（重複表示を発生源で止める）。
    for (const tag of metadata['WebM Tags']) {
        if (tag.name === 'PROMPT' || tag.name === 'WORKFLOW') {
            assert.equal(tag.value, undefined);
            assert.equal(tag.promoted, true);
        }
    }
    // バケットに残るタグは値を保つ。
    assert.equal(metadata['WebM Tags'].find(tag => tag.name === 'DURATION').value, '10.125');
    assert.equal(metadata['WebM Tags'].find(tag => tag.name === 'ENCODER').value, 'Lavf60.16.100');
});

test('追補3: the Other Settings section no longer repeats the promoted payload', () => {
    const workflow = `{"nodes":[],"padding":"${'w'.repeat(60 * 1024)}"}`;
    const metadata = extractWebmVideoMetadata(webmFile([
        ['PROMPT', 'a fox under snow'],
        ['WORKFLOW', workflow],
    ]), { inputComplete: true });
    const context = { window: { ComfyUIParser, MetadataClassifier: classifier }, console };
    vm.runInNewContext(uiSource, context, { filename: 'ui.js' });
    const sections = context.window.buildSections(metadata);
    const other = sections.find(section => section.id === 'other');
    assert.ok(other, 'the Other Settings section is present');
    // Other Settings に workflow の本文が二重に出ない。
    assert.equal(other.text.includes(workflow.slice(0, 200)), false);
    // raw セクションには全文が残る（情報は失わない）。
    const rawWorkflow = sections.find(section => section.id === 'workflow');
    assert.ok(rawWorkflow);
    assert.equal(rawWorkflow.text, workflow);
});

// ---------------------------------------------------------------------------
// 追補4: 表示述語の固定
// ---------------------------------------------------------------------------

test('追補4: unknown keys alone never establish a display', () => {
    for (const metadata of [
        { Title: 'sunset over the bay' },
        { Title: 'x', Author: 'someone' },
        { Title: 'x', Author: 'someone', Keywords: 'sea, sky' },
        { 'XML:com.adobe.xmp': '<x:xmpmeta xmlns:x="adobe:ns:meta/"></x:xmpmeta>' },
    ]) {
        assert.equal(classifier.hasDisplaySignal(metadata), false, JSON.stringify(metadata));
        for (const entry of classifier.classifyMetadata(metadata).entries) {
            assert.notEqual(entry.category, classifier.CATEGORY.GENERATION);
            assert.notEqual(entry.category, classifier.CATEGORY.WORKFLOW);
        }
    }
});

test('追補4: camera EXIF alone never establishes a display', () => {
    const cameraExif = {
        Make: 'Canon',
        Model: 'Canon EOS R5',
        LensModel: 'RF24-70mm F2.8 L IS USM',
        ExposureTime: '1/250',
        FNumber: '2.8',
        ISO: '400',
        FocalLength: '50',
        Orientation: '1',
        XResolution: '72',
        YResolution: '72',
        ResolutionUnit: '2',
        ColorSpace: '1',
        DateTimeOriginal: '2024:05:06 07:08:09',
        Software: 'Camera firmware 1.8.1',
    };
    assert.equal(classifier.hasDisplaySignal(cameraExif), false);
});

test('追補4: the background gate uses the same predicate for both fixtures', () => {
    const gate = loadBackgroundGate();
    for (const metadata of [
        { Title: 'sunset over the bay', Author: 'someone' },
        { Make: 'Canon', Model: 'Canon EOS R5', ExposureTime: '1/250', Software: 'Camera 1.8' },
    ]) {
        const result = gate.applyMetadataDisplayGate({
            success: true,
            analysisState: 'resolved',
            parserState: 'resolved',
            metadata,
        });
        assert.equal(result.analysisState, 'confirmed-empty', JSON.stringify(metadata));
        assert.equal(Object.keys(result.metadata).length, 0);
    }
});

test('追補4: known generation forms still display', () => {
    // ケース25 の記録形、ケース9 のグラフ、A1111 の parameters。
    assert.equal(classifier.hasDisplaySignal({ Description: SWARM_RECORD }), true);
    assert.equal(classifier.hasDisplaySignal({
        prompt: { '1': { class_type: 'CLIPTextEncode', inputs: { text: 'x' } } },
    }), true);
    assert.equal(classifier.hasDisplaySignal({ parameters: 'a fox\nSteps: 20, Sampler: Euler a' }), true);
});

//
// background.js の表示ゲートだけを切り出して読み込む。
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
    };
}

// ---------------------------------------------------------------------------
// 追補5: stealth 署名プローブ（ケース32）
// ---------------------------------------------------------------------------

/** 画素 LSB に stealth ペイロードを埋め込んだ PNG。 */
function stealthPng(context, text, { beforeIdat = [], colorType = 6, width = 64, height = 64 } = {}) {
    const bytesPerPixel = colorType === 4 ? 2 : 4;
    const rowBytes = width * bytesPerPixel;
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
        const offset = y * (rowBytes + 1) + 1 + x * bytesPerPixel + (bytesPerPixel - 1);
        raw[offset] = (raw[offset] & 0xfe) | value;
    }
    return makePng(context, {
        width,
        height,
        colorType,
        idat: zlib.deflateSync(raw),
        beforeIdat,
    });
}

test('追補5: the signature probe matches a PNG whose pixels carry stealth', () => {
    const context = loadScannerContext();
    const png = stealthPng(context, '{"prompt":"from pixels"}', {
        beforeIdat: [textChunk(context, 'XML:com.adobe.xmp', '<x:xmpmeta/>')],
    });
    const probe = context.probeStealthSignature(exactArrayBuffer(png));
    assert.ok(probe);
    assert.equal(probe.matched, true);
    assert.equal(probe.signature, 'stealth_pnginfo');
    assert.equal(probe.compressed, false);
    assert.equal(probe.bitLength, '{"prompt":"from pixels"}'.length * 8);
});

test('追補5: the probe stays silent for images without the signature', () => {
    const context = loadScannerContext();
    const plain = makePng(context, {
        width: 64,
        height: 64,
        colorType: 6,
        idat: zlib.deflateSync(Buffer.alloc(64 * (64 * 4 + 1))),
    });
    assert.equal(context.probeStealthSignature(exactArrayBuffer(plain)), null);
});

test('追補5: the probe skips the layouts the extractor does not support', () => {
    const context = loadScannerContext();
    // alpha を持たない PNG（colorType 0）は対象外。
    const gray = makePng(context, {
        width: 8,
        height: 8,
        colorType: 0,
        idat: zlib.deflateSync(Buffer.alloc(8 * 9)),
    });
    assert.equal(context.probeStealthSignature(exactArrayBuffer(gray)), null);

    // ヘッドが IDAT に届かない場合は黙って諦める（追加取得もしない）。
    const stealth = stealthPng(context, '{"prompt":"from pixels"}');
    assert.equal(context.probeStealthSignature(exactArrayBuffer(stealth.subarray(0, 20))), null);
});

test('追補5: the probe reads gray+alpha PNGs as well', () => {
    const context = loadScannerContext();
    const png = stealthPng(context, '{"prompt":"gray alpha"}', { colorType: 4 });
    const probe = context.probeStealthSignature(exactArrayBuffer(png));
    assert.ok(probe);
    assert.equal(probe.matched, true);
});

test('追補5: a large non-stealth PNG is not decompressed in full', () => {
    const context = loadScannerContext();
    const width = 800;
    const height = 800;
    const rowBytes = width * 4;
    // 圧縮が効きにくい決定的な擬似乱数で埋める（展開量の見積りを安定させる）。
    const raw = Buffer.alloc(height * (rowBytes + 1));
    let seed = 123456789;
    for (let y = 0; y < height; y += 1) {
        raw[y * (rowBytes + 1)] = 0;
        for (let index = 0; index < rowBytes; index += 1) {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;
            raw[y * (rowBytes + 1) + 1 + index] = seed >>> 16;
        }
    }
    const png = makePng(context, { width, height, colorType: 6, idat: zlib.deflateSync(raw) });
    // 展開量を計測する（壁時計には依存しない）。必要行は先頭の数行だけ。
    const inflated = { bytes: 0 };
    const OriginalInflate = context.pako.Inflate;
    context.pako.Inflate = class CountingInflate extends OriginalInflate {
        constructor(options) {
            super(options);
            let originalOnData = null;
            Object.defineProperty(this, 'onData', {
                configurable: true,
                get: () => (chunk) => {
                    inflated.bytes += chunk.length;
                    if (typeof originalOnData === 'function') originalOnData.call(this, chunk);
                },
                set: (value) => { originalOnData = value; },
            });
        }
    };
    const probe = context.probeStealthSignature(exactArrayBuffer(png));
    context.pako.Inflate = OriginalInflate;
    // 署名と長さフィールドに必要な先頭行だけを見る（全文展開しない）。
    assert.equal(probe, null);
    // 1 回に渡す圧縮データ（4KB）がまとめて展開されるため、必要行ちょうどには
    // ならない。必要行の数倍を超えて展開していないことを決定的に確認する
    // （壁時計ではなく展開バイト数で見る）。
    const neededRows = Math.min(height, 160, 152);
    const neededBytes = neededRows * (rowBytes + 1);
    const fullBytes = height * (rowBytes + 1);
    assert.equal(inflated.bytes > 0, true, 'the probe does inflate the head');
    assert.equal(
        inflated.bytes <= neededBytes * 2.5,
        true,
        `inflated ${inflated.bytes} bytes (needed ${neededBytes}, full ${fullBytes})`
    );
});

test('追補5: the display gate keeps a stealth candidate visible', () => {
    const gate = loadBackgroundGate();
    const result = gate.applyMetadataDisplayGate({
        success: true,
        analysisState: 'resolved',
        parserState: 'resolved',
        metadata: { 'XML:com.adobe.xmp': '<x:xmpmeta/>' },
        stealthCandidate: true,
    });
    assert.equal(result.analysisState, 'resolved');
    assert.equal(result.stealthCandidate, true);
    assert.ok(result.metadata['XML:com.adobe.xmp'], 'provenance stays available in Other Settings');
});

test('追補5: the badge gate accepts a candidate response with no metadata', () => {
    // 応答分類はバッジ側の共通規則に一本化してあり、署名候補だけの応答でも
    // バッジを出す。各経路は複製を持たず、その規則を呼ぶ。
    const badgeSource = fs.readFileSync(path.join(REPO, 'extension/badge_controller.js'), 'utf8');
    assert.match(badgeSource, /response\?\.stealthCandidate === true\) return 'resolved'/);
    assert.match(badgeSource, /response\.stealthCandidate === true\) return 'resolved'/);
    const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
    for (const source of [uiSource, contentSource]) {
        assert.match(source, /classifyMetadataResponse/);
        assert.doesNotMatch(source, /stealthCandidate === true\) return 'resolved'/);
    }
});

void parseWebmTagsElement;

/** RGB (colorType 2, 8bit) の画素 LSB に stealth ペイロードを埋め込んだ PNG。 */
function stealthRgbPng(context, text, { width = 64, height = 64, signature = 'stealth_rgbinfo' } = {}) {
    const bytesPerPixel = 3;
    const rowBytes = width * bytesPerPixel;
    const raw = Buffer.alloc(height * (rowBytes + 1));
    const signatureBytes = Buffer.from(signature, 'ascii');
    const payload = Buffer.from(text, 'utf8');
    const header = Buffer.alloc(signatureBytes.length + 4);
    signatureBytes.copy(header, 0);
    header.writeUInt32BE(payload.length * 8, signatureBytes.length);
    const full = Buffer.concat([header, payload]);
    for (let bit = 0; bit < full.length * 8; bit += 1) {
        const value = (full[bit >>> 3] >>> (7 - (bit & 7))) & 1;
        const pixelIndex = Math.floor(bit / 3);
        const channel = bit % 3;
        const x = Math.floor(pixelIndex / height);
        const y = pixelIndex % height;
        if (x >= width) break;
        const offset = y * (rowBytes + 1) + 1 + x * bytesPerPixel + channel;
        raw[offset] = (raw[offset] & 0xfe) | value;
    }
    return makePng(context, {
        width,
        height,
        colorType: 2,
        bitDepth: 8,
        idat: zlib.deflateSync(raw),
    });
}

test('追補5: the probe matches an RGB PNG whose pixels carry stealth', () => {
    const context = loadScannerContext();
    const png = stealthRgbPng(context, '{"prompt":"rgb pixels"}');
    const probe = context.probeStealthSignature(exactArrayBuffer(png));
    assert.ok(probe, 'RGB 8bit is eligible for the probe');
    assert.equal(probe.signature, 'stealth_rgbinfo');
    assert.equal(probe.compressed, false);
    assert.equal(probe.bitLength, '{"prompt":"rgb pixels"}'.length * 8);
});

test('追補5: an RGB PNG without the signature is not reported as a candidate', () => {
    const context = loadScannerContext();
    const plain = makePng(context, {
        width: 32,
        height: 32,
        colorType: 2,
        bitDepth: 8,
        idat: zlib.deflateSync(Buffer.alloc(32 * (32 * 3 + 1))),
    });
    assert.equal(context.probeStealthSignature(exactArrayBuffer(plain)), null);
});

test('追補5: an RGB 16bit PNG stays out of the probe range', () => {
    const context = loadScannerContext();
    const png = makePng(context, {
        width: 16,
        height: 16,
        colorType: 2,
        bitDepth: 16,
        idat: zlib.deflateSync(Buffer.alloc(16 * (16 * 6 + 1))),
    });
    assert.equal(context.probeStealthSignature(exactArrayBuffer(png)), null);
});

test('追補5: the probe rejects an invalid length field', () => {
    const context = loadScannerContext();
    const build = (bitLength) => {
        const raw = Buffer.alloc(16 * (16 * 4 + 1));
        const signature = Buffer.from('stealth_pnginfo', 'ascii');
        const header = Buffer.alloc(signature.length + 4);
        signature.copy(header, 0);
        header.writeUInt32BE(bitLength, signature.length);
        for (let bit = 0; bit < header.length * 8; bit += 1) {
            const value = (header[bit >>> 3] >>> (7 - (bit & 7))) & 1;
            const x = Math.floor(bit / 16);
            const y = bit % 16;
            const offset = y * (16 * 4 + 1) + 1 + x * 4 + 3;
            raw[offset] = (raw[offset] & 0xfe) | value;
        }
        return makePng(context, { width: 16, height: 16, colorType: 6, idat: zlib.deflateSync(raw) });
    };

    // 8 の倍数でない長さ。
    assert.equal(context.probeStealthSignature(exactArrayBuffer(build(1234))), null);
    // 長さ 0 は中身が無いので候補にしない。
    assert.equal(context.probeStealthSignature(exactArrayBuffer(build(0))), null);
    // 上限（非圧縮 8MiB）を超える長さ。
    const overLimit = 8 * 1024 * 1024 * 8 + 8;
    assert.equal(context.probeStealthSignature(exactArrayBuffer(build(overLimit))), null);
    // 画素が持てるビット数を超える長さ。
    assert.equal(context.probeStealthSignature(exactArrayBuffer(build(16 * 16 * 8 - 8))), null);
    // 有効な長さは通る。
    assert.ok(context.probeStealthSignature(exactArrayBuffer(build(8 * 8))));
    // 画素容量の境界: 16x16 alpha は 256 bit。ヘッダ 152 bit を引いた 104 bit が
    // ちょうど上限で、112 bit は 1 bit でも超える。
    assert.ok(context.probeStealthSignature(exactArrayBuffer(build(104))), 'capacity exactly is accepted');
    assert.equal(context.probeStealthSignature(exactArrayBuffer(build(112))), null, 'capacity + 8 is rejected');
});

test('追補5: a very wide PNG is probed from its leading pixels only', () => {
    const context = loadScannerContext();
    // 16bit RGBA、幅 16384。全文をフィルタ解除すると 1 行 131,072 bytes になる。
    const width = 16384;
    const height = 64;
    const rowBytes = width * 8;
    const raw = Buffer.alloc(height * (rowBytes + 1));
    const signature = Buffer.from('stealth_pnginfo', 'ascii');
    const header = Buffer.alloc(signature.length + 4);
    signature.copy(header, 0);
    header.writeUInt32BE(8 * 8, signature.length);
    for (let bit = 0; bit < header.length * 8; bit += 1) {
        const value = (header[bit >>> 3] >>> (7 - (bit & 7))) & 1;
        const x = Math.floor(bit / height);
        const y = bit % height;
        const offset = y * (rowBytes + 1) + 1 + x * 8 + 7;
        raw[offset] = (raw[offset] & 0xfe) | value;
    }
    const png = makePng(context, { width, height, colorType: 6, bitDepth: 16, idat: zlib.deflateSync(raw) });
    const startedAt = Date.now();
    const probe = context.probeStealthSignature(exactArrayBuffer(png));
    const elapsed = Date.now() - startedAt;
    assert.ok(probe, 'the leading pixels still carry the signature');
    assert.equal(probe.bitLength, 8 * 8);
    // 行全体（64 行 × 131,073 bytes ≒ 8.4MB）をフィルタ解除する実装では
    // この上限を大きく超える。余裕を持たせた上限だけを置く。
    assert.ok(elapsed < 5000, `probe took ${elapsed}ms`);
});

test('追補5: a large RGB payload is probed with the RGB capacity', () => {
    const context = loadScannerContext();
    // 512x512 RGB は 786,432 bit 使える。32KiB 超（262,144 bit 超）のペイロードは
    // Alpha 用の容量（width*height）で判定すると落ちる。
    const payload = `{"prompt":"${'x'.repeat(33000)}"}`;
    assert.ok(payload.length * 8 > 512 * 512);
    const png = stealthRgbPng(context, payload, { width: 512, height: 512 });

    const probe = context.probeStealthSignature(exactArrayBuffer(png));
    assert.ok(probe, 'the probe matches a payload the extractor can read');
    assert.equal(probe.signature, 'stealth_rgbinfo');
    assert.equal(probe.bitLength, payload.length * 8);

    // 抽出側も同じペイロードを読める。
    const scanned = context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true });
    assert.ok(scanned.stealth, 'the extractor reads the same payload');
    assert.equal(scanned.stealth.value, payload);
});
