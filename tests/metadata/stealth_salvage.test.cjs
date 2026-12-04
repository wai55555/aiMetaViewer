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
const vm = require('node:vm');

const {
    loadScannerContext,
    exactArrayBuffer,
    makePng,
    pngChunk,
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

/* ------------------------------------------------- 部分復号後も IDAT 検証は続く */

/**
 * 破損ペイロードを持つ大きな PNG。IDAT を複数チャンクに分けるので、部分復号が
 * 先頭付近で確定したあとも行の検証が続く（打ち切ると正常な PNG まで失敗する）。
 */
function salvagePngWithSplitIdat(context, { width = 128, height = 128, chunks = 8 } = {}) {
    const bytesPerPixel = 4;
    const rowBytes = width * bytesPerPixel;
    const raw = Buffer.alloc(height * (rowBytes + 1));
    // 圧縮で小さくならない画素（決定的な擬似乱数）にする。IDAT が複数チャンクに
    // 分かれたとき、部分復号の確定時点では行がまだ途中になる。
    let seed = 0x2545f491;
    for (let index = 0; index < raw.length; index += 1) {
        if (index % (rowBytes + 1) === 0) continue; // フィルタ種別は 0 のまま
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        raw[index] = (seed >>> 16) & 0xff;
    }
    const gzip = zlib.gzipSync(Buffer.from('{"prompt":"a fox","steps":28}', 'utf8'));
    // gzip ヘッダの直後で壊す（復号できる本文は 0 バイト）。
    const payload = Buffer.concat([gzip.subarray(0, 10), Buffer.from([0xff, 0xff, 0xff, 0xff])]);
    const signatureBytes = Buffer.from('stealth_pngcomp', 'ascii');
    const header = Buffer.alloc(signatureBytes.length + 4);
    signatureBytes.copy(header, 0);
    header.writeUInt32BE(payload.length * 8, signatureBytes.length);
    const full = Buffer.concat([header, payload]);
    for (let bit = 0; bit < full.length * 8; bit += 1) {
        const value = (full[bit >>> 3] >>> (7 - (bit & 7))) & 1;
        // Alpha モードは 1 ビット = 1 画素（既存の stealthPng と同じ配置）。
        const x = Math.floor(bit / height);
        const y = bit % height;
        if (x >= width) break;
        const offset = y * (rowBytes + 1) + 1 + x * bytesPerPixel + (bytesPerPixel - 1);
        raw[offset] = (raw[offset] & 0xfe) | value;
    }
    const deflated = zlib.deflateSync(raw);
    const size = Math.ceil(deflated.length / chunks);
    const parts = [];
    for (let index = 0; index < chunks; index += 1) {
        const slice = deflated.subarray(index * size, Math.min((index + 1) * size, deflated.length));
        if (slice.length > 0) parts.push(pngChunk(context, 'IDAT', slice));
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6; // Alpha。ペイロードは画素のアルファ LSB に載せる
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk(context, 'IHDR', ihdr),
        ...parts,
        pngChunk(context, 'IEND', Buffer.alloc(0)),
    ]);
}

test('a split-IDAT image still scans after a partial decode', () => {
    const context = loadScannerContext();
    const png = salvagePngWithSplitIdat(context);
    const salvaged = context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true, salvage: true });
    // 行の検証を打ち切ると、正常な PNG が構造エラーになる。
    assert.notEqual(salvaged.status, 'invalid', 'row validation must reach the end of IDAT');
    assert.equal(salvaged.status, 'stealth');
    assert.equal(salvaged.stealth.state, 'undecodable');
    const structural = (salvaged.diagnostics || []).filter(entry => entry.category === 'structural-invalidity');
    assert.deepEqual(Array.from(structural), [], 'no structural invalidity is reported');
});

test('the salvage path leaves the IDAT row validation running', () => {
    const scannerSource = fs.readFileSync(path.join(REPO, 'extension/png_metadata_scanner.js'), 'utf8');
    const startIndex = scannerSource.indexOf('const salvagePending = this.candidates.filter');
    const endIndex = scannerSource.indexOf('if (allCandidatesRejected(this.candidates))', startIndex);
    assert.ok(startIndex > 0 && endIndex > startIndex, 'the salvage branch is found');
    const salvageBranch = scannerSource.slice(startIndex, endIndex);
    // 打ち切ると finishIdat の行数検証が「IHDR と一致しない」で落ちる。
    assert.doesNotMatch(salvageBranch, /rowAssembler\.stopped\s*=\s*true/, 'row validation continues after salvage');
});

test('salvage stops inflating once the output limit is reached', () => {
    const context = loadScannerContext();
    // 圧縮後 30KiB が 32MiB に膨らむペイロード。宣言長は画素に収まる長さにする。
    const bomb = zlib.gzipSync(Buffer.alloc(32 * 1024 * 1024, 0x41), { level: 9 });
    const png = stealthPng(context, {
        payload: bomb.subarray(0, 30000),
        signature: 'stealth_pngcomp',
        width: 512,
        height: 512,
    });
    const perInflate = [];
    const pako = context.pako;
    const OriginalInflate = pako.Inflate;
    pako.Inflate = function PatchedInflate(options) {
        const inflator = new OriginalInflate(options);
        // 実装は構築後に onData を差し替えるため、代入時に包む。
        let handler = null;
        let inflated = 0;
        perInflate.push(() => inflated);
        Object.defineProperty(inflator, 'onData', {
            configurable: true,
            get: () => handler,
            set: (fn) => {
                handler = function counted(chunk) {
                    inflated += chunk.length;
                    return fn.call(this, chunk);
                };
            },
        });
        return inflator;
    };
    let result;
    try {
        result = context.scanPngMetadataBuffer(exactArrayBuffer(png), { forceStealth: true, salvage: true });
    } finally {
        pako.Inflate = OriginalInflate;
    }
    assert.equal(result.status, 'resource-limit');
    const inflated = perInflate.map(read => read());
    assert.equal(inflated.length > 0, true, 'the payload was inflated');
    // 上限（8MiB）に達した時点で止まる。止めないと 1 回の展開で 32MiB になる。
    const limit = 8 * 1024 * 1024;
    assert.equal(
        Math.max(...inflated) <= limit + 128 * 1024,
        true,
        `inflated bytes per attempt: ${inflated.join(', ')}`
    );
});

test('the cache keeps the normal metadata when a forced scan only salvages', () => {
    // 強制走査（Check Stealth）で部分復号・復号不能になっても、既存の
    // parameters / workflow を空で上書きしない。
    const start = backgroundSource.indexOf('function preservedSalvageMetadata(');
    assert.ok(start > 0, 'the helper is present');
    let depth = 0;
    let end = -1;
    for (let index = backgroundSource.indexOf('{', start); index < backgroundSource.length; index += 1) {
        if (backgroundSource[index] === '{') depth += 1;
        else if (backgroundSource[index] === '}') {
            depth -= 1;
            if (depth === 0) { end = index + 1; break; }
        }
    }
    assert.ok(end > start, 'the helper is closed');
    const context = { Object };
    vm.createContext(context);
    vm.runInContext(
        `${backgroundSource.slice(start, end)}\nglobalThis.__preserve = preservedSalvageMetadata;`,
        context
    );
    const cached = { parameters: 'a prompt\nSteps: 20', Software: 'NovelAI' };
    assert.deepEqual({ ...context.__preserve(cached, {}) }, cached);
    // キャッシュが空なら、今回の走査で読めた通常メタデータを残す。
    assert.deepEqual({ ...context.__preserve(undefined, { parameters: 'from scan' }) }, { parameters: 'from scan' });
    assert.deepEqual({ ...context.__preserve(null, null) }, {});
    // 走査結果の stealth キーを既存メタデータへ混ぜない。
    const scanned = { 'Stealth PNG Info (Alpha)': 'x' };
    assert.deepEqual({ ...context.__preserve(cached, scanned) }, cached);
});

test('a split-IDAT scan returns both the normal metadata and the salvaged state', () => {
    const context = loadScannerContext();
    const png = salvagePngWithSplitIdat(context);
    // parameters を持つ正常な PNG に、壊れたペイロードを載せた形にする。
    const withParameters = Buffer.concat([
        png.subarray(0, png.length - 12), // IEND を落とす
        pngChunk(context, 'tEXt', Buffer.concat([
            Buffer.from('parameters', 'latin1'),
            Buffer.from([0]),
            Buffer.from('a fox\nSteps: 20, Sampler: Euler a', 'latin1'),
        ])),
        pngChunk(context, 'IEND', Buffer.alloc(0)),
    ]);
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(withParameters), { forceStealth: true, salvage: true });
    assert.notEqual(result.status, 'invalid', 'the scan is not a structural error');
    assert.equal(String(result.metadata.parameters).includes('Steps: 20'), true, 'the normal metadata survives');
    assert.equal(result.stealth.state, 'undecodable');
});
