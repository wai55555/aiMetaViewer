/*
 * 部分復号（サルベージ）が返す文字列の作り方。
 *
 * - 接頭辞の末尾で切れている数値は「確定したフィールド」として返さない。
 * - UTF-8 の妥当な範囲だけを復号する（過長形式・サロゲート・範囲外を弾く）。
 * - 復号は Latin-1 ではなく UTF-8（日本語が化けない）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const scannerSource = fs.readFileSync(path.join(REPO, 'extension/png_metadata_scanner.js'), 'utf8');

/**
 * 関数のソースを取り出す。正規表現リテラル内の `}` を数えないよう、本文は
 * 開始マーカーと次のマーカーの間をそのまま切り出す。
 * @param {string} startText
 * @param {string} endText
 * @returns {string}
 */
function sliceFunction(startText, endText) {
    const start = scannerSource.indexOf(startText);
    if (start < 0) throw new Error(`missing ${startText}`);
    const end = scannerSource.indexOf(endText, start + startText.length);
    if (end < 0) throw new Error(`missing ${endText}`);
    return scannerSource.slice(start, end);
}

const FUNCTION_SLICES = {
    readJsonStringEnd: () => sliceFunction('function readJsonStringEnd(', 'function readJsonValueEnd('),
    readJsonValueEnd: () => sliceFunction('function readJsonValueEnd(', 'function extractClosedJsonFields('),
    extractClosedJsonFields: () => sliceFunction('function extractClosedJsonFields(', '\n    /**'),
    utf8ValidPrefixLength: () => sliceFunction('function utf8ValidPrefixLength(', 'const MAX_SALVAGED_FIELDS'),
    decodeUtf8: () => sliceFunction('function decodeUtf8(', 'function findZero('),
};

function loadScannerHelpers(names, extra = '') {
    const parts = [
        'const MAX_SALVAGED_FIELDS = 20;',
        'const MAX_SALVAGED_FIELD_LENGTH = 4096;',
        ...names.map(name => {
            const slice = FUNCTION_SLICES[name];
            if (!slice) throw new Error(`no slice for ${name}`);
            return slice();
        }),
        extra,
    ];
    const context = vm.createContext({ String, Number, Array, Object, Math, Uint8Array, JSON, RegExp, Error });
    vm.runInContext(parts.join('\n'), context, { filename: 'scanner-helpers.js' });
    return context;
}

test('a number cut off by the end of the prefix is not reported as a field', () => {
    const context = loadScannerHelpers(['readJsonStringEnd', 'readJsonValueEnd', 'extractClosedJsonFields']);
    // 実際の値は 281234567890 だが、接頭辞は 28 で切れている。
    const cut = context.extractClosedJsonFields('{"prompt":"a fox","steps":28');
    assert.deepEqual(Array.from(cut, entry => entry.key), ['prompt']);

    // 区切り（カンマ）まで読めている場合は回収する。
    const delimited = context.extractClosedJsonFields('{"prompt":"a fox","steps":28,');
    const steps = Array.from(delimited).find(entry => entry.key === 'steps');
    assert.equal(steps && steps.value, '28');

    // 閉じ括弧の手前も同様。
    const closed = context.extractClosedJsonFields('{"prompt":"a fox","steps":28}');
    assert.equal(Array.from(closed).find(entry => entry.key === 'steps')?.value, '28');
});

test('the UTF-8 prefix stops at overlong forms, surrogates and out-of-range code points', () => {
    const context = loadScannerHelpers(['utf8ValidPrefixLength']);
    const bytes = (...values) => Uint8Array.from(values);

    // 妥当な 3 バイト文字（あ = E3 81 82）。
    assert.equal(context.utf8ValidPrefixLength(bytes(0xe3, 0x81, 0x82)), 3);
    // 過長形式（E0 80 80）。
    assert.equal(context.utf8ValidPrefixLength(bytes(0xe0, 0x80, 0x80)), 0);
    // サロゲート（ED A0 80）。
    assert.equal(context.utf8ValidPrefixLength(bytes(0xed, 0xa0, 0x80)), 0);
    // 4 バイトの過長形式（F0 8F BF BF）。
    assert.equal(context.utf8ValidPrefixLength(bytes(0xf0, 0x8f, 0xbf, 0xbf)), 0);
    // U+10FFFF 超（F4 90 80 80）。
    assert.equal(context.utf8ValidPrefixLength(bytes(0xf4, 0x90, 0x80, 0x80)), 0);
    // 妥当な 4 バイト文字（U+1F600 = F0 9F 98 80）。
    assert.equal(context.utf8ValidPrefixLength(bytes(0xf0, 0x9f, 0x98, 0x80)), 4);
    // 途中で切れた文字は手前まで。
    assert.equal(context.utf8ValidPrefixLength(bytes(0x61, 0xe3, 0x81)), 1);
});

test('the salvaged prefix is decoded as UTF-8', () => {
    const context = loadScannerHelpers(['decodeUtf8']);
    const encode = text => Uint8Array.from(Buffer.from(text, 'utf8'));
    assert.equal(context.decodeUtf8(encode('日本語のプロンプト')), '日本語のプロンプト');
    assert.equal(context.decodeUtf8(encode('a fox 🦊')), 'a fox 🦊');
    // 壊れた列は置換文字にして、例外は投げない。
    const broken = context.decodeUtf8(Uint8Array.from([0x61, 0xff, 0x62]));
    assert.equal(broken.startsWith('a'), true);
    assert.equal(broken.endsWith('b'), true);
    assert.equal(broken.length, 3);
});
