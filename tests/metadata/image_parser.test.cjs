const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const parserSource = fs.readFileSync(path.join(__dirname, '../../extension/parser.js'), 'utf8');

function parserContext() {
    const context = vm.createContext({ console, TextDecoder, TextEncoder, Uint8Array, ArrayBuffer, DataView });
    context.window = context;
    vm.runInContext(parserSource, context, { filename: 'parser.js' });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../extension/pako.js'), 'utf8'), context, {
        filename: 'pako.js',
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../extension/png_metadata_scanner.js'), 'utf8'), context, {
        filename: 'png_metadata_scanner.js',
    });
    return context;
}

function exactArrayBuffer(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

function write16(buffer, offset, value, littleEndian) {
    if (littleEndian) buffer.writeUInt16LE(value, offset);
    else buffer.writeUInt16BE(value, offset);
}

function write32(buffer, offset, value, littleEndian) {
    if (littleEndian) buffer.writeUInt32LE(value, offset);
    else buffer.writeUInt32BE(value, offset);
}

function makeTiff({ littleEndian = true, description = null, userComment = null, fakeTagBytes = false, pointerType = 4 } = {}) {
    const descBytes = description === null ? null : Buffer.from(`${description}\0`, 'utf8');
    const commentBytes = userComment === null
        ? null
        : Buffer.concat([Buffer.from('ASCII\0\0\0', 'latin1'), Buffer.from(userComment, 'utf8')]);
    const mainCount = (descBytes ? 1 : 0) + (commentBytes ? 1 : 0);
    const ifd0Offset = 8;
    const ifd0End = ifd0Offset + 2 + mainCount * 12 + 4;
    const exifIfdOffset = commentBytes ? ifd0End : 0;
    const exifIfdEnd = commentBytes ? exifIfdOffset + 2 + 12 + 4 : ifd0End;
    const descOffset = exifIfdEnd;
    const commentOffset = descOffset + (descBytes ? descBytes.length : 0);
    const fakeBytes = fakeTagBytes ? Buffer.from([0x0e, 0x01, 2, 0, 12, 0, 0, 0, 40, 0, 0, 0, ...Buffer.from('not an IFD entry')]) : Buffer.alloc(0);
    const buffer = Buffer.alloc(commentOffset + (commentBytes ? commentBytes.length : 0) + fakeBytes.length);
    buffer.write(littleEndian ? 'II' : 'MM', 0, 'ascii');
    write16(buffer, 2, 42, littleEndian);
    write32(buffer, 4, ifd0Offset, littleEndian);
    write16(buffer, ifd0Offset, mainCount, littleEndian);

    let entry = ifd0Offset + 2;
    if (descBytes) {
        write16(buffer, entry, 0x010e, littleEndian);
        write16(buffer, entry + 2, 2, littleEndian);
        write32(buffer, entry + 4, descBytes.length, littleEndian);
        write32(buffer, entry + 8, descOffset, littleEndian);
        entry += 12;
    }
    if (commentBytes) {
        write16(buffer, entry, 0x8769, littleEndian);
        write16(buffer, entry + 2, pointerType, littleEndian);
        write32(buffer, entry + 4, 1, littleEndian);
        write32(buffer, entry + 8, exifIfdOffset, littleEndian);
    }
    write32(buffer, ifd0Offset + 2 + mainCount * 12, 0, littleEndian);

    if (commentBytes) {
        write16(buffer, exifIfdOffset, 1, littleEndian);
        write16(buffer, exifIfdOffset + 2, 0x9286, littleEndian);
        write16(buffer, exifIfdOffset + 4, 7, littleEndian);
        write32(buffer, exifIfdOffset + 6, commentBytes.length, littleEndian);
        write32(buffer, exifIfdOffset + 10, commentOffset, littleEndian);
        write32(buffer, exifIfdOffset + 14, 0, littleEndian);
        commentBytes.copy(buffer, commentOffset);
    }
    if (descBytes) descBytes.copy(buffer, descOffset);
    if (fakeBytes.length) fakeBytes.copy(buffer, commentOffset + (commentBytes ? commentBytes.length : 0));
    return buffer;
}

function be32(value) {
    const result = Buffer.alloc(4);
    result.writeUInt32BE(value);
    return result;
}

function le32(value) {
    const result = Buffer.alloc(4);
    result.writeUInt32LE(value);
    return result;
}

function be16(value) {
    const result = Buffer.alloc(2);
    result.writeUInt16BE(value);
    return result;
}

function pngChunk(context, type, data, crcOverride = null) {
    const typeBytes = Buffer.from(type, 'ascii');
    const payload = Buffer.from(data);
    const crcInput = Buffer.concat([typeBytes, payload]);
    const crcValue = crcOverride === null
        ? context.computeCrc32(crcInput)
        : crcOverride;
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crcValue >>> 0);
    return Buffer.concat([be32(payload.length), typeBytes, payload, crc]);
}

function makeValidPng(context, { idat = zlib.deflateSync(Buffer.alloc(5)), afterIdat = [], omitIend = false } = {}) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0);
    ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk(context, 'IHDR', ihdr),
        pngChunk(context, 'IDAT', idat),
        ...afterIdat,
        ...(omitIend ? [] : [pngChunk(context, 'IEND', Buffer.alloc(0))]),
    ]);
}

function riffChunk(type, data) {
    const payload = Buffer.from(data);
    return Buffer.concat([
        Buffer.from(type, 'ascii'),
        le32(payload.length),
        payload,
        payload.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0),
    ]);
}

function makeWebp(chunks) {
    const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks]);
    return Buffer.concat([Buffer.from('RIFF', 'ascii'), le32(body.length), body]);
}

function isoBox(type, payload) {
    const body = Buffer.from(payload);
    return Buffer.concat([be32(body.length + 8), Buffer.from(type, 'ascii'), body]);
}

function makeAvifWithExif(tiff) {
    const itemBytes = Buffer.concat([be32(0), Buffer.from(tiff)]);
    const infe = isoBox('infe', Buffer.concat([
        Buffer.from([2, 0, 0, 0]),
        be16(1),
        be16(0),
        Buffer.from('Exif\0', 'ascii'),
    ]));
    const iinf = isoBox('iinf', Buffer.concat([
        Buffer.from([0, 0, 0, 0]),
        be16(1),
        infe,
    ]));
    const iloc = isoBox('iloc', Buffer.concat([
        Buffer.from([1, 0, 0, 0, 0x44, 0x40]),
        be16(1),
        be16(1),
        be16(1),
        be16(0),
        be32(0),
        be16(1),
        be32(0),
        be32(itemBytes.length),
    ]));
    const meta = isoBox('meta', Buffer.concat([
        Buffer.alloc(4),
        iinf,
        iloc,
        isoBox('idat', itemBytes),
    ]));
    const ftyp = isoBox('ftyp', Buffer.concat([
        Buffer.from('avif', 'ascii'),
        Buffer.alloc(4),
        Buffer.from('avif', 'ascii'),
    ]));
    return Buffer.concat([ftyp, meta]);
}

test('TIFF EXIF follows real IFD entries and respects both byte orders', () => {
    const context = parserContext();
    for (const littleEndian of [true, false]) {
        const tiff = makeTiff({ littleEndian, description: 'a quiet forest', userComment: '{"prompt":"a cat","steps":20}' });
        const metadata = context.extractExifPayload(tiff, { declaredLength: tiff.length });
        assert.equal(metadata.parserState, 'resolved');
        assert.equal(metadata.Description, 'a quiet forest');
        assert.equal(metadata.parameters, '{"prompt":"a cat","steps":20}');
    }
});

test('TIFF IFD-typed pointers reach nested EXIF directories', () => {
    const context = parserContext();
    const metadata = context.extractExifPayload(
        makeTiff({ userComment: '{"prompt":"ifd-pointer","steps":20}', pointerType: 13 }),
    );
    assert.equal(metadata.parserState, 'resolved');
    assert.equal(metadata.parameters, '{"prompt":"ifd-pointer","steps":20}');
});

test('bytes that resemble EXIF tags outside an IFD are ignored', () => {
    const context = parserContext();
    const metadata = context.extractExifPayload(makeTiff({ fakeTagBytes: true }));
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.equal(metadata.Description, undefined);
    assert.equal(metadata.parameters, undefined);
});

test('truncated EXIF values stay unresolved and identify the required range', () => {
    const context = parserContext();
    const tiff = makeTiff({ description: 'value beyond the available prefix' });
    const truncated = tiff.subarray(0, 26);
    const metadata = context.extractExifPayload(truncated, { declaredLength: tiff.length });
    assert.equal(metadata.parserState, 'unresolved');
    assert.equal(metadata.suggestedSize, tiff.length - 1);
});

test('complete malformed EXIF is terminal and does not hide later valid metadata', () => {
    const context = parserContext();
    const malformedTiff = Buffer.from(makeTiff({ description: 'discarded malformed value' }));
    malformedTiff[0] = 0x58;
    assert.equal(context.extractExifPayload(malformedTiff).parserState, 'invalid');

    const validTiff = makeTiff({ description: 'later valid metadata' });
    const invalidExif = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), malformedTiff]);
    const validExif = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), validTiff]);
    const jpegSegment = (payload) => Buffer.concat([
        Buffer.from([0xff, 0xe1]),
        Buffer.from([((payload.length + 2) >> 8) & 0xff, (payload.length + 2) & 0xff]),
        payload,
    ]);
    const jpeg = Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        jpegSegment(invalidExif),
        jpegSegment(validExif),
        Buffer.from([0xff, 0xda, 0, 2]),
    ]);
    assert.equal(context.extractMetadata(exactArrayBuffer(jpeg), { format: 'jpeg' }).Description, 'later valid metadata');

    const png = makeValidPng(context, {
        afterIdat: [pngChunk(context, 'eXIf', malformedTiff), pngChunk(context, 'eXIf', validTiff)],
    });
    assert.equal(context.extractMetadata(exactArrayBuffer(png), { format: 'png' }).Description, 'later valid metadata');

    const webp = makeWebp([riffChunk('EXIF', malformedTiff), riffChunk('EXIF', validTiff)]);
    assert.equal(context.extractMetadata(exactArrayBuffer(webp), { format: 'webp', inputComplete: true }).Description, 'later valid metadata');
    const scanner = context.createWebpMetadataStreamScanner();
    scanner.push(webp);
    assert.equal(scanner.finish().state, 'resolved');
});

test('JPEG APP1, PNG eXIf, WebP EXIF, and AVIF Exif items share the structural TIFF reader', () => {
    const context = parserContext();
    const tiff = makeTiff({ description: 'shared description' });
    const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);

    const app1 = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
        Buffer.from([((exifPayload.length + 2) >> 8) & 0xff, (exifPayload.length + 2) & 0xff]),
        exifPayload,
        Buffer.from([0xff, 0xda, 0, 2]),
    ]);
    assert.equal(context.extractMetadata(exactArrayBuffer(app1), { format: 'jpeg' }).Description, 'shared description');

    const png = makeValidPng(context, { afterIdat: [pngChunk(context, 'eXIf', tiff)] });
    assert.equal(context.extractMetadata(exactArrayBuffer(png), { format: 'png' }).Description, 'shared description');

    const webp = makeWebp([riffChunk('EXIF', exifPayload)]);
    assert.equal(context.extractMetadata(exactArrayBuffer(webp), { format: 'webp', inputComplete: true }).Description, 'shared description');

    const avif = makeAvifWithExif(tiff);
    const avifMetadata = context.extractMetadata(exactArrayBuffer(avif), { format: 'avif', inputComplete: true });
    assert.equal(avifMetadata.parserState, 'resolved', `${JSON.stringify(avifMetadata)} ${avifMetadata.parserReason || ''} ${avifMetadata.suggestedSize || ''}`);
    assert.equal(avifMetadata.Description, 'shared description');
});

test('WebP stream scanner reaches EXIF after more than 2 MiB of VP8 data', () => {
    const context = parserContext();
    const webp = makeWebp([
        riffChunk('VP8 ', Buffer.alloc(2 * 1024 * 1024 + 17, 0x33)),
        riffChunk('EXIF', Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), makeTiff({ description: 'after VP8' })])),
    ]);
    const scanner = context.createWebpMetadataStreamScanner({ maxMetadataBytes: 64 * 1024 });
    for (let offset = 0; offset < webp.length; offset += 7919) {
        scanner.push(webp.subarray(offset, Math.min(webp.length, offset + 7919)));
    }
    const result = scanner.finish();
    assert.equal(result.complete, true);
    assert.equal(result.state, 'resolved');
    assert.equal(result.metadata.Description, 'after VP8');
    assert.equal(result.bytesRead, webp.length);
});

test('WebP scanning preserves chunks present beyond an undersized RIFF length', () => {
    const context = parserContext();
    const webp = makeWebp([
        riffChunk('VP8 ', Buffer.alloc(32, 0x33)),
        riffChunk('EXIF', makeTiff({ description: 'beyond RIFF declaration' })),
    ]);
    webp.writeUInt32LE(12, 4);

    const direct = context.extractMetadata(exactArrayBuffer(webp), { format: 'webp', inputComplete: true });
    assert.equal(direct.parserState, 'resolved');
    assert.equal(direct.Description, 'beyond RIFF declaration');
    const directPartial = context.extractMetadata(exactArrayBuffer(webp), { format: 'webp', inputComplete: false });
    assert.equal(directPartial.parserState, 'resolved');
    assert.equal(directPartial.metadataPartial, true);

    const scanner = context.createWebpMetadataStreamScanner();
    scanner.push(webp);
    const streamed = scanner.finish();
    assert.equal(streamed.complete, true);
    assert.equal(streamed.state, 'resolved');
    assert.equal(streamed.metadata.Description, 'beyond RIFF declaration');

    const partialScanner = context.createWebpMetadataStreamScanner();
    partialScanner.push(webp);
    const partial = partialScanner.finish({ inputComplete: false });
    assert.equal(partial.complete, false);
    assert.equal(partial.state, 'resolved');
    assert.equal(partial.metadataPartial, true);
});

test('WebP scanner marks a truncated EXIF capture as incomplete', () => {
    const context = parserContext();
    const emptyIfd = Buffer.alloc(14);
    emptyIfd.write('II', 0, 'ascii');
    emptyIfd.writeUInt16LE(42, 2);
    emptyIfd.writeUInt32LE(8, 4);
    emptyIfd.writeUInt16LE(0, 8);
    emptyIfd.writeUInt32LE(0, 10);
    const largeExif = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), emptyIfd, Buffer.alloc(128 * 1024)]);
    const webp = makeWebp([riffChunk('EXIF', largeExif)]);
    const scanner = context.createWebpMetadataStreamScanner({ maxMetadataBytes: 64 * 1024 });
    const result = scanner.push(webp).state === 'invalid' ? scanner.snapshot() : scanner.finish();
    // 取り込みが上限で切れたら「完全な表現」にしない（呼び出し側が取り直す）。
    assert.equal(result.complete, false);
    assert.deepEqual(Object.keys(result.metadata), []);
});

test('WebP truncation remains unresolved instead of confirming empty', () => {
    const context = parserContext();
    const webp = makeWebp([riffChunk('VP8 ', Buffer.alloc(64, 0))]);
    const scanner = context.createWebpMetadataStreamScanner();
    scanner.push(webp.subarray(0, webp.length - 5));
    const result = scanner.finish();
    assert.equal(result.complete, false);
    assert.equal(result.state, 'unresolved');
});

test('truncated JPEG, PNG, WebP, and AVIF EXIF containers remain unresolved', () => {
    const context = parserContext();
    const tiff = makeTiff({ description: 'metadata that is cut off' });
    const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
    const jpeg = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
        Buffer.from([((exifPayload.length + 2) >> 8) & 0xff, (exifPayload.length + 2) & 0xff]),
        exifPayload.subarray(0, 20),
    ]);
    assert.equal(context.extractMetadata(exactArrayBuffer(jpeg), { format: 'jpeg', inputComplete: false }).parserState, 'unresolved');

    const pngHead = Buffer.concat([
        makeValidPng(context, { omitIend: true }),
        be32(tiff.length),
        Buffer.from('eXIf', 'ascii'),
        tiff.subarray(0, 20),
    ]);
    assert.equal(context.extractMetadata(exactArrayBuffer(pngHead), { format: 'png' }).parserState, 'unresolved');

    const fullWebp = makeWebp([riffChunk('EXIF', exifPayload)]);
    const webpScanner = context.createWebpMetadataStreamScanner();
    webpScanner.push(fullWebp.subarray(0, fullWebp.length - 20));
    assert.equal(webpScanner.finish().state, 'unresolved');

    const fullAvif = makeAvifWithExif(tiff);
    assert.equal(context.extractMetadata(exactArrayBuffer(fullAvif.subarray(0, fullAvif.length - 1)), {
        format: 'avif',
        inputComplete: false,
    }).parserState, 'unresolved');
});

test('JPEG ignores EXIF-like bytes in an unrelated comment segment', () => {
    const context = parserContext();
    const comment = Buffer.from('comment with tag bytes: \x0e\x01 and prompt text', 'latin1');
    const jpeg = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xfe]),
        Buffer.from([((comment.length + 2) >> 8) & 0xff, (comment.length + 2) & 0xff]),
        comment,
        Buffer.from([0xff, 0xda, 0, 2]),
    ]);
    const metadata = context.extractMetadata(exactArrayBuffer(jpeg), { format: 'jpeg' });
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.equal(metadata.Description, undefined);
});

test('PNG ignores metadata-looking bytes embedded inside an IDAT chunk', () => {
    const context = parserContext();
    const innerPayload = Buffer.from('parameters\0forged prompt' + ' '.repeat(5), 'latin1');
    const fakeTextChunk = Buffer.concat([
        be32(innerPayload.length),
        Buffer.from('tEXt', 'ascii'),
        innerPayload,
        Buffer.alloc(4),
    ]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(10, 0);
    ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk(context, 'IHDR', ihdr),
        pngChunk(context, 'IDAT', zlib.deflateSync(fakeTextChunk)),
        pngChunk(context, 'IEND', Buffer.alloc(0)),
    ]);
    const metadata = context.extractMetadata(exactArrayBuffer(png), { format: 'png' });
    assert.equal(metadata.parserState, 'empty-confirmed');
    assert.equal(metadata.parameters, undefined);
});

/*
 * アニメーション WebP の早期打ち切り（サイト限定オプション）。
 * VP8X のフラグ bit1 が立っていれば、ANMF などを読まずに終わる。
 */
test('an animated WebP stops as soon as VP8X says so, when the option is set', () => {
    const context = require('./phase3_helpers.cjs').loadParserContext();
    const le32 = value => {
        const buffer = Buffer.alloc(4);
        buffer.writeUInt32LE(value >>> 0, 0);
        return buffer;
    };
    const chunk = (type, payload) => Buffer.concat([
        Buffer.from(type, 'ascii'),
        le32(payload.length),
        payload,
        Buffer.alloc(payload.length % 2),
    ]);
    const vp8x = chunk('VP8X', Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const anim = chunk('ANIM', Buffer.alloc(6));
    const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), vp8x, anim]);
    const riff = Buffer.concat([Buffer.from('RIFF', 'ascii'), le32(body.length), body]);

    const skipped = context.extractWebpMetadata(riff, { skipAnimated: true });
    assert.equal(skipped.parserState, 'unsupported-format');
    assert.equal(skipped.parserReason, 'animated-webp-skipped');

    // オプションが無ければ従来どおり読み進める（他サイトの挙動は変えない）。
    const normal = context.extractWebpMetadata(riff);
    assert.notEqual(normal.parserState, 'unsupported-format');

    // 静止 WebP（フラグ 0）は対象外。
    const still = Buffer.concat([
        Buffer.from('RIFF', 'ascii'),
        le32(4 + 8 + 12),
        Buffer.from('WEBP', 'ascii'),
        chunk('VP8X', Buffer.alloc(12)),
    ]);
    assert.notEqual(context.extractWebpMetadata(still, { skipAnimated: true }).parserState, 'unsupported-format');

    // ストリーム経路も同じ判定で、かつ complete=true（再取得しない）。
    const scanner = context.createWebpMetadataStreamScanner({ skipAnimated: true });
    scanner.push(new Uint8Array(riff));
    const streamed = scanner.finish({ inputComplete: true });
    assert.equal(streamed.state, 'unsupported-format');
    assert.equal(streamed.complete, true);
});

test('a next-IFD pointer inside the TIFF header is treated as invalid', () => {
    // IFD0 は 1 エントリ（Software）だけを持ち、次IFDポインタがヘッダ内部（4）を指す。
    const littleEndian = true;
    const valueOffset = 8 + 2 + 12 + 4;
    const software = Buffer.from('ComfyUI\0', 'utf8');
    const buffer = Buffer.alloc(valueOffset + software.length);
    buffer.write('II', 0, 'ascii');
    write16(buffer, 2, 42, littleEndian);
    write32(buffer, 4, 8, littleEndian);
    write16(buffer, 8, 1, littleEndian);
    write16(buffer, 10, 0x0131, littleEndian);   // Software
    write16(buffer, 12, 2, littleEndian);        // ASCII
    write32(buffer, 14, software.length, littleEndian);
    write32(buffer, 18, valueOffset, littleEndian);
    write32(buffer, 22, 4, littleEndian);        // next IFD -> TIFF ヘッダ内部
    software.copy(buffer, valueOffset);

    const context = parserContext();
    // 読めたタグはそのまま返す（サブIFDポインタと同じ扱い）。壊れたポインタを
    // IFD エントリとして読みにいかないことだけを固定する。
    const withSoftware = context.extractExifPayload(buffer, { declaredLength: buffer.length });
    assert.equal(withSoftware.Software, 'ComfyUI');
    assert.equal(withSoftware.parserState, 'resolved');
    assert.equal(withSoftware.metadataPartial, undefined);

    // 他に何も読めない場合は「メタデータなし確定」にしない。
    const empty = Buffer.alloc(26);
    empty.write('II', 0, 'ascii');
    write16(empty, 2, 42, littleEndian);
    write32(empty, 4, 8, littleEndian);
    write16(empty, 8, 0, littleEndian);
    write32(empty, 10, 4, littleEndian);
    const result = context.extractExifPayload(empty, { declaredLength: empty.length });
    assert.equal(result.parserState, 'invalid');
    assert.equal(result.parserReason, 'invalid-ifd-pointer-range');
});

test('the WebP stream scanner decides at the VP8X animation flag', () => {
    const context = parserContext();
    // VP8X のフラグ bit1 が animation。その後に重い ANIM/ANMF が続く形にする。
    const vp8x = riffChunk('VP8X', Buffer.from([0x02, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x00, 0xff, 0xff, 0xff]));
    const anim = riffChunk('ANIM', Buffer.alloc(6));
    const webp = makeWebp([vp8x, anim, riffChunk('ANMF', Buffer.alloc(64 * 1024))]);

    const scanner = context.createWebpMetadataStreamScanner({ skipAnimated: true });
    // VP8X までを渡した時点で判定が終わる（後続の ANMF を読まない）。
    const prefixLength = 12 + vp8x.length;
    scanner.push(webp.subarray(0, prefixLength));
    const snapshot = scanner.snapshot();
    assert.equal(snapshot.state, 'unsupported-format');
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.bytesRead, prefixLength, 'nothing past the VP8X chunk is read');

    // フラグを立てない同じ形は、対象として読み進める。
    const still = riffChunk('VP8X', Buffer.from([0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x00, 0xff, 0xff, 0xff]));
    const stillWebp = makeWebp([still, riffChunk('VP8 ', Buffer.alloc(16))]);
    const stillScanner = context.createWebpMetadataStreamScanner({ skipAnimated: true });
    stillScanner.push(stillWebp);
    const stillSnapshot = stillScanner.snapshot();
    // 静止画は打ち切らない: 対象外にならず、渡した分だけ読んで継続する。
    assert.equal(stillSnapshot.state, 'unresolved');
    assert.equal(stillSnapshot.webpAnimated, false);
    assert.equal(stillSnapshot.bytesRead, stillWebp.length, 'the still image is read to the end');
});

test('a PNG larger than 2MiB is scanned instead of being size-rejected', () => {
    const context = parserContext();
    const helpers = require('./phase3_helpers.cjs');
    // 圧縮が効きにくい決定的な擬似乱数で、2MiB を超える PNG を作る。
    const width = 1024;
    const height = 1280; // RGBA で約 5.2MiB
    const rowBytes = width * 4;
    const raw = Buffer.alloc(height * (rowBytes + 1));
    let seed = 987654321;
    for (let y = 0; y < height; y += 1) {
        raw[y * (rowBytes + 1)] = 0;
        for (let index = 0; index < rowBytes; index += 1) {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;
            raw[y * (rowBytes + 1) + 1 + index] = seed >>> 16;
        }
    }
    const png = helpers.makePng(context, {
        width,
        height,
        colorType: 6,
        // 無圧縮（stored）で 5MiB 超の IDAT を作る（圧縮率に左右されない）。
        idat: zlib.deflateSync(raw, { level: 0 }),
        beforeIdat: [helpers.textChunk(context, 'parameters', 'a prompt\nSteps: 20, Sampler: Euler a')],
    });
    assert.ok(png.length > 2 * 1024 * 1024, `fixture is ${png.length} bytes`);

    // 2MiB は「形式が分からない応答」の上限。PNG は stream のまま scanner へ渡す
    // ので、この大きさでも通常どおり解析できる。
    const result = context.scanPngMetadataBuffer(helpers.exactArrayBuffer(png), {});
    assert.equal(result.status, 'normal');
    assert.equal(String(result.metadata.parameters).includes('Steps: 20'), true);
});

test('WebP stream scanner keeps a large EXIF description intact', () => {
    const context = parserContext();
    // ComfyUI/A1111 の WebP は workflow を EXIF に書く。100 KiB 級は普通にある。
    const description = 'a prompt '.repeat(12000); // 108,000 文字
    const tiff = Buffer.concat([
        Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]),
        Buffer.from([0x01, 0x00]),
        Buffer.from([0x0e, 0x01, 0x02, 0x00]),
        le32(description.length + 1),
        le32(26),
        le32(0),
        Buffer.from(`${description}\0`, 'latin1'),
    ]);
    const webp = makeWebp([riffChunk('VP8X', Buffer.alloc(10)), riffChunk('VP8 ', Buffer.alloc(64)), riffChunk('EXIF', tiff)]);
    const scanner = context.createWebpMetadataStreamScanner();
    scanner.push(webp);
    const result = scanner.finish({ inputComplete: true });
    assert.equal(result.state, 'resolved');
    assert.equal(result.complete, true, 'the metadata is not truncated');
    assert.equal(result.metadataPartial, false);
    assert.equal(result.metadata.Description.length, description.length);
});

test('WebP stream scanner signals a truncated capture so the caller can refetch', () => {
    const context = parserContext();
    const description = 'b'.repeat(80 * 1024);
    const tiff = Buffer.concat([
        Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]),
        Buffer.from([0x01, 0x00]),
        Buffer.from([0x0e, 0x01, 0x02, 0x00]),
        le32(description.length + 1),
        le32(26),
        le32(0),
        Buffer.from(`${description}\0`, 'latin1'),
    ]);
    const webp = makeWebp([riffChunk('EXIF', tiff)]);
    const scanner = context.createWebpMetadataStreamScanner({ maxMetadataBytes: 64 * 1024 });
    scanner.push(webp);
    const result = scanner.finish({ inputComplete: true });
    // 切り詰めた本文を確定させず、complete=false で全体取得へ回す。
    assert.equal(result.complete, false);
    assert.equal(result.metadataPartial, true);
    assert.equal(result.metadata.Description.length < description.length, true);

    // 背景側はヘッド取得（64KiB）とメタデータ取り込み（2MiB）を分けている。
    const background = fs.readFileSync(path.join(__dirname, '../../extension/background.js'), 'utf8');
    assert.match(background, /const MAX_WEBP_METADATA_BYTES = 2 \* 1024 \* 1024;/);
    assert.equal(
        (background.match(/maxMetadataBytes: MAX_WEBP_METADATA_BYTES/g) || []).length,
        4,
        'every WebP scanner uses the larger metadata cap'
    );
    assert.match(background, /const METADATA_WEBP_HEAD_BUDGET_BYTES = 64 \* 1024;/);
});
