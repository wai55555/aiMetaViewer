const test = require('node:test');
const assert = require('node:assert/strict');
const { loadParserContext, tiffWithTags } = require('./phase3_helpers.cjs');

test('EXIF Software is harvested and does not change existing tags', () => {
    const context = loadParserContext();
    const tiff = tiffWithTags({
        software: 'AI Generator 1.0',
        description: 'description',
        userComment: '{"prompt":"user comment","steps":20}',
    });
    const metadata = context.extractExifPayload(tiff);
    assert.equal(metadata.parserState, 'resolved');
    assert.equal(metadata.Software, 'AI Generator 1.0');
    assert.equal(metadata.Description, 'description');
    assert.equal(metadata.parameters, '{"prompt":"user comment","steps":20}');
});

test('a free-text UserComment is not treated as generation parameters', () => {
    const context = loadParserContext();
    const metadata = context.extractExifPayload(tiffWithTags({ userComment: 'family photo' }));
    assert.equal(metadata.parameters, undefined);
    // 値は捨てずに UserComment として残す（分類器では未分類の来歴）。
    assert.equal(metadata.UserComment, 'family photo');

    // 生成記録の様式に当たる自由記述は parameters として残る。
    const a1111 = context.extractExifPayload(tiffWithTags({
        userComment: 'a prompt\nNegative prompt: no\nSteps: 20, Sampler: Euler a',
    }));
    assert.match(String(a1111.parameters || ''), /Steps: 20/);
});

test('EXIF Software accepts up to 256 bytes and rejects longer values', () => {
    const context = loadParserContext();
    const accepted = context.extractExifPayload(tiffWithTags({ software: 'x'.repeat(256) }));
    assert.equal(accepted.parserState, 'resolved');
    assert.equal(accepted.Software, 'x'.repeat(256));

    const rejected = context.extractExifPayload(tiffWithTags({ software: 'x'.repeat(257) }));
    assert.equal(rejected.parserState, 'empty-confirmed');
    assert.equal(rejected.Software, undefined);
});

test('EXIF Software supports both TIFF byte orders', () => {
    const context = loadParserContext();
    for (const littleEndian of [true, false]) {
        const metadata = context.extractExifPayload(tiffWithTags({
            software: 'ComfyUI',
            littleEndian,
        }));
        assert.equal(metadata.Software, 'ComfyUI');
    }
});

/*
 * next-IFD 欄が省略され、値データがその位置に置かれている EXIF（実在する書き出し例）。
 * 範囲外を指すディレクトリポインタは「終端」として扱い、metadataPartial にしない。
 */
test('an EXIF with a missing next-IFD pointer still resolves completely', () => {
    const { loadParserContext } = require('./phase3_helpers.cjs');
    const context = loadParserContext();

    // TIFF(BE) / IFD0(1 entry: ExifIFD ptr=26) / ExifIFD(1 entry: UserComment @40)
    // UserComment の値が next-IFD 欄（offset 40）に重なっている。
    const comment = Buffer.concat([
        Buffer.from('UNICODE\u0000', 'latin1'),
        Buffer.from('Steps: 8, Seed: 1', 'utf16le').swap16(),
    ]);
    const valueOffset = 40;
    const header = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
    const ifd0 = Buffer.from([0x00, 0x01, 0x87, 0x69, 0x00, 0x04, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x1a, 0x00, 0x00, 0x00, 0x00]);
    const exifIfd = Buffer.alloc(2 + 12);
    exifIfd.writeUInt16BE(1, 0);
    exifIfd.writeUInt16BE(0x9286, 2);            // UserComment
    exifIfd.writeUInt16BE(7, 4);                 // UNDEFINED
    exifIfd.writeUInt32BE(comment.length, 6);
    exifIfd.writeUInt32BE(valueOffset, 10);
    const payload = Buffer.concat([header, ifd0, exifIfd, comment]);

    const result = context.extractExifPayload(new Uint8Array(payload), {
        allowExifPrefix: true,
        declaredLength: payload.length,
    });
    assert.equal(result.parserState, 'resolved');
    assert.equal(result.metadataPartial, undefined, 'a bogus next-IFD pointer is not truncation');
    assert.match(String(result.parameters || ''), /Steps: 8/);
});
