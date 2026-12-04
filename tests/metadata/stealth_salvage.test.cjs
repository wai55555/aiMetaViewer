/*
 * Stealth partial decode (salvage).
 *
 * A signature match used to end in "all or nothing": if the payload did not
 * decode, the result was "No stealth payload found" even though a prefix was
 * recoverable, and a damaged image looked like an image without stealth data.
 *
 * The four states are pinned here:
 *  - none: no signature matched,
 *  - undecodable: signature matched, nothing could be decoded,
 *  - partial: signature matched, a prefix was recovered (with closed fields),
 *  - full: decoded completely (unchanged behaviour).
 *
 * Salvage only runs when the caller asks for it (explicit scan / Level 2); the
 * automatic scan and the signature probe stay as they were.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const {
    loadScannerContext,
    exactArrayBuffer,
    makePng,
} = require('./phase3_helpers.cjs');

const REPO = path.resolve(__dirname, '../..');
const backgroundSource = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');

const WIDTH = 64;
const HEIGHT = 64;

/** 画素 LSB に任意のペイロードを埋め込んだ PNG を作る。 */
function stealthPng(context, { payload, signature = 'stealth_pnginfo', width = WIDTH, height = HEIGHT } = {}) {
    const rowBytes = width * 4;
    const raw = Buffer.alloc(height * (rowBytes + 1));
    const signatureBytes = Buffer.from(signature, 'ascii');
    const header = Buffer.alloc(signatureBytes.length + 4);
    signatureBytes.copy(header, 0);
    header.writeUInt32BE(payload.length * 8, signatureBytes.length);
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

const PROMPT = 'a fox under snow '.repeat(400);
const RECORD = JSON.stringify({ prompt: PROMPT, steps: 28, sampler: 'k_euler', uc: 'lowres, bad' });

/** 冒頭は正常、途中で deflate が壊れているペイロード。 */
function brokenMiddlePayload() {
    const gzip = zlib.gzipSync(Buffer.from(RECORD, 'utf8'));
    const broken = Buffer.from(gzip);
    const at = Math.floor(gzip.length * 0.5);
    for (let index = 0; index < 4; index += 1) {
        const position = (at + index) % broken.length;
        broken[position] = (broken[position] ^ 0xff) & 0xff;
    }
    return { payload: broken, signature: 'stealth_pngcomp' };
}

/** gzip ヘッダの直後で壊れているペイロード（回収 0 バイト）。 */
function brokenStartPayload() {
    const gzip = zlib.gzipSync(Buffer.from(RECORD, 'utf8'));
    return {
        payload: Buffer.concat([gzip.subarray(0, 10), Buffer.from([0xff, 0xff, 0xff, 0xff])]),
        signature: 'stealth_pngcomp',
    };
}

test('a valid payload decodes completely with and without salvage', () => {
    const context = loadScannerContext();
    const payload = Buffer.from('{"prompt":"a cat"}', 'utf8');
    const png = stealthPng(context, { payload });
    for (const salvage of [false, true]) {
        const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true, salvage });
        assert.equal(result.status, 'stealth');
        assert.equal(result.stealth.state, 'full');
        assert.equal(result.stealth.value, '{"prompt":"a cat"}');
        assert.equal(result.stealth.key, 'Stealth PNG Info (Alpha)');
    }
});

test('no signature reports none', () => {
    const context = loadScannerContext();
    const png = makePng(context, {
        width: WIDTH,
        height: HEIGHT,
        colorType: 6,
        idat: zlib.deflateSync(Buffer.alloc(HEIGHT * (WIDTH * 4 + 1))),
    });
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true, salvage: true });
    assert.equal(result.stealth, undefined);
    assert.notEqual(result.status, 'stealth');
});

test('a payload broken in the middle is salvaged only when asked', () => {
    const context = loadScannerContext();
    const { payload, signature } = brokenMiddlePayload();
    const png = stealthPng(context, { payload, signature });

    // 自動走査（salvage なし）の結果は変わらない。
    const automatic = context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true });
    assert.equal(automatic.stealth, undefined, 'the automatic scan does not attempt salvage');

    const salvaged = context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true, salvage: true });
    assert.equal(salvaged.status, 'stealth');
    assert.equal(salvaged.stealth.state, 'partial');
    assert.equal(salvaged.stealth.signature, signature);
    assert.equal(salvaged.stealth.mode, 'Alpha');
    assert.equal(salvaged.stealth.recoveredBytes > 0, true, 'a prefix was recovered');
    assert.equal(salvaged.stealth.key, 'Stealth PNG Info (Alpha) · partial');
    // 接頭辞の中で値が閉じているフィールドだけを返す。
    assert.equal(salvaged.stealth.fields.some(field => field.key === 'prompt'), true);
    for (const field of salvaged.stealth.fields) {
        assert.equal(typeof field.value, 'string');
    }
});

test('a payload that cannot produce any byte is undecodable', () => {
    const context = loadScannerContext();
    const { payload, signature } = brokenStartPayload();
    const png = stealthPng(context, { payload, signature });

    assert.equal(
        context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true }).stealth,
        undefined,
        'nothing is reported without salvage'
    );
    const salvaged = context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true, salvage: true });
    assert.equal(salvaged.stealth.state, 'undecodable');
    assert.equal(salvaged.stealth.recoveredBytes, 0);
    assert.equal(salvaged.stealth.key, 'Stealth PNG Info (Alpha) · undecodable');
    assert.equal(salvaged.stealth.value, '');
});

test('an uncompressed payload with a broken tail keeps the readable prefix', () => {
    const context = loadScannerContext();
    const payload = Buffer.concat([
        Buffer.from('{"prompt":"a cat","steps":', 'latin1'),
        Buffer.from([0xff, 0xfe]),
    ]);
    const png = stealthPng(context, { payload });
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true, salvage: true });
    assert.equal(result.stealth.state, 'partial');
    assert.equal(result.stealth.value, '{"prompt":"a cat","steps":');
    // vm 側の配列なので、こちらの Array へ写してから比較する。
    assert.deepEqual(
        Array.from(result.stealth.fields, field => [field.key, field.value]),
        [['prompt', 'a cat']]
    );
});

test('debug detection carries the salvage state in the metadata and carriers', () => {
    const context = loadScannerContext();
    const { payload, signature } = brokenMiddlePayload();
    const png = stealthPng(context, { payload, signature });
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        debugAllDetections: true,
        salvage: true,
    });
    // Debug 表示では、部分復号の接頭辞が状態つきのキーで残る。
    assert.equal(typeof result.metadata['Stealth PNG Info (Alpha) · partial'], 'string');
    const carrier = (result.debug?.carriers || []).find(entry =>
        entry && entry.carrier === 'stealth' && entry.state === 'partial');
    assert.ok(carrier, 'the debug carrier records the state');
    assert.equal(carrier.recoveredBytes > 0, true);
    assert.equal(typeof carrier.fieldCount, 'number');
});

test('salvage is wired to the explicit scan and the forced full fetch only', () => {
    const calls = [];
    for (const name of ['scanPngMetadataStream(', 'scanPngMetadataBuffer(']) {
        let index = backgroundSource.indexOf(name);
        while (index >= 0) {
            calls.push(backgroundSource.slice(index, index + 700));
            index = backgroundSource.indexOf(name, index + name.length);
        }
    }
    assert.equal(calls.length, 3);
    for (const options of calls) {
        assert.match(options, /salvage: [^\n]*forceStealth === true[^\n]*debugForceFullFetch/);
    }
});
