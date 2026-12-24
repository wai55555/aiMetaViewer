/*
 * 解析失敗・未解決の再試行抑制と、画像同一性・解析対象変更の扱い。
 *
 * - failure / unresolved は同じ画像・同じ解析対象で上限回数・間隔つきに再試行を抑える
 * - 一過性失敗は通常失敗と別カウントで短い上限を持ち、混在時も両方の制約を守る
 * - srcset の候補追加・削除・並び替え・記述子変更では保持し、部分重複の差し替えは別画像
 * - picture/source は同じ source 内の候補切替だけ保持し、source 差し替えは契機に依らず検知
 * - 永続化は拡張機能専用の storage.local にハッシュ化した値で保存し、上限を設ける
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
const scannerCoreSource = fs.readFileSync(path.join(REPO, 'extension/scanner/core.js'), 'utf8');
const scannerUtilsSource = fs.readFileSync(path.join(REPO, 'extension/scanner/utils.js'), 'utf8');

function sliceFunction(name) {
    const start = contentSource.indexOf(`function ${name}(`);
    assert.ok(start > 0, `${name} is present`);
    const asyncPrefix = contentSource.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
    let depth = 0;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') {
            depth -= 1;
            if (depth === 0) return contentSource.slice(asyncPrefix, index + 1);
        }
    }
    throw new Error(`${name} is not closed`);
}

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

function sliceQueueMethod(name) {
    const start = contentSource.indexOf(`    ${name}(`);
    assert.ok(start > 0, `${name} is present`);
    let depth = 0;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') {
            depth -= 1;
            if (depth === 0) {
                return contentSource.slice(start, index + 1)
                    .replace(`    ${name}(`, `function ${name}(`);
            }
        }
    }
    throw new Error(`${name} is not closed`);
}

function readProductionLiteral(name) {
    const match = contentSource.match(new RegExp(`const ${name} = ([^;]+);`));
    assert.ok(match, `${name} is declared in content.js`);
    return Function(`"use strict"; return (${match[1]});`)();
}

const RETRY_LIMIT = readProductionLiteral('IMAGE_ANALYSIS_RETRY_LIMIT');
const RETRY_BASE = readProductionLiteral('IMAGE_ANALYSIS_RETRY_BASE_DELAY_MS');
const RETRY_TRANSIENT_BASE = readProductionLiteral('IMAGE_ANALYSIS_RETRY_TRANSIENT_BASE_DELAY_MS');
const RETRY_TRANSIENT_LIMIT = readProductionLiteral('IMAGE_ANALYSIS_RETRY_TRANSIENT_LIMIT');
const RETRY_TRANSIENT_RETENTION = readProductionLiteral('IMAGE_ANALYSIS_RETRY_TRANSIENT_RETENTION_MS');
const RETRY_RETENTION = readProductionLiteral('IMAGE_ANALYSIS_RETRY_RETENTION_MS');
const RETRY_PERMANENT_RETENTION = readProductionLiteral('IMAGE_ANALYSIS_RETRY_PERMANENT_RETENTION_MS');
const HOST_RETRY_AFTER_MAX = readProductionLiteral('IMAGE_ANALYSIS_HOST_COOLDOWN_RETRY_AFTER_MAX_MS');
const HOST_STALE_GRACE = readProductionLiteral('IMAGE_ANALYSIS_HOST_COOLDOWN_STALE_GRACE_MS');
const HOST_META_STORAGE_KEY = readProductionLiteral('HOST_COOLDOWN_META_STORAGE_KEY');
const HOST_STORAGE_KEY = readProductionLiteral('HOST_COOLDOWN_STORAGE_KEY');
const HOST_COOLDOWN_TTL = readProductionLiteral('IMAGE_ANALYSIS_HOST_COOLDOWN_TTL_MS');
const HOST_COOLDOWN_MAX_ENTRIES = readProductionLiteral('HOST_COOLDOWN_MAX_ENTRIES');
const STATE_STORAGE_KEY = readProductionLiteral('IMAGE_ANALYSIS_STATE_STORAGE_KEY');
const STATE_MAX_ENTRIES = readProductionLiteral('IMAGE_ANALYSIS_STATE_MAX_ENTRIES');
const STATE_ENTRY_MAX_BYTES = readProductionLiteral('IMAGE_ANALYSIS_STATE_ENTRY_MAX_BYTES');
const STATE_TOTAL_MAX_BYTES = readProductionLiteral('IMAGE_ANALYSIS_STATE_TOTAL_MAX_BYTES');
const STATE_TTL = readProductionLiteral('IMAGE_ANALYSIS_STATE_TTL_MS');

function createExtensionStorage() {
    const data = new Map();
    return {
        data,
        get(key, callback) {
            const result = {};
            if (typeof key === 'string') {
                if (data.has(key)) result[key] = data.get(key);
            } else if (Array.isArray(key)) {
                for (const item of key) if (data.has(item)) result[item] = data.get(item);
            }
            if (typeof callback === 'function') {
                callback(result);
                return undefined;
            }
            return Promise.resolve(result);
        },
        set(items, callback) {
            for (const [key, value] of Object.entries(items)) data.set(key, value);
            if (typeof callback === 'function') {
                callback();
                return undefined;
            }
            return Promise.resolve();
        },
    };
}

function loadHarness({ storage, baseURI = 'https://example.test/page/' } = {}) {
    const state = {
        badgesRemoved: [],
        analyzingCleared: [],
        observed: [],
        unobserved: [],
        enqueued: [],
        manual: [],
        cancelled: [],
        diagnostics: [],
        timers: [],
        clearedTimers: [],
        messages: [],
    };
    const processedImages = new Map();
    const imageAnalyzedSources = new WeakMap();
    const imageAnalysisRetryStates = new WeakMap();
    const storageArea = storage || createExtensionStorage();
    const context = {
        console,
        Map,
        Set,
        WeakMap,
        WeakSet,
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
        document: { baseURI },
        chrome: {
            storage: { local: storageArea },
            runtime: {
                lastError: null,
                sendMessage: (message, callback) => {
                    state.messages.push(message);
                    if (typeof callback === 'function') callback({ success: true });
                },
            },
        },
        IMAGE_ANALYSIS_RETRY_LIMIT: RETRY_LIMIT,
        IMAGE_ANALYSIS_RETRY_BASE_DELAY_MS: RETRY_BASE,
        IMAGE_ANALYSIS_RETRY_TRANSIENT_BASE_DELAY_MS: RETRY_TRANSIENT_BASE,
        IMAGE_ANALYSIS_RETRY_TRANSIENT_LIMIT: RETRY_TRANSIENT_LIMIT,
        IMAGE_ANALYSIS_RETRY_TRANSIENT_RETENTION_MS: RETRY_TRANSIENT_RETENTION,
        IMAGE_ANALYSIS_RETRY_RETENTION_MS: RETRY_RETENTION,
        IMAGE_ANALYSIS_RETRY_PERMANENT_RETENTION_MS: RETRY_PERMANENT_RETENTION,
        IMAGE_ANALYSIS_HOST_COOLDOWN_RETRY_AFTER_MAX_MS: HOST_RETRY_AFTER_MAX,
        IMAGE_ANALYSIS_HOST_COOLDOWN_STALE_GRACE_MS: HOST_STALE_GRACE,
        HOST_COOLDOWN_META_STORAGE_KEY: HOST_META_STORAGE_KEY,
        HOST_COOLDOWN_STORAGE_KEY: HOST_STORAGE_KEY,
        IMAGE_ANALYSIS_HOST_COOLDOWN_TTL_MS: HOST_COOLDOWN_TTL,
        HOST_COOLDOWN_MAX_ENTRIES,
        hostCooldownSyncEpoch: 0,
        hostCooldownClearSeq: 0,
        hostCooldownGenerations: new Map(),
        hostCooldownCache: new Map(),
        hostCooldownClearedHosts: new Map(),
        hostCooldownStartedHosts: new Map(),
        hostCooldownClearedAt: new Map(),
        imageCandidatePermanentFailures: new WeakMap(),
        contentMetadataCache: new Map(),
        IMAGE_ANALYSIS_STATE_STORAGE_KEY: STATE_STORAGE_KEY,
        IMAGE_ANALYSIS_STATE_MAX_ENTRIES: STATE_MAX_ENTRIES,
        IMAGE_ANALYSIS_STATE_ENTRY_MAX_BYTES: STATE_ENTRY_MAX_BYTES,
        IMAGE_ANALYSIS_STATE_TOTAL_MAX_BYTES: STATE_TOTAL_MAX_BYTES,
        IMAGE_ANALYSIS_STATE_TTL_MS: STATE_TTL,
        IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS: 60 * 1000,
        imageAnalysisRetryStates,
        adapterPacingOrigins: null,
        ADAPTER_PACING_ORIGIN_TTL_MS: 10 * 60 * 1000,
        ADAPTER_PACING_ORIGIN_MAX_ENTRIES: 200,
        siteRequestIntervalMs: () => 300,
        imageAnalysisPersistentStates: new Map(),
        imageAnalysisPersistentIdentityIndex: new Map(),
        imageAnalysisPersistentParsedIdentities: new Map(),
        imageAnalysisPersistentSaveTimer: null,
        imageAnalysisPersistentFailureCount: 0,
        imageAnalysisPersistentLoadPromise: null,
        setTimeout: (fn, ms) => {
            const id = state.timers.length + 1;
            state.timers.push({ id, fn, ms, cleared: false });
            return id;
        },
        clearTimeout: id => {
            state.clearedTimers.push(id);
            const timer = state.timers.find(entry => entry.id === id);
            if (timer) timer.cleared = true;
        },
        processedImages,
        imageAnalyzedSources,
        imageSourceRechecks: new WeakSet(),
        activeImageRequests: new Set(),
        viewportAnalysisQueue: {
            running: new Map(),
            pending: new Map(),
            afterRunCallbacks: new Map(),
            observer: {
                observe: img => state.observed.push(img),
                unobserve: img => state.unobserved.push(img),
            },
            enqueue: img => state.enqueued.push(img),
        },
        videoCandidateSeam: { request: () => {} },
        clearImageAnalyzingBadge: img => state.analyzingCleared.push(img),
        cancelActiveAnalysis: (img, reason) => state.cancelled.push({ img, reason }),
        removeBadge: img => { state.badgesRemoved.push(img); },
        logImageDiagnostic: (event, img, details) => { state.diagnostics.push({ event, img, details }); },
        debugLog: () => {},
        ensurePendingAnalyzingBadge: img => state.analyzingCleared.push(img),
        checkImageMetadata: img => state.manual.push(img),
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    const functions = [
        'getSafeUrlId',
        'getCurrentImageSource',
        'isLikelyAdapterMediaOrigin',
        'getAdapterPacingOriginSet',
        'pruneAdapterPacingOrigins',
        'rememberAdapterPacingOrigin',
        'rememberAdapterPacingUrls',
        'getAdapterPacingHintForUrl',
        'rememberAdapterVideoPacingOrigins',
        'shouldSkipUnresolvedAdapterThumbnail',
        'isImageLinkHref',
        'isThumbnailHrefForAdapters',
        'resolveImageAnalysisTarget',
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
        'getCandidateOriginKey',
        'isCooledCandidateUrl',
        'getImageAnalysisTargetKey',
        'getImageAnalysisStorageArea',
        'storageGetAsync',
        'storageSetAsync',
        'estimatePersistedImageAnalysisEntryBytes',
        'isPersistedImageAnalysisEntryFresh',
        'parseLoadedImageAnalysisState',
        'parseHostCooldownMeta',
        'hydrateImageAnalysisPersistentStates',
        'waitForImageAnalysisPersistentStates',
        'pruneImageAnalysisPersistentStates',
        'flushImageAnalysisPersistentStates',
        'schedulePersistImageAnalysisStates',
        'getPersistedParsedIdentity',
        'getPersistedIdentityIndexKeys',
        'getPersistedIdentityLookupKeys',
        'addPersistedIdentityIndex',
        'removePersistedIdentityIndex',
        'rebuildImageAnalysisPersistentIdentityIndex',
        'collectEquivalentPersistedIdentities',
        'removePersistedEntry',
        'findPersistedImageAnalysisEntry',
        'getPersistedImageAnalysisState',
        'deleteEquivalentPersistedEntry',
        'deletePersistedImageAnalysisState',
        'setPersistedImageAnalysisState',
        'buildFailureStateForPersistence',
        'persistRetryState',
        'evaluateRetryState',
        'getRetryStateKey',
        'getElementRetryState',
        'setElementRetryState',
        'deleteElementRetryState',
        'updateHostCooldownCache',
        'parseLoadedHostCooldownStates',
        'getHostCooldownStateForUrl',
        'getHostCooldownRemaining',
        'hasUsableHostCooldownCandidate',
        'hasCooledCandidateFailure',
        'shouldRunImageAnalysisPrecheck',
        'shouldStopCandidateSearchAfterResponse',
        'hideHostCooldownNotice',
        'shouldStopCachedCandidateSearch',
        'collectElementCandidateOrigins',
        'elementMatchesClearedHosts',
        'reobserveCooledElementsAfterClear',
        'resolveImageAnalysisOutcome',
        'getCooledCandidateDecision',
        'noteCandidateHostCooldown',
        'getImageAnalysisRetryDecision',
        'recordImageAnalysisFailure',
        'getImageAnalysisFailureOptions',
        'aggregateImageCandidateFailureOptions',
        'hasCachedImageTargetResult',
        'clearImageCandidateFailures',
        'getCandidateFailureKey',
        'isImageCandidatePermanentlyFailed',
        'markImageCandidatePermanentlyFailed',
        'clearImageAnalysisFailure',
        'clearImageAnalysisStateForElement',
        'isImageAnalysisRetrySuppressed',
        'getImageAnalysisPrecheck',
        'isSameImageAfterSourceAttributeMutation',
        'processSourceElementAttributeMutation',
        'recordImageAnalysisSuccess',
        'clearAllImageAnalysisFailures',
        'handleHostCooldownClearedNotification',
        'handleHostCooldownStartedNotification',
        'showHostCooldownNotice',
        'invalidateChangedImageSource',
        'reanalyzeElement',
    ];
    vm.runInContext(
        `${functions.map(sliceFunction).join('\n')}\n${sliceQueueMethod('abandon')}\n`
        + `globalThis.__img = { ${functions.join(', ')}, abandon };`,
        context,
        { filename: 'image-retry.js' },
    );
    return { context, state, processedImages, imageAnalyzedSources, storage: storageArea };
}

function makeImg({
    src = 'https://cdn.example.test/a.jpg',
    srcset = null,
    currentSrc = '',
    connected = true,
    anchor = null,
    picture = null,
} = {}) {
    const img = {
        tagName: 'IMG',
        src,
        srcset,
        currentSrc,
        isConnected: connected,
        parentElement: picture && picture.tagName === 'PICTURE' ? picture : null,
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
        querySelector: selector => (selector === 'img' && picture && picture.img === img ? img : null),
        querySelectorAll: () => [],
    };
    return img;
}

function makePicture(sources) {
    const nodes = sources.map(source => {
        const node = {
            tagName: 'SOURCE',
            media: '',
            type: '',
            sizes: '',
            srcset: '',
            ...source,
            getAttribute(name) { return this[name] ?? ''; },
        };
        return node;
    });
    const picture = {
        tagName: 'PICTURE',
        nodes,
        img: null,
        querySelectorAll: selector => (selector === 'source' ? nodes : []),
        querySelector: selector => (selector === 'img' ? picture.img : null),
    };
    return picture;
}

test('production specification values are fixed', () => {
    assert.equal(RETRY_LIMIT, 3);
    assert.equal(RETRY_BASE, 30 * 1000);
    assert.equal(RETRY_TRANSIENT_BASE, 5 * 1000);
    assert.equal(RETRY_TRANSIENT_LIMIT, 3);
    assert.equal(RETRY_TRANSIENT_RETENTION, 2 * 60 * 1000);
    assert.equal(RETRY_RETENTION, 10 * 60 * 1000);
    assert.equal(RETRY_PERMANENT_RETENTION, 6 * 60 * 60 * 1000);
    assert.equal(HOST_RETRY_AFTER_MAX, 30 * 60 * 1000);
    assert.equal(STATE_MAX_ENTRIES, 500);
    assert.equal(STATE_ENTRY_MAX_BYTES, 512);
    assert.equal(STATE_TOTAL_MAX_BYTES, 48 * 1024);
    assert.equal(STATE_TTL, 6 * 60 * 60 * 1000);
    assert.equal(STATE_STORAGE_KEY, 'aiMetaViewerContentAnalysisStateV2');
});

test('a failed analysis is suppressed until the retry interval passes, then recovers', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, getImageAnalysisRetryDecision, recordImageAnalysisFailure } = context.__img;
    const img = makeImg();
    const identity = getImageSourceIdentity(img);
    const t0 = 1000;

    assert.equal(getImageAnalysisRetryDecision(img, identity, t0).suppressed, false, 'first attempt is allowed');
    recordImageAnalysisFailure(img, identity, t0);

    const justBefore = getImageAnalysisRetryDecision(img, identity, t0 + RETRY_BASE - 1);
    assert.equal(justBefore.suppressed, true, 're-entering inside the backoff is suppressed');
    assert.equal(justBefore.retryAfterMs, 1, 'the remaining backoff is reported');

    const atInterval = getImageAnalysisRetryDecision(img, identity, t0 + RETRY_BASE);
    assert.equal(atInterval.suppressed, false, 'the retry is allowed after the interval');
    assert.equal(atInterval.failures, 1, 'the failure count is carried for backoff growth');
});

test('retries are capped per retention window and recover afterwards', () => {
    const { context, state } = loadHarness();
    const { getImageSourceIdentity, getImageAnalysisRetryDecision, recordImageAnalysisFailure } = context.__img;
    const img = makeImg();
    const identity = getImageSourceIdentity(img);
    let now = 1000;

    for (let attempt = 1; attempt <= RETRY_LIMIT; attempt += 1) {
        const recorded = recordImageAnalysisFailure(img, identity, now);
        assert.equal(recorded.failures, attempt);
        const delay = RETRY_BASE * Math.pow(2, attempt - 1);
        if (attempt < RETRY_LIMIT) {
            assert.equal(getImageAnalysisRetryDecision(img, identity, now + delay - 1).suppressed, true);
            assert.equal(getImageAnalysisRetryDecision(img, identity, now + delay).suppressed, false);
            now += delay;
        }
    }
    assert.equal(
        state.timers.some(timer => timer.ms >= RETRY_BASE && !timer.cleared),
        false,
        'no per-image retry timer is scheduled',
    );
    assert.equal(getImageAnalysisRetryDecision(img, identity, now + 1000).suppressed, true, 'limit suppresses retries');
    assert.equal(
        getImageAnalysisRetryDecision(img, identity, now + RETRY_RETENTION - 1).suppressed,
        true,
        'limited state stays suppressed for the retention window',
    );
    assert.equal(
        getImageAnalysisRetryDecision(img, identity, now + RETRY_RETENTION).suppressed,
        false,
        'the retention window restores a recovery attempt',
    );
});

test('failures are only re-evaluated on natural triggers, not per-image timers', () => {
    const { context, state } = loadHarness();
    const { getImageSourceIdentity, recordImageAnalysisFailure, getImageAnalysisPrecheck, isImageAnalysisRetrySuppressed } = context.__img;
    const img = makeImg();
    const identity = getImageSourceIdentity(img);
    const now = Date.now();
    recordImageAnalysisFailure(img, identity, now);
    assert.equal(
        state.timers.some(timer => timer.ms >= RETRY_BASE && !timer.cleared),
        false,
        'recording a failure does not arm an image retry timer',
    );
    const before = state.timers.length;
    const pre = getImageAnalysisPrecheck(img, identity, false, '');
    assert.equal(pre.skip, true, 'the precheck skips while suppressed');
    assert.equal(pre.reason, 'retry-suppressed');
    assert.equal(isImageAnalysisRetrySuppressed(img, identity, now + 1), true);
    assert.equal(state.timers.length, before, 'precheck and observe checks do not arm timers');
});

test('permanent and host-cooldown failures suppress without image timers', () => {
    const { context, state } = loadHarness();
    const {
        getImageSourceIdentity,
        recordImageAnalysisFailure,
        getImageAnalysisRetryDecision,
        getImageAnalysisPrecheck,
        getImageAnalysisFailureOptions,
    } = context.__img;
    const now = Date.now();
    const hostOptions = getImageAnalysisFailureOptions({
        success: false,
        analysisState: 'unresolved',
        hostCooldown: true,
        retryAfterMs: 45 * 1000,
        diagnostics: { retryable: true, status: 429 },
    }, now);
    assert.equal(hostOptions.permanent, false);
    assert.equal(hostOptions.hostCooldownUntil, now + 45 * 1000);
    const hostImg = makeImg({ src: 'https://cdn.example.test/host.jpg' });
    const hostId = getImageSourceIdentity(hostImg);
    const hostState = recordImageAnalysisFailure(hostImg, hostId, now, {
        hostCooldownUntil: hostOptions.hostCooldownUntil,
    });
    assert.equal(hostState.hostCooldownUntil, now + 45 * 1000);
    assert.equal(getImageAnalysisPrecheck(hostImg, hostId, false, '').reason, 'host-cooldown');
    assert.equal(getImageAnalysisRetryDecision(hostImg, hostId, now + 1000).suppressed, true);
    assert.equal(getImageAnalysisRetryDecision(hostImg, hostId, now + 45 * 1000).suppressed, false);
    assert.equal(state.timers.some(timer => timer.ms >= RETRY_BASE && !timer.cleared), false);

    const permanentOptions = getImageAnalysisFailureOptions({
        success: false,
        analysisState: 'failure',
        diagnostics: { retryable: false, status: 404 },
    }, now);
    assert.equal(permanentOptions.permanent, true);
    const permImg = makeImg({ src: 'https://cdn.example.test/missing.jpg' });
    const permId = getImageSourceIdentity(permImg);
    recordImageAnalysisFailure(permImg, permId, now, { permanent: true });
    assert.equal(getImageAnalysisRetryDecision(permImg, permId, now + RETRY_RETENTION * 5).suppressed, true);
    const pre = getImageAnalysisPrecheck(permImg, permId, false, '');
    assert.equal(pre.skip, true);
    assert.equal(pre.reason, 'permanent-failure');
    assert.equal(state.timers.some(timer => timer.ms >= RETRY_BASE && !timer.cleared), false);

    const transientOptions = getImageAnalysisFailureOptions({
        success: false,
        analysisState: 'unresolved',
        diagnostics: { retryable: true, status: 503 },
    }, now);
    assert.equal(transientOptions.transient, true);
    assert.equal(transientOptions.permanent, false);
});

test('a restored persisted suppression skips without arming a timer for a recreated element', async () => {
    const storage = createExtensionStorage();
    const first = loadHarness({ storage });
    const firstImg = makeImg({ src: 'https://cdn.example.test/restored.jpg' });
    const identity = first.context.__img.getImageSourceIdentity(firstImg);
    first.context.__img.recordImageAnalysisFailure(firstImg, identity, Date.now());
    await first.context.__img.flushImageAnalysisPersistentStates();

    const second = loadHarness({ storage });
    await second.context.__img.hydrateImageAnalysisPersistentStates();
    const before = second.state.timers.length;
    const recreated = makeImg({ src: 'https://cdn.example.test/restored.jpg' });
    const precheck = second.context.__img.getImageAnalysisPrecheck(recreated, identity, false, '');
    assert.equal(precheck.skip, true, 'the restored suppression skips');
    assert.equal(second.state.timers.length, before, 'no per-image timer is armed after reload');
});

test('a different image is not suppressed and resets the failure count; success clears it', () => {
    const { context } = loadHarness();
    const {
        getImageSourceIdentity,
        getImageAnalysisRetryDecision,
        recordImageAnalysisFailure,
        clearImageAnalysisFailure,
        isImageAnalysisRetrySuppressed,
    } = context.__img;
    const img = makeImg({ src: 'https://cdn.example.test/first.jpg' });
    const firstIdentity = getImageSourceIdentity(img);
    recordImageAnalysisFailure(img, firstIdentity, 1000);

    img.src = 'https://cdn.example.test/second.jpg';
    const secondIdentity = getImageSourceIdentity(img);
    assert.equal(isSameImageIdentity(firstIdentity, secondIdentity), false, 'a src change is a different image');
    assert.equal(getImageAnalysisRetryDecision(img, secondIdentity, 1000).suppressed, false);
    const state = recordImageAnalysisFailure(img, secondIdentity, 1000);
    assert.equal(state.failures, 1, 'the failure count does not carry across images');
    assert.equal(isImageAnalysisRetrySuppressed(img, secondIdentity, 1001), true);

    clearImageAnalysisFailure(img);
    assert.equal(isImageAnalysisRetrySuppressed(img, secondIdentity, 1001), false, 'success clears the retry state');
});

function isSameImageIdentity(first, second) {
    return loadHarness().context.__img.isSameImageIdentity(first, second);
}

test('failure counts persist across recreated elements and identity revisits', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, recordImageAnalysisFailure, getImageAnalysisRetryDecision } = context.__img;
    const first = makeImg({ src: 'https://cdn.example.test/regen.jpg' });
    const identity = getImageSourceIdentity(first);
    const t0 = 1000;
    recordImageAnalysisFailure(first, identity, t0);
    const recreated = makeImg({ src: 'https://cdn.example.test/regen.jpg' });
    const second = recordImageAnalysisFailure(recreated, identity, t0 + 1000);
    assert.equal(second.failures, 2, 'a recreated element inherits the failure count');

    const roundTrip = makeImg({ src: 'https://cdn.example.test/a.jpg' });
    const identityA = getImageSourceIdentity(roundTrip);
    recordImageAnalysisFailure(roundTrip, identityA, t0);
    roundTrip.src = 'https://cdn.example.test/b.jpg';
    const identityB = getImageSourceIdentity(roundTrip);
    recordImageAnalysisFailure(roundTrip, identityB, t0 + 1);
    roundTrip.src = 'https://cdn.example.test/a.jpg';
    const back = recordImageAnalysisFailure(roundTrip, identityA, t0 + 2);
    assert.equal(back.failures, 2, 'returning to an earlier identity keeps its count');
    assert.equal(getImageAnalysisRetryDecision(roundTrip, identityA, t0 + 3).suppressed, true);
});

test('unknown failures stay normal failures instead of permanent suppression', () => {
    const { context } = loadHarness();
    const {
        getImageSourceIdentity,
        getImageAnalysisFailureOptions,
        recordImageAnalysisFailure,
        getImageAnalysisRetryDecision,
        getImageAnalysisPrecheck,
    } = context.__img;
    const now = Date.now();
    for (const response of [
        null,
        { success: false, analysisState: 'unresolved', diagnostics: { category: 'response-contract', phase: 'content' } },
        { success: false, analysisState: 'failure', diagnostics: { retryable: false, status: 401 } },
        { success: false, analysisState: 'failure' },
    ]) {
        const options = getImageAnalysisFailureOptions(response, now);
        assert.equal(options.permanent, false, 'unknown/unauthorised failures are not permanent');
        assert.equal(options.transient, false);
    }

    const unknownImg = makeImg({ src: 'https://cdn.example.test/unknown.jpg' });
    const unknownId = getImageSourceIdentity(unknownImg);
    const options = getImageAnalysisFailureOptions({ success: false, analysisState: 'failure' }, now);
    recordImageAnalysisFailure(unknownImg, unknownId, now, { ...options, targetKey: '' });
    assert.equal(getImageAnalysisRetryDecision(unknownImg, unknownId, now + RETRY_BASE + 1).suppressed, false,
        'unknown failure recovers after the normal backoff');
    const precheck = getImageAnalysisPrecheck(makeImg({ src: 'https://cdn.example.test/unknown.jpg' }), unknownId, false, '');
    assert.equal(precheck.reason, 'retry-suppressed', 'normal failure is not labelled permanent');

    const resourceImg = makeImg({ src: 'https://cdn.example.test/resource.jpg' });
    const resourceId = getImageSourceIdentity(resourceImg);
    const resourceOptions = getImageAnalysisFailureOptions({
        success: false,
        diagnostics: { retryable: false, category: 'resource-limit' },
    }, now);
    assert.equal(resourceOptions.permanent, true, 'resource-limit is an evidenced permanent failure');
});

test('permanent deadline is fixed at record time and host cooldown cap matches specification', () => {
    const { context } = loadHarness();
    const {
        getImageSourceIdentity,
        recordImageAnalysisFailure,
        getImageAnalysisRetryDecision,
        parseLoadedImageAnalysisState,
    } = context.__img;
    const now = 1_000_000;
    const img = makeImg({ src: 'https://cdn.example.test/permanent.jpg' });
    const identity = getImageSourceIdentity(img);
    recordImageAnalysisFailure(img, identity, now, { transient: true, targetKey: '' });
    recordImageAnalysisFailure(img, identity, now + 1, { permanent: true, targetKey: '' });
    // Transient expiry causes another evaluation/persist, but permanentUntil must not move.
    assert.equal(getImageAnalysisRetryDecision(img, identity, now + 1 + RETRY_TRANSIENT_RETENTION + 1).suppressed, true);
    const permanentUntil = now + 1 + RETRY_PERMANENT_RETENTION;
    assert.equal(getImageAnalysisRetryDecision(img, identity, permanentUntil - 1).suppressed, true);
    assert.equal(getImageAnalysisRetryDecision(img, identity, permanentUntil).suppressed, false);

    const raw = JSON.stringify([['["img",["x"]]', {
        state: 'failed',
        updatedAt: now,
        targetKey: '',
        hostCooldownUntil: now + HOST_RETRY_AFTER_MAX + 120_000,
        hostCooldownEpoch: 0,
    }]]);
    const parsed = parseLoadedImageAnalysisState(raw, now);
    const value = parsed.get('["img",["x"]]');
    assert.equal(value.hostCooldownUntil, 0, 'host cooldown beyond the 30-minute cap is rejected');
});

test('a background host-cooldown clear releases the local duplicated deadline', () => {
    const { context, imageAnalyzedSources, processedImages } = loadHarness();
    const {
        getImageSourceIdentity,
        recordImageAnalysisFailure,
        getImageAnalysisPrecheck,
        getImageAnalysisRetryDecision,
    } = context.__img;
    const now = Date.now();
    const img = makeImg({ src: 'https://cdn.example.test/host-clear.jpg' });
    const identity = getImageSourceIdentity(img);
    recordImageAnalysisFailure(img, identity, now, { hostCooldownUntil: now + HOST_RETRY_AFTER_MAX });
    assert.equal(getImageAnalysisRetryDecision(img, identity, now + 1000).suppressed, true);
    assert.match(contentSource, /request\.action === 'hostCooldownCleared'/);
    context.hostCooldownSyncEpoch += 1;
    const decision = getImageAnalysisRetryDecision(img, identity, now + 1000);
    assert.equal(decision.suppressed, false, 'the old host-cooldown epoch no longer suppresses');
    const precheck = getImageAnalysisPrecheck(img, identity, false, '');
    assert.equal(precheck.skip, false, 'the image can be re-analyzed after background clears cooldown');
    void imageAnalyzedSources;
    void processedImages;
});

test('cooled candidate hosts are skipped without blocking other hosts', () => {
    const { context } = loadHarness();
    const { getCandidateOriginKey, isCooledCandidateUrl } = context.__img;
    const cooled = new Set(['https://cdn.example.test']);
    assert.equal(getCandidateOriginKey('https://cdn.example.test/a.png'), 'https://cdn.example.test');
    assert.equal(isCooledCandidateUrl('https://cdn.example.test/b.webp', cooled), true);
    assert.equal(isCooledCandidateUrl('https://backup.example.test/b.webp', cooled), false,
        'a different host candidate is still tried');
    assert.equal(isCooledCandidateUrl('https://cdn.example.test:8443/b.webp', cooled), false,
        'a different port is a different origin');
});

test('origin-backed host cooldown stays suppressed after its time window until a clear event', () => {
    const { context } = loadHarness();
    const {
        getImageSourceIdentity,
        recordImageAnalysisFailure,
        getImageAnalysisRetryDecision,
        getHostCooldownRemaining,
        handleHostCooldownClearedNotification,
    } = context.__img;
    const now = Date.now();
    const img = makeImg({ src: 'https://cdn.example.test/slow.jpg' });
    const identity = getImageSourceIdentity(img);
    recordImageAnalysisFailure(img, identity, now, {
        hostCooldownUntil: now + 30_000,
        hostCooldownOrigin: 'https://cdn.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: context.hostCooldownSyncEpoch,
        targetKey: '',
    });
    assert.ok(getHostCooldownRemaining('https://cdn.example.test/other.jpg', now) > 0,
        'host cooldown cache blocks new images while cooling');
    assert.equal(getImageAnalysisRetryDecision(img, identity, now + 60_000).suppressed, true,
        'the old failed element stays suppressed after the time window');
    assert.equal(getHostCooldownRemaining('https://cdn.example.test/other.jpg', now + 30_000), 0,
        'new image checks can probe once the host window expires');
    assert.equal(getHostCooldownRemaining('https://cdn.example.test/other.jpg', now + 60_000), 0);

    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        host: 'https://cdn.example.test',
        generation: 1,
        epoch: context.hostCooldownSyncEpoch,
    });
    assert.equal(getHostCooldownRemaining('https://cdn.example.test/other.jpg', now + 1), 0);
    assert.equal(getImageAnalysisRetryDecision(img, identity, now + 60_001).suppressed, false,
        'background clear notification releases the old failed element');

    // Even without a clear notification, the element recovers after deadline + bounded grace.
    const noNotifyImg = makeImg({ src: 'https://cdn.example.test/no-notify.jpg' });
    const noNotifyId = getImageSourceIdentity(noNotifyImg);
    recordImageAnalysisFailure(noNotifyImg, noNotifyId, now, {
        hostCooldownUntil: now + 30_000,
        hostCooldownOrigin: 'https://cdn.example.test',
        hostCooldownGeneration: context.hostCooldownGenerations.get('https://cdn.example.test') || 0,
        hostCooldownEpoch: context.hostCooldownSyncEpoch,
        targetKey: '',
    });
    assert.equal(getImageAnalysisRetryDecision(noNotifyImg, noNotifyId, now + 30_000).suppressed, true,
        'deadline alone does not release the suppressed element');
    assert.equal(
        getImageAnalysisRetryDecision(noNotifyImg, noNotifyId, now + 30_000 + HOST_STALE_GRACE - 1).suppressed,
        true,
        'the bounded grace still suppresses right before release');
    assert.equal(
        getImageAnalysisRetryDecision(noNotifyImg, noNotifyId, now + 30_000 + HOST_STALE_GRACE).suppressed,
        false,
        'deadline plus bounded grace restores a natural-trigger attempt');
    assert.equal(getImageAnalysisRetryDecision(noNotifyImg, noNotifyId, now + 30_000 + HOST_STALE_GRACE).failures, 0);
    assert.match(contentSource, /hasUsableHostCooldownCandidate\(targetUrl, debugAllDetections, Date\.now\(\)\)/);
    assert.match(contentSource, /reason: 'host-cooldown'/);
});

test('host cooldown hydration restores active background cooldown for new content scripts', async () => {
    const storage = createExtensionStorage();
    const now = Date.now();
    storage.data.set(HOST_STORAGE_KEY, JSON.stringify([['https://cdn.example.test', {
        failures: 1,
        cooldownUntil: now + 45_000,
        updatedAt: now,
        lastStatus: 429,
    }]]));
    const harness = loadHarness({ storage });
    const { hydrateImageAnalysisPersistentStates, getHostCooldownStateForUrl, hasUsableHostCooldownCandidate } = harness.context.__img;
    await hydrateImageAnalysisPersistentStates();
    const state = getHostCooldownStateForUrl('https://cdn.example.test/new.jpg', now + 1000);
    assert.ok(state && state.retryAfterMs > 0, 'active persisted host cooldown is restored into the cache');
    assert.equal(hasUsableHostCooldownCandidate('https://cdn.example.test/new.jpg', false, now + 1000), false,
        'a new image on the restored cooling host is skipped before sending');
    assert.equal(hasUsableHostCooldownCandidate(
        ['https://cdn.example.test/new.jpg', 'https://healthy.example.test/ok.jpg'], false, now + 1000), true,
        'an array with a healthy candidate is allowed');
});

test('host cooldown entry gate is candidate-aware and keeps healthy alternates', () => {
    const { context } = loadHarness();
    const {
        updateHostCooldownCache,
        hasUsableHostCooldownCandidate,
        getCooledCandidateDecision,
        getHostCooldownStateForUrl,
        noteCandidateHostCooldown,
    } = context.__img;
    const now = Date.now();
    updateHostCooldownCache({
        hostCooldownUntil: now + 60_000,
        hostCooldownOrigin: 'https://cooled.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: context.hostCooldownSyncEpoch,
    }, now);
    const candidates = ['https://cooled.example.test/a.png', 'https://healthy.example.test/a.jpg'];
    assert.equal(hasUsableHostCooldownCandidate(candidates, false, now), true,
        'a cooled first candidate does not block a healthy second candidate at the entry gate');
    const cooled = getCooledCandidateDecision(candidates[0], new Set(), now);
    assert.equal(cooled.skip, true, 'the cooled candidate itself is skipped');
    assert.equal(cooled.failure.hostCooldown, true);
    assert.equal(cooled.failure.hostCooldownOrigin, 'https://cooled.example.test');
    const healthy = getCooledCandidateDecision(candidates[1], new Set(), now);
    assert.equal(healthy.skip, false, 'the healthy candidate is not skipped');

    // An empty cached first candidate must not bypass the gate for a cooled second candidate.
    context.contentMetadataCache.set('https://empty-cache.example.test/a.jpg', {});
    assert.equal(hasUsableHostCooldownCandidate(
        ['https://empty-cache.example.test/a.jpg', 'https://cooled.example.test/b.jpg'], false, now), true);
    assert.equal(getCooledCandidateDecision('https://cooled.example.test/b.jpg', new Set(), now).skip, true,
        'a cooled candidate is skipped regardless of another candidate cache presence');

    // Debug mode bypasses the content-side entry gate; background still protects the host.
    assert.equal(hasUsableHostCooldownCandidate('https://cooled.example.test/a.png', true, now), true,
        'debug forced fetch bypasses the entry gate');
    assert.match(contentSource, /hasUsableHostCooldownCandidate\(targetUrl, debugAllDetections, Date\.now\(\)\)/);
    assert.match(contentSource, /debugAllDetections\s*\? \{ skip: false, origin: candidateOrigin, failure: null \}/);

    // A cooled origin answered during an analysis is remembered even when another candidate resolves.
    const options = {
        hostCooldownUntil: now + 30_000,
        hostCooldownOrigin: 'https://other-cooled.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: context.hostCooldownSyncEpoch,
    };
    noteCandidateHostCooldown(options, new Set(), '', now);
    assert.ok(getHostCooldownStateForUrl('https://other-cooled.example.test/x.jpg', now + 1000),
        'deferred candidate cooldown is cached even if a later candidate resolves');
});

test('host clear notification clears only the matching host cache entry', () => {
    const { context } = loadHarness();
    const { updateHostCooldownCache, getHostCooldownStateForUrl, handleHostCooldownClearedNotification } = context.__img;
    const now = Date.now();
    updateHostCooldownCache({
        hostCooldownUntil: now + 60_000,
        hostCooldownOrigin: 'https://a.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: context.hostCooldownSyncEpoch,
    }, now);
    updateHostCooldownCache({
        hostCooldownUntil: now + 60_000,
        hostCooldownOrigin: 'https://b.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: context.hostCooldownSyncEpoch,
    }, now);
    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        host: 'https://a.example.test',
        generation: 0,
        epoch: context.hostCooldownSyncEpoch,
    });
    assert.equal(getHostCooldownStateForUrl('https://a.example.test/x.jpg', now + 1000), null,
        'matching host cache is cleared before its deadline');
    assert.ok(getHostCooldownStateForUrl('https://b.example.test/x.jpg', now + 1000),
        'other host cache survives the host-specific clear');
    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        host: '',
        clearedAll: true,
        epoch: context.hostCooldownSyncEpoch + 1,
    });
    assert.equal(getHostCooldownStateForUrl('https://b.example.test/x.jpg', now + 1000), null,
        'clear-all clears remaining host caches');
});

test('precheck stays bypassed by cached candidates and runs before the candidate loop', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, recordImageAnalysisFailure, getImageAnalysisPrecheck, hasCachedImageTargetResult } = context.__img;
    const img = makeImg({ src: 'https://cdn.example.test/cached-precheck.jpg' });
    const identity = getImageSourceIdentity(img);
    const now = Date.now();
    recordImageAnalysisFailure(img, identity, now, { hostCooldownUntil: now + 60_000, targetKey: '' });
    assert.equal(getImageAnalysisPrecheck(img, identity, false, '').skip, true, 'suppressed without a cached result');
    context.contentMetadataCache.set('https://cdn.example.test/cached-precheck.jpg', { width: 1 });
    assert.equal(hasCachedImageTargetResult('https://cdn.example.test/cached-precheck.jpg', false), true);
    const precheckIndex = contentSource.indexOf('getImageAnalysisPrecheck(img, sourceIdentity, debugAllDetections, analysisTargetKey)');
    const hasCachedIndex = contentSource.indexOf('const hasCachedCandidate = hasCachedImageTargetResult');
    const gateIndex = contentSource.indexOf('hasUsableHostCooldownCandidate(targetUrl, debugAllDetections', precheckIndex);
    const loopIndex = contentSource.indexOf('for (const [candidateIndex, url] of urlsToTry.entries())');
    const sendIndex = contentSource.indexOf('sendMessageToBrave(message)', loopIndex);
    assert.ok(hasCachedIndex > 0 && hasCachedIndex < precheckIndex, 'cached candidate is checked before precheck');
    assert.ok(precheckIndex < gateIndex && gateIndex < loopIndex && loopIndex < sendIndex,
        'precheck and host gate run before the candidate loop and any send');
    assert.match(contentSource, /const precheck = shouldRunImageAnalysisPrecheck\(hasCachedCandidate, debugAllDetections\)/);
    const cooledLoopIndex = contentSource.indexOf('const cooledDecision = debugAllDetections');
    assert.ok(cooledLoopIndex > loopIndex && cooledLoopIndex < sendIndex,
        'the candidate-level host cooldown check runs inside the loop before sending');
});

test('a cooled candidate left untried prevents confirmed-empty from persisting', () => {
    const { context } = loadHarness();
    const {
        getImageSourceIdentity,
        getCooledCandidateDecision,
        resolveImageAnalysisOutcome,
        recordImageAnalysisFailure,
        getImageAnalysisPrecheck,
        updateHostCooldownCache,
        getHostCooldownStateForUrl,
    } = context.__img;
    const now = Date.now();
    const cooledUrl = 'https://cooled.example.test/a.png';
    const healthyUrl = 'https://healthy.example.test/a.jpg';
    updateHostCooldownCache({
        hostCooldownUntil: now + 60_000,
        hostCooldownOrigin: 'https://cooled.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: context.hostCooldownSyncEpoch,
    }, now);
    const decision = getCooledCandidateDecision(cooledUrl, new Set(), now);
    assert.equal(decision.skip, true);
    const cooledFailure = decision.failure;
    assert.ok(Number.isFinite(cooledFailure.hostCooldownUntil) &&
        cooledFailure.hostCooldownUntil === now + 60_000,
    'cooled candidate carries its absolute deadline');

    const result = resolveImageAnalysisOutcome({
        analysisOutcome: 'confirmed-empty',
        failureResponse: null,
        sawConfirmedEmpty: true,
        candidateFailureResponses: [cooledFailure],
    });
    assert.equal(result.outcome, 'failure', 'an untried cooled candidate prevents empty confirmation');
    assert.equal(result.failureResponse, cooledFailure);

    const emptyOnly = resolveImageAnalysisOutcome({
        analysisOutcome: 'confirmed-empty',
        failureResponse: null,
        sawConfirmedEmpty: true,
        candidateFailureResponses: [],
    });
    assert.equal(emptyOnly.outcome, 'confirmed-empty', 'all candidates tried empty still confirms empty');
    const resolved = resolveImageAnalysisOutcome({
        analysisOutcome: 'resolved',
        failureResponse: cooledFailure,
        sawConfirmedEmpty: true,
        candidateFailureResponses: [cooledFailure],
    });
    assert.equal(resolved.outcome, 'resolved', 'a resolved candidate still wins');

    // Even after cooldown clears, the element is not persisted as confirmed-empty.
    const img = makeImg({ src: cooledUrl });
    const identity = getImageSourceIdentity(img);
    recordImageAnalysisFailure(img, identity, now, {
        targetKey: '',
        hostCooldownUntil: cooledFailure.hostCooldownUntil,
        hostCooldownOrigin: cooledFailure.hostCooldownOrigin,
        hostCooldownGeneration: cooledFailure.hostCooldownGeneration,
        hostCooldownEpoch: cooledFailure.hostCooldownEpoch,
    });
    assert.ok(getHostCooldownStateForUrl(cooledUrl, now + 1000), 'the cooled host stays cached');
    context.hostCooldownCache.clear();
    const pre = getImageAnalysisPrecheck(img, identity, false, '');
    assert.notEqual(pre.reason, 'persisted-empty', 'a cooled candidate is not persisted as empty');
    void healthyUrl;

    assert.match(contentSource, /resolveImageAnalysisOutcome\(\{/);
    assert.match(contentSource, /resolveImageAnalysisOutcome\(\{\s*analysisOutcome,/);
});

test('content host cooldown cache ignores late notifications and stale hydrated entries', async () => {
    const storage = createExtensionStorage();
    const now = Date.now();
    storage.data.set(HOST_STORAGE_KEY, JSON.stringify([['https://stale.example.test', {
        failures: 1,
        cooldownUntil: now + 60_000,
        updatedAt: now,
        lastStatus: 429,
    }]]));
    storage.data.set(HOST_META_STORAGE_KEY, JSON.stringify({
        epoch: 1,
        generations: [['https://stale.example.test', 2]],
    }));
    const harness = loadHarness({ storage });
    const { hydrateImageAnalysisPersistentStates, getHostCooldownStateForUrl, handleHostCooldownClearedNotification, updateHostCooldownCache } = harness.context.__img;
    // Simulate a clear notification arriving before hydrate writes caches.
    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        host: 'https://stale.example.test',
        generation: 2,
        epoch: 1,
        notifiedAt: now + 1000,
    });
    harness.context.hostCooldownCache.clear();
    await hydrateImageAnalysisPersistentStates();
    assert.equal(getHostCooldownStateForUrl('https://stale.example.test/a.jpg', now + 1000), null,
        'a stored entry older than the clear notification is not restored');

    // A notification older than a freshly established cooldown does not delete it.
    updateHostCooldownCache({
        hostCooldownUntil: now + 120_000,
        hostCooldownOrigin: 'https://live.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: harness.context.hostCooldownSyncEpoch,
    }, now + 5000);
    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        host: 'https://live.example.test',
        generation: 0,
        epoch: harness.context.hostCooldownSyncEpoch,
        notifiedAt: now + 1000,
    });
    assert.ok(getHostCooldownStateForUrl('https://live.example.test/a.jpg', now + 6000),
        'a stale clear notification does not drop a newer cooldown cache');

    // Non-http candidates do not share the "null" bucket.
    assert.equal(harness.context.__img.getCandidateOriginKey('data:text/plain,hi'), '');
    assert.equal(harness.context.__img.getCandidateOriginKey('blob:https://example.test/x'), '');
});

test('precheck is bypassed in debug forced fetch like the other gates', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, recordImageAnalysisFailure, getImageAnalysisPrecheck } = context.__img;
    const img = makeImg({ src: 'https://cdn.example.test/debug-precheck.jpg' });
    const identity = getImageSourceIdentity(img);
    const now = Date.now();
    recordImageAnalysisFailure(img, identity, now, { hostCooldownUntil: now + 60_000, targetKey: '' });
    assert.equal(getImageAnalysisPrecheck(img, identity, false, '').skip, true);
    const { shouldRunImageAnalysisPrecheck } = context.__img;
    assert.equal(shouldRunImageAnalysisPrecheck(false, false), true);
    assert.equal(shouldRunImageAnalysisPrecheck(true, false), false, 'cached candidate bypasses precheck');
    assert.equal(shouldRunImageAnalysisPrecheck(false, true), false, 'debug forced fetch bypasses precheck');
    const precheckIndex = contentSource.indexOf('getImageAnalysisPrecheck(img, sourceIdentity, debugAllDetections, analysisTargetKey)');
    const guardIndex = contentSource.indexOf('const precheck = shouldRunImageAnalysisPrecheck(hasCachedCandidate, debugAllDetections)');
    assert.ok(guardIndex > 0 && guardIndex < precheckIndex,
        'debug forced fetch bypasses the retry precheck like caches and entry gates');
});

test('stale grace value and absolute cooldown deadlines are fixed', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, recordImageAnalysisFailure, getImageAnalysisRetryDecision } = context.__img;
    assert.equal(HOST_STALE_GRACE, 10 * 60 * 1000);
    assert.equal(context.IMAGE_ANALYSIS_HOST_COOLDOWN_STALE_GRACE_MS, HOST_STALE_GRACE);
    const now = 1_000_000;
    const img = makeImg({ src: 'https://cdn.example.test/deadline.jpg' });
    const identity = getImageSourceIdentity(img);
    const options = context.__img.getImageAnalysisFailureOptions({
        hostCooldown: true,
        retryAfterMs: 60_000,
        hostCooldownUntil: now + 10_000,
        hostCooldownOrigin: 'https://cdn.example.test',
        hostCooldownGeneration: context.hostCooldownGenerations.get('https://cdn.example.test') || 0,
        hostCooldownEpoch: context.hostCooldownSyncEpoch,
    }, now);
    assert.equal(options.hostCooldownUntil, now + 10_000,
        'the absolute deadline from the background response is preserved');
    recordImageAnalysisFailure(img, identity, now, { ...options, targetKey: '' });
    assert.equal(
        getImageAnalysisRetryDecision(img, identity, now + 60_000).suppressed,
        true,
        'element suppression is not extended by a re-added relative interval',
    );
});

test('hydrate after a clear notification does not revive stale stored cooldown', async () => {
    const storage = createExtensionStorage();
    const now = Date.now();
    storage.data.set(HOST_STORAGE_KEY, JSON.stringify([['https://late.example.test', {
        failures: 1,
        cooldownUntil: now + 60_000,
        updatedAt: now,
        lastStatus: 429,
    }]]));
    storage.data.set(HOST_META_STORAGE_KEY, JSON.stringify({
        epoch: 0,
        generations: [['https://late.example.test', 1]],
    }));
    const harness = loadHarness({ storage });
    const { hydrateImageAnalysisPersistentStates, handleHostCooldownClearedNotification, getHostCooldownStateForUrl } = harness.context.__img;
    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        host: 'https://late.example.test',
        generation: 2,
        epoch: 0,
        notifiedAt: now + 500,
    });
    await hydrateImageAnalysisPersistentStates();
    assert.equal(getHostCooldownStateForUrl('https://late.example.test/a.jpg', now + 1000), null,
        'stale stored cooldown is not revived after a clear notification during hydrate');

    const { noteCandidateHostCooldown, updateHostCooldownCache } = harness.context.__img;
    noteCandidateHostCooldown({
        hostCooldownUntil: now + 60_000,
        hostCooldownOrigin: 'data:text/plain,hi',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: harness.context.hostCooldownSyncEpoch,
    }, new Set(), '', now);
    assert.equal(harness.context.hostCooldownCache.get('null') || null, null,
        'non-http candidates never create a shared null bucket');
    updateHostCooldownCache({
        hostCooldownUntil: now + 60_000,
        hostCooldownOrigin: 'blob:https://example.test/x',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: harness.context.hostCooldownSyncEpoch,
    }, now);
    assert.equal(harness.context.hostCooldownCache.size, 0, 'only http(s) origins are cached');
});

test('background persisted host cooldown format round-trips into the content parser', () => {
    const backgroundSourceText = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');
    const backgroundKey = /const HOST_COOLDOWN_STORAGE_KEY = '([^']+)';/.exec(backgroundSourceText);
    assert.ok(backgroundKey, 'background storage key is declared');
    assert.equal(backgroundKey[1], HOST_STORAGE_KEY, 'background and content share the same storage key');
    const now = Date.now();
    const payload = JSON.stringify([['https://cdn.example.test', {
        failures: 2,
        cooldownUntil: now + 45_000,
        updatedAt: now,
        lastStatus: 429,
        redirectHost: '',
        probeInFlight: 0,
        probeId: 0,
    }]]);
    const { parseLoadedHostCooldownStates } = loadHarness().context.__img;
    const parsed = parseLoadedHostCooldownStates(payload, now);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0][0], 'https://cdn.example.test');
    assert.equal(parsed[0][1], now + 45_000);
    assert.equal(parseLoadedHostCooldownStates(payload, now + HOST_COOLDOWN_TTL).length, 0,
        'entries past the background TTL are rejected by content');
    const tooMany = JSON.stringify(Array.from({ length: HOST_COOLDOWN_MAX_ENTRIES + 10 }, (_, index) => [
        `https://h${index}.example.test`,
        { cooldownUntil: now + 30_000, updatedAt: now },
    ]));
    assert.equal(parseLoadedHostCooldownStates(tooMany, now).length, HOST_COOLDOWN_MAX_ENTRIES,
        'content caps hydrated host cooldown entries');
});

test('hostCooldownStarted notification caches the deadline and started state', () => {
    const { context } = loadHarness();
    const { handleHostCooldownStartedNotification, getHostCooldownStateForUrl } = context.__img;
    const now = Date.now();
    const handled = handleHostCooldownStartedNotification({
        action: 'hostCooldownStarted',
        host: 'https://cdn.example.test',
        cooldownUntil: now + 55_000,
        retryAfterMs: 55_000,
        status: 429,
        generation: 1,
        epoch: context.hostCooldownSyncEpoch,
    });
    assert.equal(handled, true);
    const state = getHostCooldownStateForUrl('https://cdn.example.test/a.jpg', now + 1000);
    assert.ok(state && state.retryAfterMs > 0, 'started notification fills the host cache');
    assert.ok(context.hostCooldownStartedHosts.has('https://cdn.example.test'), 'started state is tracked for UI');
    assert.equal(handleHostCooldownStartedNotification({ host: 'file:///tmp/x.png', retryAfterMs: 5000 }), false,
        'non-http hosts are ignored');
});

test('a confirmed-empty candidate stops the loop when the adapter declares it', () => {
    const { context } = loadHarness();
    const { resolveImageAnalysisOutcome } = context.__img;
    // adapter flag is read in checkImageMetadata; verify wiring and empty-result behavior.
    assert.match(contentSource, /if \(adapter\.continueOnConfirmedEmpty === false\) result\.adapterStopsOnConfirmedEmpty = true;/);
    assert.match(contentSource, /if \(stopCandidateSearch\) break;/);
    const result = resolveImageAnalysisOutcome({
        analysisOutcome: 'confirmed-empty',
        failureResponse: null,
        sawConfirmedEmpty: true,
        candidateFailureResponses: [],
    });
    assert.equal(result.outcome, 'confirmed-empty');
});

test('stale hostCooldownStarted after a clear is discarded, new starts apply', () => {
    const { context } = loadHarness();
    const { handleHostCooldownClearedNotification, handleHostCooldownStartedNotification, getHostCooldownStateForUrl } = context.__img;
    const now = Date.now();
    context.hostCooldownSyncEpoch = 3;
    context.hostCooldownGenerations.set('https://cdn.example.test', 4);
    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        host: 'https://cdn.example.test',
        generation: 5,
        epoch: 3,
        notifiedAt: now - 100,
    });
    const stale = handleHostCooldownStartedNotification({
        action: 'hostCooldownStarted',
        host: 'https://cdn.example.test',
        cooldownUntil: now + 60_000,
        retryAfterMs: 60_000,
        generation: 4,
        epoch: 3,
        startedAt: now - 200,
    });
    assert.equal(stale, false, 'an older generation start is discarded');
    assert.equal(getHostCooldownStateForUrl('https://cdn.example.test/a.jpg', now), null);
    const staleByTime = handleHostCooldownStartedNotification({
        action: 'hostCooldownStarted',
        host: 'https://cdn.example.test',
        cooldownUntil: now + 60_000,
        retryAfterMs: 60_000,
        generation: 5,
        epoch: 3,
        startedAt: now - 200,
    });
    assert.equal(staleByTime, false, 'a start older than the clear timestamp is discarded');
    const fresh = handleHostCooldownStartedNotification({
        action: 'hostCooldownStarted',
        host: 'https://cdn.example.test',
        cooldownUntil: now + 60_000,
        retryAfterMs: 60_000,
        generation: 5,
        epoch: 3,
        startedAt: now + 100,
    });
    assert.equal(fresh, true, 'a new start after the clear applies');
    assert.ok(getHostCooldownStateForUrl('https://cdn.example.test/a.jpg', now + 200));

    // Older epoch is rejected.
    assert.equal(handleHostCooldownStartedNotification({
        action: 'hostCooldownStarted',
        host: 'https://cdn.example.test',
        cooldownUntil: now + 60_000,
        retryAfterMs: 60_000,
        generation: 99,
        epoch: 2,
        startedAt: now + 500,
    }), false, 'older epoch starts are discarded');

    // clearedAll timestamp is consulted even without epoch advancement.
    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        clearedAll: true,
        epoch: 3,
        notifiedAt: now + 1000,
    });
    assert.equal(handleHostCooldownStartedNotification({
        action: 'hostCooldownStarted',
        host: 'https://other.example.test',
        cooldownUntil: now + 60_000,
        retryAfterMs: 60_000,
        generation: 0,
        epoch: 3,
        startedAt: now + 900,
    }), false, 'clearedAll timestamp rejects starts older than the clear');
    assert.equal(handleHostCooldownStartedNotification({
        action: 'hostCooldownStarted',
        host: 'https://other.example.test',
        cooldownUntil: now + 60_000,
        retryAfterMs: 60_000,
        generation: 0,
        epoch: 3,
        startedAt: now + 1000,
    }), true, 'a start in the same millisecond after clear is accepted');
});

test('cooldown clear re-observes elements by failed origin and viewport, not by enqueue-all', () => {
    const { context, state, processedImages } = loadHarness();
    const { reobserveCooledElementsAfterClear, getImageSourceIdentity, recordImageAnalysisFailure } = context.__img;
    const cooledOrigin = 'https://cooled.example.test';
    const matching = makeImg({ src: 'https://display.example.test/thumb.jpg' });
    const unrelated = makeImg({ src: 'https://other.example.test/thumb.jpg' });
    matching.isConnected = true;
    unrelated.isConnected = true;
    const video = { tagName: 'VIDEO', isConnected: true, currentSrc: 'https://cooled.example.test/v.mp4', src: '' };
    const processed = makeImg({ src: 'https://cooled.example.test/done.jpg' });
    processed.isConnected = true;
    processedImages.set(processed, { badge: { _mediaType: 'image' } });
    recordImageAnalysisFailure(matching, getImageSourceIdentity(matching), Date.now(), {
        hostCooldownUntil: Date.now() + 60_000,
        hostCooldownOrigin: cooledOrigin,
        targetKey: '',
    });
    context.viewportAnalysisQueue.running.set(makeImg({ src: 'https://cooled.example.test/running.jpg' }), {});
    const observedImages = [];
    const observedVideos = [];
    context.viewportAnalysisQueue.observer = {
        observe: img => observedImages.push(img),
        unobserve: () => {},
    };
    context.videoMetadataIntersectionObserver = {
        observe: el => observedVideos.push(el),
        unobserve: () => {},
    };
    context.videoSelectedSources = new Map();
    context.videoSelectedSources.set(video, 'https://cooled.example.test/v.mp4');
    context.window = {
        SiteAdapters: [{
            match: () => true,
            resolve: () => { throw new Error('resolve must not run during requeue matching'); },
            videoCandidates: () => { throw new Error('videoCandidates must not run during requeue matching'); },
        }],
    };
    context.pendingVideoAnalyses = new Map();
    context.runningVideoAnalyses = new Set();
    const running = makeImg({ src: 'https://cooled.example.test/busy.jpg' });
    running.isConnected = true;
    const disconnected = makeImg({ src: 'https://cooled.example.test/off.jpg' });
    disconnected.isConnected = false;
    context.viewportAnalysisQueue.running.set(running, {});
    context.document = {
        baseURI: 'https://display.example.test/',
        querySelectorAll: () => [matching, unrelated, video, processed, running, disconnected],
    };
    const count = reobserveCooledElementsAfterClear(new Set([cooledOrigin]), false);
    assert.equal(count, 2, 'the failed-origin image and the cooled video are re-observed');
    assert.deepEqual(observedImages, [matching], 'only the matching image uses the viewport observer');
    assert.deepEqual(observedVideos, [video], 'video candidates use the video observer');
    assert.equal(state.enqueued.length, 0, 're-observation never enqueues offscreen elements directly');
    const all = reobserveCooledElementsAfterClear(new Set(), true);
    assert.equal(all, 3, 'clearedAll re-observes every unprocessed element through observers');
});

test('candidate stops only on existence-confirmed empty and cached empty matches', () => {
    const { context } = loadHarness();
    const { shouldStopCandidateSearchAfterResponse, shouldStopCachedCandidateSearch } = context.__img;
    assert.equal(shouldStopCandidateSearchAfterResponse('confirmed-empty', {}, true), true);
    assert.equal(shouldStopCandidateSearchAfterResponse('confirmed-empty', { parserState: 'empty-confirmed' }, true), true);
    assert.equal(shouldStopCandidateSearchAfterResponse('confirmed-empty', { displaySuppressed: true }, true), true,
        'a display-gated empty is still existence-confirmed for an adapter that declares a stop');
    assert.equal(shouldStopCandidateSearchAfterResponse('confirmed-empty', { parserState: 'unsupported-format' }, true), false,
        'unsupported-format still tries later candidates');
    assert.equal(shouldStopCandidateSearchAfterResponse('confirmed-empty', {}, false), false);
    assert.equal(shouldStopCandidateSearchAfterResponse('resolved', {}, true), false);
    const emptyCandidate = {};
    Object.defineProperty(emptyCandidate, 'stopCandidateSearch', { value: true, enumerable: false });
    assert.equal(shouldStopCachedCandidateSearch(emptyCandidate, true), true);
    assert.equal(shouldStopCachedCandidateSearch({}, true), true, 'legacy empty cache also stops');
    assert.equal(shouldStopCachedCandidateSearch({ stopCandidateSearch: false }, true), false);
    assert.equal(shouldStopCachedCandidateSearch({}, false), false);
    assert.match(contentSource, /shouldStopCachedCandidateSearch\(cachedMetadata, adapterStopsOnConfirmedEmpty\)/);
    assert.match(contentSource, /shouldStopCandidateSearchAfterResponse\(/);
});

test('cooldown clear handler re-observes matching elements through the viewport observer', () => {
    const { context, state, processedImages } = loadHarness();
    const { getImageSourceIdentity, recordImageAnalysisFailure, handleHostCooldownClearedNotification } = context.__img;
    const host = 'https://cooled.example.test';
    const img = makeImg({ src: 'https://display.example.test/thumb.jpg' });
    img.isConnected = true;
    recordImageAnalysisFailure(img, getImageSourceIdentity(img), Date.now(), {
        hostCooldownUntil: Date.now() + 60_000,
        hostCooldownOrigin: host,
        targetKey: '',
    });
    const observed = [];
    context.viewportAnalysisQueue.observer = { observe: el => observed.push(el), unobserve: () => {} };
    context.videoMetadataIntersectionObserver = { observe: () => {}, unobserve: () => {} };
    context.videoSelectedSources = new Map();
    context.pendingVideoAnalyses = new Map();
    context.runningVideoAnalyses = new Set();
    context.document = {
        baseURI: 'https://display.example.test/',
        querySelectorAll: () => [img],
    };
    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        host,
        generation: 1,
        epoch: context.hostCooldownSyncEpoch,
        notifiedAt: Date.now(),
    });
    assert.deepEqual(observed, [img], 'the handler re-enters the natural viewport path');
    assert.equal(state.enqueued.length, 0, 'the handler does not bypass the queue with direct enqueues');
    assert.equal(processedImages.has(img), false);
});

test('unresolved thumbnail URLs are skipped instead of analyzed as images', () => {
    const { context } = loadHarness();
    const { shouldSkipUnresolvedAdapterThumbnail } = context.__img;
    const adapter = { isThumbnailUrl: src => /\/180x180\//.test(src) };
    assert.equal(shouldSkipUnresolvedAdapterThumbnail(
        adapter, 'https://cdn.example.test/180x180/a.jpg', null), true);
    assert.equal(shouldSkipUnresolvedAdapterThumbnail(
        adapter, 'https://cdn.example.test/180x180/a.jpg', ['https://cdn.example.test/original/a.jpg']), false);
    assert.equal(shouldSkipUnresolvedAdapterThumbnail(
        adapter, 'https://cdn.example.test/original/a.jpg', null), false);
    assert.equal(shouldSkipUnresolvedAdapterThumbnail(null, 'https://cdn.example.test/180x180/a.jpg', null), false);
    assert.match(contentSource, /shouldSkipUnresolvedAdapterThumbnail\(adapter, src, resolvedUrl\)/);
});

test('unresolved thumbnails skip analysis only after the parent-link fallback', () => {
    const { context } = loadHarness();
    const { resolveImageAnalysisTarget } = context.__img;
    const adapter = {
        match: () => true,
        isThumbnailUrl: src => /\/(?:180x180|sample)\//.test(src),
        resolve: () => null,
    };
    context.SiteAdapters = [adapter];
    const makeImg = href => ({
        currentSrc: 'https://cdn.example.test/180x180/a.jpg',
        src: 'https://cdn.example.test/180x180/a.jpg',
        closest: selector => (selector === 'a' ? (href ? { href } : null) : null),
    });

    const unresolved = resolveImageAnalysisTarget(makeImg(null), makeImg(null).src, false);
    assert.equal(unresolved.skip, true);
    assert.equal(unresolved.skipReason, 'thumbnail-unresolved');

    const linked = resolveImageAnalysisTarget(makeImg('https://cdn.example.test/original/a.jpg'), 'https://cdn.example.test/180x180/a.jpg', false);
    assert.equal(linked.skip, false);
    assert.equal(linked.isLinkedImage, true);
    assert.equal(linked.targetUrl, 'https://cdn.example.test/original/a.jpg');

    const resolvedAdapter = { ...adapter, resolve: () => ['https://cdn.example.test/original/a.jpg'] };
    context.SiteAdapters = [resolvedAdapter];
    const resolved = resolveImageAnalysisTarget(makeImg(null), 'https://cdn.example.test/180x180/a.jpg', false);
    assert.equal(resolved.skip, false);
    assert.equal(resolved.targetUrl[0], 'https://cdn.example.test/original/a.jpg');

    context.SiteAdapters = [{ ...resolvedAdapter, resolve: () => null }];
    const notThumb = resolveImageAnalysisTarget({ currentSrc: 'https://cdn.example.test/original/a.jpg', src: 'https://cdn.example.test/original/a.jpg', closest: () => null }, 'https://cdn.example.test/original/a.jpg', false);
    assert.equal(notThumb.skip, false);

    const debug = resolveImageAnalysisTarget(makeImg(null), 'https://cdn.example.test/180x180/a.jpg', true);
    assert.equal(debug.skip, false, 'debug mode bypasses the thumbnail skip');

    // 自己リンク・縮小版リンクはフォールバック採用せず除外する。
    for (const href of [
        'https://cdn.example.test/180x180/a.jpg',
        'https://cdn.example.test/sample/a.jpg',
    ]) {
        const rejected = resolveImageAnalysisTarget(makeImg(href), 'https://cdn.example.test/180x180/a.jpg', false);
        assert.equal(rejected.skip, true, `${href} must not become the analysis target`);
        assert.equal(rejected.skipReason, 'thumbnail-unresolved');
        assert.equal(rejected.isLinkedImage, false);
    }

    // フラグメント付きの原本リンクやクエリ付きは依然として採用する。
    for (const href of [
        'https://cdn.example.test/original/a.jpg#frag',
        'https://cdn.example.test/original/a.jpg?size=large',
        'https://cdn.example.test/original/a.jpg?x=1#frag',
    ]) {
        const accepted = resolveImageAnalysisTarget(makeImg(href), 'https://cdn.example.test/180x180/a.jpg', false);
        assert.equal(accepted.skip, false, `${href} is an original link`);
        assert.equal(accepted.isLinkedImage, true);
        assert.ok(accepted.targetUrl.endsWith('#frag') || accepted.targetUrl.includes('?'),
            'the href is kept as-is');
    }

    // 非 http スキームの画像拡張子終端は採用しない。
    for (const href of ['javascript:alert(1)//a.jpg', 'data:image/png;base64,AAAA#a.jpg']) {
        const rejected = resolveImageAnalysisTarget(makeImg(href), 'https://cdn.example.test/180x180/a.jpg', false);
        assert.equal(rejected.isLinkedImage, false, `${href} must not be adopted as a link`);
    }
});


test('resolveImageAnalysisTarget reports adapter pending and excluded skips', () => {
    const { context, state } = loadHarness();
    const { resolveImageAnalysisTarget } = context.__img;
    const img = { currentSrc: 'https://example.test/a.jpg', src: 'https://example.test/a.jpg', closest: () => null };

    context.SiteAdapters = [{ match: () => true, isAnalysisPending: () => true }];
    const pending = resolveImageAnalysisTarget(img, img.src, false);
    assert.equal(pending.skip, true);
    assert.equal(pending.skipReason, 'adapter-pending');
    assert.equal(state.analyzingCleared.includes(img), true, 'pending shows the analyzing badge');

    context.SiteAdapters = [{ match: () => true, isAnalysisExcluded: () => true }];
    const excluded = resolveImageAnalysisTarget(img, img.src, false);
    assert.equal(excluded.skip, true);
    assert.equal(excluded.skipReason, 'site-excluded');

    context.SiteAdapters = [{
        match: () => true,
        ignoreSizeLimits: true,
        skipAnimatedWebp: true,
        continueOnConfirmedEmpty: false,
        requestIntervalMs: 300,
        resolve: () => 'https://example.test/original.jpg',
    }];
    const flags = resolveImageAnalysisTarget(img, img.src, false);
    assert.equal(flags.adapterIgnoresSizeLimits, true);
    assert.equal(flags.adapterSkipsAnimatedWebp, true);
    assert.equal(flags.adapterStopsOnConfirmedEmpty, true);
    assert.equal(flags.adapterRequestIntervalMs, 300);
    assert.equal(flags.targetUrl, 'https://example.test/original.jpg');
    context.SiteAdapters = [];
    assert.equal(resolveImageAnalysisTarget(img, img.src, false).adapterRequestIntervalMs, 0,
        'unmatched hosts receive no interval hint');
});

test('srcset candidate selection keeps identity while partial-overlap replacement changes it', () => {
    const { context, state, processedImages, imageAnalyzedSources } = loadHarness();
    const { getImageSourceIdentity, isSameImageIdentity, invalidateChangedImageSource } = context.__img;
    const img = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a.jpg 1x, https://cdn.example.test/b.jpg 2x',
        currentSrc: 'https://cdn.example.test/a.jpg',
    });
    const identity = getImageSourceIdentity(img);
    img.currentSrc = 'https://cdn.example.test/b.jpg';
    assert.equal(getImageSourceIdentity(img), identity, 'the chosen candidate does not change the image identity');
    assert.equal(isSameImageIdentity(identity, getImageSourceIdentity(img)), true);

    const partial = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/b.jpg 2x, https://cdn.example.test/c.jpg 1x',
        currentSrc: 'https://cdn.example.test/c.jpg',
    });
    const partialIdentity = getImageSourceIdentity(partial);
    assert.equal(isSameImageIdentity(identity, partialIdentity), false, 'partial overlap replacement is different');
    const drift = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/c.jpg 1x, https://cdn.example.test/d.jpg 2x',
        currentSrc: 'https://cdn.example.test/d.jpg',
    });
    assert.equal(
        isSameImageIdentity(partialIdentity, getImageSourceIdentity(drift)),
        false,
        'partial overlap drift stays different',
    );

    processedImages.set(img, { badge: { id: 'badge' } });
    imageAnalyzedSources.set(img, identity);
    img.srcset = 'https://cdn.example.test/b.jpg 2x, https://cdn.example.test/c.jpg 1x';
    img.currentSrc = 'https://cdn.example.test/c.jpg';
    assert.equal(invalidateChangedImageSource(img), true, 'a partial replacement invalidates the badge');
    assert.equal(processedImages.has(img), false);
    assert.ok(state.observed.includes(img));
});

test('equivalent srcset rewrites keep identity and comma URLs do not collide', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, parseSrcsetCandidates, isSameImageIdentity } = context.__img;
    const img = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/a-1x.jpg',
    });
    const identity = getImageSourceIdentity(img);

    img.srcset = 'https://cdn.example.test/a-2x.jpg 2x, https://cdn.example.test/a-1x.jpg 1x';
    assert.equal(isSameImageIdentity(identity, getImageSourceIdentity(img)), true, 'reordering keeps');
    img.srcset = 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x, https://cdn.example.test/a-3x.jpg 3x';
    assert.equal(isSameImageIdentity(identity, getImageSourceIdentity(img)), true, 'adding a candidate keeps');
    img.srcset = 'https://cdn.example.test/a-1x.jpg 1x';
    assert.equal(isSameImageIdentity(identity, getImageSourceIdentity(img)), true, 'removing a candidate keeps');
    img.srcset = 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x';
    img.src = 'https://cdn.example.test/unused-fallback.jpg';
    assert.equal(isSameImageIdentity(identity, getImageSourceIdentity(img)), true, 'unused src fallback keeps');

    const plain = makeImg({ src: 'https://cdn.example.test/plain.jpg', currentSrc: 'https://cdn.example.test/plain.jpg' });
    const plainIdentity = getImageSourceIdentity(plain);
    plain.srcset = 'https://cdn.example.test/plain.jpg 1x, https://cdn.example.test/plain-2x.jpg 2x';
    assert.equal(isSameImageIdentity(plainIdentity, getImageSourceIdentity(plain)), true, 'attaching srcset keeps');
    plain.srcset = null;
    assert.equal(isSameImageIdentity(plainIdentity, getImageSourceIdentity(plain)), true, 'removing srcset keeps');

    const commaSet = 'https://cdn.example.test/img,a.jpg 1x, https://cdn.example.test/img,b.jpg 2x';
    assert.deepEqual(Array.from(parseSrcsetCandidates(commaSet)), [
        'https://cdn.example.test/img,a.jpg',
        'https://cdn.example.test/img,b.jpg',
    ]);
    const commaImg = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: commaSet,
        currentSrc: 'https://cdn.example.test/img,a.jpg',
    });
    const other = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/img 1x, a.jpg 2x, https://cdn.example.test/img 3x, b.jpg 4x',
        currentSrc: 'https://cdn.example.test/img',
    });
    assert.equal(
        isSameImageIdentity(getImageSourceIdentity(commaImg), getImageSourceIdentity(other)),
        false,
        'candidate boundaries with commas do not collide',
    );
});

test('relative src and srcset URLs resolve against the page base before identity', () => {
    const harnessA = loadHarness({ baseURI: 'https://example.test/a/index.html' });
    const harnessB = loadHarness({ baseURI: 'https://example.test/b/index.html' });
    const relativeA = makeImg({
        src: 'image.jpg',
        srcset: 'thumb.jpg 1x, large.jpg 2x',
        currentSrc: 'https://example.test/a/thumb.jpg',
    });
    const relativeB = makeImg({
        src: 'image.jpg',
        srcset: 'thumb.jpg 1x, large.jpg 2x',
        currentSrc: 'https://example.test/b/thumb.jpg',
    });
    const identityA = harnessA.context.__img.getImageSourceIdentity(relativeA);
    const identityB = harnessB.context.__img.getImageSourceIdentity(relativeB);
    assert.notEqual(identityA, identityB, 'same relative path on different page dirs is a different image');
    assert.equal(
        harnessA.context.__img.isSameImageIdentity(identityA, identityB),
        false,
        'relative URLs on different paths do not collide',
    );

    const absoluteA = makeImg({
        src: 'https://example.test/a/image.jpg',
        srcset: 'https://example.test/a/thumb.jpg 1x, https://example.test/a/large.jpg 2x',
        currentSrc: 'https://example.test/a/thumb.jpg',
    });
    const absoluteIdentityA = harnessA.context.__img.getImageSourceIdentity(absoluteA);
    assert.equal(identityA, absoluteIdentityA, 'relative and absolute forms of the same URL share a key');

    const dataUri = 'data:image/png;base64,AAAA';
    assert.equal(
        harnessA.context.__img.normalizeIdentityUrl(dataUri),
        dataUri,
        'data URIs are preserved without corruption',
    );
});

test('relative and absolute URLs share an identity and data URIs stay bounded', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, isSameImageIdentity } = context.__img;
    const relative = makeImg({ src: '/img/art-1.jpg', currentSrc: '/img/art-1.jpg' });
    const absolute = makeImg({ src: 'https://example.test/img/art-1.jpg', currentSrc: 'https://example.test/img/art-1.jpg' });
    assert.equal(
        isSameImageIdentity(getImageSourceIdentity(relative), getImageSourceIdentity(absolute)),
        true,
        'relative and absolute URLs normalize to the same image',
    );
    const payload = 'data:image/png;base64,' + 'A'.repeat(5000);
    const dataImg = makeImg({ src: payload, currentSrc: payload });
    const identity = getImageSourceIdentity(dataImg);
    assert.ok(identity.length < 200, 'the identity hashes the data URI payload');
});

test('picture source switching and replacement invalidate the state; internal candidate switches do not', () => {
    const { context, state, processedImages, imageAnalyzedSources } = loadHarness();
    const { getImageSourceIdentity, isSameImageIdentity, invalidateChangedImageSource } = context.__img;
    const picture = makePicture([{ srcset: 'art-1.jpg 1x, art-2.jpg 2x', media: ' (min-width: 1px) ' }]);
    const img = makeImg({
        src: 'fallback.jpg',
        currentSrc: 'https://example.test/page/art-1.jpg',
        picture,
    });
    picture.img = img;
    processedImages.set(img, { badge: { id: 'badge' } });
    imageAnalyzedSources.set(img, getImageSourceIdentity(img));

    picture.nodes[0].srcset = 'art-2.jpg 2x, art-1.jpg 1x';
    picture.nodes[0].media = '(min-width: 1px)';
    img.currentSrc = 'https://example.test/page/art-2.jpg';
    assert.equal(
        invalidateChangedImageSource(img),
        false,
        'reordering, descriptors, and relative/absolute URLs keep the badge',
    );
    assert.equal(processedImages.has(img), true);

    const source1 = picture.nodes[0];
    source1.srcset = 'art-3.jpg 1x';
    img.currentSrc = 'https://example.test/page/art-3.jpg';
    assert.equal(invalidateChangedImageSource(img), true, 'replacing source srcset invalidates even without resize');
    assert.equal(processedImages.has(img), false);
    assert.ok(state.observed.includes(img));

    const multi = makePicture([
        { srcset: 'art-a.jpg 1x', media: '(min-width: 800px)' },
        { srcset: 'art-b.jpg 1x', media: '(max-width: 799px)' },
    ]);
    const multiImg = makeImg({ src: 'fallback.jpg', currentSrc: 'https://example.test/page/art-a.jpg', picture: multi });
    multi.img = multiImg;
    const multiIdentity = getImageSourceIdentity(multiImg);
    multiImg.currentSrc = 'https://example.test/page/art-b.jpg';
    assert.equal(isSameImageIdentity(multiIdentity, getImageSourceIdentity(multiImg)), false, 'source switch is different');
    multiImg.currentSrc = '';
    assert.equal(
        isSameImageIdentity(getImageSourceIdentity(multiImg), multiIdentity),
        true,
        'an undetermined currentSrc is compatible with a determined one',
    );
});

test('source attribute mutation handler invalidates only real changes', () => {
    const { context, processedImages, imageAnalyzedSources, state } = loadHarness();
    const { getImageSourceIdentity, processSourceElementAttributeMutation } = context.__img;
    const picture = makePicture([{ srcset: 'art-1.jpg 1x' }]);
    const img = makeImg({ src: 'fallback.jpg', currentSrc: 'https://example.test/page/art-1.jpg', picture });
    picture.img = img;
    const source = picture.nodes[0];
    source.parentElement = picture;
    source.closest = selector => (selector === 'picture' ? picture : null);
    processedImages.set(img, { badge: { id: 'badge' } });
    imageAnalyzedSources.set(img, getImageSourceIdentity(img));

    source.srcset = 'art-2.jpg 1x';
    img.currentSrc = 'https://example.test/page/art-2.jpg';
    assert.equal(processSourceElementAttributeMutation(source, 'srcset'), true, 'source replacement invalidates');
    assert.equal(processedImages.has(img), false);
    assert.ok(state.observed.includes(img));

    const keepHarness = loadHarness();
    const keepPicture = makePicture([{ srcset: 'art-1.jpg 1x' }]);
    const keepImg = makeImg({ src: 'fallback.jpg', currentSrc: 'https://example.test/page/art-1.jpg', picture: keepPicture });
    keepPicture.img = keepImg;
    const keepSource = keepPicture.nodes[0];
    keepSource.parentElement = keepPicture;
    keepSource.closest = selector => (selector === 'picture' ? keepPicture : null);
    keepHarness.processedImages.set(keepImg, { badge: { id: 'badge' } });
    keepHarness.imageAnalyzedSources.set(keepImg, keepHarness.context.__img.getImageSourceIdentity(keepImg));
    keepSource.srcset = 'art-1.jpg 2x';
    assert.equal(
        keepHarness.context.__img.processSourceElementAttributeMutation(keepSource, 'srcset'),
        false,
        'descriptor-only source rewrite keeps the badge',
    );
    assert.equal(keepHarness.processedImages.has(keepImg), true);
});

test('source-selection invalidation keeps a srcset switch and re-observes a different image', () => {
    const { context, state, processedImages, imageAnalyzedSources } = loadHarness();
    const { getImageSourceIdentity, invalidateChangedImageSource } = context.__img;

    const switched = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/a-1x.jpg',
    });
    processedImages.set(switched, { badge: { id: 'badge' } });
    imageAnalyzedSources.set(switched, getImageSourceIdentity(switched));
    switched.currentSrc = 'https://cdn.example.test/a-2x.jpg';

    assert.equal(invalidateChangedImageSource(switched), false, 'the candidate switch is not a new image');
    assert.equal(processedImages.has(switched), true, 'the analyzed marker stays');
    assert.deepEqual(state.badgesRemoved, [], 'the badge is kept');
    assert.deepEqual(state.observed, [], 'the image is not re-observed');

    const replaced = makeImg({ src: 'https://cdn.example.test/old.jpg' });
    processedImages.set(replaced, { badge: { id: 'badge' } });
    imageAnalyzedSources.set(replaced, getImageSourceIdentity(replaced));
    replaced.src = 'https://cdn.example.test/new.jpg';

    assert.equal(invalidateChangedImageSource(replaced), true, 'a different image is invalidated');
    assert.equal(processedImages.has(replaced), false, 'the stale marker is dropped');
    assert.equal(imageAnalyzedSources.get(replaced), undefined, 'the stale identity is dropped');
    assert.deepEqual(state.badgesRemoved, [replaced], 'the stale badge is removed');
    assert.deepEqual(state.analyzingCleared, [replaced], 'the analyzing badge is cleared');
    assert.deepEqual(state.observed, [replaced], 'the new image is re-observed');
    assert.ok(
        state.diagnostics.some(entry => entry.event === 'source-selection-change'
            && entry.img === replaced
            && entry.details.reason === 'source-selection'),
        'the invalidation is diagnosable',
    );
});

test('a changed analysis target bypasses suppression and reanalysis clears it', () => {
    const { context, state, processedImages, imageAnalyzedSources } = loadHarness();
    const {
        getImageSourceIdentity,
        getImageAnalysisTargetKey,
        getImageAnalysisPrecheck,
        recordImageAnalysisFailure,
        isImageAnalysisRetrySuppressed,
        reanalyzeElement,
    } = context.__img;
    const anchor = { href: 'https://site.example/posts/1' };
    const img = makeImg({ anchor });
    const identity = getImageSourceIdentity(img);
    const targetKey = getImageAnalysisTargetKey(img);
    const t0 = Date.now();
    recordImageAnalysisFailure(img, identity, t0, { targetKey });
    assert.equal(getImageAnalysisPrecheck(img, identity, false, targetKey).skip, true, 'same target is suppressed');

    anchor.href = 'https://site.example/posts/2';
    const newTarget = getImageAnalysisTargetKey(img);
    assert.notEqual(newTarget, targetKey);
    const precheck = getImageAnalysisPrecheck(img, identity, false, newTarget);
    assert.equal(precheck.skip, false, 'a changed parent href is not suppressed');
    const reset = recordImageAnalysisFailure(img, identity, t0 + 1, { targetKey: newTarget });
    assert.equal(reset.failures, 1, 'a new target starts a fresh failure count');

    processedImages.set(img, { badge: { id: 'badge' } });
    imageAnalyzedSources.set(img, identity);
    recordImageAnalysisFailure(img, identity, Date.now(), { targetKey: newTarget });
    assert.equal(isImageAnalysisRetrySuppressed(img, identity, Date.now(), newTarget), true);
    reanalyzeElement(img);
    assert.equal(processedImages.has(img), false, 'reanalysis drops the old marker');
    assert.ok(state.enqueued.includes(img), 'reanalysis queues the element');
    assert.equal(isImageAnalysisRetrySuppressed(img, identity, Date.now(), newTarget), false, 'reanalysis clears suppression');
});

test('confirmed-empty persistence respects target changes, reanalysis, and manual reset', () => {
    const { context, processedImages, imageAnalyzedSources } = loadHarness();
    const {
        getImageSourceIdentity,
        getImageAnalysisTargetKey,
        getImageAnalysisPrecheck,
        recordImageAnalysisSuccess,
        reanalyzeElement,
        clearAllImageAnalysisFailures,
    } = context.__img;
    const anchor = { href: 'https://site.example/posts/1' };
    const img = makeImg({ anchor });
    const identity = getImageSourceIdentity(img);
    const targetKey = getImageAnalysisTargetKey(img);
    recordImageAnalysisSuccess(identity, 'confirmed-empty', targetKey);
    assert.equal(getImageAnalysisPrecheck(img, identity, false, targetKey).skip, true, 'same target skips');
    anchor.href = 'https://site.example/posts/2';
    const newTarget = getImageAnalysisTargetKey(img);
    assert.equal(
        getImageAnalysisPrecheck(img, identity, false, newTarget).skip,
        false,
        'a changed target is not skipped by confirmed-empty',
    );

    recordImageAnalysisSuccess(identity, 'confirmed-empty', newTarget);
    processedImages.set(img, { badge: { id: 'badge' } });
    imageAnalyzedSources.set(img, identity);
    reanalyzeElement(img);
    assert.equal(
        getImageAnalysisPrecheck(img, identity, false, newTarget).skip,
        false,
        'reanalysis clears the persisted confirmed-empty state',
    );

    recordImageAnalysisSuccess(identity, 'confirmed-empty', newTarget);
    processedImages.set(img, null);
    imageAnalyzedSources.set(img, identity);
    clearAllImageAnalysisFailures();
    assert.equal(
        getImageAnalysisPrecheck(img, identity, false, newTarget).skip,
        false,
        'manual reset clears the persisted confirmed-empty state',
    );
    assert.equal(processedImages.has(img), false, 'manual reset drops the negative processed marker');
});

test('an analyzing element keeps its marker across an equivalent srcset rewrite', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, isSameImageAfterSourceAttributeMutation } = context.__img;
    const img = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a.jpg 1x, https://cdn.example.test/b.jpg 2x',
        currentSrc: 'https://cdn.example.test/a.jpg',
    });
    const recorded = getImageSourceIdentity(img);
    img.srcset = 'https://cdn.example.test/a.jpg 2x, https://cdn.example.test/b.jpg 1x';
    assert.equal(isSameImageAfterSourceAttributeMutation(img, false, recorded), true, 'descriptor rewrite keeps');
    img.src = 'https://cdn.example.test/other-fallback.jpg';
    assert.equal(isSameImageAfterSourceAttributeMutation(img, false, recorded), true, 'unused fallback keeps');
    img.srcset = 'https://cdn.example.test/c.jpg 1x, https://cdn.example.test/d.jpg 2x';
    assert.equal(isSameImageAfterSourceAttributeMutation(img, false, recorded), false, 'different candidates replace');
    assert.equal(isSameImageAfterSourceAttributeMutation(makeImg(), false, undefined), false, 'unrecorded changes drop');
    assert.equal(isSameImageAfterSourceAttributeMutation(makeImg(), true, undefined), true, 'unchanged attribute keeps');
    assert.match(contentSource, /imageAnalyzedSources\.set\(img, sourceIdentity\);\s*processedImages\.set\(img, null\);/);
});

test('a stalled analysis is counted as a failure with backoff', () => {
    const { context, state, processedImages, imageAnalyzedSources } = loadHarness();
    const { getImageSourceIdentity, getPersistedImageAnalysisState } = context.__img;
    const img = makeImg();
    const identity = getImageSourceIdentity(img);
    processedImages.set(img, null);
    imageAnalyzedSources.set(img, identity);
    const queue = {
        running: new Map([[img, { timer: null, guard: { abandoned: false } }]]),
        observer: { observe: () => {}, unobserve: () => {} },
        afterRunCallbacks: new Map(),
        drain: () => {},
    };
    const abandoned = context.__img.abandon.call(queue, img, 'stalled');
    assert.equal(abandoned, true);
    assert.equal(state.cancelled.length, 1, 'the in-flight request is cancelled');
    const persisted = getPersistedImageAnalysisState(identity);
    assert.equal(persisted.state, 'failed', 'the abandoned attempt is recorded as a failure');
    assert.equal(
        state.timers.some(timer => timer.ms >= RETRY_BASE && !timer.cleared),
        false,
        'a stalled analysis does not arm a per-image timer',
    );
});

function requestHandlerSlice(action) {
    const needle = `if (request.action === '${action}') {`;
    const start = contentSource.indexOf(needle);
    assert.ok(start >= 0, `${action} handler exists`);
    const next = contentSource.indexOf('\n    if (request.action === ', start + needle.length);
    return contentSource.slice(start, next > 0 ? next : contentSource.length);
}

test('manual cache clear and scan remove retry suppression and persisted skips', () => {
    const { context, state } = loadHarness();
    const {
        getImageSourceIdentity,
        recordImageAnalysisFailure,
        isImageAnalysisRetrySuppressed,
        getPersistedImageAnalysisState,
        clearAllImageAnalysisFailures,
    } = context.__img;
    const img = makeImg();
    const identity = getImageSourceIdentity(img);
    recordImageAnalysisFailure(img, identity, Date.now());
    assert.equal(isImageAnalysisRetrySuppressed(img, identity, Date.now()), true);
    clearAllImageAnalysisFailures();
    assert.equal(isImageAnalysisRetrySuppressed(img, identity, Date.now()), false);
    assert.equal(getPersistedImageAnalysisState(identity), null, 'persisted failure is removed');
    assert.ok(
        state.messages.some(message => message.action === 'clearHostCooldown'),
        'manual reset also clears background host cooldown',
    );
    assert.ok(
        requestHandlerSlice('triggerScan').includes('clearAllImageAnalysisFailures()'),
        'triggerScan clears suppression inside its own handler',
    );
    assert.ok(
        requestHandlerSlice('clearMemoryCaches').includes('clearAllImageAnalysisFailures()'),
        'clearMemoryCaches clears suppression inside its own handler',
    );
});

test('transient failures use their own short cap and stay separate from normal failures', () => {
    const { context } = loadHarness();
    const {
        getImageSourceIdentity,
        recordImageAnalysisFailure,
        getImageAnalysisRetryDecision,
    } = context.__img;
    const img = makeImg();
    const identity = getImageSourceIdentity(img);
    let now = 1000;
    let state = null;
    for (let attempt = 1; attempt <= RETRY_TRANSIENT_LIMIT; attempt += 1) {
        state = recordImageAnalysisFailure(img, identity, now, { transient: true });
        assert.equal(state.transientFailures, attempt);
        assert.equal(state.failures, 0, 'transient failures do not increment the normal count');
        const delay = RETRY_TRANSIENT_BASE * Math.pow(2, attempt - 1);
        if (attempt < RETRY_TRANSIENT_LIMIT) {
            assert.equal(state.nextRetryAt - now, delay);
            assert.equal(getImageAnalysisRetryDecision(img, identity, now + delay - 1).suppressed, true);
            assert.equal(getImageAnalysisRetryDecision(img, identity, now + delay).suppressed, false);
            now += delay;
        }
    }
    assert.equal(state.nextRetryAt - now, RETRY_TRANSIENT_RETENTION);
    assert.equal(getImageAnalysisRetryDecision(img, identity, now + 1000).suppressed, true);
    assert.equal(
        getImageAnalysisRetryDecision(img, identity, now + RETRY_TRANSIENT_RETENTION - 1).suppressed,
        true,
        'the transient cap still bounds retries',
    );
    assert.equal(
        getImageAnalysisRetryDecision(img, identity, now + RETRY_TRANSIENT_RETENTION).suppressed,
        false,
        'the transient cap recovers after its retention window',
    );

    const mixed = makeImg({ src: 'https://cdn.example.test/mixed.jpg' });
    const mixedId = getImageSourceIdentity(mixed);
    const t0 = 5000;
    recordImageAnalysisFailure(mixed, mixedId, t0);
    recordImageAnalysisFailure(mixed, mixedId, t0 + 1, { transient: true });
    assert.equal(getImageAnalysisRetryDecision(mixed, mixedId, t0 + RETRY_TRANSIENT_BASE + 1).suppressed, true,
        'the normal backoff still applies while transient backoff is over');
    assert.equal(getImageAnalysisRetryDecision(mixed, mixedId, t0 + RETRY_BASE).suppressed, false,
        'both deadlines must expire before retry');
});

test('persistence uses extension-private storage and rejects forged future state', async () => {
    assert.equal(contentSource.includes('sessionStorage'), false, 'sessionStorage is no longer used');
    assert.match(contentSource, /chrome\.storage\.local|chrome\.storage && chrome\.storage\.local/);
    const storage = createExtensionStorage();
    const first = loadHarness({ storage });
    const img = makeImg();
    const identity = first.context.__img.getImageSourceIdentity(img);
    const t0 = Date.now();
    first.context.__img.recordImageAnalysisFailure(img, identity, t0);
    await first.context.__img.flushImageAnalysisPersistentStates();

    const second = loadHarness({ storage });
    await second.context.__img.hydrateImageAnalysisPersistentStates();
    const newImg = makeImg();
    const decision = second.context.__img.getImageAnalysisRetryDecision(newImg, identity, t0 + 1000);
    assert.equal(decision.suppressed, true, 'a new content script still suppresses the failure');
    assert.equal(decision.failures, 1, 'the failure count is restored from storage');

    const parsedStore = first.storage.data.get(STATE_STORAGE_KEY);
    assert.equal(typeof parsedStore, 'string');
    assert.equal(parsedStore.includes('https://cdn.example.test/a.jpg'), false, 'raw URLs are not stored');

    const future = Date.now() + 10 * 60 * 1000;
    const forged = JSON.stringify([[identity, {
        state: 'confirmed-empty',
        updatedAt: future,
        targetKey: '',
    }]]);
    const parsed = second.context.__img.parseLoadedImageAnalysisState(forged);
    assert.equal(parsed.size, 0, 'future timestamps are rejected');
    const invalid = second.context.__img.parseLoadedImageAnalysisState('[[\"x\",{\"state\":\"resolved\",\"updatedAt\":999999999999999}]]');
    assert.equal(invalid.size, 0, 'malformed/future entries are ignored');
});

test('confirmed-empty and resolved outcomes persist for a new content script', async () => {
    const storage = createExtensionStorage();
    const first = loadHarness({ storage });
    const emptyImg = makeImg({ src: 'https://cdn.example.test/empty.jpg' });
    const resolvedImg = makeImg({ src: 'https://cdn.example.test/resolved.jpg' });
    const emptyIdentity = first.context.__img.getImageSourceIdentity(emptyImg);
    const resolvedIdentity = first.context.__img.getImageSourceIdentity(resolvedImg);
    first.context.__img.recordImageAnalysisSuccess(emptyIdentity, 'confirmed-empty', '');
    first.context.__img.recordImageAnalysisSuccess(resolvedIdentity, 'resolved', '');
    await first.context.__img.flushImageAnalysisPersistentStates();

    const second = loadHarness({ storage });
    await second.context.__img.hydrateImageAnalysisPersistentStates();
    assert.equal(
        second.context.__img.getPersistedImageAnalysisState(emptyIdentity).state,
        'confirmed-empty',
        'the negative result is restored without re-analysis',
    );
    assert.equal(
        second.context.__img.getPersistedImageAnalysisState(resolvedIdentity).state,
        'resolved',
        'the resolved result is restored',
    );
});

test('equivalent candidate rewrites inherit failure counts and final states', async () => {
    const storage = createExtensionStorage();
    const first = loadHarness({ storage });
    const img = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a.jpg 1x, https://cdn.example.test/b.jpg 2x',
        currentSrc: 'https://cdn.example.test/a.jpg',
    });
    const identity = first.context.__img.getImageSourceIdentity(img);
    const t0 = Date.now();
    first.context.__img.recordImageAnalysisFailure(img, identity, t0);

    img.srcset = 'https://cdn.example.test/a.jpg 1x, https://cdn.example.test/b.jpg 2x, https://cdn.example.test/c.jpg 3x';
    const extendedIdentity = first.context.__img.getImageSourceIdentity(img);
    assert.notEqual(extendedIdentity, identity);
    const secondFailure = first.context.__img.recordImageAnalysisFailure(img, extendedIdentity, t0 + 1000);
    assert.equal(secondFailure.failures, 2, 'the equivalent rewrite keeps the failure count');
    assert.equal(first.context.imageAnalysisPersistentStates.size, 1, 'the old identity entry is not left behind');

    const reloaded = loadHarness({ storage });
    await first.context.__img.flushImageAnalysisPersistentStates();
    await reloaded.context.__img.hydrateImageAnalysisPersistentStates();
    const reloadedImg = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a.jpg 1x, https://cdn.example.test/b.jpg 2x, https://cdn.example.test/c.jpg 3x',
        currentSrc: 'https://cdn.example.test/a.jpg',
    });
    const decision = reloaded.context.__img.getImageAnalysisRetryDecision(reloadedImg, extendedIdentity, t0 + 2000);
    assert.equal(decision.failures, 2, 'the count survives reload after equivalent rewrites');

    reloaded.context.__img.recordImageAnalysisSuccess(extendedIdentity, 'resolved', '');
    assert.equal(
        reloaded.context.__img.getPersistedImageAnalysisState(extendedIdentity).state,
        'resolved',
        'success replaces the equivalent failure state',
    );

    const successHarness = loadHarness();
    const baseImg = makeImg({
        src: 'https://cdn.example.test/fallback-s.jpg',
        srcset: 'https://cdn.example.test/s1.jpg 1x, https://cdn.example.test/s2.jpg 2x',
        currentSrc: 'https://cdn.example.test/s1.jpg',
    });
    const baseIdentity = successHarness.context.__img.getImageSourceIdentity(baseImg);
    successHarness.context.__img.recordImageAnalysisFailure(baseImg, baseIdentity, Date.now());
    baseImg.srcset = 'https://cdn.example.test/s1.jpg 1x, https://cdn.example.test/s2.jpg 2x, https://cdn.example.test/s3.jpg 3x';
    const widerIdentity = successHarness.context.__img.getImageSourceIdentity(baseImg);
    successHarness.context.__img.recordImageAnalysisSuccess(widerIdentity, 'resolved', '');
    assert.equal(successHarness.context.imageAnalysisPersistentStates.size, 1, 'the old failed key is removed');
    const remaining = Array.from(successHarness.context.imageAnalysisPersistentStates.values());
    assert.equal(remaining[0].state, 'resolved', 'the final state is stored under the new identity');
    assert.equal(successHarness.context.imageAnalysisPersistentFailureCount, 0, 'no stale failure count remains');
});

test('entry and total byte limits keep the rest of the persisted state', async () => {
    const storage = createExtensionStorage();
    const harness = loadHarness({ storage });
    const { getImageSourceIdentity, recordImageAnalysisFailure } = harness.context.__img;

    const smallA = makeImg({ src: 'https://cdn.example.test/small-a.jpg' });
    const smallB = makeImg({ src: 'https://cdn.example.test/small-b.jpg' });
    recordImageAnalysisFailure(smallA, getImageSourceIdentity(smallA), Date.now());
    recordImageAnalysisFailure(smallB, getImageSourceIdentity(smallB), Date.now());

    const candidates = Array.from({ length: 80 }, (_, index) => `https://cdn.example.test/candidate-${index}.jpg 1x`).join(', ');
    const huge = makeImg({ src: 'https://cdn.example.test/huge.jpg', srcset: candidates, currentSrc: 'https://cdn.example.test/candidate-0.jpg' });
    const hugeIdentity = getImageSourceIdentity(huge);
    assert.ok(hugeIdentity.length > STATE_ENTRY_MAX_BYTES);
    recordImageAnalysisFailure(huge, hugeIdentity, Date.now());
    assert.equal(harness.context.__img.getPersistedImageAnalysisState(hugeIdentity), null, 'oversized entry is skipped');

    let now = Date.now();
    for (let index = 0; index < 260; index += 1) {
        const list = Array.from({ length: 6 }, (_, candidate) => `https://cdn.example.test/img-${index}-${candidate}.jpg 1x`).join(', ');
        const img = makeImg({ src: `https://cdn.example.test/fallback-${index}.jpg`, srcset: list, currentSrc: `https://cdn.example.test/img-${index}-0.jpg` });
        recordImageAnalysisFailure(img, getImageSourceIdentity(img), now + index);
    }
    const newest = makeImg({ src: 'https://cdn.example.test/newest-small.jpg' });
    const newestIdentity = getImageSourceIdentity(newest);
    recordImageAnalysisFailure(newest, newestIdentity, now + 1000);
    await harness.context.__img.flushImageAnalysisPersistentStates();
    const payload = storage.data.get(STATE_STORAGE_KEY);
    assert.equal(typeof payload, 'string');
    assert.ok(payload.length <= STATE_TOTAL_MAX_BYTES + 1024, 'total payload stays bounded');
    const entries = JSON.parse(payload);
    assert.ok(entries.length > 0 && entries.length < 260, 'old entries are dropped while newer ones remain');
    assert.ok(entries.some(([identity]) => identity === newestIdentity), 'newer small entries remain persisted');
    assert.ok(entries.every(([, value]) => value.state === 'failed'));
});

test('storage access exceptions do not propagate into analysis paths', async () => {
    const harness = loadHarness();
    harness.context.chrome = {
        get storage() { throw new Error('storage blocked'); },
    };
    const img = makeImg();
    const identity = harness.context.__img.getImageSourceIdentity(img);
    assert.doesNotThrow(() => {
        harness.context.__img.recordImageAnalysisFailure(img, identity, Date.now());
        harness.context.__img.recordImageAnalysisSuccess(identity, 'resolved', '');
    });
    await assert.doesNotReject(harness.context.__img.flushImageAnalysisPersistentStates());
    assert.equal(harness.context.__img.getPersistedImageAnalysisState(identity).state, 'resolved');
});

test('no failure state returns false before generating an image identity', () => {
    const { context } = loadHarness();
    const img = makeImg();
    img.getAttribute = () => { throw new Error('identity must not be generated'); };
    assert.equal(context.__img.isImageAnalysisRetrySuppressed(img), false);
    const fn = sliceFunction('isImageAnalysisRetrySuppressed');
    assert.ok(
        fn.indexOf('imageAnalysisRetryStates.has(img)') < fn.indexOf('getImageSourceIdentity(img)'),
        'the early return happens before identity generation',
    );
    assert.match(
        contentSource,
        /isProcessedElementConsistentAfterUrlChange\(element, data, recordedSource, currentSource\)/,
        'the URL-change path reuses one generated identity',
    );
});

test('the analysis path uses the precheck gate before sending and records outcomes', () => {
    const precheckIndex = contentSource.indexOf(
        'getImageAnalysisPrecheck(img, sourceIdentity, debugAllDetections, analysisTargetKey)',
    );
    assert.ok(precheckIndex > 0, 'the precheck is wired into analysis');
    const sendIndex = contentSource.indexOf('sendMessageToBrave(message)', precheckIndex);
    assert.ok(sendIndex > precheckIndex, 'the precheck returns before any request is sent');
    assert.match(contentSource, /if \(precheck\.skip\) \{/);
    assert.match(contentSource, /const failureOptions = aggregateImageCandidateFailureOptions\(/);
    assert.match(contentSource, /recordImageAnalysisFailure\(img, sourceIdentity, Date\.now\(\), failureOptions\);/);
    assert.equal(/function scheduleImageAnalysisRetry\(/.test(contentSource), false, 'content has no per-image retry timer');
    assert.equal(/imageAnalysisRetryTimers/.test(contentSource), false, 'content has no timer map');
    assert.match(contentSource, /recordImageAnalysisSuccess\(finalIdentity, analysisOutcome, analysisTargetKey\);/);
    assert.match(contentSource, /isSameImageAfterSourceAttributeMutation\(target, sameSrc, recordedIdentity\)/);
    assert.match(contentSource, /processSourceElementAttributeMutation\(target, mutation\.attributeName\)/);
    assert.match(contentSource, /attributeFilter: \[[^\]]*'srcset'[^\]]*'media'[^\]]*'sizes'[^\]]*'type'[^\]]*\]/);
    assert.match(contentSource, /!isSameImageIdentity\(sourceIdentity, getImageSourceIdentity\(img\)\)/);
    assert.match(contentSource, /await waitForImageAnalysisPersistentStates\(\)/);
});

test('candidate failures aggregate without overwriting each other', () => {
    const { context } = loadHarness();
    const {
        getImageSourceIdentity,
        aggregateImageCandidateFailureOptions,
        getImageAnalysisFailureOptions,
        markImageCandidatePermanentlyFailed,
        isImageCandidatePermanentlyFailed,
        clearImageCandidateFailures,
        hasCachedImageTargetResult,
    } = context.__img;
    const now = Date.now();
    const deferred = {
        success: false,
        analysisState: 'unresolved',
        hostCooldown: true,
        retryAfterMs: 45_000,
        hostCooldownOrigin: 'https://cdn.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: context.hostCooldownSyncEpoch,
        diagnostics: { status: 429, retryable: true },
    };
    const permanent404 = {
        success: false,
        analysisState: 'failure',
        diagnostics: { status: 404, retryable: false },
    };
    const transient503 = {
        success: false,
        analysisState: 'unresolved',
        diagnostics: { status: 503, retryable: true },
    };
    const first = aggregateImageCandidateFailureOptions([deferred, permanent404], now);
    assert.ok(first.hostCooldownUntil > now, 'deferred candidate is kept alongside a 404');
    assert.equal(first.permanent, false, 'the 404 candidate does not make the whole image permanent');
    const reversed = aggregateImageCandidateFailureOptions([permanent404, deferred], now);
    assert.ok(reversed.hostCooldownUntil > now, 'order does not change the aggregated host cooldown');
    const withTransient = aggregateImageCandidateFailureOptions([permanent404, transient503], now);
    assert.equal(withTransient.transient, true, 'a retryable candidate survives a permanent candidate');
    assert.equal(withTransient.permanent, false);
    const allPermanent = aggregateImageCandidateFailureOptions([permanent404, {
        success: false,
        diagnostics: { status: 410, retryable: false },
    }], now);
    assert.equal(allPermanent.permanent, true, 'only all-permanent candidates become permanent');
    const mixedPermanentAndNormal = aggregateImageCandidateFailureOptions([permanent404, {
        success: false,
        diagnostics: { category: 'response-contract' },
    }], now);
    assert.equal(mixedPermanentAndNormal.permanent, false, 'unknown failure keeps normal recovery');

    const element = makeImg();
    const key = 'candidate-key';
    markImageCandidatePermanentlyFailed(element, key, now);
    assert.equal(isImageCandidatePermanentlyFailed(element, key), true);
    clearImageCandidateFailures(element);
    assert.equal(isImageCandidatePermanentlyFailed(element, key), false);

    context.contentMetadataCache.set('https://cdn.example.test/cached.jpg', { width: 1 });
    assert.equal(hasCachedImageTargetResult('https://cdn.example.test/cached.jpg', false), true);
    assert.equal(hasCachedImageTargetResult('https://cdn.example.test/other.jpg', false), false);
    assert.equal(hasCachedImageTargetResult('https://cdn.example.test/cached.jpg', true), false,
        'debugAllDetections bypasses the cached-candidate shortcut');
    assert.match(contentSource, /hasCachedImageTargetResult\(targetUrl, debugAllDetections\)/);
    assert.match(contentSource, /const hasCachedCandidate = hasCachedImageTargetResult/);
    assert.match(contentSource, /const failureOptions = aggregateImageCandidateFailureOptions\(/);
    assert.match(contentSource, /if \(isImageCandidatePermanentlyFailed\(img, candidateKey\)\) continue;/);
    assert.match(contentSource, /const resolvedOutcome = resolveImageAnalysisOutcome\(/);
    const loopStart = contentSource.indexOf('for (const [candidateIndex, url] of urlsToTry.entries())');
    const loopEnd = contentSource.indexOf('sendMessageToBrave(message)', loopStart);
    const cacheIndex = contentSource.indexOf('contentMetadataCache.has(url)', loopStart);
    const permanentIndex = contentSource.indexOf('isImageCandidatePermanentlyFailed(img, candidateKey)', loopStart);
    const cooledIndex = contentSource.indexOf('isCooledCandidateUrl(url, cooledCandidateOrigins)', loopStart);
    assert.ok(loopStart > 0 && loopEnd > loopStart);
    assert.ok(cacheIndex > loopStart && cacheIndex < loopEnd, 'candidate cache lookup stays in the candidate loop');
    assert.ok(permanentIndex > cacheIndex && permanentIndex < loopEnd, 'cached result takes priority over failure history');
    assert.ok(cooledIndex > cacheIndex && cooledIndex < loopEnd, 'cached result takes priority over cooled-host skip');
});

test('image and video failure states on the same element do not clear each other', () => {
    const { context } = loadHarness();
    const {
        getImageSourceIdentity,
        recordImageAnalysisFailure,
        getImageAnalysisRetryDecision,
        clearImageAnalysisFailure,
    } = context.__img;
    const element = makeImg({ src: 'https://cdn.example.test/thumb.jpg' });
    const imageIdentity = getImageSourceIdentity(element);
    const videoIdentity = 'video:hashed-key';
    recordImageAnalysisFailure(element, imageIdentity, Date.now(), { targetKey: '' });
    recordImageAnalysisFailure(element, videoIdentity, Date.now(), { targetKey: '' });
    assert.equal(getImageAnalysisRetryDecision(element, imageIdentity, Date.now() + 1, '').suppressed, true);
    assert.equal(getImageAnalysisRetryDecision(element, videoIdentity, Date.now() + 1, '').suppressed, true);
    clearImageAnalysisFailure(element, videoIdentity, '');
    assert.equal(getImageAnalysisRetryDecision(element, videoIdentity, Date.now() + 1, '').suppressed, false);
    assert.equal(getImageAnalysisRetryDecision(element, imageIdentity, Date.now() + 1, '').suppressed, true,
        'clearing video state leaves the image state intact');
});

test('background generation meta invalidates stale persisted host cooldown on reload', async () => {
    const storage = createExtensionStorage();
    const now = Date.now();
    const harness = loadHarness({ storage });
    const img = makeImg({ src: 'https://cdn.example.test/meta.jpg' });
    const identity = harness.context.__img.getImageSourceIdentity(img);
    const persisted = JSON.stringify([[identity, {
        state: 'failed',
        updatedAt: now,
        targetKey: '',
        failures: 0,
        transientFailures: 0,
        permanent: false,
        hostCooldownUntil: now + 60_000,
        hostCooldownOrigin: 'https://cdn.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: 0,
    }]]);
    storage.data.set(STATE_STORAGE_KEY, persisted);
    storage.data.set(HOST_META_STORAGE_KEY, JSON.stringify({
        epoch: 1,
        generations: [['https://cdn.example.test', 2]],
    }));
    await harness.context.__img.hydrateImageAnalysisPersistentStates();
    const restored = harness.context.__img.getPersistedImageAnalysisState(identity);
    assert.equal(restored.hostCooldownUntil, 0, 'meta generation from background invalidates stale copy');
    assert.equal(harness.context.__img.getImageAnalysisRetryDecision(img, identity, now + 1).suppressed, false);

    const storage2 = createExtensionStorage();
    storage2.data.set(STATE_STORAGE_KEY, persisted);
    storage2.data.set(HOST_META_STORAGE_KEY, JSON.stringify({
        epoch: 0,
        generations: [['https://cdn.example.test', 0]],
    }));
    const h2 = loadHarness({ storage: storage2 });
    await h2.context.__img.hydrateImageAnalysisPersistentStates();
    assert.equal(h2.context.__img.getPersistedImageAnalysisState(identity).hostCooldownUntil, now + 60_000,
        'matching generation keeps the cooldown across reload');
});

test('host-specific clear notification keeps other host copies and ignores stale deferred responses', () => {
    const { context } = loadHarness();
    const {
        getImageSourceIdentity,
        recordImageAnalysisFailure,
        getImageAnalysisFailureOptions,
        handleHostCooldownClearedNotification,
    } = context.__img;
    const now = Date.now();
    context.hostCooldownSyncEpoch = 2;
    const hostA = makeImg({ src: 'https://a.example.test/1.jpg' });
    const hostB = makeImg({ src: 'https://b.example.test/1.jpg' });
    const idA = getImageSourceIdentity(hostA);
    const idB = getImageSourceIdentity(hostB);
    recordImageAnalysisFailure(hostA, idA, now, {
        hostCooldownUntil: now + 60_000,
        hostCooldownOrigin: 'https://a.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: 2,
        targetKey: '',
    });
    recordImageAnalysisFailure(hostB, idB, now, {
        hostCooldownUntil: now + 60_000,
        hostCooldownOrigin: 'https://b.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: 2,
        targetKey: '',
    });
    handleHostCooldownClearedNotification({
        action: 'hostCooldownCleared',
        host: 'https://a.example.test',
        generation: 1,
        epoch: 2,
    });
    assert.equal(context.imageAnalysisPersistentStates.has(idA) ? context.imageAnalysisPersistentStates.get(idA).hostCooldownUntil : 0, 0);
    assert.equal(context.imageAnalysisPersistentStates.get(idB).hostCooldownUntil, now + 60_000,
        'another host copy is not cleared by a host-specific notification');

    const staleResponse = {
        success: false,
        analysisState: 'unresolved',
        hostCooldown: true,
        retryAfterMs: 60_000,
        hostCooldownOrigin: 'https://a.example.test',
        hostCooldownGeneration: 0,
        hostCooldownEpoch: 2,
    };
    const options = getImageAnalysisFailureOptions(staleResponse, now);
    assert.equal(options.skipRecording, true, 'a stale generation deferred response is not re-recorded');
    assert.equal(options.hostCooldownUntil, 0);
});


test('queued elements that will skip analysis do not consume the start interval', () => {
    // drain() の実装を取り出し、取得へ進まない要素が間隔を消費しないことを固定する。
    const start = contentSource.indexOf('    drain() {');
    assert.ok(start > 0, 'drain() is present');
    let depth = 0;
    let end = -1;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') {
            depth -= 1;
            if (depth === 0) { end = index + 1; break; }
        }
    }
    const drainSource = contentSource.slice(start, end).replace('    drain() {', 'function drain() {');
    const events = [];
    const queue = {
        pacingTimer: null,
        lastStartAt: 1000,
        running: new Map(),
        pending: new Map([[{ id: 'skip' }, { sequence: 1 }], [{ id: 'real' }, { sequence: 2 }]]),
        selectNext() { return { img: Array.from(this.pending.keys())[0], entry: {} }; },
        takeNext() {
            const img = Array.from(this.pending.keys())[0];
            this.pending.delete(img);
            return { img, entry: {} };
        },
        start(img) { events.push(img.id); },
    };
    const context = {
        console, Array, Map, Date: { now: () => 1001 },
        MAX_INFLIGHT_VIEWPORT_ANALYSES: 2,
        siteRequestIntervalMs: () => 300,
        willSkipImageAnalysisBeforeFetch: img => img.id === 'skip',
        setTimeout: (fn, ms) => { context.__timer = { fn, ms }; return 1; },
        clearTimeout: () => {},
    };
    vm.createContext(context);
    vm.runInContext(`${drainSource}\nthis.drain = drain;`, context);
    context.drain.call(queue);

    assert.deepEqual(events, ['skip'], 'the skipping element starts without pacing');
    assert.equal(queue.lastStartAt, 1000, 'the last start time is unchanged by a skipping element');
    assert.equal(context.__timer.ms, 299, 'only the next fetching element waits for the interval');
    assert.equal(queue.pending.size, 1, 'the fetching element stays queued while waiting');
});

test('persisted equivalent lookup uses the identity index instead of scanning every entry', () => {
    const { context } = loadHarness();
    const {
        setPersistedImageAnalysisState,
        findPersistedImageAnalysisEntry,
        deleteEquivalentPersistedEntry,
    } = context.__img;
    const now = Date.now();
    const block = hash => 'h' + String(hash).padStart(6, '0');
    const equivalent = JSON.stringify(['img', [block(1), block(2)]]);
    for (let index = 0; index < 499; index += 1) {
        setPersistedImageAnalysisState(
            JSON.stringify(['img', [block(index + 1000)]]),
            'confirmed-empty',
            { updatedAt: now, targetKey: '' },
        );
    }
    setPersistedImageAnalysisState(equivalent, 'confirmed-empty', { updatedAt: now, targetKey: '' });

    const target = JSON.stringify(['img', [block(1), block(2), block(3)]]);
    let parseCount = 0;
    const realParse = context.JSON.parse;
    context.JSON.parse = function (...args) {
        parseCount += 1;
        return realParse.apply(this, args);
    };
    try {
        const found = findPersistedImageAnalysisEntry(target, undefined, now);
        assert.ok(found, 'a subset/superset candidate set is still found');
        assert.equal(found.key, equivalent);
        assert.ok(parseCount < 20, `lookup parsed only candidate identities (got ${parseCount})`);

        parseCount = 0;
        assert.equal(deleteEquivalentPersistedEntry(target, '', true), true,
            'equivalent entries are removed through the index');
        assert.ok(parseCount < 20, `delete parsed only candidate identities (got ${parseCount})`);
    } finally {
        context.JSON.parse = realParse;
    }
    assert.equal(context.imageAnalysisPersistentStates.has(equivalent), false);
    assert.equal(context.imageAnalysisPersistentStates.size, 499, 'only the equivalent identity is removed');
    const indexed = [...context.imageAnalysisPersistentIdentityIndex.values()].some(bucket => bucket.has(equivalent));
    assert.equal(indexed, false, 'the removed identity leaves the index');
});

test('persisted identity index covers picture source, active candidate, and empty current cases', () => {
    const { context } = loadHarness();
    const { setPersistedImageAnalysisState, findPersistedImageAnalysisEntry } = context.__img;
    const now = Date.now();
    const sources = [[['source', ['media'], []]]];
    const withCurrent = (current, active, fallback = ['f1', 'f2']) =>
        JSON.stringify(['picture', sources, fallback, current, active]);
    const stored = withCurrent('cur-a', 0);
    setPersistedImageAnalysisState(stored, 'confirmed-empty', { updatedAt: now, targetKey: '' });

    const sameActive = withCurrent('cur-b', 0);
    assert.equal(findPersistedImageAnalysisEntry(sameActive, undefined, now)?.key, stored,
        'same source descriptor and active source index match');
    const emptyCurrent = withCurrent('', null);
    assert.equal(findPersistedImageAnalysisEntry(emptyCurrent, undefined, now)?.key, stored,
        'an empty current candidate matches the same sources');

    const fallbackBase = withCurrent('cur-x', -1, ['f1', 'f2']);
    setPersistedImageAnalysisState(fallbackBase, 'confirmed-empty', { updatedAt: now, targetKey: '' });
    const fallbackSubset = withCurrent('cur-y', -1, ['f1']);
    assert.equal(findPersistedImageAnalysisEntry(fallbackSubset, undefined, now)?.key, fallbackBase,
        'active -1 matches equivalent fallback candidate sets');
});

test('persisted identity index stays in sync with set, delete, prune, and rebuild', () => {
    const { context } = loadHarness();
    const {
        setPersistedImageAnalysisState,
        findPersistedImageAnalysisEntry,
        deleteEquivalentPersistedEntry,
        pruneImageAnalysisPersistentStates,
        rebuildImageAnalysisPersistentIdentityIndex,
        collectEquivalentPersistedIdentities,
    } = context.__img;
    const now = Date.now();
    const a = JSON.stringify(['img', ['a1']]);
    const b = JSON.stringify(['img', ['a1', 'a2']]);
    setPersistedImageAnalysisState(a, 'confirmed-empty', { updatedAt: now, targetKey: 't' });
    assert.equal(findPersistedImageAnalysisEntry(b, 't', now)?.key, a);

    // 置き換えで旧 identity の索引が残らない。
    setPersistedImageAnalysisState(b, 'confirmed-empty', { updatedAt: now, targetKey: 't' });
    assert.equal(context.imageAnalysisPersistentStates.has(a), false);
    assert.equal([...collectEquivalentPersistedIdentities(a)].includes(a), false,
        'the replaced identity is removed from the index');

    deleteEquivalentPersistedEntry(b, 't', true);
    assert.equal([...collectEquivalentPersistedIdentities(b)].length, 0,
        'deleting removes the index entries');

    const stale = JSON.stringify(['img', ['old']]);
    setPersistedImageAnalysisState(stale, 'confirmed-empty', {
        updatedAt: now - STATE_TTL - 1,
        targetKey: '',
    });
    pruneImageAnalysisPersistentStates(now);
    assert.equal(context.imageAnalysisPersistentStates.has(stale), false);
    assert.equal([...collectEquivalentPersistedIdentities(stale)].length, 0,
        'pruning removes the index entries');

    const rebuilt = JSON.stringify(['img', ['r1', 'r2']]);
    context.imageAnalysisPersistentStates.set(rebuilt, {
        state: 'confirmed-empty', updatedAt: now, targetKey: '',
    });
    rebuildImageAnalysisPersistentIdentityIndex();
    const lookup = JSON.stringify(['img', ['r1']]);
    assert.equal(findPersistedImageAnalysisEntry(lookup, undefined, now)?.key, rebuilt,
        'rebuild restores index lookups after loading or direct map updates');
});

test('exact persisted identity lookup returns before any parse or scan', () => {
    const { context } = loadHarness();
    const { setPersistedImageAnalysisState, findPersistedImageAnalysisEntry } = context.__img;
    const now = Date.now();
    const identity = JSON.stringify(['img', ['exact-hash']]);
    setPersistedImageAnalysisState(identity, 'confirmed-empty', { updatedAt: now, targetKey: 'k' });

    let parseCount = 0;
    const realParse = context.JSON.parse;
    context.JSON.parse = function (...args) {
        parseCount += 1;
        return realParse.apply(this, args);
    };
    try {
        const found = findPersistedImageAnalysisEntry(identity, 'k', now);
        assert.equal(found?.key, identity);
        assert.equal(parseCount, 0, 'the exact path neither parses nor scans the index');
    } finally {
        context.JSON.parse = realParse;
    }
});

test('pacing hints only cover adapter-resolved or adapter-recognized origins', () => {
    const { context } = loadHarness();
    const {
        resolveImageAnalysisTarget,
        getAdapterPacingHintForUrl,
        rememberAdapterVideoPacingOrigins,
        isLikelyAdapterMediaOrigin,
    } = context.__img;
    context.location = { hostname: 'page.test' };
    const external = 'https://external.test/original.jpg';
    const target = 'https://cdn.page.test/original.jpg';
    const img = {
        currentSrc: 'https://cdn.page.test/180x180/a.jpg',
        src: 'https://cdn.page.test/180x180/a.jpg',
        closest: selector => (selector === 'a' ? { href: external } : null),
    };
    const baseAdapter = {
        match: () => true,
        requestIntervalMs: 300,
        resolve: () => null,
        isThumbnailUrl: () => false,
    };

    context.SiteAdapters = [baseAdapter];
    const fallback = resolveImageAnalysisTarget(img, img.src, false);
    assert.equal(fallback.adapterRequestIntervalMs, 0,
        'a parent-link fallback does not inherit the page pacing declaration');
    assert.equal(getAdapterPacingHintForUrl(external), 0,
        'an unrelated fallback origin is not marked for pacing');

    context.SiteAdapters = [{ ...baseAdapter, resolve: () => target }];
    const resolved = resolveImageAnalysisTarget(img, img.src, false);
    assert.equal(resolved.adapterRequestIntervalMs, 300);
    assert.equal(getAdapterPacingHintForUrl(target), 300,
        'the resolved original origin keeps the declared interval');
    assert.equal(getAdapterPacingHintForUrl('https://other.test/a.jpg'), 0,
        'unrelated origins are not marked by a successful resolution');
    assert.equal(getAdapterPacingHintForUrl(external), 0,
        'a different site is not marked by a successful resolution');

    context.SiteAdapters = [{
        ...baseAdapter,
        isThumbnailUrl: src => src.includes('/180x180/'),
    }];
    assert.equal(getAdapterPacingHintForUrl(img.src), 300,
        'an adapter-recognized thumbnail origin can be paced');
    assert.equal(getAdapterPacingHintForUrl('https://external.test/thumb.jpg'), 0);
    const sameSite = {
        currentSrc: 'https://cdn.page.test/180x180/same.jpg',
        src: 'https://cdn.page.test/180x180/same.jpg',
        closest: () => null,
    };
    const sameSiteResolution = resolveImageAnalysisTarget(sameSite, sameSite.src, false);
    assert.equal(sameSiteResolution.adapterRequestIntervalMs, 300,
        'an already-original same-site media URL keeps the declared interval');
    assert.equal(getAdapterPacingHintForUrl(sameSite.src), 300);

    const video = 'https://cdn.page.test/clip.mp4';
    context.SiteAdapters = [{
        ...baseAdapter,
        videoCandidates: () => [video],
    }];
    rememberAdapterVideoPacingOrigins({ tagName: 'IMG' });
    assert.equal(getAdapterPacingHintForUrl(video), 300,
        'adapter-provided video candidates are paced');
    assert.equal(getAdapterPacingHintForUrl('https://external.test/clip.mp4'), 0,
        'a DOM video URL outside adapter candidates is not paced');

    context.location = { hostname: 'site.co.uk' };
    assert.equal(isLikelyAdapterMediaOrigin('https://cdn.site.co.uk/a.jpg'), true,
        'same multi-label site domains are related');
    assert.equal(isLikelyAdapterMediaOrigin('https://other.co.uk/a.jpg'), false,
        'unrelated multi-label suffixes are not treated as the same site');
});

test('the parsed persistent identity cache is bounded by stored identities', () => {
    const { context } = loadHarness();
    const {
        setPersistedImageAnalysisState,
        findPersistedImageAnalysisEntry,
    } = context.__img;
    const now = Date.now();
    const stored = JSON.stringify(['img', ['stored-hash']]);
    setPersistedImageAnalysisState(stored, 'confirmed-empty', { updatedAt: now, targetKey: '' });
    for (let index = 0; index < 200; index += 1) {
        findPersistedImageAnalysisEntry(
            JSON.stringify(['img', ['lookup-' + index]]),
            undefined,
            now,
        );
    }
    assert.ok(context.imageAnalysisPersistentParsedIdentities.size <= 2,
        'lookup-only identities are not retained in the parse cache');
    for (const identity of context.imageAnalysisPersistentParsedIdentities.keys()) {
        assert.equal(context.imageAnalysisPersistentStates.has(identity), true,
            'every cached identity is a stored identity');
    }
});

test('scanner records adapter-resolved origins before batch fetching', () => {
    const { context } = loadHarness();
    context.location = { hostname: 'page.test' };
    const original = 'https://cdn.other.test/original.jpg';
    context.SiteAdapters = [{
        match: () => true,
        requestIntervalMs: 300,
        resolve: () => original,
    }];
    vm.runInContext(
        `${sliceFunctionFrom(scannerUtilsSource, 'resolveOriginalUrls')}\n`
        + `${sliceFunctionFrom(scannerCoreSource, 'groupImagesByUrl')}\n`
        + 'globalThis.__scanner = { groupImagesByUrl };',
        context,
    );
    const img = {
        src: 'https://page.test/thumb.jpg',
        currentSrc: '',
        closest: () => null,
    };
    const grouped = context.__scanner.groupImagesByUrl([img]);
    assert.equal(grouped.urlToImagesMap.has(original), true);
    assert.equal(context.__img.getAdapterPacingHintForUrl(original), 300,
        'a scanner-first original on a different registrable domain is paced');
});

test('adapter pacing origins are bounded and expire', () => {
    const { context } = loadHarness();
    const {
        rememberAdapterPacingOrigin,
        getAdapterPacingHintForUrl,
        getAdapterPacingOriginSet,
    } = context.__img;
    const now = Date.now();
    const ttl = readProductionLiteral('ADAPTER_PACING_ORIGIN_TTL_MS');
    const max = readProductionLiteral('ADAPTER_PACING_ORIGIN_MAX_ENTRIES');
    context.location = { hostname: 'page.test' };
    context.SiteAdapters = [{ match: () => true, requestIntervalMs: 300, isThumbnailUrl: () => false }];
    for (let index = 0; index < max + 50; index += 1) {
        rememberAdapterPacingOrigin(`https://h${index}.test/a.jpg`, now);
    }
    assert.ok(getAdapterPacingOriginSet().size <= max, 'the origin set is bounded');
    const origin = 'https://ttl.test/a.jpg';
    rememberAdapterPacingOrigin(origin, now);
    assert.equal(getAdapterPacingHintForUrl(origin, now + ttl - 1), 300,
        'a fresh origin keeps the interval');
    assert.equal(getAdapterPacingHintForUrl(origin, now + ttl), 0,
        'an expired origin stops being a target');
});
