/*
 * 一覧を継ぎ足す SPA（autopagerize 等）で URL だけが変わったときに、
 * 解析済みの画像・動画まで再解析されないこと。
 *
 * - URL 変化では、DOM に残っていて解析時の URL のままの要素は processed と
 *   バッジを保持する
 * - DOM から外れた要素・画像が差し替わった不整合な要素だけを後始末する
 * - 要素が入れ替わる真の SPA 遷移では従来どおりキューとバッジを全部後始末する
 * - DOM 内で親が付け替わっただけの要素は cleanupRemovedImage で消さない
 * - 動画は解析済み画像の有無に依存せず、要素単位で保持／後始末する
 * - 記録ソースが無い要素は、種別ごとの現在 URL で同一性を確認できたときだけ残す
 * - 落とした要素の解析中バッジとキュー／実行中の解析も片付ける
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');

function sliceFunctionFrom(source, name) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start > 0, `${name} is present`);
    let depth = 0;
    for (let index = source.indexOf('{', start); index < source.length; index += 1) {
        if (source[index] === '{') depth += 1;
        else if (source[index] === '}') {
            depth -= 1;
            if (depth === 0) return source.slice(start, index + 1);
        }
    }
    throw new Error(`${name} is not closed`);
}

function sliceFunction(name) {
    return sliceFunctionFrom(contentSource, name);
}

function makeImg({ src = 'https://cdn.donmai.us/180x180/aa/bb/' + 'a'.repeat(32) + '.jpg', connected = true, currentSrc = '', srcset = null, anchor = null, picture = null } = {}) {
    const img = {
        tagName: 'IMG',
        src,
        srcset,
        currentSrc,
        isConnected: connected,
        getAttribute: name => {
            if (name === 'src') return img.src;
            if (name === 'srcset') return img.srcset;
            return null;
        },
        closest: selector => {
            if (selector === 'picture') return picture;
            if (selector === 'a[href]') return anchor;
            return null;
        },
        querySelectorAll: () => [],
    };
    return img;
}

function makeVideo({ src = 'https://example.test/a.mp4', connected = true } = {}) {
    return {
        tagName: 'VIDEO',
        src,
        currentSrc: src,
        isConnected: connected,
        closest: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
    };
}

function makeVideoLinkedImg(anchorHref, { connected = true } = {}) {
    return {
        tagName: 'IMG',
        src: 'https://cdn.example.test/thumb.jpg',
        currentSrc: '',
        isConnected: connected,
        getAttribute: () => null,
        closest: selector => (selector === 'a[href]' ? { href: anchorHref, type: 'video/mp4' } : null),
        querySelectorAll: () => [],
    };
}

function makeAnchor(href, { connected = true } = {}) {
    return {
        tagName: 'A',
        href,
        isConnected: connected,
        getAttribute: () => href,
        closest: () => null,
        querySelectorAll: () => [],
    };
}

function loadSpaHarness() {
    const state = {
        badgesRemoved: [],
        analyzingBadgesCleared: [],
        resetCalls: [],
        observed: [],
        cancelledVideos: [],
        cleanedVideos: [],
        queueCancels: [],
        activeCancels: [],
        videoObserved: [],
        videoUnobserved: [],
        positionUpdates: [],
        selectors: [],
        logs: [],
        timers: [],
        badgeNodes: [],
    };
    state.badgeNodes.push({ remove: () => { state.badgesRemoved.push('badge-node'); } });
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
        URL,
        processedImages,
        imageAnalyzedSources,
        imageCandidatePermanentFailures: new WeakMap(),
        videoSelectedSources,
        videoAnalyzedSources,
        debugLog: (...args) => { state.logs.push(args.map(String).join(' ')); },
        logImageDiagnostic: () => {},
        removeBadge: element => { state.badgesRemoved.push(element); },
        clearImageAnalyzingBadge: element => { state.analyzingBadgesCleared.push(element); },
        cancelVideoElement: element => { state.cancelledVideos.push(element); },
        cancelActiveAnalysis: (element, reason) => { state.activeCancels.push({ element, reason }); },
        activeImageRequests: new Set(),
        cleanupVideoElement: element => {
            state.cancelledVideos.push(element);
            state.cleanedVideos.push(element);
            state.badgesRemoved.push(element);
            videoSelectedSources.delete(element);
            videoAnalyzedSources.delete(element);
            processedImages.delete(element);
            imageAnalyzedSources.delete(element);
        },
        videoMetadataIntersectionObserver: {
            observe: element => { state.videoObserved.push(element); },
            unobserve: element => { state.videoUnobserved.push(element); },
        },
        viewportAnalysisQueue: {
            running: new Map(),
            pending: new Map(),
            observer: { observe: img => state.observed.push(img), unobserve: () => {} },
            resetForNavigation: reason => { state.resetCalls.push(reason); },
            cancel: (element, reason) => { state.queueCancels.push({ element, reason }); },
        },
        document: {
            title: '',
            baseURI: 'https://example.test/',
            querySelectorAll: selector => {
                state.selectors.push(selector);
                if (selector === 'img') return domImages;
                if (selector === '.ai-meta-badge, .ai-meta-badge-analyzing') return state.badgeNodes;
                // 想定外のセレクタ（typo 含む）はノードを返さない。
                return [];
            },
        },
        window: { location: { hostname: 'example.test', href: 'https://example.test/posts' } },
        setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return state.timers.length; },
        clearTimeout: () => {},
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(
        [
            'getCurrentImageSource',
            'getSafeUrlId',
            'parseSrcsetCandidates',
            'getSrcsetCandidateKey',
            'getPictureElement',
            'normalizeIdentityUrl',
            'hashIdentityUrl',
            'getCandidateHashesFromSrcset',
            'normalizePictureAttribute',
            'getPictureSourceDescriptor',
            'isCandidateSetSubset',
            'isCandidateSetEquivalent',
            'getImageSourceIdentity',
            'parseImageIdentity',
            'isSameParsedImageIdentity',
            'isSameImageIdentity',
            'isVideoMetadataUrl',
            'getVideoLinkedAnchor',
            'getAdapterVideoCandidates',
            'getAdapterVideoOriginal',
            'getVideoMetadataSource',
            'isProcessedElementConsistentAfterUrlChange',
            'pruneProcessedImagesAfterUrlChange',
            'handleSpaUrlChange',
            'cleanupRemovedImage',
            'clearImageCandidateFailures',
        ].map(sliceFunction).join('\n')
        + '\nglobalThis.__spa = { handleSpaUrlChange, cleanupRemovedImage, pruneProcessedImagesAfterUrlChange, getImageSourceIdentity, isProcessedElementConsistentAfterUrlChange, getVideoMetadataSource };',
        context,
        { filename: 'spa-handler.js' },
    );
    return { context, state, domImages, processedImages, imageAnalyzedSources, videoSelectedSources, videoAnalyzedSources };
}

function markProcessed(harness, img, recordedSource) {
    harness.processedImages.set(img, { badge: { id: 'badge' } });
    const source = recordedSource === undefined
        ? harness.context.__spa.getImageSourceIdentity(img)
        : recordedSource;
    if (source !== null) harness.imageAnalyzedSources.set(img, source);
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
    assert.equal(
        harness.state.selectors.includes('.ai-meta-badge, .ai-meta-badge-analyzing'),
        false,
        'the badge sweep is skipped while elements are preserved',
    );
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
    markProcessed(harness, swapped);
    swapped.src = 'https://cdn.donmai.us/original/aa/bb/' + 'a'.repeat(32) + '.png';

    harness.context.__spa.handleSpaUrlChange('https://danbooru.donmai.us/posts/2', 'https://danbooru.donmai.us/posts/1');

    assert.equal(harness.processedImages.has(swapped), false, 'the stale marker is dropped');
    assert.ok(harness.state.badgesRemoved.includes(swapped), 'the stale badge is removed');
    assert.deepEqual(harness.state.resetCalls, ['spa-url-change']);
});

test('a srcset candidate switch keeps processed and confirmed-empty images', () => {
    const harness = loadSpaHarness();
    const resolved = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/a-1x.jpg',
    });
    markProcessed(harness, resolved);
    const negative = makeImg({
        src: 'https://cdn.example.test/fallback-b.jpg',
        srcset: 'https://cdn.example.test/b-1x.jpg 1x, https://cdn.example.test/b-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/b-1x.jpg',
    });
    harness.processedImages.set(negative, null);
    harness.imageAnalyzedSources.set(negative, harness.context.__spa.getImageSourceIdentity(negative));
    harness.domImages.push(negative);

    resolved.currentSrc = 'https://cdn.example.test/a-2x.jpg';
    negative.currentSrc = 'https://cdn.example.test/b-2x.jpg';
    harness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');

    assert.equal(harness.processedImages.has(resolved), true, 'the resolved image stays processed');
    assert.equal(harness.processedImages.has(negative), true, 'the confirmed-empty marker stays processed');
    assert.deepEqual(harness.state.resetCalls, [], 'the queue is not reset');
    assert.deepEqual(harness.state.badgesRemoved, [], 'no badge is removed');
    assert.equal(harness.state.observed.includes(resolved), false, 'the resolved image is not re-observed');
    assert.equal(harness.state.observed.includes(negative), false, 'the negative image is not re-observed');
});

test('replacing the displayed image candidates still drops the marker', () => {
    const harness = loadSpaHarness();
    const swapped = makeImg({
        src: 'https://cdn.example.test/old.jpg',
        srcset: 'https://cdn.example.test/old-1x.jpg 1x, https://cdn.example.test/old-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/old-1x.jpg',
    });
    markProcessed(harness, swapped);
    swapped.srcset = 'https://cdn.example.test/other-1x.jpg 1x, https://cdn.example.test/other-2x.jpg 2x';
    swapped.src = 'https://cdn.example.test/other.jpg';
    swapped.currentSrc = 'https://cdn.example.test/other-1x.jpg';

    harness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');

    assert.equal(harness.processedImages.has(swapped), false, 'the swapped image loses its marker');
    assert.deepEqual(harness.state.resetCalls, ['spa-url-change'], 'the stale element is not counted as kept');
});

test('an unused src fallback update or descriptor rewrite keeps the marker', () => {
    const harness = loadSpaHarness();
    const kept = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/a-1x.jpg',
    });
    markProcessed(harness, kept);
    kept.src = 'https://cdn.example.test/another-fallback.jpg';
    kept.srcset = 'https://cdn.example.test/a-1x.jpg 2x, https://cdn.example.test/a-2x.jpg 1x';
    harness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');
    assert.equal(harness.processedImages.has(kept), true, 'equivalent rewrites keep the marker');
    assert.deepEqual(harness.state.resetCalls, []);
});

test('a picture source switch drops the marker while an img srcset switch keeps it', () => {
    const harness = loadSpaHarness();
    const sourceNode = {
        media: '',
        type: '',
        sizes: '',
        srcset: 'https://cdn.example.test/art-1.jpg 1x',
        getAttribute(name) { return this[name] ?? ''; },
    };
    const picture = {
        tagName: 'PICTURE',
        querySelectorAll: selector => (selector === 'source' ? [sourceNode] : []),
    };
    const img = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        currentSrc: 'https://cdn.example.test/art-1.jpg',
        picture,
    });
    markProcessed(harness, img);
    sourceNode.srcset = 'https://cdn.example.test/art-2.jpg 1x';
    img.currentSrc = 'https://cdn.example.test/art-2.jpg';
    harness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');
    assert.equal(harness.processedImages.has(img), false, 'the picture source switch is not kept');
    assert.deepEqual(harness.state.resetCalls, ['spa-url-change']);
});

test('an analyzing element keeps its marker across a descriptor-only rewrite', () => {
    const harness = loadSpaHarness();
    const analyzing = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/a-1x.jpg',
    });
    harness.processedImages.set(analyzing, null);
    harness.imageAnalyzedSources.set(analyzing, harness.context.__spa.getImageSourceIdentity(analyzing));
    harness.domImages.push(analyzing);
    analyzing.srcset = 'https://cdn.example.test/a-1x.jpg 2x, https://cdn.example.test/a-2x.jpg 1x';
    harness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');
    assert.equal(harness.processedImages.has(analyzing), true, 'the analyzing marker survives');
    assert.deepEqual(harness.state.resetCalls, []);
    assert.equal(harness.state.observed.includes(analyzing), false, 'the analyzing image is not re-observed');
});

test('a recorded identity is reused without regenerating it in the URL-change check', () => {
    const harness = loadSpaHarness();
    const element = { tagName: 'IMG', isConnected: true };
    const identity = JSON.stringify(['img', ['https://cdn.example.test/a.jpg']]);
    assert.equal(
        harness.context.__spa.isProcessedElementConsistentAfterUrlChange(element, {}, identity, identity),
        true,
        'a supplied current source avoids calling getImageSourceIdentity again',
    );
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
    assert.ok(
        harness.state.selectors.includes('.ai-meta-badge, .ai-meta-badge-analyzing'),
        'the badge sweep uses the exact analyzing-badge selector',
    );
});

test('videos still in the DOM are preserved while removed ones are cancelled', () => {
    const harness = loadSpaHarness();
    const keptImg = makeImg();
    markProcessed(harness, keptImg);
    const keptVideo = makeVideo();
    const removedVideo = makeVideo({ connected: false });
    harness.videoSelectedSources.set(keptVideo, keptVideo.src);
    harness.videoSelectedSources.set(removedVideo, removedVideo.src);
    harness.videoAnalyzedSources.set(keptVideo, keptVideo.src);

    harness.context.__spa.handleSpaUrlChange('https://danbooru.donmai.us/posts?page=2', 'https://danbooru.donmai.us/posts?page=1');

    assert.deepEqual(harness.state.cancelledVideos, [removedVideo], 'only the removed video is cancelled');
    assert.equal(harness.videoAnalyzedSources.has(keptVideo), true, 'the remaining video keeps its state');
    assert.equal(harness.videoSelectedSources.has(keptVideo), true, 'the remaining video stays selected');
    assert.equal(harness.videoSelectedSources.has(removedVideo), false, 'the removed video no longer stays selected');
    assert.equal(harness.videoAnalyzedSources.has(removedVideo), false, 'the removed video loses its analyzed state');
});

test('a video-only appended list preserves connected videos without processed images', () => {
    const harness = loadSpaHarness();
    const video = makeVideo();
    harness.videoSelectedSources.set(video, video.src);
    harness.videoAnalyzedSources.set(video, video.src);

    harness.context.__spa.handleSpaUrlChange('https://example.test/posts?page=2', 'https://example.test/posts?page=1');

    assert.equal(harness.processedImages.size, 0, 'no processed images are involved');
    assert.deepEqual(harness.state.cancelledVideos, [], 'the connected video is not cancelled');
    assert.equal(harness.videoSelectedSources.has(video), true, 'the video stays selected');
    assert.equal(harness.videoAnalyzedSources.has(video), true, 'the video keeps its analyzed state');
    assert.deepEqual(harness.state.resetCalls, [], 'the queue is not reset for a preserved video');
    assert.deepEqual(harness.state.badgesRemoved, [], 'badges are not swept while a video is preserved');
    assert.ok(
        harness.state.logs.some(line => line.includes('Videos kept: 1, dropped: 0')),
        'the log reports the kept/dropped video counts',
    );
});

test('a connected video whose source changed is cleaned up and re-observed', () => {
    const harness = loadSpaHarness();
    const video = makeVideo({ src: 'https://example.test/new.mp4' });
    harness.videoSelectedSources.set(video, 'https://example.test/old.mp4');
    harness.videoAnalyzedSources.set(video, 'https://example.test/old.mp4');

    harness.context.__spa.handleSpaUrlChange('https://example.test/posts?page=2', 'https://example.test/posts?page=1');

    assert.deepEqual(harness.state.cancelledVideos, [video], 'the stale video analysis is cancelled');
    assert.equal(harness.videoSelectedSources.has(video), false, 'the stale selected source is deleted');
    assert.equal(harness.videoAnalyzedSources.has(video), false, 'the stale analyzed marker is deleted');
    assert.ok(harness.state.videoObserved.includes(video), 'the changed video is re-observed');
});

test('an element without a recorded source is dropped and not counted as kept', () => {
    const harness = loadSpaHarness();
    const analyzing = makeImg();
    harness.processedImages.set(analyzing, null);

    harness.context.__spa.handleSpaUrlChange('https://danbooru.donmai.us/posts/2', 'https://danbooru.donmai.us/posts/1');

    assert.equal(harness.processedImages.has(analyzing), false, 'the unverifiable element is dropped');
    assert.deepEqual(harness.state.analyzingBadgesCleared, [analyzing], 'its analyzing badge is cleared');
    assert.deepEqual(harness.state.resetCalls, ['spa-url-change'], 'it is not counted as kept');
});

test('link badges are kept only while their href still matches the badge URL', () => {
    const harness = loadSpaHarness();
    const keptAnchor = makeAnchor('https://example.test/post/1');
    harness.processedImages.set(keptAnchor, {
        badge: { _mediaType: 'image', _originalUrl: 'https://example.test/post/1' },
    });

    harness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');
    assert.equal(harness.processedImages.has(keptAnchor), true, 'the matching link badge is preserved');
    assert.deepEqual(harness.state.resetCalls, [], 'the preserved link counts as kept');

    const swappedAnchor = makeAnchor('https://example.test/post/2');
    const swappedHarness = loadSpaHarness();
    swappedHarness.processedImages.set(swappedAnchor, {
        badge: { _mediaType: 'image', _originalUrl: 'https://example.test/post/1' },
    });
    swappedHarness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');
    assert.equal(swappedHarness.processedImages.has(swappedAnchor), false, 'the changed href drops the badge');
    assert.deepEqual(swappedHarness.state.resetCalls, ['spa-url-change'], 'it is not counted as kept');
});

test('video-linked thumbnails without an image source record use the video source to verify identity', () => {
    const harness = loadSpaHarness();
    const kept = makeVideoLinkedImg('https://example.test/v.mp4');
    harness.processedImages.set(kept, { badge: { _mediaType: 'video' } });
    harness.videoSelectedSources.set(kept, 'https://example.test/v.mp4');
    harness.videoAnalyzedSources.set(kept, 'https://example.test/v.mp4');

    harness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');
    assert.equal(harness.processedImages.has(kept), true, 'the matching video thumbnail badge is preserved');
    assert.deepEqual(harness.state.cancelledVideos, [], 'the matching video thumbnail is not cancelled');

    const swappedHarness = loadSpaHarness();
    const swapped = makeVideoLinkedImg('https://example.test/new.mp4');
    swappedHarness.processedImages.set(swapped, { badge: { _mediaType: 'video' } });
    swappedHarness.videoSelectedSources.set(swapped, 'https://example.test/old.mp4');
    swappedHarness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');
    assert.equal(swappedHarness.processedImages.has(swapped), false, 'the swapped video thumbnail is dropped');
    assert.ok(swappedHarness.state.cancelledVideos.includes(swapped), 'the swapped video thumbnail is cancelled');
    assert.deepEqual(swappedHarness.state.resetCalls, ['spa-url-change'], 'it is not counted as kept');
});

test('a mixed keep/drop URL change cleans up dropped analyzing elements only', () => {
    const harness = loadSpaHarness();
    const kept = makeImg();
    markProcessed(harness, kept);
    const running = makeImg({ src: 'https://cdn.donmai.us/180x180/33/44/' + 'e'.repeat(32) + '.jpg' });
    harness.processedImages.set(running, null);
    harness.context.viewportAnalysisQueue.running.set(running, {});
    const pending = makeImg({ src: 'https://cdn.donmai.us/180x180/55/66/' + 'f'.repeat(32) + '.jpg' });
    harness.processedImages.set(pending, null);
    harness.context.viewportAnalysisQueue.pending.set(pending, {});

    harness.context.__spa.handleSpaUrlChange('https://example.test/page/2', 'https://example.test/page/1');

    assert.equal(harness.processedImages.has(kept), true, 'the kept image stays processed');
    assert.equal(harness.processedImages.has(running), false, 'the running analyzing element is dropped');
    assert.equal(harness.processedImages.has(pending), false, 'the pending analyzing element is dropped');
    assert.deepEqual(harness.state.analyzingBadgesCleared, [running, pending], 'analyzing badges are cleared');
    assert.deepEqual(
        harness.state.queueCancels.map(call => call.element),
        [running, pending],
        'the dropped elements are cancelled from the queue',
    );
    assert.ok(
        harness.state.queueCancels.every(call => call.reason === 'spa-url-change'),
        'queue cancellation uses the URL-change reason',
    );
    assert.ok(
        harness.state.activeCancels.some(call => call.element === pending && call.reason === 'spa-url-change'),
        'the non-running dropped element cancels its active analysis',
    );
    assert.equal(
        harness.state.queueCancels.some(call => call.element === kept),
        false,
        'the kept element is not cancelled',
    );
    assert.deepEqual(harness.state.resetCalls, [], 'the queue is not reset while an element is kept');
    assert.ok(
        harness.state.logs.some(line => line.includes('Processed entries kept: 1, dropped: 2')),
        'the log reports the real kept/dropped counts',
    );
});

test('a DOM move (still connected) does not clear the processed state and updates the badge position', () => {
    const harness = loadSpaHarness();
    const moved = makeImg({ connected: true });
    harness.processedImages.set(moved, {
        badge: { id: 'badge' },
        updatePosition: () => { harness.state.positionUpdates.push(moved); },
    });
    harness.imageAnalyzedSources.set(moved, moved.src);

    harness.context.__spa.cleanupRemovedImage(moved);

    assert.equal(harness.processedImages.has(moved), true, 'the moved image stays processed');
    assert.deepEqual(harness.state.badgesRemoved, [], 'its badge is not removed');
    assert.deepEqual(harness.state.positionUpdates, [moved], 'the fixed badge position is refreshed');
});

test('a disconnected image is cleaned up as before', () => {
    const harness = loadSpaHarness();
    const gone = makeImg({ connected: false });
    harness.processedImages.set(gone, {
        badge: { id: 'badge' },
        updatePosition: () => { harness.state.positionUpdates.push(gone); },
    });
    harness.imageAnalyzedSources.set(gone, gone.src);

    harness.context.__spa.cleanupRemovedImage(gone);

    assert.equal(harness.processedImages.has(gone), false, 'the removed image loses its marker');
    assert.ok(harness.state.badgesRemoved.includes(gone), 'its badge is removed');
    assert.deepEqual(harness.state.positionUpdates, [], 'a removed element does not reposition its badge');
});

function loadVideoMoveHarness() {
    const state = { cleaned: [] };
    const context = {
        Node: { ELEMENT_NODE: 1 },
        Set,
        isVideoLinkedThumbnail: () => false,
        cleanupVideoElement: element => { state.cleaned.push(element); },
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(
        `${sliceFunctionFrom(uiSource, 'collectVideoElements')}\n`
        + `${sliceFunctionFrom(uiSource, 'cleanupRemovedVideoNode')}\n`
        + 'globalThis.__video = { cleanupRemovedVideoNode };',
        context,
        { filename: 'video-move.js' },
    );
    return { context, state };
}

test('video metadata source uses the first source element when currentSrc and src are empty', () => {
    const harness = loadSpaHarness();
    // 実 DOM と同じく IDL プロパティ（src）は解決済みで、属性は相対のまま。
    const source = {
        src: 'https://example.test/media/clip.webm',
        getAttribute: name => (name === 'src' ? 'media/clip.webm' : null),
    };
    const video = {
        tagName: 'VIDEO',
        isConnected: true,
        currentSrc: '',
        src: '',
        querySelector: selector => (selector === 'source[src]' ? source : null),
    };
    const resolved = harness.context.__spa.getVideoMetadataSource(video);
    assert.equal(resolved, 'https://example.test/media/clip.webm',
        'the first source element is used when currentSrc and src are empty');

    // currentSrc がある場合はそちらを優先する。
    const withCurrentSrc = harness.context.__spa.getVideoMetadataSource({
        ...video,
        currentSrc: 'https://example.test/media/current.mp4',
    });
    assert.equal(withCurrentSrc, 'https://example.test/media/current.mp4');
});

test('a moved video that is still connected keeps its video state', () => {
    const harness = loadVideoMoveHarness();
    const moved = { nodeType: 1, tagName: 'VIDEO', isConnected: true, querySelectorAll: () => [] };
    const gone = { nodeType: 1, tagName: 'VIDEO', isConnected: false, querySelectorAll: () => [] };
    const container = {
        nodeType: 1,
        tagName: 'DIV',
        isConnected: true,
        querySelectorAll: selector => (selector === 'video, img' ? [moved, gone] : []),
    };

    harness.context.__video.cleanupRemovedVideoNode(moved);
    assert.deepEqual(harness.state.cleaned, [], 'a connected moved video is not cleaned up');

    harness.context.__video.cleanupRemovedVideoNode(container);
    assert.deepEqual(harness.state.cleaned, [gone], 'only disconnected videos are cleaned up');
});
