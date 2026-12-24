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
const uiSource = fs.readFileSync(path.join(extensionDir, 'ui.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));

/** 画像要素のスタブ（closest は data-file-url の祖先と article[data-tags] を返す）。 */
function imageStub({ src = '', fileUrl = null, tags = null, holderSrc = null } = {}) {
    const holder = fileUrl == null
        ? null
        : { getAttribute: name => (name === 'data-file-url' ? fileUrl : null) };
    const article = tags == null
        ? null
        : { getAttribute: name => (name === 'data-tags' ? tags : null) };
    return {
        currentSrc: src,
        src,
        _holderSrc: holderSrc,
        getAttribute: name => (name === 'data-file-url' ? fileUrl : null),
        closest: selector => {
            if (selector === '[data-file-url]') return holder;
            if (selector === 'article[data-tags]') return article;
            return null;
        },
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

    const thumb = `https://cdn.donmai.us/180x180/1c/46/${MD5}.jpg`;
    const candidates = adapter.resolve(imageStub({ src: thumb }));
    assert.deepEqual([...candidates], [
        `https://cdn.donmai.us/original/1c/46/${MD5}.jpg`,
        `https://cdn.donmai.us/original/1c/46/${MD5}.png`,
        `https://cdn.donmai.us/original/1c/46/${MD5}.webp`,
    ]);
});

test('a post page resolves from the container attribute without any derivation', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    const original = `https://cdn.donmai.us/original/33/9a/339ad0b21aaf1c8d2cdd9c2ed3ca24e7.jpg`;
    const resolved = adapter.resolve(imageStub({
        src: `https://cdn.example-cdn.test/sample/33/9a/sample-339ad0b21aaf1c8d2cdd9c2ed3ca24e7.jpg`,
        fileUrl: original,
    }));
    assert.equal(resolved, original);
});

test('the sample and preview paths are understood as thumbnails', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    for (const src of [
        `https://cdn.donmai.us/sample/1c/46/sample-${MD5}.jpg`,
        `https://cdn.donmai.us/inline-preview/1c/46/${MD5}.jpg`,
    ]) {
        const candidates = adapter.resolve(imageStub({ src }));
        assert.ok(Array.isArray(candidates), `${src} must resolve`);
        assert.equal(candidates[0], `https://cdn.donmai.us/original/1c/46/${MD5}.jpg`);
    }
});

test('unrelated image URLs stay unresolved', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    for (const src of [
        'https://cdn.donmai.us/180x180/zz/yy/not-a-hash.jpg',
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
    assert.equal(onSite.continueOnConfirmedEmpty, false, 'stops at the first existing candidate');
    assert.equal(onSite.isThumbnailUrl(`https://cdn.donmai.us/180x180/1c/46/${MD5}.jpg`), true);
    assert.equal(onSite.isThumbnailUrl('https://cdn.aibooru.download/180x180/0vkbcHRLYsj8.jpg'), true);
    assert.equal(onSite.isThumbnailUrl(`https://cdn.donmai.us/original/1c/46/${MD5}.jpg`), false);
    assert.equal(onSite.isThumbnailUrl('https://example.test/180x180/a.jpg'), false);
    assert.equal(onSite.isThumbnailUrl('https://cdn.donmai.us/other/a.jpg'), false);

    for (const host of ['example.test', 'aibooru.online.evil.test', 'notaibooru.online']) {
        assert.equal(findAdapter(loadAdapters(host)), null, `${host} must not match`);
    }
});

test('content.js honours ignoreSizeLimits for adapter-resolved thumbnails', () => {
    assert.match(contentSource, /adapterIgnoresSizeLimits: false[\s\S]*if \(adapter\.ignoreSizeLimits === true\) result\.adapterIgnoresSizeLimits = true;/);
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

test('video posts on list pages resolve to the mp4 original from the poster', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    // dir は md5 の先頭 2 文字ずつ（1c/46）。
    const poster = `https://cdn.donmai.us/180x180/1c/46/${MD5}.jpg`;
    const videoPost = imageStub({ src: poster, tags: '1girl animated highres video solo' });

    assert.deepEqual([...adapter.videoCandidates(videoPost)], [
        `https://cdn.donmai.us/original/1c/46/${MD5}.mp4`,
        `https://cdn.donmai.us/original/1c/46/${MD5}.webm`,
    ], 'the poster cannot tell mp4 from webm, so both are offered in order');
    assert.equal(
        adapter.videoOriginal(videoPost),
        `https://cdn.donmai.us/original/1c/46/${MD5}.mp4`
    );
    // 一覧のポスターはタグ推定なので画像解析は止めない（gif / zip を巻き込まない）。
    assert.equal(adapter.isAnalysisExcluded(videoPost), false);
    // ただし画像経路には動画の原本を流さない（サムネイル JPEG を見るだけ）。
    assert.equal(adapter.resolve(videoPost), null);

    const imagePost = imageStub({ src: poster, tags: '1girl highres solo' });
    assert.equal(adapter.videoOriginal(imagePost), '');
    assert.equal(adapter.isAnalysisExcluded(imagePost), false);
    assert.ok(Array.isArray(adapter.resolve(imagePost)), 'image posts still resolve as images');
});

test('video posts on post pages use the container file-url', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    const mp4 = `https://cdn.donmai.us/original/1c/46/${MD5}.mp4`;
    const video = imageStub({ src: mp4, fileUrl: mp4, tags: 'animated video' });
    assert.deepEqual([...adapter.videoCandidates(video)], [mp4], 'the container URL is exact');
    assert.equal(adapter.videoOriginal(video), mp4);
    assert.equal(adapter.isAnalysisExcluded(video), true);

    // webm の投稿ページは webm だけを返す（余計な 404 を出さない）。
    const webm = `https://cdn.donmai.us/original/1c/46/${MD5}.webm`;
    const webmVideo = imageStub({ src: webm, fileUrl: webm, tags: 'animated video' });
    assert.deepEqual([...adapter.videoCandidates(webmVideo)], [webm]);

    // 画像の data-file-url は動画経路に流さない。
    const png = `https://cdn.donmai.us/original/1c/46/${MD5}.png`;
    const image = imageStub({ src: png, fileUrl: png });
    assert.equal(adapter.videoOriginal(image), '');
    assert.equal(adapter.isAnalysisExcluded(image), false);
    assert.equal(adapter.resolve(image), png);
});

test('short-id thumbnails without directory prefixes resolve to original candidates', () => {
    const adapter = findAdapter(loadAdapters('aibooru.online'));
    assert.ok(adapter);
    const thumb = 'https://cdn.aibooru.download/180x180/0vkbcHRLYsj8.jpg';
    const videoPost = imageStub({ src: thumb, tags: '1girl animated video solo' });
    assert.deepEqual([...adapter.videoCandidates(videoPost)], [
        'https://cdn.aibooru.download/original/0vkbcHRLYsj8.mp4',
        'https://cdn.aibooru.download/original/0vkbcHRLYsj8.webm',
    ]);
    assert.equal(adapter.videoOriginal(videoPost), 'https://cdn.aibooru.download/original/0vkbcHRLYsj8.mp4');
    assert.equal(adapter.resolve(videoPost), null, 'video posts are not sent to the image path');

    const imageThumb = 'https://cdn.aibooru.download/180x180/AQC8WCsUE2iF.jpg';
    const imagePost = imageStub({ src: imageThumb, tags: '1girl highres solo' });
    assert.deepEqual([...adapter.resolve(imagePost)], [
        'https://cdn.aibooru.download/original/AQC8WCsUE2iF.jpg',
        'https://cdn.aibooru.download/original/AQC8WCsUE2iF.png',
        'https://cdn.aibooru.download/original/AQC8WCsUE2iF.webp',
    ]);
    const sample = imageStub({ src: 'https://cdn.aibooru.download/sample/AQC8WCsUE2iF.jpg' });
    assert.equal(adapter.resolve(sample)[0], 'https://cdn.aibooru.download/original/AQC8WCsUE2iF.jpg');
});

test('content.js routes adapter-reported video originals into the video path', () => {
    assert.match(contentSource, /function getAdapterVideoOriginal\(element\)/);
    assert.match(contentSource, /return Boolean\(getVideoLinkedAnchor\(img\)\) \|\| Boolean\(getAdapterVideoOriginal\(img\)\);/);
    assert.match(contentSource, /const adapterSource = getAdapterVideoOriginal\(element\);/);
    assert.match(contentSource, /if \(adapterSource\) \{/);
    // 候補列もアダプターから取り、動画側が順に試す。
    assert.match(contentSource, /function getAdapterVideoCandidates\(element\)/);
    assert.match(contentSource, /const list = adapter\.videoCandidates\(element\);/);
    assert.ok(contentSource.includes("document.querySelectorAll('img')).some(img => isVideoLinkedThumbnail(img))"));
    assert.ok(uiSource.includes("querySelectorAll?.('video, img')"));
    assert.match(uiSource, /function videoAnalysisCandidates\(element, url\)/);
    assert.match(uiSource, /for \(const \[candidateIndex, candidate\] of candidates\.entries\(\)\)/);
    // 存在するが空（confirmed-empty）のときは次の候補へ進まない。
    assert.match(
        uiSource,
        /if \(response\?\.analysisState === 'confirmed-empty' && response\.success === true\) \{[\s\S]{0,400}return;/
    );
    // 画像経路はアダプターの除外判定を resolve より先に見る。
    const excludeIndex = contentSource.indexOf('adapter.isAnalysisExcluded?.(img)');
    const resolveIndex = contentSource.indexOf('adapter.resolve(img)');
    assert.ok(excludeIndex > 0 && resolveIndex > excludeIndex, 'exclusion is checked before resolve');
});

test('danbooru.org is handled by the Danbooru-family adapter', () => {
    const adapter = findAdapter(loadAdapters('danbooru.org'));
    assert.ok(adapter, 'danbooru.org must match');
    assert.equal(adapter.ignoreSizeLimits, true, 'listing thumbnails are the entry point');
    // CDN のホスト名はサムネイルの src から引き継ぐ（パスは 2.x 系の /180x180/ → /original/）。
    const thumb = `https://cdn.danbooru.org/180x180/1c/46/${MD5}.jpg`;
    assert.deepEqual([...adapter.resolve(imageStub({ src: thumb }))], [
        `https://cdn.danbooru.org/original/1c/46/${MD5}.jpg`,
        `https://cdn.danbooru.org/original/1c/46/${MD5}.png`,
        `https://cdn.danbooru.org/original/1c/46/${MD5}.webp`,
    ]);
    // 投稿ページの data-file-url はそのまま原本として採用する。
    const original = `https://cdn.danbooru.org/original/1c/46/${MD5}.jpg`;
    assert.equal(adapter.resolve(imageStub({ src: thumb, fileUrl: original })), original);
    // 悪意ある類似ホストは対象にしない。
    for (const host of ['danbooru.org.evil.test', 'notdanbooru.org']) {
        assert.equal(findAdapter(loadAdapters(host)), null, `${host} must not match`);
    }
    const conditional = manifest.content_scripts.find(entry => entry.js.includes('adapters.js'));
    assert.ok(conditional.matches.includes('*://danbooru.org/*'));
    assert.ok(conditional.matches.includes('*://*.danbooru.org/*'));
});

test('checkImageMetadata does not request unresolved thumbnail bytes through the real adapter', async () => {
    const vm2 = vm;
    function sliceFunctionFrom(source, name) {
        const start = source.indexOf(`function ${name}(`);
        assert.ok(start > 0, `${name} is present`);
        const asyncPrefix = source.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
        let depth = 0;
        const bodyStart = source.indexOf(') {', start);
        for (let index = source.indexOf('{', bodyStart); index < source.length; index += 1) {
            if (source[index] === '{') depth += 1;
            else if (source[index] === '}') {
                depth -= 1;
                if (depth === 0) return source.slice(asyncPrefix, index + 1);
            }
        }
        throw new Error(`${name} is not closed`);
    }
    const sent = [];
    const sentMessages = [];
    let responses = [];
    const context = {
        console, Map, Set, WeakMap, WeakSet, Object, Array, String, Number, Boolean, JSON, RegExp, Error, Date, Math, Promise, URL,
        adapterPacingOrigins: null,
        ADAPTER_PACING_ORIGIN_TTL_MS: 10 * 60 * 1000,
        ADAPTER_PACING_ORIGIN_MAX_ENTRIES: 200,
        siteRequestIntervalMs: () => 300,
        document: { baseURI: 'https://aibooru.online/' },
        window: { location: { hostname: 'aibooru.online' }, SiteAdapters: [] },
        settings: { minPixelCount: 0, minImageSize: 0, showAnalyzingBadge: false, debugAllDetections: false },
        processedImages: new Map(),
        cancelledAnalyses: new Map(),
        imageAnalyzedSources: new Map(),
        imageAnalysisRunIds: new Map(),
        imageAnalyzingBadgeStates: new Map(),
        contentMetadataCache: new Map(),
        activeAnalysisUrls: new Map(),
        activeImageRequests: new Set(),
        isExtensionContextValid: () => true,
        debugLog: () => {},
        logImageDiagnostic: () => {},
        waitForImageAnalysisPersistentStates: async () => {},
        isVideoLinkedThumbnail: () => false,
        videoCandidateSeam: { request: () => {} },
        removeBadge: () => {},
        clearImageAnalyzingBadge: () => {},
        getImageSourceIdentity: () => 'id',
        getImageAnalysisTargetKey: () => 'k',
        isSameImageIdentity: () => true,
        hasCachedImageTargetResult: () => false,
        shouldRunImageAnalysisPrecheck: () => false,
        getImageAnalysisPrecheck: () => ({ skip: false }),
        hasUsableHostCooldownCandidate: () => true,
        beginImageAnalysisRun: () => 1,
        shouldShowAnalyzingBadge: () => false,
        createAnalyzingBadgeStateForRun: () => ({}),
        takePendingAnalyzingBadge: () => null,
        classifyMetadataResponse: () => ({ state: 'failed', category: 'x' }),
        getSafeUrlId: () => '',
        getCandidateFailureKey: () => 'k',
        isImageCandidatePermanentlyFailed: () => false,
        isCooledCandidateUrl: () => false,
        getCooledCandidateDecision: () => ({ skip: false }),
        getCandidateOriginKey: () => 'o',
        getElementRetryState: () => null,
        getCurrentImageSource: img => img.currentSrc || img.src,
        ensurePendingAnalyzingBadge: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        sendMessageToBrave: async message => {
            sent.push(message.imageUrl);
            sentMessages.push(message);
            return responses.length > 0
                ? responses.shift()
                : { success: false, diagnostics: { category: 'x', retryable: false, phase: 'content' } };
        },
        logContentAnalysisFailure: () => {},
        isTransientExtensionContextError: () => false,
        isCurrentImageAnalysisRun: () => true,
        getImageAnalysisFailureOptions: () => ({}),
        aggregateImageCandidateFailureOptions: () => ({}),
        resolveImageAnalysisOutcome: () => ({ outcome: 'failed', response: { success: false, diagnostics: { category: 'x' } } }),
        noteCandidateHostCooldown: () => {},
        markImageCandidatePermanentlyFailed: () => {},
        applyMetadataResultToBadge: () => {},
        addBadgeToImage: () => {},
        clearImageAnalysisFailure: () => {},
        recordImageAnalysisFailure: () => {},
        recordImageAnalysisSuccess: () => {},
        clearImageAnalyzingBadge: () => {},
        removeBadge: () => {},
        cancelActiveAnalysis: () => {},
        hasSourceChanged: () => false,
        showHostCooldownNotice: () => {},
        hideHostCooldownNotice: () => {},
        clearImageCandidateFailures: () => {},
        imageCandidatePermanentFailures: new WeakMap(),
    };
    context.globalThis = context;
    vm2.createContext(context);
    vm2.runInContext(adaptersSource, context, { filename: 'adapters.js' });
    vm2.runInContext([
        'checkImageMetadata',
        'isLikelyAdapterMediaOrigin',
        'getAdapterPacingOriginSet',
        'pruneAdapterPacingOrigins',
        'rememberAdapterPacingOrigin',
        'rememberAdapterPacingUrls',
        'shouldSkipUnresolvedAdapterThumbnail',
        'shouldStopCandidateSearchAfterResponse',
        'isImageLinkHref',
        'isThumbnailHrefForAdapters',
        'resolveImageAnalysisTarget',
    ].map(name => sliceFunctionFrom(contentSource, name)).join('\n'), context);
    context.classifyMetadataResponse = response => {
        if (response?.analysisState === 'confirmed-empty') {
            return response?.success === true && !(response.metadata && Object.keys(response.metadata).length > 0)
                ? 'confirmed-empty'
                : 'failure';
        }
        if (response?.analysisState === 'resolved') return 'resolved';
        return 'failure';
    };

    const makeElement = ({ src, href = null, tagName = 'IMG' }) => ({
        tagName,
        currentSrc: src, src, isConnected: true,
        naturalWidth: 1000, naturalHeight: 1000, width: 1000, height: 1000,
        getAttribute: name => (name === 'src' ? src : null),
        closest: selector => (selector === 'a' ? (href ? { href } : null) : null),
    });
    const shortThumb = 'https://cdn.aibooru.download/180x180/not-a-valid-id.jpg';

    const settle = () => Promise.race([new Promise(resolve => setImmediate(resolve)), Promise.resolve()]);
    await context.checkImageMetadata(makeElement({ src: shortThumb }), { guard: { abandoned: true } });
    await settle();
    assert.deepEqual(sent, [], 'an unresolved short-id thumbnail never fetches its preview bytes');

    context.processedImages.clear();
    sent.length = 0;
    await context.checkImageMetadata(
        makeElement({ src: shortThumb, href: 'https://cdn.aibooru.download/original/0vkbcHRLYsj8.jpg' }),
        { guard: { abandoned: true } }
    );
    await settle();
    assert.deepEqual(sent, ['https://cdn.aibooru.download/original/0vkbcHRLYsj8.jpg'],
        'a parent link to the original still proceeds through the fallback');

    sent.length = 0;
    context.processedImages.clear();
    await context.checkImageMetadata(
        makeElement({ src: 'https://cdn.aibooru.download/original/0vkbcHRLYsj8.jpg' }),
        { guard: { abandoned: true } }
    );
    assert.ok(sent.length === 1, 'a non-thumbnail original proceeds to analysis');

    sent.length = 0;
    context.processedImages.clear();
    const fullThumb = 'https://cdn.donmai.us/180x180/1c/46/' + MD5 + '.jpg';
    await context.checkImageMetadata(makeElement({ src: fullThumb }), { guard: { abandoned: true } });
    assert.deepEqual(sent, [`https://cdn.donmai.us/original/1c/46/${MD5}.jpg`],
        'a resolved thumbnail fetches the derived original candidate');
    assert.ok(sentMessages.some(message => message.requestIntervalMs === 300),
        'the adapter interval is carried to the background request');

    // 自己リンク（サムネイル自身への直リンク）でもプレビューを取得しない。
    sent.length = 0;
    context.processedImages.clear();
    await context.checkImageMetadata(
        makeElement({ src: shortThumb, href: shortThumb }),
        { guard: { abandoned: true } }
    );
    assert.deepEqual(sent, [], 'a self-linked thumbnail does not fetch preview bytes');

    // 表示ゲートで空になった候補は、打ち切りを宣言したアダプターでは
    // 同じ画像の別拡張子を取りに行かない。
    sent.length = 0;
    context.processedImages.clear();
    context.settings.debugAllDetections = false;
    const candidateThumb = makeElement({
        src: `https://cdn.aibooru.download/180x180/aa/bb/${MD5}.jpg`,
    });
    responses = [
        { success: false, diagnostics: { category: 'x', retryable: false, phase: 'content' } },
        {
            success: true,
            analysisState: 'confirmed-empty',
            displaySuppressed: true,
            parserState: 'empty-confirmed',
            metadata: {},
        },
    ];
    await context.checkImageMetadata(candidateThumb, { guard: { abandoned: false } });
    assert.equal(sent.length, 2, 'a display-gated empty stops the candidate search');

    // 未対応形式だけは残りの候補（別形式）を試す。
    sent.length = 0;
    context.processedImages.clear();
    context.contentMetadataCache.clear();
    responses = [{
        success: true,
        analysisState: 'confirmed-empty',
        parserState: 'unsupported-format',
        metadata: {},
    }];
    await context.checkImageMetadata(candidateThumb, { guard: { abandoned: false } });
    assert.equal(sent.length, 3, 'an unsupported format still tries the remaining candidates');

    // デバッグ設定では未解決サムネイルの除外を迂回し、プレビューへ到達する。
    sent.length = 0;
    context.processedImages.clear();
    context.settings.debugAllDetections = true;
    await context.checkImageMetadata(makeElement({ src: shortThumb }), { guard: { abandoned: true } });
    assert.deepEqual(sent, [shortThumb],
        'debug settings bypass the unresolved-thumbnail skip through the real call site');
});
