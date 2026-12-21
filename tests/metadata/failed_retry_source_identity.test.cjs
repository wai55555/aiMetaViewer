/*
 * 解析失敗・未解決の再試行抑制と、画像同一性・解析対象変更の扱い。
 *
 * - failure / unresolved は同じ画像・同じ解析対象で上限回数・間隔つきに再試行を抑える
 * - 保持期間を過ぎたら再試行を許可し、一過性の失敗は短い待機だけを使う
 * - 画像が別物に差し替わった場合・picture/source が切り替わった場合は状態を落とす
 * - srcset 候補の表示選択切り替えや等価な候補編集では解析済み状態を保つ
 * - 満了時に再監視／再入列を予約し、手動スキャンでは抑制を解除する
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
const RETRY_RETENTION = readProductionLiteral('IMAGE_ANALYSIS_RETRY_RETENTION_MS');
const STATE_STORAGE_KEY = readProductionLiteral('IMAGE_ANALYSIS_STATE_STORAGE_KEY');
const STATE_MAX_ENTRIES = readProductionLiteral('IMAGE_ANALYSIS_STATE_MAX_ENTRIES');
const STATE_TTL = readProductionLiteral('IMAGE_ANALYSIS_STATE_TTL_MS');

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
        enqueued: [],
        manual: [],
        cancelled: [],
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
        IMAGE_ANALYSIS_RETRY_LIMIT: RETRY_LIMIT,
        IMAGE_ANALYSIS_RETRY_BASE_DELAY_MS: RETRY_BASE,
        IMAGE_ANALYSIS_RETRY_TRANSIENT_BASE_DELAY_MS: RETRY_TRANSIENT_BASE,
        IMAGE_ANALYSIS_RETRY_RETENTION_MS: RETRY_RETENTION,
        IMAGE_ANALYSIS_STATE_STORAGE_KEY: STATE_STORAGE_KEY,
        IMAGE_ANALYSIS_STATE_MAX_ENTRIES: STATE_MAX_ENTRIES,
        IMAGE_ANALYSIS_STATE_TTL_MS: STATE_TTL,
        imageAnalysisRetryStates,
        imageAnalysisRetryTimers: new Map(),
        imageAnalysisPersistentStates: new Map(),
        imageAnalysisPersistentSaveTimer: null,
        imageAnalysisPersistentFailureCount: 0,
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
        checkImageMetadata: img => state.manual.push(img),
    };
    if (sessionStorage) context.sessionStorage = sessionStorage;
    context.globalThis = context;
    vm.createContext(context);
    const functions = [
        'getCurrentImageSource',
        'parseSrcsetCandidates',
        'getSrcsetCandidateKey',
        'getPictureElement',
        'getPictureSourceKey',
        'getImageSourceIdentity',
        'parseImageIdentity',
        'isSameImageIdentity',
        'getImageAnalysisTargetKey',
        'getImageAnalysisRetryDecision',
        'clearImageAnalysisRetryTimer',
        'scheduleImageAnalysisRetry',
        'recordImageAnalysisFailure',
        'clearImageAnalysisFailure',
        'isImageAnalysisRetrySuppressed',
        'getImageAnalysisPrecheck',
        'isSameImageAfterSourceAttributeMutation',
        'recordImageAnalysisSuccess',
        'clearAllImageAnalysisFailures',
        'invalidateChangedImageSource',
        'reanalyzeElement',
        'loadImageAnalysisPersistentStates',
        'pruneImageAnalysisPersistentStates',
        'flushImageAnalysisPersistentStates',
        'schedulePersistImageAnalysisStates',
        'getPersistedImageAnalysisState',
        'setPersistedImageAnalysisState',
        'deletePersistedImageAnalysisState',
    ];
    const exported = [
        'getCurrentImageSource', 'parseSrcsetCandidates', 'getSrcsetCandidateKey',
        'getPictureElement', 'getPictureSourceKey', 'getImageSourceIdentity', 'parseImageIdentity',
        'isSameImageIdentity', 'getImageAnalysisTargetKey', 'getImageAnalysisRetryDecision',
        'clearImageAnalysisRetryTimer', 'scheduleImageAnalysisRetry', 'recordImageAnalysisFailure',
        'clearImageAnalysisFailure', 'isImageAnalysisRetrySuppressed', 'getImageAnalysisPrecheck',
        'isSameImageAfterSourceAttributeMutation', 'recordImageAnalysisSuccess',
        'clearAllImageAnalysisFailures', 'invalidateChangedImageSource', 'reanalyzeElement',
        'loadImageAnalysisPersistentStates', 'pruneImageAnalysisPersistentStates',
        'flushImageAnalysisPersistentStates', 'schedulePersistImageAnalysisStates',
        'getPersistedImageAnalysisState', 'setPersistedImageAnalysisState',
        'deletePersistedImageAnalysisState',
    ];
    vm.runInContext(
        `${functions.map(sliceFunction).join('\n')}\n${sliceQueueMethod('abandon')}\n`
        + `globalThis.__img = { ${exported.join(', ')}, abandon };`,
        context,
        { filename: 'image-retry.js' },
    );
    context.imageAnalysisPersistentStates = context.__img.loadImageAnalysisPersistentStates();
    context.imageAnalysisPersistentFailureCount = Array.from(context.imageAnalysisPersistentStates.values())
        .filter(value => value && value.state === 'failed').length;
    return { context, state, processedImages, imageAnalyzedSources };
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

function makePicture(sources) {
    const nodes = sources.map(source => {
        const node = {
            media: '',
            type: '',
            sizes: '',
            srcset: '',
            ...source,
            getAttribute(name) { return this[name] ?? ''; },
        };
        return node;
    });
    return {
        tagName: 'PICTURE',
        nodes,
        querySelectorAll: selector => (selector === 'source' ? nodes : []),
    };
}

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
    const latest = state.timers.filter(timer => !timer.cleared).pop();
    assert.ok(latest, 'a retry timer is scheduled');
    assert.equal(latest.ms, RETRY_RETENTION, 'the timer waits for the retention window after the limit');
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

test('a retry timer re-observes the image when the backoff expires', () => {
    const { context, state } = loadHarness();
    const { getImageSourceIdentity, recordImageAnalysisFailure } = context.__img;
    const img = makeImg();
    const identity = getImageSourceIdentity(img);
    recordImageAnalysisFailure(img, identity, Date.now());
    const retryTimer = state.timers.find(timer => timer.ms === RETRY_BASE && !timer.cleared);
    assert.ok(retryTimer, 'the backoff timer is armed with the production delay');
    retryTimer.fn();
    assert.ok(state.observed.includes(img), 'the image is re-observed without external triggers');

    const direct = loadHarness();
    direct.context.viewportAnalysisQueue.observer = null;
    const directImg = makeImg();
    direct.context.__img.recordImageAnalysisFailure(
        directImg,
        direct.context.__img.getImageSourceIdentity(directImg),
        Date.now(),
    );
    const directTimer = direct.state.timers.find(timer => timer.ms === RETRY_BASE && !timer.cleared);
    assert.ok(directTimer, 'a direct image also arms a retry timer');
    directTimer.fn();
    assert.ok(direct.state.manual.includes(directImg), 'without an observer the direct image is re-checked');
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

test('srcset candidate selection keeps identity while real replacements change it', () => {
    const { context } = loadHarness();
    const { getImageSourceIdentity, isSameImageIdentity } = context.__img;
    const img = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        srcset: 'https://cdn.example.test/a-1x.jpg 1x, https://cdn.example.test/a-2x.jpg 2x',
        currentSrc: 'https://cdn.example.test/a-1x.jpg',
    });
    const identity = getImageSourceIdentity(img);
    img.currentSrc = 'https://cdn.example.test/a-2x.jpg';
    assert.equal(getImageSourceIdentity(img), identity, 'the chosen candidate does not change the image identity');
    assert.equal(isSameImageIdentity(identity, getImageSourceIdentity(img)), true);

    img.srcset = 'https://cdn.example.test/b-1x.jpg 1x, https://cdn.example.test/b-2x.jpg 2x';
    assert.equal(isSameImageIdentity(identity, getImageSourceIdentity(img)), false);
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

function isSameImageIdentity(first, second) {
    return loadHarness().context.__img.isSameImageIdentity(first, second);
}

test('picture source switching and replacement invalidate the state; img srcset does not', () => {
    const { context, state, processedImages, imageAnalyzedSources } = loadHarness();
    const { getImageSourceIdentity, invalidateChangedImageSource } = context.__img;
    const picture = makePicture([{ srcset: 'https://cdn.example.test/art-1.jpg 1x' }]);
    const img = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        currentSrc: 'https://cdn.example.test/art-1.jpg',
        picture,
    });
    processedImages.set(img, { badge: { id: 'badge' } });
    imageAnalyzedSources.set(img, getImageSourceIdentity(img));
    picture.nodes[0].srcset = 'https://cdn.example.test/art-2.jpg 1x';
    img.currentSrc = 'https://cdn.example.test/art-2.jpg';
    assert.equal(invalidateChangedImageSource(img), true, 'switching source display invalidates');
    assert.equal(processedImages.has(img), false);
    assert.ok(state.observed.includes(img));

    const replaceHarness = loadHarness();
    const replacePicture = makePicture([{ srcset: 'https://cdn.example.test/art-1.jpg 1x' }]);
    const replaced = makeImg({
        src: 'https://cdn.example.test/fallback.jpg',
        currentSrc: 'https://cdn.example.test/art-1.jpg',
        picture: replacePicture,
    });
    replaceHarness.processedImages.set(replaced, { badge: { id: 'badge' } });
    replaceHarness.imageAnalyzedSources.set(replaced, replaceHarness.context.__img.getImageSourceIdentity(replaced));
    replacePicture.nodes[0].srcset = 'https://cdn.example.test/art-2.jpg 1x';
    assert.equal(
        replaceHarness.context.__img.invalidateChangedImageSource(replaced),
        true,
        'replacing source srcset invalidates even before currentSrc updates',
    );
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
    assert.ok(state.timers.some(timer => timer.ms === RETRY_BASE && !timer.cleared), 'a retry timer is armed');
});

test('manual cache clear and scan remove failure suppression', () => {
    const { context } = loadHarness();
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
    assert.match(contentSource, /request\.action === 'triggerScan'[\s\S]*?clearAllImageAnalysisFailures\(\);/);
    assert.match(contentSource, /request\.action === 'clearMemoryCaches'[\s\S]*?clearAllImageAnalysisFailures\(\);/);
});

test('transient failures use a short backoff instead of the long retention limit', () => {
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
    for (let attempt = 1; attempt <= RETRY_LIMIT; attempt += 1) {
        state = recordImageAnalysisFailure(img, identity, now, { transient: true });
        assert.equal(state.failures, attempt);
        const delay = RETRY_TRANSIENT_BASE * Math.pow(2, attempt - 1);
        assert.equal(state.nextRetryAt - now, delay);
        assert.equal(getImageAnalysisRetryDecision(img, identity, now + delay - 1).suppressed, true);
        assert.equal(getImageAnalysisRetryDecision(img, identity, now + delay).suppressed, false);
        now += delay;
    }
    assert.ok(state.nextRetryAt - now < RETRY_RETENTION, 'transient backoff stays below the long retention');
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
        'const precheck = getImageAnalysisPrecheck(img, sourceIdentity, debugAllDetections, analysisTargetKey);',
    );
    assert.ok(precheckIndex > 0, 'the precheck is wired into analysis');
    const sendIndex = contentSource.indexOf('sendMessageToBrave(message)', precheckIndex);
    assert.ok(sendIndex > precheckIndex, 'the precheck returns before any request is sent');
    assert.match(contentSource, /if \(precheck\.skip\) \{[\s\S]*?reason: 'retry-suppressed'/);
    assert.match(contentSource, /if \(analysisOutcome === 'failure'\) \{\s*recordImageAnalysisFailure\(img, sourceIdentity, Date\.now\(\), \{/);
    assert.match(contentSource, /recordImageAnalysisSuccess\(finalIdentity, analysisOutcome\);/);
    assert.match(contentSource, /isSameImageAfterSourceAttributeMutation\(target, sameSrc, recordedIdentity\)/);
    assert.match(contentSource, /!isSameImageIdentity\(sourceIdentity, getImageSourceIdentity\(img\)\)/);
});
