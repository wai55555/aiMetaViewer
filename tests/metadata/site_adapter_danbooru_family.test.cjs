/*
 * Danbooru 2.x 系アダプター（サムネイル→原本の解決）。
 *
 * 一覧ページのサムネイルは cdn.<host>/180x180/<xx>/<yy>/<md5>.jpg で、原本の拡張子が
 * URL に現れない。投稿ページには画像コンテナの data-file-url があるので、そちらは
 * 属性 1 読みで確定する。サムネイルしか無い場合は md5 から original の候補を作り、
 * メタデータを保持し得る PNG を先頭に置く。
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
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));

/** 画像要素のスタブ（closest は data-file-url を持つ祖先だけ返す）。 */
function imageStub({ src = '', fileUrl = null, holderSrc = null } = {}) {
    const holder = fileUrl == null
        ? null
        : { getAttribute: name => (name === 'data-file-url' ? fileUrl : null) };
    return {
        currentSrc: src,
        src,
        _holderSrc: holderSrc,
        getAttribute: name => (name === 'data-file-url' ? fileUrl : null),
        closest: selector => (selector === '[data-file-url]' ? holder : null),
    };
}

function loadAdapters(hostname) {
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
        location: { hostname, href: `https://${hostname}/`, origin: `https://${hostname}` },
        document: {
            title: '',
            getElementById: () => null,
            querySelectorAll: () => [],
            querySelector: () => null,
            addEventListener: () => {},
        },
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(adaptersSource, context, { filename: 'adapters.js' });
    return context;
}

function findAdapter(context) {
    return context.SiteAdapters.find(adapter => {
        try {
            return adapter.match() === true;
        } catch (error) {
            return false;
        }
    }) || null;
}

const MD5 = '1c46b500dc3e77d06adbad817b431975';

test('the list thumbnail resolves to original candidates on the same CDN', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    assert.ok(adapter, 'a Danbooru-family adapter must match');

    const thumb = `https://cdn.example-cdn.test/180x180/1c/46/${MD5}.jpg`;
    const candidates = adapter.resolve(imageStub({ src: thumb }));
    assert.deepEqual([...candidates], [
        `https://cdn.example-cdn.test/original/1c/46/${MD5}.png`,
        `https://cdn.example-cdn.test/original/1c/46/${MD5}.jpg`,
        `https://cdn.example-cdn.test/original/1c/46/${MD5}.webp`,
    ]);
});

test('a post page resolves from the container attribute without any derivation', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    const original = `https://cdn.example-cdn.test/original/33/9a/339ad0b21aaf1c8d2cdd9c2ed3ca24e7.jpg`;
    const resolved = adapter.resolve(imageStub({
        src: `https://cdn.example-cdn.test/sample/33/9a/sample-339ad0b21aaf1c8d2cdd9c2ed3ca24e7.jpg`,
        fileUrl: original,
    }));
    assert.equal(resolved, original);
});

test('the sample and preview paths are understood as thumbnails', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    for (const src of [
        `https://cdn.example-cdn.test/sample/1c/46/sample-${MD5}.jpg`,
        `https://cdn.example-cdn.test/inline-preview/1c/46/${MD5}.jpg`,
    ]) {
        const candidates = adapter.resolve(imageStub({ src }));
        assert.ok(Array.isArray(candidates), `${src} must resolve`);
        assert.equal(candidates[0], `https://cdn.example-cdn.test/original/1c/46/${MD5}.png`);
    }
});

test('unrelated image URLs stay unresolved', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    for (const src of [
        'https://cdn.example-cdn.test/180x180/zz/yy/not-a-hash.jpg',
        'https://example.test/photo.png',
        '',
    ]) {
        assert.equal(adapter.resolve(imageStub({ src })), null, `${src} must not resolve`);
    }
});

test('the adapter only matches its own hosts and opts out of the size gate', () => {
    const onSite = findAdapter(loadAdapters('aibooru.online'));
    assert.ok(onSite);
    assert.equal(onSite.ignoreSizeLimits, true, 'thumbnails are the entry point');

    for (const host of ['example.test', 'aibooru.online.evil.test', 'notaibooru.online']) {
        assert.equal(findAdapter(loadAdapters(host)), null, `${host} must not match`);
    }
});

test('content.js honours ignoreSizeLimits for adapter-resolved thumbnails', () => {
    assert.match(contentSource, /const adapterIgnoresSizeLimits = false;|let adapterIgnoresSizeLimits = false;/);
    assert.match(contentSource, /if \(adapter\.ignoreSizeLimits === true\) adapterIgnoresSizeLimits = true;/);
    assert.match(contentSource, /!adapterIgnoresSizeLimits && isLinkedImage &&/);
    assert.match(contentSource, /!adapterIgnoresSizeLimits && !isLinkedImage && pixelCount/);
});

test('the content script is declared for the site', () => {
    const always = manifest.content_scripts.find(entry => entry.matches.includes('<all_urls>'));
    const conditional = manifest.content_scripts.find(entry => entry !== always);
    assert.ok(conditional.matches.includes('*://aibooru.online/*'));
    assert.ok(conditional.matches.includes('*://*.aibooru.online/*'));
    assert.deepEqual(conditional.js, ['adapters.js']);
});

test('the adapter paces automatic analysis of gallery thumbnails', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    assert.equal(adapter.requestIntervalMs, 300, 'starts are spaced instead of bursting');

    // content.js は宣言された間隔で開始をずらし、hover は通さない。
    assert.match(contentSource, /function siteRequestIntervalMs\(\)/);
    assert.match(contentSource, /const interval = siteRequestIntervalMs\(\);/);
    assert.match(contentSource, /this\.pacingTimer = setTimeout\(\(\) => \{/);
    // 間隔の判定はアダプターの宣言だけを見る（= 汎用フォールバックには効かない）。
    assert.match(contentSource, /const interval = Number\(adapter\.requestIntervalMs\);/);
});
