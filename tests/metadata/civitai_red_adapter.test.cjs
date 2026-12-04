/*
 * civitai.red（civitai.com のミラー）対応。
 *
 * ミラーは同じ Next.js アプリを中継しているので、アダプターの判定をページの
 * ドメインだけ広げれば足りる。画像 CDN の候補（image-b1/b2.civitai.com）と
 * 深掘りスキャンの構造は本家と共通のまま。API は「今見ている origin」に投げる
 * （civitai.com が使えない環境でもダウンロード URL を解決できるように）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const extensionDir = path.join(REPO, 'extension');
const adaptersSource = fs.readFileSync(path.join(extensionDir, 'adapters.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');

/** adapters.js を最小限の環境で読み込み、Civitai アダプターを取り出す。 */
function loadAdapters(href, title = 'Civitai - model') {
    const url = new URL(href);
    const context = {
        console,
        URL,
        WeakMap,
        Map,
        Set,
        Object,
        Array,
        String,
        Number,
        Boolean,
        JSON,
        RegExp,
        Error,
        Date,
        Math,
        setTimeout,
        clearTimeout,
        location: url,
        document: {
            title,
            getElementById: () => null,
            querySelectorAll: () => [],
            querySelector: () => null,
            addEventListener: () => {},
        },
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(adaptersSource, context, { filename: 'adapters.js' });
    const adapters = context.SiteAdapters;
    const civitai = adapters.find(adapter => {
        if (typeof adapter.match !== 'function') return false;
        try {
            return adapter.match() === true;
        } catch (error) {
            return false;
        }
    });
    return { context, adapters, civitai };
}

test('the civitai adapter matches the mirror as well as the original', () => {
    for (const host of ['civitai.com', 'www.civitai.com', 'civitai.red', 'www.civitai.red', 'foo.civitai.red']) {
        const { civitai } = loadAdapters(`https://${host}/models/123/example`);
        assert.ok(civitai, `${host} must use the Civitai adapter`);
        assert.ok(civitai.deepScan, `${host} must share the Civitai deep scan`);
    }
});

test('the adapter does not match lookalike hosts', () => {
    for (const host of ['notcivitai.com', 'civitai.com.evil.test', 'civitai.red.example.com', 'civitai.org']) {
        const { civitai } = loadAdapters(`https://${host}/models/123/example`, 'some gallery');
        assert.equal(civitai, undefined, `${host} must not use the Civitai adapter`);
    }
});

test('civitai.red pages keep the original image CDN candidates', () => {
    const { civitai } = loadAdapters('https://civitai.red/images/123');
    const uuid = '9daebb64-42ff-4292-9f25-6dfe8de3a665';
    const img = { src: `https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${uuid}/width=450/image.jpeg` };
    // vm コンテキストの Array は別 realm なので、ローカルの配列へ写して比較する。
    assert.deepEqual([...civitai.resolve(img)], [
        `https://image-b2.civitai.com/file/civitai-media-cache/${uuid}/original`,
        `https://image-b1.civitai.com/file/civitai-media-cache/${uuid}/original`,
        `https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${uuid}/image.jpeg`,
    ]);
});

test('the model download API follows the current mirror origin', () => {
    const onMirror = loadAdapters('https://civitai.red/models/123/example');
    assert.equal(onMirror.context.civitaiApiOrigin(), 'https://civitai.red');

    const onOriginal = loadAdapters('https://civitai.com/models/123/example');
    assert.equal(onOriginal.context.civitaiApiOrigin(), 'https://civitai.com');

    // 未知のホストでは本家にフォールバックする。
    const onOther = loadAdapters('https://example.test/models/123');
    assert.equal(onOther.context.civitaiApiOrigin(), 'https://civitai.com');
});

test('the conditional content-script entry covers civitai.red', () => {
    const always = manifest.content_scripts.find(entry => entry.matches.includes('<all_urls>'));
    const conditional = manifest.content_scripts.find(entry => entry !== always);
    assert.deepEqual(conditional.js, ['adapters.js']);
    for (const pattern of ['*://civitai.com/*', '*://*.civitai.com/*', '*://civitai.red/*', '*://*.civitai.red/*']) {
        assert.ok(conditional.matches.includes(pattern), `${pattern} must be declared`);
    }
    // 常駐スクリプト側の条件分岐もミラーを見る。
    assert.equal(
        (contentSource.match(/civitai\\\.\(\?:com\|red\)\$\/i\.test\(window\.location\.hostname\)/g) || []).length,
        2,
        'both content.js civitai checks accept the mirror'
    );
});

test('the range-request exemption treats civitai.red like civitai.com', () => {
    // background.js は SW 専用で読み込めないため、判定関数の定義を直接確かめる。
    assert.match(backgroundSource, /static isCivitaiHostname\(hostname\) \{/);
    assert.match(backgroundSource, /lower === 'civitai\.com' \|\| lower\.endsWith\('\.civitai\.com'\)/);
    assert.match(backgroundSource, /lower === 'civitai\.red' \|\| lower\.endsWith\('\.civitai\.red'\)/);
    assert.match(backgroundSource, /CivitaiDomainManager\.isCivitaiHostname\(domain\)/);
    // API ダウンロード URL の検出も両ドメインを見る。
    assert.match(backgroundSource, /civitai\\\.\(\?:com\|red\)\\\/api\\\/download\\\/models\\\//);
});
