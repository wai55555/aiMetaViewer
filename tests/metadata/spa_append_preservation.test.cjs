/*
 * 一覧を継ぎ足す SPA（autopagerize 等）で URL だけが変わったときに、
 * 解析済みの画像まで再解析されないこと。
 *
 * - URL 変化では、DOM に残っていて解析時の URL のままの要素は processed と
 *   バッジを保持する
 * - DOM から外れた要素・画像が差し替わった不整合な要素だけを後始末する
 * - 要素が入れ替わる真の SPA 遷移では従来どおりキューとバッジを全部後始末する
 * - DOM 内で親が付け替わっただけの要素は cleanupRemovedImage で消さない
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');

function sliceFunction(name) {
    const start = contentSource.indexOf(`function ${name}(`);
    assert.ok(start > 0, `${name} is present`);
    let depth = 0;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') {
            depth -= 1;
            if (depth === 0) return contentSource.slice(start, index + 1);
        }
    }
    throw new Error(`${name} is not closed`);
}

function makeImg({ src = 'https://cdn.donmai.us/180x180/aa/bb/' + 'a'.repeat(32) + '.jpg', connected = true, currentSrc = '' } = {}) {
    return {
        tagName: 'IMG',
        src,
        currentSrc,
        isConnected: connected,
        getAttribute: () => null,
        closest: () => null,
        querySelectorAll: () => [],
    };
}

function loadSpaHarness() {
    const state = {
        badgesRemoved: [],
        resetCalls: [],
        observed: [],
        cancelledVideos: [],
        timers: [],
    };
    const processedImages = new Map();
    const imageAnalyzedSources = new Map();
    const videoSelectedSources = new Map();
    const videoAnalyzedSources = new Map();
    const domImages = [];
    const context = {
        console,
        Map,
        Set,
        WeakMap,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Error,
        Date,
        JSON,
        Promise,
        processedImages,
        imageAnalyzedSources,
        videoSelectedSources,
        videoAnalyzedSources,
        debugLog: () => {},
        logImageDiagnostic: () => {},
        removeBadge: element => { state.badgesRemoved.push(element); },
        cancelVideoElement: element => { state.cancelledVideos.push(element); },
        cancelActiveAnalysis: () => {},
        activeImageRequests: new Set(),
        cleanupVideoElement: element => {
            videoSelectedSources.delete(element);
            videoAnalyzedSources.delete(element);
        },
        videoMetadataIntersectionObserver: { unobserve: () => {}, observe: () => {} },
        viewportAnalysisQueue: {
            running: new Map(),
            observer: { observe: img => state.observed.push(img), unobserve: () => {} },
            resetForNavigation: reason => { state.resetCalls.push(reason); },
            cancel: () => {},
        },
        document: {
            title: '',
            querySelectorAll: selector => {
                if (selector === 'img') return domImages;
                return [{ remove: () => { state.badgesRemoved.push('badge-node'); } }];
            },
        },
        window: { location: { hostname: 'danbooru.donmai.us', href: 'https://danbooru.donmai.us/posts' } },
        setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return state.timers.length; },
        clearTimeout: () => {},
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(
        `${sliceFunction('getCurrentImageSource')}\n${sliceFunction('pruneProcessedImagesAfterUrlChange')}\n`
        + `${sliceFunction('handleSpaUrlChange')}\n${sliceFunction('cleanupRemovedImage')}\n`
        + 'globalThis.__spa = { handleSpaUrlChange, cleanupRemovedImage, pruneProcessedImagesAfterUrlChange };',
        context,
        { filename: 'spa-handler.js' },
    );
    return { context, state, domImages, processedImages, imageAnalyzedSources, videoSelectedSources, videoAnalyzedSources };
}

function markProcessed(harness, img, recordedSource = img.currentSrc || img.src) {
    harness.processedImages.set(img, { badge: { id: 'badge' } });
    harness.imageAnalyzedSources.set(img, recordedSource);
    if (!harness.domImages.includes(img)) harness.domImages.push(img);
}

test('a URL change from appended pages keeps processed images and badges', () => {
    const harness = loadSpaHarness();
    const kept = makeImg();
    markProcessed(harness, kept);
    const fresh = makeImg({ src: 'https://cdn.donmai.us/180x180/cc/dd/' + 'b'.repeat(32) + '.jpg' });
    harness.domImages.push(fresh);

    harness.context.__spa.handleSpaUrlChange(
        'https://danbooru.donmai.us/posts?tags=cat&page=2',
        'https://danbooru.donmai.us/posts?tags=cat&page=1',
    );

    assert.equal(harness.processedImages.has(kept), true, 'the processed image stays processed');
    assert.deepEqual(harness.state.badgesRemoved, [], 'its badge is not removed');
    assert.deepEqual(harness.state.resetCalls, [], 'the analysis queue is not reset');
    assert.equal(harness.state.observed.includes(kept), false, 'the processed image is not re-observed');
    assert.equal(harness.state.observed.includes(fresh), true, 'unprocessed images are still observed');
});

test('an element removed from the DOM is cleared on the URL change', () => {
    const harness = loadSpaHarness();
    const removed = makeImg({ connected: false });
    markProcessed(harness, removed);
    harness.domImages.length = 0;
    harness.domImages.push(makeImg({ src: 'https://cdn.donmai.us/180x180/ee/ff/' + 'c'.repeat(32) + '.jpg' }));

    harness.context.__spa.handleSpaUrlChange('https://danbooru.donmai.us/posts/2', 'https://danbooru.donmai.us/posts/1');

    assert.equal(harness.processedImages.has(removed), false, 'the removed element loses its processed marker');
    assert.ok(harness.state.badgesRemoved.includes(removed), 'its badge is removed');
    assert.deepEqual(harness.state.resetCalls, ['spa-url-change'], 'a real navigation still resets the queue');
});

test('a processed element whose image was swapped is treated as inconsistent', () => {
    const harness = loadSpaHarness();
    const swapped = makeImg();
    markProcessed(harness, swapped, 'https://cdn.donmai.us/original/aa/bb/' + 'a'.repeat(32) + '.png');

    harness.context.__spa.handleSpaUrlChange('https://danbooru.donmai.us/posts/2', 'https://danbooru.donmai.us/posts/1');

    assert.equal(harness.processedImages.has(swapped), false, 'the stale marker is dropped');
    assert.ok(harness.state.badgesRemoved.includes(swapped), 'the stale badge is removed');
    assert.deepEqual(harness.state.resetCalls, ['spa-url-change']);
});

test('a real SPA transition still clears everything and re-observes images', () => {
    const harness = loadSpaHarness();
    const oldImg = makeImg({ connected: false });
    markProcessed(harness, oldImg);
    const newImg = makeImg({ src: 'https://cdn.donmai.us/180x180/11/22/' + 'd'.repeat(32) + '.jpg' });
    harness.domImages.length = 0;
    harness.domImages.push(newImg);

    harness.context.__spa.handleSpaUrlChange('https://danbooru.donmai.us/posts/2', 'https://danbooru.donmai.us/posts/1');

    assert.equal(harness.processedImages.size, 0);
    assert.deepEqual(harness.state.resetCalls, ['spa-url-change']);
    assert.ok(harness.state.observed.includes(newImg), 'the new page images are observed');
    assert.ok(harness.state.badgesRemoved.includes('badge-node'), 'the old badges in the DOM are removed');
});

test('videos still in the DOM are preserved while removed ones are cancelled', () => {
    const harness = loadSpaHarness();
    const keptImg = makeImg();
    markProcessed(harness, keptImg);
    const keptVideo = { tagName: 'VIDEO', isConnected: true };
    const removedVideo = { tagName: 'VIDEO', isConnected: false };
    harness.videoSelectedSources.set(keptVideo, 'https://example.test/a.mp4');
    harness.videoSelectedSources.set(removedVideo, 'https://example.test/b.mp4');
    harness.videoAnalyzedSources.set(keptVideo, 'https://example.test/a.mp4');

    harness.context.__spa.handleSpaUrlChange('https://danbooru.donmai.us/posts?page=2', 'https://danbooru.donmai.us/posts?page=1');

    assert.deepEqual(harness.state.cancelledVideos, [removedVideo], 'only the removed video is cancelled');
    assert.equal(harness.videoAnalyzedSources.has(keptVideo), true, 'the remaining video keeps its state');
    assert.equal(harness.videoSelectedSources.has(keptVideo), true, 'the remaining video stays selected');
});

test('a DOM move (still connected) does not clear the processed state', () => {
    const harness = loadSpaHarness();
    const moved = makeImg({ connected: true });
    harness.processedImages.set(moved, { badge: { id: 'badge' } });
    harness.imageAnalyzedSources.set(moved, moved.src);

    harness.context.__spa.cleanupRemovedImage(moved);

    assert.equal(harness.processedImages.has(moved), true, 'the moved image stays processed');
    assert.deepEqual(harness.state.badgesRemoved, [], 'its badge is not removed');
});

test('a disconnected image is cleaned up as before', () => {
    const harness = loadSpaHarness();
    const gone = makeImg({ connected: false });
    harness.processedImages.set(gone, { badge: { id: 'badge' } });
    harness.imageAnalyzedSources.set(gone, gone.src);

    harness.context.__spa.cleanupRemovedImage(gone);

    assert.equal(harness.processedImages.has(gone), false, 'the removed image loses its marker');
    assert.ok(harness.state.badgesRemoved.includes(gone), 'its badge is removed');
});
