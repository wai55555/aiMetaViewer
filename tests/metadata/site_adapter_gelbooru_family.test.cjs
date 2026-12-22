/*
 * Gelbooru 系アダプター（サムネイル/サンプル → 原本の解決）とホスト一覧。
 *
 * 一覧ページのサムネイルは /thumbnails/<dir...>/thumbnail_<hash>.<ext>、
 * 大きい画像は /samples/<dir...>/sample_<hash>.<ext> で、原本は必ず
 * /images/<dir...>/<hash>.<ext>。ディレクトリの深さはサイトで異なる
 * （Gelbooru は 2 段、Safebooru は 1 段）ため、深さは保ったまま置き換える。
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

const MD5 = 'ecea571a6b0f251c6dade159a3da2018';
const SHA1 = 'f70536a5234203351f6c7d80e7dc61fa4bacf5f8';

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

function findAdapter(hostname) {
    const context = loadAdapters(hostname);
    return context.SiteAdapters.find(adapter => {
        try {
            return adapter.match() === true;
        } catch (error) {
            return false;
        }
    }) || null;
}

const imageStub = src => ({
    currentSrc: src,
    src,
    getAttribute: () => null,
    closest: () => null,
});

test('a listing thumbnail resolves to the original on the same image host', () => {
    const adapter = findAdapter('gelbooru.com');
    assert.ok(adapter, 'a Gelbooru-family adapter must match');
    assert.equal(adapter.ignoreSizeLimits, true, 'listing thumbnails are below the size limit');
    assert.equal(adapter.continueOnConfirmedEmpty, false, 'stops at the first existing candidate');
    assert.equal(adapter.isThumbnailUrl(`https://img4.gelbooru.com/thumbnails/ec/ea/thumbnail_${MD5}.jpg`), true);
    assert.equal(adapter.isThumbnailUrl(`https://img4.gelbooru.com/images/ec/ea/${MD5}.jpg`), false);
    assert.equal(adapter.isThumbnailUrl(`https://img4.gelbooru.com/thumbnails/${MD5}.jpg`), true);
    assert.equal(adapter.isThumbnailUrl(`https://example.test/thumbnails/ec/ea/thumbnail_${MD5}.jpg`), false);

    const candidates = adapter.resolve(imageStub(
        `https://img4.gelbooru.com/thumbnails/ec/ea/thumbnail_${MD5}.jpg`
    ));
    assert.deepEqual([...candidates], [
        // サムネイルの拡張子を第一候補にし、その後によくある原本の拡張子を試す。
        `https://img4.gelbooru.com/images/ec/ea/${MD5}.jpg`,
        `https://img4.gelbooru.com/images/ec/ea/${MD5}.png`,
        `https://img4.gelbooru.com/images/ec/ea/${MD5}.jpeg`,
        `https://img4.gelbooru.com/images/ec/ea/${MD5}.webp`,
        `https://img4.gelbooru.com/images/ec/ea/${MD5}.gif`,
    ]);
});

test('video posts resolve from list posters and video elements', () => {
    const adapter = findAdapter('gelbooru.com');
    assert.ok(adapter);
    assert.equal(typeof adapter.videoCandidates, 'function');
    assert.equal(typeof adapter.videoOriginal, 'function');
    const posterSrc = `https://img4.gelbooru.com/thumbnails/08/8d/thumbnail_${MD5}.jpg`;
    const poster = {
        tagName: 'IMG',
        currentSrc: posterSrc,
        src: posterSrc,
        title: `1girl animated video sound score:1 rating:general`,
        getAttribute: name => (name === 'title' ? poster.title : null),
        closest: () => null,
        querySelectorAll: () => [],
    };
    assert.deepEqual([...adapter.videoCandidates(poster)], [
        `https://img4.gelbooru.com/images/08/8d/${MD5}.mp4`,
        `https://img4.gelbooru.com/images/08/8d/${MD5}.webm`,
    ]);
    assert.equal(adapter.videoOriginal(poster), `https://img4.gelbooru.com/images/08/8d/${MD5}.mp4`);
    assert.equal(adapter.resolve(poster), null, 'video posters stay out of the image path');

    const imagePoster = {
        tagName: 'IMG',
        currentSrc: posterSrc,
        src: posterSrc,
        title: '1girl animated score:1 rating:general',
        getAttribute: name => (name === 'title' ? imagePoster.title : null),
        closest: () => null,
        querySelectorAll: () => [],
    };
    assert.deepEqual([...adapter.videoCandidates(imagePoster)], []);
    assert.ok(Array.isArray(adapter.resolve(imagePoster)), 'animated image posts still resolve as images');

    const sourceStub = src => ({ getAttribute: name => (name === 'src' ? src : null), src });
    const video = {
        tagName: 'VIDEO',
        currentSrc: '',
        src: '',
        getAttribute: () => null,
        querySelectorAll: selector => (selector === 'source[src]'
            ? [sourceStub(`https://img4.gelbooru.com/images/08/8d/${MD5}.mp4`),
                sourceStub(`https://img4.gelbooru.com/images/08/8d/${MD5}.webm`)]
            : []),
    };
    assert.deepEqual([...adapter.videoCandidates(video)], [
        `https://img4.gelbooru.com/images/08/8d/${MD5}.mp4`,
        `https://img4.gelbooru.com/images/08/8d/${MD5}.webm`,
    ]);
    assert.equal(adapter.videoOriginal(video), `https://img4.gelbooru.com/images/08/8d/${MD5}.mp4`);
});

test('the sample path keeps the single-level directory of Safebooru', () => {
    const adapter = findAdapter('safebooru.org');
    const candidates = adapter.resolve(imageStub(
        `https://safebooru.org/samples/605/sample_${SHA1}.jpg?7366120`
    ));
    assert.equal(candidates[0], `https://safebooru.org/images/605/${SHA1}.jpg`);
    assert.equal(candidates[1], `https://safebooru.org/images/605/${SHA1}.png`);
});

test('a post page image is already the original and is left untouched', () => {
    for (const host of ['gelbooru.com', 'rule34.xxx', 'xbooru.com', 'safebooru.org']) {
        const adapter = findAdapter(host);
        assert.ok(adapter, `${host} must be handled`);
        assert.equal(adapter.resolve(imageStub(`https://img.example.test/images/ec/ea/${MD5}.jpeg`)), null);
        assert.equal(adapter.resolve(imageStub('https://gelbooru.com/layout/gelbooru-logo.svg')), null);
    }
});

test('Danbooru proper and its mirror reuse the Danbooru-family resolver', () => {
    for (const host of ['danbooru.donmai.us', 'safebooru.donmai.us']) {
        const adapter = findAdapter(host);
        assert.ok(adapter, `${host} must be handled`);
        const candidates = adapter.resolve(imageStub(`https://cdn.donmai.us/180x180/44/40/${MD5}.jpg`));
        assert.deepEqual([...candidates], [
            `https://cdn.donmai.us/original/44/40/${MD5}.jpg`,
            `https://cdn.donmai.us/original/44/40/${MD5}.png`,
            `https://cdn.donmai.us/original/44/40/${MD5}.webp`,
        ]);
    }
});

test('adapters.js is injected on the supported booru hosts', () => {
    const matches = manifest.content_scripts[0].matches;
    assert.ok(matches.includes('adapters.js') === false, 'matches only holds patterns');
    for (const pattern of ['*://*.donmai.us/*', '*://*.gelbooru.com/*', '*://*.safebooru.org/*',
        '*://*.rule34.xxx/*', '*://*.xbooru.com/*']) {
        assert.ok(matches.includes(pattern), `${pattern} must be in the adapters content script`);
    }
    assert.ok(manifest.content_scripts[0].js.includes('adapters.js'));
});
