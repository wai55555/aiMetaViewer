/*
 * 解析失敗・未解決の再試行抑制と、srcset 候補切り替えでの画像同一性。
 *
 * - failure / unresolved は同じ画像で上限回数・間隔つきに再試行を抑える
 * - 保持期間を過ぎたら再試行を許可し、一時的な失敗からの回復経路を残す
 * - 画像が別物に差し替わった場合は失敗回数を引き継がず、解析済み状態も落とす
 * - srcset 候補の切り替え（currentSrc の変化）だけでは解析済み状態を落とさない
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

function createSessionStorage() {
    const data = new Map();
    return {
        getItem: key => (data.has(key) ? data.get(key) : null),
        setItem: (key, value) => { data.set(key, String(value)); },
        removeItem: key => { data.delete(key); },
    };
}

function loadHarness({ sessionStorage } = {}) {
    const state = {
        badgesRemoved: [],
        analyzingCleared: [],
        observed: [],
        unobserved: [],
        diagnostics: [],
        timers: [],
        clearedTimers: [],
    };
    const processedImages = new Map();
    const imageAnalyzedSources = new WeakMap();
    const imageAnalysisRetryStates = new WeakMap();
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
        IMAGE_ANALYSIS_RETRY_LIMIT: 3,
        IMAGE_ANALYSIS_RETRY_BASE_DELAY_MS: 30 * 1000,
        IMAGE_ANALYSIS_RETRY_MAX_DELAY_MS: 5 * 60 * 1000,
        IMAGE_ANALYSIS_RETRY_RETENTION_MS: 10 * 60 * 1000,
        IMAGE_ANALYSIS_STATE_STORAGE_KEY: 'aiMetaViewerImageAnalysisStateV1',
        IMAGE_ANALYSIS_STATE_MAX_ENTRIES: 500,
        IMAGE_ANALYSIS_STATE_TTL_MS: 6 * 60 * 60 * 1000,
        imageAnalysisPersistentStates: new Map(),
        imageAnalysisPersistentSaveTimer: null,
        setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return state.timers.length; },
        clearTimeout: id => { state.clearedTimers.push(id); },
        processedImages,
        imageAnalyzedSources,
        imageAnalysisRetryStates,
        imageSourceRechecks: new WeakSet(),
        activeImageRequests: new Set(),
        viewportAnalysisQueue: {
            running: new Map(),
            observer: {
                observe: img => state.observed.push(img),
                unobserve: img => state.unobserved.push(img),
            },
        },
        clearImageAnalyzingBadge: img => state.analyzingCleared.push(img),
        removeBadge: img => { state.badgesRemoved.push(img); },
        logImageDiagnostic: (event, img, details) => { state.diagnostics.push({ event, img, details }); },
        debugLog: () => {},
    };
    if (sessionStorage) context.sessionStorage = sessionStorage;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(
        [
            'getCurrentImageSource',
            'getSrcsetCandidateKey',
            'getImageSourceIdentity',
            'getImageAnalysisRetryDecision',
            'recordImageAnalysisFailure',
            'clearImageAnalysisFailure',
            'isImageAnalysisRetrySuppressed',
            'recordImageAnalysisSuccess',
            'invalidateChangedImageSource',
            'loadImageAnalysisPersistentStates',
            'pruneImageAnalysisPersistentStates',
            'flushImageAnalysisPersistentStates',
            'schedulePersistImageAnalysisStates',
            'getPersistedImageAnalysisState',
            'setPersistedImageAnalysisState',
            'deletePersistedImageAnalysisState',
        ].map(sliceFunction).join('\n')
        + '\nglobalThis.__img = { getCurrentImageSource, getSrcsetCandidateKey, getImageSourceIdentity,'
        + ' getImageAnalysisRetryDecision, recordImageAnalysisFailure, clearImageAnalysisFailure,'
        + ' isImageAnalysisRetrySuppressed, recordImageAnalysisSuccess, invalidateChangedImageSource,'
        + ' loadImageAnalysisPersistentStates, pruneImageAnalysisPersistentStates,'
        + ' flushImageAnalysisPersistentStates, schedulePersistImageAnalysisStates,'
        + ' getPersistedImageAnalysisState, setPersistedImageAnalysisState,'
        + ' deletePersistedImageAnalysisState };',
        context,
        { filename: 'image-retry.js' },
    );
    context.imageAnalysisPersistentStates = context.__img.loadImageAnalysisPersistentStates();
    return { context, state, processedImages, imageAnalyzedSources, imageAnalysisRetryStates };
}

function makeImg({
    src = 'https://cdn.example.test/a.jpg',
    srcset = null,
    currentSrc = '',
    connected = true,
} = {}) {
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
        closest: () => null,
        querySelectorAll: () => [],
    };
    return img;
}

test('a failed analysis is suppressed until the retry interval passes, then recovers', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, getImageAnalysisRetryDecision, recordImageAnalysisFailure } = context.__img;
    const img = makeImg();
    const identity = getImageSourceIdentity(img);
    const t0 = 1000;

    assert.equal(getImageAnalysisRetryDecision(img, identity, t0).suppressed, false, 'first attempt is allowed');
    recordImageAnalysisFailure(img, identity, t0);

    const justBefore = getImageAnalysisRetryDecision(img, identity, t0 + 30000 - 1);
    assert.equal(justBefore.suppressed, true, 'returning to the tab inside the backoff is suppressed');
    assert.equal(justBefore.retryAfterMs, 1, 'the remaining backoff is reported');

    const atInterval = getImageAnalysisRetryDecision(img, identity, t0 + 30000);
    assert.equal(atInterval.suppressed, false, 'the retry is allowed after the interval');
    assert.equal(atInterval.failures, 1, 'the failure count is carried for backoff growth');
});

test('retries are capped at three attempts per retention window and recover afterwards', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, getImageAnalysisRetryDecision, recordImageAnalysisFailure } = context.__img;
    const img = makeImg();
    const identity = getImageSourceIdentity(img);
    const t0 = 1000;

    let state = recordImageAnalysisFailure(img, identity, t0);
    assert.equal(state.failures, 1);
    state = recordImageAnalysisFailure(img, identity, t0 + 30000);
    assert.equal(state.failures, 2, 'second failure uses the longer backoff');
    assert.equal(getImageAnalysisRetryDecision(img, identity, t0 + 30000 + 60000 - 1).suppressed, true);
    assert.equal(getImageAnalysisRetryDecision(img, identity, t0 + 30000 + 60000).suppressed, false);

    const thirdAt = t0 + 30000 + 60000;
    state = recordImageAnalysisFailure(img, identity, thirdAt);
    assert.equal(state.failures, 3);
    assert.equal(getImageAnalysisRetryDecision(img, identity, thirdAt + 1000).suppressed, true);
    assert.equal(getImageAnalysisRetryDecision(img, identity, thirdAt + 10 * 60 * 1000 - 1).suppressed, true);
    assert.equal(
        getImageAnalysisRetryDecision(img, identity, thirdAt + 10 * 60 * 1000).suppressed,
        false,
        'the retention window restores a recovery attempt',
    );
    state = recordImageAnalysisFailure(img, identity, thirdAt + 10 * 60 * 1000);
    assert.equal(state.failures, 1, 'the count resets after the retention window');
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
    assert.notEqual(secondIdentity, firstIdentity, 'a src change is a different image identity');
    assert.equal(getImageAnalysisRetryDecision(img, secondIdentity, 1000).suppressed, false);
    const state = recordImageAnalysisFailure(img, secondIdentity, 1000);
    assert.equal(state.failures, 1, 'the failure count does not carry across images');
    assert.equal(isImageAnalysisRetrySuppressed(img, secondIdentity, 1001), true);

    clearImageAnalysisFailure(img);
    assert.equal(isImageAnalysisRetrySuppressed(img, secondIdentity, 1001), false, 'success clears the retry state');
});

test('an srcset candidate switch keeps the same identity while a src swap changes it', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity } = context.__img;
    const img = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/a-1x.jpg',
    });
    const identity = getImageSourceIdentity(img);
    img.currentSrc = 'https://cdn.example.test/a-2x.jpg';
    assert.equal(getImageSourceIdentity(img), identity, 'the chosen candidate does not change the image identity');

    img.srcset = 'https://cdn.example.test/b-1x.jpg 1x, https://cdn.example.test/b-2x.jpg 2x';
    assert.notEqual(getImageSourceIdentity(img), identity, 'replacing the srcset candidates changes the identity');
});

test('source-selection invalidation keeps a srcset switch and re-observes a different image', () => {
    const { context, state, processedImages, imageAnalyzedSources } = loadHarness();
    const { getImageSourceIdentity, invalidateChangedImageSource } = context.__img;

    const switched = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/a-1x.jpg',
    });
    const switchedIdentity = getImageSourceIdentity(switched);
    processedImages.set(switched, { badge: { id: 'badge' } });
    imageAnalyzedSources.set(switched, switchedIdentity);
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

test('failure suppression survives a content script replacement in the same tab', () => {
    const storage = createSessionStorage();
    const first = loadHarness({ sessionStorage: storage });
    const img = makeImg();
    const identity = first.context.__img.getImageSourceIdentity(img);
    const t0 = Date.now();
    first.context.__img.recordImageAnalysisFailure(img, identity, t0);
    first.context.__img.flushImageAnalysisPersistentStates();

    const second = loadHarness({ sessionStorage: storage });
    const newImg = makeImg();
    const decision = second.context.__img.getImageAnalysisRetryDecision(newImg, identity, t0 + 1000);
    assert.equal(decision.suppressed, true, 'a new content script still suppresses the failure');
    assert.equal(decision.failures, 1, 'the failure count is restored from storage');
});

test('confirmed-empty and resolved outcomes persist for a new content script', () => {
    const storage = createSessionStorage();
    const first = loadHarness({ sessionStorage: storage });
    const emptyImg = makeImg({ src: 'https://cdn.example.test/empty.jpg' });
    const resolvedImg = makeImg({ src: 'https://cdn.example.test/resolved.jpg' });
    const emptyIdentity = first.context.__img.getImageSourceIdentity(emptyImg);
    const resolvedIdentity = first.context.__img.getImageSourceIdentity(resolvedImg);
    first.context.__img.recordImageAnalysisSuccess(emptyIdentity, 'confirmed-empty');
    first.context.__img.recordImageAnalysisSuccess(resolvedIdentity, 'resolved');
    first.context.__img.flushImageAnalysisPersistentStates();

    const second = loadHarness({ sessionStorage: storage });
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

test('the analysis path consults the retry gate, persisted results, and records outcomes', () => {
    assert.match(contentSource, /const retryDecision = getImageAnalysisRetryDecision\(img, sourceIdentity\);/);
    assert.match(contentSource, /if \(retryDecision\.suppressed\) \{[\s\S]*?reason: 'retry-suppressed'/);
    assert.match(contentSource, /if \(analysisOutcome === 'failure'\) \{\s*recordImageAnalysisFailure\(img, sourceIdentity\);/);
    assert.match(contentSource, /reason: 'persisted-empty'/);
    assert.match(contentSource, /!shouldShowBadge \|\| !settings\.showAnalyzingBadge \|\| wasResolvedBefore/);
    assert.match(contentSource, /recordImageAnalysisSuccess\(finalIdentity, analysisOutcome\);/);
    assert.match(contentSource, /getImageSourceIdentity\(img\) !== sourceIdentity/);
});
