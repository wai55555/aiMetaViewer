/*
 * Debug Level 2 (forced full fetch) widens the acquisition and scan ranges.
 *
 * The normal path keeps every budget it had; these tests pin both sides:
 *  - the normal budgets are unchanged (base line), and
 *  - the Level 2 budget parameters only widen the ranges when they are passed.
 *
 * The four fixtures mirror the ranges that are shared with the normal path:
 * a JPEG whose EXIF sits past the 256KiB head budget, a PNG whose trailing text
 * sits past the 1MiB window, a PNG whose eXIf value sits past the 64KiB prefix,
 * and a non-PNG body larger than the 2MiB buffer cap.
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
    loadParserContext,
    exactArrayBuffer,
    makePng,
    pngChunk,
    textChunk,
    tiffWithTags,
} = require('./phase3_helpers.cjs');

const REPO = path.resolve(__dirname, '../..');
const backgroundSource = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');

/* --------------------------------------------------------------- helpers */

function extractConst(source, name) {
    const pattern = new RegExp(`const\\s+${name}\\s*=\\s*[^;]+;`);
    const match = source.match(pattern);
    if (!match) throw new Error(`const ${name} not found`);
    return match[0];
}

function extractFunction(source, name) {
    const start = source.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`function ${name} not found`);
    // 引数リストの括弧を先に閉じる（既定値 `{}` を本体の開始と取り違えない）。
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

function loadBudgetHelpers() {
    const parts = [
        extractConst(backgroundSource, 'FULL_FETCH_SIZE_LIMIT'),
        extractConst(backgroundSource, 'FULL_FETCH_LEVEL2_SIZE_LIMIT'),
        extractConst(backgroundSource, 'METADATA_JPEG_HEAD_BUDGET_BYTES'),
        extractConst(backgroundSource, 'METADATA_AVIF_HEAD_BUDGET_BYTES'),
        extractConst(backgroundSource, 'METADATA_WEBP_HEAD_BUDGET_BYTES'),
        extractConst(backgroundSource, 'METADATA_SAFETENSORS_HEAD_BUDGET_BYTES'),
        extractConst(backgroundSource, 'METADATA_SIZE_LIMIT_ERROR_NAME'),
        extractConst(backgroundSource, 'METADATA_HEAD_BUDGET_ERROR_NAME'),
        extractFunction(backgroundSource, 'fullFetchSizeLimit'),
        extractFunction(backgroundSource, 'getMetadataHeadBudget'),
        extractFunction(backgroundSource, 'level2LimitReason'),
        extractFunction(backgroundSource, 'level2PngScanLimits'),
    ];
    const context = vm.createContext({ console });
    vm.runInContext(parts.join('\n'), context, { filename: 'level2-budgets.js' });
    return context;
}

const KIB = 1024;
const MIB = 1024 * 1024;

function be16(value) {
    const buffer = Buffer.alloc(2);
    buffer.writeUInt16BE(value);
    return buffer;
}

function jpegSegment(marker, payload) {
    return Buffer.concat([Buffer.from([0xff, marker]), be16(payload.length + 2), payload]);
}

/* ----------------------------------------------------------- base line */

test('the normal budgets are unchanged', () => {
    const budgets = loadBudgetHelpers();
    assert.equal(budgets.getMetadataHeadBudget('jpeg'), 256 * KIB);
    assert.equal(budgets.getMetadataHeadBudget('avif'), 256 * KIB);
    assert.equal(budgets.getMetadataHeadBudget('webp'), 64 * KIB);
    assert.equal(budgets.getMetadataHeadBudget('safetensors'), 16 * MIB);
    assert.equal(budgets.getMetadataHeadBudget(null), 2 * MIB);
    assert.equal(budgets.fullFetchSizeLimit(false), 2 * MIB);
    assert.equal(budgets.level2PngScanLimits(false), null);
});

test('Level 2 widens the head budget, the buffer cap and the PNG scan window', () => {
    const budgets = loadBudgetHelpers();
    const full = { fullFetch: true };
    assert.equal(budgets.getMetadataHeadBudget('jpeg', full), 64 * MIB);
    assert.equal(budgets.getMetadataHeadBudget('avif', full), 64 * MIB);
    assert.equal(budgets.getMetadataHeadBudget(null, full), 64 * MIB);
    // WebP のヘッド予算は deep scan の範囲とは別なので変えない。
    assert.equal(budgets.getMetadataHeadBudget('webp', full), 64 * KIB);
    assert.equal(budgets.getMetadataHeadBudget('safetensors', full), 16 * MIB);
    assert.equal(budgets.fullFetchSizeLimit(true), 64 * MIB);
    assert.deepEqual({ ...budgets.level2PngScanLimits(true) }, {
        maxTrailingBytes: Number.MAX_SAFE_INTEGER,
        maxExifChunkBytes: Number.MAX_SAFE_INTEGER,
    });
});

test('Level 2 failures record a distinguishable reason', () => {
    const budgets = loadBudgetHelpers();
    const sizeLimit = Object.assign(new Error('size'), { name: 'MetadataSizeLimitError' });
    const headBudget = Object.assign(new Error('head'), { name: 'MetadataHeadBudgetError' });
    const resource = Object.assign(new Error('resource'), { name: 'MetadataResourceLimitError' });
    assert.equal(budgets.level2LimitReason(sizeLimit), 'level2-size-limit');
    assert.equal(budgets.level2LimitReason(headBudget), 'level2-head-budget');
    assert.equal(budgets.level2LimitReason(resource), 'level2-resource-limit');
    assert.equal(budgets.level2LimitReason(new Error('other')), '');
});

/* --------------------------------------------- REQ-1: JPEG beyond 256KiB */

function jpegWithDistantExif() {
    // 5 × 60KiB の COM の後に APP1 (EXIF) を置く。APP1 は 256KiB を超えた位置。
    const segments = [Buffer.from([0xff, 0xd8])];
    for (let index = 0; index < 5; index += 1) {
        segments.push(jpegSegment(0xfe, Buffer.alloc(60 * KIB, 0x20)));
    }
    const tiff = tiffWithTags({ description: 'exif after the head budget' });
    segments.push(jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff])));
    segments.push(jpegSegment(0xda, Buffer.from([0, 2])));
    return Buffer.concat(segments);
}

test('a JPEG whose EXIF is past 256KiB needs the Level 2 head budget', () => {
    const context = loadParserContext();
    const jpeg = jpegWithDistantExif();
    const exifOffset = jpeg.indexOf(Buffer.from('Exif\0\0', 'ascii'));
    assert.ok(exifOffset > 256 * KIB, `EXIF is at ${exifOffset} bytes`);

    // 通常の head budget（256KiB）で切った入力では EXIF に届かない。
    const normalHead = context.extractMetadata(
        exactArrayBuffer(jpeg.subarray(0, 256 * KIB)),
        { format: 'jpeg', inputComplete: false }
    );
    assert.notEqual(normalHead.Description, 'exif after the head budget');

    // Level 2 の予算（64MiB）なら取得済みバッファ全体を渡せる。
    const budgets = loadBudgetHelpers();
    assert.ok(jpeg.length < budgets.getMetadataHeadBudget('jpeg', { fullFetch: true }));
    const full = context.extractMetadata(exactArrayBuffer(jpeg), { format: 'jpeg', inputComplete: true });
    assert.equal(full.Description, 'exif after the head budget');
});

/* ------------------------------------------- REQ-2: non-PNG 2MiB cap */

test('a non-PNG body larger than 2MiB fits inside the Level 2 fetch cap', () => {
    const budgets = loadBudgetHelpers();
    const jpeg = jpegWithDistantExif();
    // 2MiB を超えるサイズでも Level 2 の上限内であることを、実際のサイズで確かめる。
    const padded = Buffer.concat([jpeg, Buffer.alloc(3 * MIB, 0)]);
    assert.ok(padded.length > 2 * MIB);
    assert.ok(padded.length < budgets.fullFetchSizeLimit(true));
    assert.ok(padded.length > budgets.fullFetchSizeLimit(false));
});

test('every acquisition budget call passes the Level 2 flag through', () => {
    // 上限の値を比べるだけでは、呼び出し側がフラグを落として 2MiB で打ち切る
    // 回帰を見逃す。取得経路の呼び出しがフラグを渡していることを固定する。
    const callSites = (name) => {
        const sites = [];
        let index = backgroundSource.indexOf(`${name}(`);
        while (index >= 0) {
            const slice = backgroundSource.slice(index, index + 240);
            const end = slice.indexOf(')');
            sites.push(slice.slice(0, end + 1));
            index = backgroundSource.indexOf(`${name}(`, index + name.length + 1);
        }
        return sites.filter(site => !/options = \{\}|function /.test(site));
    };
    const headBudget = callSites('getMetadataHeadBudget');
    assert.equal(headBudget.length > 0, true, 'head budget calls exist');
    for (const call of headBudget) {
        assert.match(call, /fullFetch/, `flag missing: ${call.replace(/\s+/g, ' ')}`);
    }
    const sizeLimit = callSites('fullFetchSizeLimit');
    assert.equal(sizeLimit.length > 0, true, 'size limit calls exist');
    for (const call of sizeLimit) {
        assert.match(call, /fullFetchSizeLimit\((?:debugForceFullFetch|true|fullFetch)\)/, `flag missing: ${call}`);
    }
});

test('the Level 2 request path gates the non-PNG full body it keeps', () => {
    // Level 2 の非 PNG は本体を丸ごと保持するため、同時保持量を予算内に収める。
    assert.match(backgroundSource, /const MAX_CONCURRENT_FULL_FETCH_BODIES = 1;/);
    assert.match(backgroundSource, /const FULL_FETCH_BODY_INFLIGHT_BUDGET_BYTES = 64 \* 1024 \* 1024;/);
    assert.match(backgroundSource, /const fullFetchBodyGate = new ConcurrencyGate\(\{[\s\S]*?budgetBytes: FULL_FETCH_BODY_INFLIGHT_BUDGET_BYTES,/);
    assert.match(backgroundSource, /if \(entry\.debugForceFullFetch === true && !looksLikePngUrl\(imageUrl\)\) \{/);
    assert.match(backgroundSource, /charge: fullFetchSizeLimit\(true\),/);
    assert.match(backgroundSource, /if \(releaseFullFetchBody\) releaseFullFetchBody\(\);/);
});

/* ---------------------------------------- REQ-3: PNG trailing window */

function pngWithTrailingText({ fillerBytes = 0 } = {}) {
    const context = loadScannerContext();
    const base = makePng(context, {
        width: 8,
        height: 8,
        colorType: 6,
        idat: zlib.deflateSync(Buffer.alloc(8 * (8 * 4 + 1))),
    });
    const filler = pngChunk(context, 'prVt', Buffer.alloc(fillerBytes, 0));
    const trailing = textChunk(context, 'parameters', 'a prompt\nSteps: 20, Sampler: Euler a');
    return { context, png: Buffer.concat([base, filler, trailing]) };
}

test('trailing text beyond 1MiB after IEND is only read with the wider window', () => {
    const { context, png } = pngWithTrailingText({ fillerBytes: 1200 * KIB });

    const normal = context.scanPngMetadataBuffer(exactArrayBuffer(png), {});
    assert.equal((normal.metadata || {}).parameters, undefined, 'the normal window stops before the text');

    const widened = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        maxTrailingBytes: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(String((widened.metadata || {}).parameters).includes('Steps: 20'), true);

    // 通常経路は打ち切りの理由を残す（Level 2 の広い窓では残らない）。
    const debugNormal = context.scanPngMetadataBuffer(exactArrayBuffer(png), { debugAllDetections: true });
    assert.equal(debugNormal.debug.limited, 'png-trailing-limit');
    const debugWide = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        debugAllDetections: true,
        maxTrailingBytes: Number.MAX_SAFE_INTEGER,
    });
    assert.notEqual(debugWide.debug.limited, 'png-trailing-limit');
});

/* ------------------------------------------- REQ-4: PNG eXIf prefix */

function pngWithDistantExifValue() {
    const context = loadScannerContext();
    const description = 'exif value beyond the prefix';
    // IFD の値オフセットを 100KiB に置き、対象値だけが後半にある形にする。
    const valueOffset = 100 * KIB;
    const header = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const ifd = Buffer.concat([
        Buffer.from([0x01, 0x00]),                    // 1 entry
        Buffer.from([0x0e, 0x01, 0x02, 0x00]),        // ImageDescription, ASCII
        Buffer.from([description.length + 1, 0, 0, 0]),
        Buffer.from([valueOffset & 0xff, (valueOffset >> 8) & 0xff, (valueOffset >> 16) & 0xff, (valueOffset >> 24) & 0xff]),
        Buffer.from([0, 0, 0, 0]),                    // next IFD
    ]);
    const padding = Buffer.alloc(Math.max(0, valueOffset - (header.length + ifd.length)), 0);
    const tiff = Buffer.concat([header, ifd, padding, Buffer.from(`${description}\0`, 'latin1')]);
    const png = makePng(context, {
        width: 8,
        height: 8,
        colorType: 6,
        idat: zlib.deflateSync(Buffer.alloc(8 * (8 * 4 + 1))),
        beforeIdat: [pngChunk(context, 'eXIf', tiff)],
    });
    return { context, png, description };
}

test('an eXIf value beyond 64KiB is only read with the wider prefix', () => {
    const { context, png, description } = pngWithDistantExifValue();

    const normal = context.scanPngMetadataBuffer(exactArrayBuffer(png), {});
    assert.notEqual((normal.metadata || {}).Description, description, 'the normal prefix stops before the value');

    const widened = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        maxExifChunkBytes: Number.MAX_SAFE_INTEGER,
    });
    assert.equal((widened.metadata || {}).Description, description);

    const debugNormal = context.scanPngMetadataBuffer(exactArrayBuffer(png), { debugAllDetections: true });
    assert.equal(debugNormal.debug.limited, 'png-exif-prefix-limit');
});

/* --------------------------------- remaining limits stay distinguishable */

test('the remaining PNG limits are reported with their own reason', () => {
    const context = loadScannerContext();
    // tEXt 1 チャンクが 8MiB を超える（通常経路でも Level 2 でも維持される上限）。
    const hugeText = 'x'.repeat(9 * MIB);
    const png = makePng(context, {
        width: 8,
        height: 8,
        colorType: 6,
        idat: zlib.deflateSync(Buffer.alloc(8 * (8 * 4 + 1))),
        beforeIdat: [textChunk(context, 'parameters', hugeText)],
    });
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        debugAllDetections: true,
        maxTrailingBytes: Number.MAX_SAFE_INTEGER,
        maxExifChunkBytes: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(result.debug.limited, 'png-text-chunk-limit');
});

test('the widened ranges are wired to Level 2 at every scan site', () => {
    const scannerSource = fs.readFileSync(path.join(REPO, 'extension/png_metadata_scanner.js'), 'utf8');
    // 既定は現行定数のまま（呼び出し側が渡したときだけ広がる）。
    assert.match(scannerSource, /: MAX_TRAILING_BYTES;/);
    assert.match(scannerSource, /: MAX_EXIF_CHUNK_PREFIX_BYTES;/);

    // 3 か所の PNG 走査すべてで、Level 2 のときだけ広い窓を渡す。
    const calls = [];
    for (const name of ['scanPngMetadataStream(', 'scanPngMetadataBuffer(']) {
        let index = backgroundSource.indexOf(name);
        while (index >= 0) {
            calls.push({ name, index });
            index = backgroundSource.indexOf(name, index + name.length);
        }
    }
    assert.equal(calls.length, 3, 'stream + two buffer sites');
    for (const call of calls) {
        const options = backgroundSource.slice(call.index, call.index + 700);
        assert.match(options, /level2PngScanLimits\(/, `${call.name} passes the Level 2 window`);
    }

    // 予算の問い合わせは Level 2 フラグ付きで行う。
    const budgetCalls = backgroundSource.match(/getMetadataHeadBudget\(/g) || [];
    // 定義 1 + 呼び出し 5。
    assert.equal(budgetCalls.length, 6);
    assert.equal(
        (backgroundSource.match(/\{ fullFetch: debugForceFullFetch \}/g) || []).length,
        4,
        'the fetch budgets are asked with the Level 2 flag'
    );
});

test('a declared eXIf length far beyond the input is a resource limit, not a crash', () => {
    const context = loadScannerContext();
    const base = makePng(context, {
        width: 8,
        height: 8,
        colorType: 6,
        idat: zlib.deflateSync(Buffer.alloc(8 * (8 * 4 + 1))),
    });
    // 4GiB を宣言する eXIf チャンク（実データはごく小さい）。
    const declared = 0xfffffff0;
    const header = Buffer.alloc(8);
    header.writeUInt32BE(declared, 0);
    header.write('eXIf', 4, 'latin1');
    const bogus = Buffer.concat([header, Buffer.alloc(64, 0)]);
    const png = Buffer.concat([base.subarray(0, base.length - 12), bogus, pngChunk(context, 'IEND', Buffer.alloc(0))]);

    let result;
    assert.doesNotThrow(() => {
        result = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
            maxExifChunkBytes: Number.MAX_SAFE_INTEGER,
        });
    });
    assert.equal(result.status, 'resource-limit');
    assert.match(String(result.limit || ''), /MAX_EXIF_CAPTURE_BYTES/);
});
