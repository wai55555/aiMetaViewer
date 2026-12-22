/*
 * 配信ホスト単位のクールダウン（429/403 等）と、content 側の画像タイマー廃止。
 *
 * - 429/403 はホスト単位で冷却し、同一ホストへの連続再試行を止める
 * - 冷却明けは half-open の1本だけプローブし、成功で解除・失敗で延長する
 * - Retry-After を尊重し、状態は時刻ベースで永続化する（SWのタイマーに依存しない）
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const backgroundSource = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');

function sliceFunction(name) {
    const start = backgroundSource.indexOf(`function ${name}(`);
    assert.ok(start > 0, `${name} is present in background.js`);
    const asyncPrefix = backgroundSource.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
    let depth = 0;
    for (let index = backgroundSource.indexOf('{', start); index < backgroundSource.length; index += 1) {
        if (backgroundSource[index] === '{') depth += 1;
        else if (backgroundSource[index] === '}') {
            depth -= 1;
            if (depth === 0) return backgroundSource.slice(asyncPrefix, index + 1);
        }
    }
    throw new Error(`${name} is not closed`);
}

function readProductionLiteral(name) {
    const match = backgroundSource.match(new RegExp(`const ${name} = ([^;]+);`));
    assert.ok(match, `${name} is declared in background.js`);
    return Function(`"use strict"; return (${match[1]});`)();
}

const HOST_BASE = readProductionLiteral('HOST_COOLDOWN_BASE_MS');
const HOST_MAX = readProductionLiteral('HOST_COOLDOWN_MAX_MS');
const HOST_TTL = readProductionLiteral('HOST_COOLDOWN_TTL_MS');
const HOST_MAX_ENTRIES = readProductionLiteral('HOST_COOLDOWN_MAX_ENTRIES');
const HOST_KEY = readProductionLiteral('HOST_COOLDOWN_STORAGE_KEY');
const HOST_RETRY_AFTER_MAX = readProductionLiteral('HOST_COOLDOWN_RETRY_AFTER_MAX_MS');

function createStorage() {
    const data = new Map();
    return {
        data,
        get: async key => {
            const result = {};
            if (typeof key === 'string' && data.has(key)) result[key] = data.get(key);
            return result;
        },
        set: async items => {
            for (const [key, value] of Object.entries(items)) data.set(key, value);
        },
    };
}

function loadHostHarness({ storage = createStorage(), now = 1_000_000 } = {}) {
    const state = { now, timers: [], cleared: [], tabMessages: [] };
    const FakeDate = function (...args) { return new Date(...args); };
    FakeDate.now = () => state.now;
    FakeDate.parse = Date.parse;
    const context = {
        console,
        Map,
        Set,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Error,
        JSON,
        Promise,
        URL,
        Date: FakeDate,
        browserAPI: {
            storage: { local: storage },
            tabs: {
                query: async () => [{ id: 1 }],
                sendMessage: async (tabId, message) => { state.tabMessages.push({ tabId, ...message }); },
            },
        },
        hostCooldownStates: new Map(),
        hostCooldownSaveTimer: null,
        hostCooldownNeedsSave: false,
        hostCooldownEpoch: 0,
        hostCooldownProbeSequence: 0,
        hostCooldownInitPromise: Promise.resolve(),
        debugLog: () => {},
        setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return state.timers.length; },
        clearTimeout: id => { state.cleared.push(id); },
        HOST_COOLDOWN_BASE_MS: HOST_BASE,
        HOST_COOLDOWN_MAX_MS: HOST_MAX,
        HOST_COOLDOWN_TTL_MS: HOST_TTL,
        HOST_COOLDOWN_MAX_ENTRIES: HOST_MAX_ENTRIES,
        HOST_COOLDOWN_STORAGE_KEY: HOST_KEY,
        HOST_COOLDOWN_PROBE_WAIT_MS: readProductionLiteral('HOST_COOLDOWN_PROBE_WAIT_MS'),
        HOST_COOLDOWN_RETRY_AFTER_MAX_MS: HOST_RETRY_AFTER_MAX,
        HOST_COOLDOWN_FUTURE_SKEW_MS: readProductionLiteral('HOST_COOLDOWN_FUTURE_SKEW_MS'),
    };
    context.globalThis = context;
    vm.createContext(context);
    const names = [
        'parseRetryAfterMs',
        'createResponseStatusError',
        'getHostnameForCooldown',
        'createHostCooldownDeferredResult',
        'notifyTabsHostCooldownCleared',
        'pruneHostCooldownStates',
        'flushHostCooldownStates',
        'scheduleHostCooldownSave',
        'loadHostCooldownStates',
        'waitForHostCooldownInit',
        'acquireHostCooldownGate',
        'releaseHostCooldownProbe',
        'clearHostCooldownHost',
        'recordHostCooldownResult',
        'clearHostCooldownStates',
        'inferSafeErrorType',
        'createAcquisitionFailureResult',
        'readCachedImageMetadataForRequest',
        'readCachedVideoMetadataForRequest',
    ];
    vm.runInContext(
        `${names.map(sliceFunction).join('\n')}\n`
        + `globalThis.__host = { ${names.join(', ')} };`,
        context,
        { filename: 'host-cooldown.js' },
    );
    return { context, state, storage, api: context.__host };
}

test('host cooldown specification values are fixed', () => {
    assert.equal(HOST_BASE, 30 * 1000);
    assert.equal(HOST_MAX, 10 * 60 * 1000);
    assert.equal(HOST_TTL, 30 * 60 * 1000);
    assert.equal(HOST_MAX_ENTRIES, 100);
    assert.equal(HOST_RETRY_AFTER_MAX, 30 * 60 * 1000);
    assert.equal(HOST_KEY, 'aiMetaViewerHostCooldownV1');
});

test('Retry-After is parsed as seconds or HTTP date and bounded', () => {
    const { api, state } = loadHostHarness();
    assert.equal(api.parseRetryAfterMs('5'), 5000);
    assert.equal(api.parseRetryAfterMs('not-a-date'), 0);
    assert.equal(api.parseRetryAfterMs('999999'), HOST_RETRY_AFTER_MAX);
    const futureDate = new Date(state.now + 20_000).toUTCString();
    const parsed = api.parseRetryAfterMs(futureDate);
    assert.ok(parsed > 0 && parsed <= 20_000, 'HTTP date is converted to a bounded delay');
    const error = api.createResponseStatusError({
        status: 429,
        headers: { get: name => (name.toLowerCase() === 'retry-after' ? '7' : null) },
    }, 'HTTP 429');
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterMs, 7000);
});

test('403 and 429 cool the host and block subsequent requests', () => {
    const { api, state } = loadHostHarness();
    const gate = api.acquireHostCooldownGate('https://cdn.example.test/a.jpg');
    assert.equal(gate.blocked, false);
    const failure = api.recordHostCooldownResult(gate, {
        success: false,
        analysisState: 'failure',
        diagnostics: { retryable: true, status: 429 },
    });
    assert.equal(failure.hostCooldown, true);
    assert.equal(failure.retryAfterMs, HOST_BASE);

    const blocked = api.acquireHostCooldownGate('https://cdn.example.test/b.jpg');
    assert.equal(blocked.blocked, true, 'same host is blocked for other images');
    assert.equal(blocked.retryAfterMs, HOST_BASE);
    assert.equal(blocked.status, 429);

    const otherHost = api.acquireHostCooldownGate('https://other.example.test/a.jpg');
    assert.equal(otherHost.blocked, false, 'a different host is unaffected');

    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate('https://cdn.example.test/c.jpg');
    assert.equal(probe.blocked, false, 'cooldown expiry allows one probe');
    assert.equal(probe.isProbe, true);
    const concurrent = api.acquireHostCooldownGate('https://cdn.example.test/d.jpg');
    assert.equal(concurrent.blocked, true, 'only one probe runs at a time');
    assert.ok(concurrent.retryAfterMs > 0 && concurrent.retryAfterMs <= 2000);
});

test('a successful probe clears the cooldown and a failed probe extends it', () => {
    const { api, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const first = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(first, {
        success: false,
        diagnostics: { status: 403, retryable: true },
    });
    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate(`${host}/b.jpg`);
    assert.equal(probe.isProbe, true);
    api.recordHostCooldownResult(probe, { success: true, metadata: {} });
    assert.equal(api.acquireHostCooldownGate(`${host}/c.jpg`).blocked, false, 'success clears the host cooldown');

    const second = api.acquireHostCooldownGate(`${host}/d.jpg`);
    api.recordHostCooldownResult(second, {
        success: false,
        diagnostics: { status: 429, retryable: true },
    });
    state.now += HOST_BASE;
    const failingProbe = api.acquireHostCooldownGate(`${host}/e.jpg`);
    assert.equal(failingProbe.isProbe, true);
    const extended = api.recordHostCooldownResult(failingProbe, {
        success: false,
        diagnostics: { status: 429, retryable: true },
    });
    assert.equal(extended.retryAfterMs, HOST_BASE * 2, 'consecutive failures use exponential backoff');
    assert.equal(api.acquireHostCooldownGate(`${host}/f.jpg`).blocked, true);
});

test('a probe returning a non-blocking 404 clears the host cooldown', () => {
    const { api, state } = loadHostHarness();
    const first = api.acquireHostCooldownGate('https://cdn.example.test/a.jpg');
    api.recordHostCooldownResult(first, { success: false, diagnostics: { status: 403, retryable: true } });
    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate('https://cdn.example.test/missing.jpg');
    assert.equal(probe.isProbe, true);
    api.recordHostCooldownResult(probe, {
        success: false,
        diagnostics: { status: 404, retryable: false },
    });
    const next = api.acquireHostCooldownGate('https://cdn.example.test/other.jpg');
    assert.equal(next.blocked, false, 'a reachable host is no longer cooled down');
    assert.equal(next.isProbe, false);
});

test('Retry-After from a 429 response overrides the computed delay', () => {
    const { api } = loadHostHarness();
    const gate = api.acquireHostCooldownGate('https://cdn.example.test/a.jpg');
    const result = api.recordHostCooldownResult(gate, {
        success: false,
        diagnostics: { status: 429, retryable: true, retryAfterMs: 120000 },
    });
    assert.equal(result.retryAfterMs, 120000);
});

test('host cooldown state persists with timestamps and rejects future-forged state', async () => {
    const storage = createStorage();
    const first = loadHostHarness({ storage });
    const gate = first.api.acquireHostCooldownGate('https://cdn.example.test/a.jpg');
    first.api.recordHostCooldownResult(gate, {
        success: false,
        diagnostics: { status: 429, retryable: true },
    });
    await first.api.flushHostCooldownStates();
    assert.equal(typeof storage.data.get(HOST_KEY), 'string');

    const second = loadHostHarness({ storage, now: first.state.now + 1000 });
    await second.api.loadHostCooldownStates();
    const blocked = second.api.acquireHostCooldownGate('https://cdn.example.test/b.jpg');
    assert.equal(blocked.blocked, true, 'the cooldown is restored after restart');

    const forged = createStorage();
    const future = first.state.now + 10 * 60 * 1000;
    forged.data.set(HOST_KEY, JSON.stringify([['https://cdn.example.test', {
        failures: 2,
        cooldownUntil: future,
        updatedAt: future,
        lastStatus: 429,
    }]]));
    const forgedHarness = loadHostHarness({ storage: forged, now: first.state.now });
    await forgedHarness.api.loadHostCooldownStates();
    assert.equal(
        forgedHarness.api.acquireHostCooldownGate('https://cdn.example.test/a.jpg').blocked,
        false,
        'future timestamps are rejected',
    );

    await second.api.clearHostCooldownStates();
    assert.equal(second.api.acquireHostCooldownGate('https://cdn.example.test/c.jpg').blocked, false);
});

test('requestImageMetadata returns a deferred result without fetching while the host is cooling', async () => {
    const start = backgroundSource.indexOf('function requestImageMetadata(');
    const end = backgroundSource.indexOf('function requestVideoMetadata(', start);
    const calls = [];
    const recorded = [];
    const context = vm.createContext({
        console,
        AbortController,
        inFlightAnalyses: new Map(),
        settings: {},
        ANALYSIS_PRIORITY_BATCH: 1,
        ANALYSIS_PRIORITY_VIEWPORT: 2,
        ANALYSIS_ORDER_FIFO: 'fifo',
        ANALYSIS_ORDER_LIFO: 'lifo',
        metadataHeadGate: { acquire: async () => () => {} },
        ANALYSIS_REQUEST_TIMEOUT_MS: 180000,
        createAnalysisTimeout: () => ({ timedOut: () => false, clear: () => {}, result: () => ({}) }),
        isDebugDetectionEnabled: () => false,
        debugLog: () => {},
        applyMetadataDisplayGate: value => value,
        handleFetchImageMetadata: async url => { calls.push(url); return { success: true, metadata: {} }; },
        acquireHostCooldownGate: () => ({ host: 'cdn.example.test', blocked: true, isProbe: false, retryAfterMs: 12345, status: 429 }),
        waitForHostCooldownInit: async () => {},
        recordHostCooldownResult: (gate, result) => { recorded.push(result); return result; },
        releaseHostCooldownProbe: () => {},
        createHostCooldownDeferredResult: gate => ({
            success: false,
            analysisState: 'unresolved',
            hostCooldown: true,
            retryAfterMs: gate.retryAfterMs,
            diagnostics: { category: 'acquisition', phase: 'background', errorType: 'network', retryable: true, status: gate.status },
        }),
    });
    vm.runInContext(backgroundSource.slice(start, end), context, { filename: 'request-image-metadata.js' });
    const deferred = await context.requestImageMetadata('https://cdn.example.test/a.jpg', {});
    assert.equal(calls.length, 0, 'no fetch is attempted while the host is cooling');
    assert.equal(deferred.hostCooldown, true);
    assert.equal(deferred.retryAfterMs, 12345);
    assert.equal(deferred.diagnostics.status, 429);
});

test('content no longer owns per-image retry timers', () => {
    assert.equal(/function scheduleImageAnalysisRetry\(/.test(contentSource), false);
    assert.equal(/clearImageAnalysisRetryTimer/.test(contentSource), false);
    assert.equal(/imageAnalysisRetryTimers/.test(contentSource), false);
});

test('failure diagnostics and debug reasons are wired for host cooldown decisions', () => {
    assert.match(backgroundSource, /const retryable = error\?\.name === 'AbortError' \? false : \(!permanentCategory/);
    assert.match(backgroundSource, /if \(e\.status === 403 \|\| e\.status === 429\) throw e;/);
    assert.match(contentSource, /if \(response && \(response\.hostCooldown === true \|\| response\.deferred === true\)\) \{[\s\S]{0,120}cooledCandidateOrigins\.add\(candidateOrigin\);/);
    assert.match(contentSource, /if \(isCooledCandidateUrl\(url, cooledCandidateOrigins\)\) continue;/);
    assert.match(contentSource, /'retry-suppressed', 'persisted-empty', 'host-cooldown', 'permanent-failure'/);
    assert.match(backgroundSource, /'retry-suppressed', 'persisted-empty', 'host-cooldown', 'permanent-failure'/);
    assert.match(contentSource, /console\.log\(safeText\)/);
    assert.match(contentSource, /if \(failureTransient\) \{[\s\S]{0,120}failureOptions\.permanent = false;/);
});

test('a cached result is returned before the cooldown gate and does not clear cooldown', async () => {
    const { api, state } = loadHostHarness();
    const gate = api.acquireHostCooldownGate('https://cdn.example.test/a.jpg');
    api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    const before = JSON.stringify(Array.from(state ? [] : []));
    void before;
    // requestImageMetadata integration with a cached result and blocked host
    const start = backgroundSource.indexOf('function requestImageMetadata(');
    const end = backgroundSource.indexOf('function requestVideoMetadata(', start);
    const calls = [];
    const context = vm.createContext({
        console,
        AbortController,
        inFlightAnalyses: new Map(),
        settings: {},
        ANALYSIS_PRIORITY_BATCH: 1,
        ANALYSIS_PRIORITY_VIEWPORT: 2,
        ANALYSIS_ORDER_FIFO: 'fifo',
        ANALYSIS_ORDER_LIFO: 'lifo',
        metadataHeadGate: { acquire: async () => () => {} },
        ANALYSIS_REQUEST_TIMEOUT_MS: 180000,
        createAnalysisTimeout: () => ({ timedOut: () => false, clear: () => {}, result: () => ({}) }),
        isDebugDetectionEnabled: () => false,
        debugLog: () => {},
        applyMetadataDisplayGate: value => value,
        handleFetchImageMetadata: async url => { calls.push(url); return { success: true, metadata: {} }; },
        readCachedImageMetadataForRequest: async () => ({ success: true, metadata: { cached: true }, cached: true }),
        acquireHostCooldownGate: () => ({ host: 'https://cdn.example.test', blocked: true, isProbe: false, retryAfterMs: 9999 }),
        waitForHostCooldownInit: async () => {},
        recordHostCooldownResult: () => { throw new Error('cached result must not record host cooldown'); },
        releaseHostCooldownProbe: () => {},
    });
    vm.runInContext(backgroundSource.slice(start, end), context, { filename: 'request-image-metadata.js' });
    const result = await context.requestImageMetadata('https://cdn.example.test/a.jpg', {});
    assert.equal(calls.length, 0, 'no fetch for cached result');
    assert.equal(result.cached, true, 'cached result is returned even while host is cooling');
    assert.equal(result.metadata.cached, true);

    // readCachedImageMetadataForRequest itself returns cached entries without touching network.
    const helperContext = vm.createContext({
        console,
        URL,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Math,
        settings: {},
        metadataCache: { get: async () => ({ width: 1 }) },
        getAnalysisContext: () => null,
        isDebugDetectionEnabled: () => false,
        resolveImageCacheRead: metadata => ({ cachedMetadata: metadata }),
        STEALTH_CANDIDATE_STATE: 'stealth-candidate',
        isSafetensorsUrl: false,
    });
    vm.runInContext(sliceFunction('readCachedImageMetadataForRequest'), helperContext, { filename: 'cache-helper.js' });
    const helperResult = await helperContext.readCachedImageMetadataForRequest('https://cdn.example.test/a.jpg', {});
    assert.deepEqual(JSON.parse(JSON.stringify(helperResult)), { success: true, metadata: { width: 1 }, cached: true });
});

test('probe remains single even after a long queue wait and stale release does not clear a newer probe', () => {
    const { api, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const first = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(first, { success: false, diagnostics: { status: 429, retryable: true } });
    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate(`${host}/b.jpg`);
    assert.equal(probe.isProbe, true);
    state.now += 60_000; // far beyond old stale timeout
    const blocked = api.acquireHostCooldownGate(`${host}/c.jpg`);
    assert.equal(blocked.blocked, true, 'an active probe stays single regardless of elapsed time');
    // Simulate a newer probe after releasing the old one; old completion must not clear it.
    api.releaseHostCooldownProbe(probe);
    const probe2 = api.acquireHostCooldownGate(`${host}/d.jpg`);
    assert.equal(probe2.isProbe, true);
    const late = api.recordHostCooldownResult(probe, { success: true, metadata: {} });
    assert.equal(late.success, true);
    const stillBlocked = api.acquireHostCooldownGate(`${host}/e.jpg`);
    assert.equal(stillBlocked.blocked, true, 'a late old probe result does not clear the newer probe');
});

test('a probe timeout extends the host cooldown', () => {
    const { api, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const first = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(first, { success: false, diagnostics: { status: 429, retryable: true } });
    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate(`${host}/b.jpg`);
    assert.equal(probe.isProbe, true);
    const result = api.recordHostCooldownResult(probe, {
        success: false,
        timedOut: true,
        diagnostics: { errorType: 'timeout', retryable: true },
    });
    assert.equal(result.hostCooldown, true);
    assert.equal(result.retryAfterMs, HOST_BASE * 2, 'timeout escalates backoff');
    assert.equal(api.acquireHostCooldownGate(`${host}/c.jpg`).blocked, true);
});

test('concurrent burst 403/429 responses advance the cooldown stage only once', async () => {
    const { api, context } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const gateA = api.acquireHostCooldownGate(`${host}/a.jpg`);
    const gateB = api.acquireHostCooldownGate(`${host}/b.jpg`);
    api.recordHostCooldownResult(gateA, { success: false, diagnostics: { status: 429, retryable: true } });
    const before = context.hostCooldownStates.get(host).failures;
    api.recordHostCooldownResult(gateB, { success: false, diagnostics: { status: 429, retryable: true } });
    const after = context.hostCooldownStates.get(host);
    assert.equal(after.failures, before, 'a parallel burst does not increment the stage');

    // requestImageMetadata re-checks the gate after queue wait and skips fetch if cooling started.
    const start = backgroundSource.indexOf('function requestImageMetadata(');
    const end = backgroundSource.indexOf('function requestVideoMetadata(', start);
    const calls = [];
    let previews = 0;
    const metadataGateDeferred = (() => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; })();
    const context2 = vm.createContext({
        console,
        AbortController,
        inFlightAnalyses: new Map(),
        settings: {},
        ANALYSIS_PRIORITY_BATCH: 1,
        ANALYSIS_PRIORITY_VIEWPORT: 2,
        ANALYSIS_ORDER_FIFO: 'fifo',
        ANALYSIS_ORDER_LIFO: 'lifo',
        metadataHeadGate: { acquire: async () => { await metadataGateDeferred.promise; return () => {}; } },
        ANALYSIS_REQUEST_TIMEOUT_MS: 180000,
        createAnalysisTimeout: () => ({ timedOut: () => false, clear: () => {}, result: () => ({}) }),
        isDebugDetectionEnabled: () => false,
        debugLog: () => {},
        applyMetadataDisplayGate: value => value,
        handleFetchImageMetadata: async url => { calls.push(url); return { success: true, metadata: {} }; },
        readCachedImageMetadataForRequest: async () => null,
        acquireHostCooldownGate: (url, options) => {
            if (options && options.reserveProbe === false) { previews += 1; return { host: 'https://cdn.example.test', blocked: false, isProbe: false, retryAfterMs: 0 }; }
            return { host: 'https://cdn.example.test', blocked: true, isProbe: false, retryAfterMs: 777, status: 429 };
        },
        waitForHostCooldownInit: async () => {},
        recordHostCooldownResult: () => {},
        releaseHostCooldownProbe: () => {},
        createHostCooldownDeferredResult: gate => ({ success: false, analysisState: 'unresolved', hostCooldown: true, retryAfterMs: gate.retryAfterMs, diagnostics: { status: gate.status } }),
    });
    vm.runInContext(backgroundSource.slice(start, end), context2, { filename: 'request-image-metadata.js' });
    const pending = context2.requestImageMetadata('https://cdn.example.test/a.jpg', {});
    await new Promise(r => setTimeout(r, 0));
    metadataGateDeferred.resolve();
    const deferred = await pending;
    assert.equal(previews, 1);
    assert.equal(calls.length, 0, 'post-queue gate blocks fetch');
    assert.equal(deferred.hostCooldown, true);
    assert.equal(deferred.retryAfterMs, 777);
});

test('redirect cooldown keys use the final origin and distinguish scheme/port', () => {
    const { api, context } = loadHostHarness();
    const gate = api.acquireHostCooldownGate('https://initial.example.test/a.jpg');
    const result = api.recordHostCooldownResult(gate, {
        success: false,
        finalHost: 'https://final.example.test',
        diagnostics: { status: 429, retryable: true },
    });
    assert.equal(result.hostCooldown, true);
    assert.equal(context.hostCooldownStates.has('https://initial.example.test'), false, 'initial host is not cooled');
    assert.equal(api.acquireHostCooldownGate('https://final.example.test/b.jpg').blocked, true);
    assert.equal(api.acquireHostCooldownGate('https://final.example.test:8443/b.jpg').blocked, false, 'different port is distinct');
    assert.equal(api.acquireHostCooldownGate('http://final.example.test/b.jpg').blocked, false, 'different scheme is distinct');
});

test('manual clear waits for and wins over an in-flight load; failed flush is retried', async () => {
    let resolveLoad;
    const storage = createStorage();
    const originalGet = storage.get;
    storage.get = key => new Promise(resolve => { resolveLoad = () => resolve(originalGet(key)); });
    const harness = loadHostHarness({ storage });
    const loadPromise = harness.api.loadHostCooldownStates();
    await new Promise(r => setTimeout(r, 0));
    storage.get = originalGet;
    const clearPromise = harness.api.clearHostCooldownStates();
    resolveLoad();
    await Promise.all([loadPromise, clearPromise]);
    assert.equal(harness.context.hostCooldownStates.size, 0, 'clear is not rolled back by stale load');

    const failStorage = createStorage();
    let failOnce = true;
    const originalSet = failStorage.set;
    failStorage.set = async items => {
        if (failOnce) { failOnce = false; throw new Error('quota'); }
        return originalSet(items);
    };
    const h2 = loadHostHarness({ storage: failStorage });
    const gate = h2.api.acquireHostCooldownGate('https://cdn.example.test/a.jpg');
    h2.api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    await h2.api.flushHostCooldownStates();
    assert.equal(h2.context.hostCooldownNeedsSave, true, 'failed save remains pending');
    await h2.api.flushHostCooldownStates();
    assert.equal(h2.context.hostCooldownNeedsSave, false, 'retry succeeds');
    assert.equal(typeof failStorage.data.get(HOST_KEY), 'string');
});

test('background cooldown notifications reach content scripts', async () => {
    const { api, state } = loadHostHarness();
    const gate = api.acquireHostCooldownGate('https://cdn.example.test/a.jpg');
    api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate('https://cdn.example.test/b.jpg');
    api.recordHostCooldownResult(probe, { success: true, metadata: {} });
    await new Promise(r => setTimeout(r, 0));
    assert.ok(state.tabMessages.some(m => m.action === 'hostCooldownCleared'), 'clear broadcasts to tabs');
    assert.match(contentSource, /request\.action === 'hostCooldownCleared'/);
});

test('background acquisition classification feeds content failure classification', () => {
    const { api } = loadHostHarness();
    const contentMaxMatch = contentSource.match(/const IMAGE_ANALYSIS_HOST_COOLDOWN_RETRY_AFTER_MAX_MS = ([^;]+);/);
    assert.ok(contentMaxMatch);
    const contentMax = Function(`"use strict"; return (${contentMaxMatch[1]});`)();
    assert.equal(contentMax, HOST_RETRY_AFTER_MAX);
    const contentStart = contentSource.indexOf('function getImageAnalysisFailureOptions(');
    assert.ok(contentStart > 0);
    // Slice the content classifier with its constants.
    const contentSlice = contentSource.slice(
        contentStart,
        contentSource.indexOf('function isSameImageAfterSourceAttributeMutation(', contentStart),
    );
    const contentCtx = vm.createContext({
        console,
        Math,
        Number,
        IMAGE_ANALYSIS_HOST_COOLDOWN_RETRY_AFTER_MAX_MS: HOST_RETRY_AFTER_MAX,
        Date,
    });
    vm.runInContext(contentSlice, contentCtx, { filename: 'content-failure-options.js' });

    const cases = [
        ['404', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 404, message: 'HTTP 404' }), { permanent: true }],
        ['401', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 401, message: 'HTTP 401' }), { permanent: false, transient: false }],
        ['403', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 403, message: 'HTTP 403' }), { transient: true }],
        ['429', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 429, message: 'HTTP 429' }), { transient: true }],
        ['500', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 500, message: 'HTTP 500' }), { transient: true }],
        ['timeout', api.createAcquisitionFailureResult({ name: 'TimeoutError', message: 'timeout' }), { transient: true }],
        ['network', api.createAcquisitionFailureResult(new TypeError('Failed to fetch')), { transient: true }],
        ['abort', api.createAcquisitionFailureResult(Object.assign(new Error('aborted'), { name: 'AbortError' })), { transient: true }],
        ['resource-limit', api.createAcquisitionFailureResult(Object.assign(new Error('limit'), {
            name: 'MetadataResourceLimitError',
            diagnostics: [{ category: 'resource-limit' }],
        })), { permanent: true }],
    ];
    for (const [label, bgResult, expected] of cases) {
        const options = contentCtx.getImageAnalysisFailureOptions(bgResult, 1_000_000);
        if (Object.prototype.hasOwnProperty.call(expected, 'permanent')) {
            assert.equal(options.permanent, expected.permanent, `${label} permanent`);
        }
        if (Object.prototype.hasOwnProperty.call(expected, 'transient')) {
            assert.equal(options.transient, expected.transient, `${label} transient`);
        }
    }
    const blockedResult = api.recordHostCooldownResult(
        api.acquireHostCooldownGate('https://cdn.example.test/a.jpg'),
        api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 429, message: 'HTTP 429' }),
    );
    const blockedOptions = contentCtx.getImageAnalysisFailureOptions(blockedResult, 1_000_000);
    assert.ok(blockedOptions.hostCooldownUntil > 1_000_000, '429 with host cooldown maps to host delay');
});

test('video deferred responses use the shared host cooldown state', () => {
    function sliceUi(name) {
        const start = uiSource.indexOf(`function ${name}(`);
        assert.ok(start > 0, `${name} exists in ui.js`);
        let depth = 0;
        for (let index = uiSource.indexOf('{', start); index < uiSource.length; index += 1) {
            if (uiSource[index] === '{') depth += 1;
            else if (uiSource[index] === '}') {
                depth -= 1;
                if (depth === 0) return uiSource.slice(start, index + 1);
            }
        }
        throw new Error(`${name} unclosed`);
    }
    const recorded = [];
    const context = vm.createContext({
        URL,
        Date,
        String,
        Object,
        Array,
        RegExp,
        recordImageAnalysisFailure: (element, identity, now, options) => recorded.push({ element, identity, now, options }),
        getImageAnalysisFailureOptions: () => ({ transient: false, permanent: false, hostCooldownUntil: 5000 }),
        getImageAnalysisRetryDecision: () => ({ suppressed: true }),
    });
    vm.runInContext(
        [sliceUi('videoSourceKey'), sliceUi('getVideoAnalysisFailureIdentity'), sliceUi('isVideoAnalysisSuppressed'), sliceUi('applyVideoHostCooldown')].join('\n'),
        context,
        { filename: 'ui-video-cooldown.js' },
    );
    const element = { tagName: 'VIDEO' };
    assert.equal(context.isVideoAnalysisSuppressed(element, 'https://cdn.example.test/v.mp4'), true);
    assert.equal(context.applyVideoHostCooldown(element, 'https://cdn.example.test/v.mp4', {
        hostCooldown: true,
        retryAfterMs: 5000,
    }, 1000), true);
    assert.equal(recorded.length, 1);
    assert.match(recorded[0].identity, /^video:/);
    assert.equal(recorded[0].options.hostCooldownUntil, 5000);
    assert.equal(context.applyVideoHostCooldown(element, 'https://cdn.example.test/v.mp4', { success: false }, 1000), false);
    assert.match(uiSource, /const cooledHostOrigins = new Set\(\);/);
    assert.match(uiSource, /applyVideoHostCooldown\(element, url, response\)/);
});

test('probePngInfo goes through the host cooldown gate', () => {
    const snapshot = backgroundSource.slice(
        backgroundSource.indexOf('async function probePngInfo('),
        backgroundSource.indexOf('function pngInfoProbeCacheable(', backgroundSource.indexOf('async function probePngInfo(')),
    );
    assert.match(snapshot, /acquireHostCooldownGate\(imageUrl\)/);
    assert.match(snapshot, /recordHostCooldownResult\(hostGate/);
    assert.match(snapshot, /hostCooldown: true/);
});

test('probePngInfo returns deferred without fetching while the host is cooling', async () => {
    const cache = new Map();
    let fetchCalls = 0;
    const context = vm.createContext({
        console,
        Map,
        URL,
        AbortController,
        setTimeout,
        clearTimeout,
        pngInfoProbeCache: cache,
        PNG_INFO_PROBE_BYTES: 64,
        PNG_INFO_PROBE_TIMEOUT_MS: 8000,
        NON_PNG_LOCAL_FILE: /\.png$/i,
        acquireHostCooldownGate: () => ({ host: 'https://cdn.example.test', blocked: true, isProbe: false, retryAfterMs: 4321, status: 429 }),
        waitForHostCooldownInit: async () => {},
        recordHostCooldownResult: () => {},
        releaseHostCooldownProbe: () => {},
        fetch: async () => { fetchCalls += 1; return { ok: true, status: 200 }; },
    });
    const names = ['pngInfoProbeCacheable', 'readPngInfoProbe', 'probePngInfo'];
    vm.runInContext(
        [sliceFunction('parseRetryAfterMs'), ...names.map(sliceFunction)].join('\n')
        + '\nglobalThis.__probe = probePngInfo;',
        context,
        { filename: 'probe-gate.js' },
    );
    const result = await context.__probe('https://cdn.example.test/a.png');
    assert.equal(fetchCalls, 0, 'no fetch while the host is cooling');
    assert.equal(result.hostCooldown, true);
    assert.equal(result.retryAfterMs, 4321);
    assert.equal(result.status, 429);
});

test('requestImageMetadata records a probe timeout as a host cooldown extension', async () => {
    const start = backgroundSource.indexOf('function requestImageMetadata(');
    const end = backgroundSource.indexOf('function requestVideoMetadata(', start);
    const recorded = [];
    const context = vm.createContext({
        console,
        AbortController,
        inFlightAnalyses: new Map(),
        settings: {},
        ANALYSIS_PRIORITY_BATCH: 1,
        ANALYSIS_PRIORITY_VIEWPORT: 2,
        ANALYSIS_ORDER_FIFO: 'fifo',
        ANALYSIS_ORDER_LIFO: 'lifo',
        metadataHeadGate: { acquire: async () => () => {} },
        ANALYSIS_REQUEST_TIMEOUT_MS: 180000,
        createAnalysisTimeout: () => ({
            timedOut: () => true,
            clear: () => {},
            result: () => ({ success: false, analysisState: 'unresolved', timedOut: true, diagnostics: { errorType: 'timeout', retryable: true } }),
        }),
        isDebugDetectionEnabled: () => false,
        debugLog: () => {},
        applyMetadataDisplayGate: value => value,
        handleFetchImageMetadata: async () => ({ success: true, metadata: {} }),
        readCachedImageMetadataForRequest: async () => null,
        acquireHostCooldownGate: () => ({ host: 'https://cdn.example.test', blocked: false, isProbe: true, retryAfterMs: 0, probeId: 7, startedAt: 1 }),
        waitForHostCooldownInit: async () => {},
        recordHostCooldownResult: (gate, result) => {
            recorded.push({ gate, result });
            result.hostCooldown = true;
            result.retryAfterMs = 1234;
            return result;
        },
        releaseHostCooldownProbe: () => {},
        createHostCooldownDeferredResult: gate => ({ success: false, hostCooldown: true, retryAfterMs: gate.retryAfterMs }),
    });
    vm.runInContext(backgroundSource.slice(start, end), context, { filename: 'request-image-metadata.js' });
    const result = await context.requestImageMetadata('https://cdn.example.test/a.jpg', {});
    assert.equal(recorded.length, 1, 'timeout is passed to host cooldown recorder');
    assert.equal(recorded[0].result.timedOut, true);
    assert.equal(result.hostCooldown, true, 'the returned timeout result carries the cooldown');
    assert.equal(result.retryAfterMs, 1234);
});

test('cached success preserves cooldown state and TTL/backoff bounds behave', () => {
    const { api, state, context } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const first = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(first, { success: false, diagnostics: { status: 429, retryable: true } });
    const before = context.hostCooldownStates.get(host);
    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate(`${host}/b.jpg`);
    api.recordHostCooldownResult(probe, { success: true, cached: true, metadata: {} });
    assert.equal(context.hostCooldownStates.has(host), true, 'cached success does not clear the host cooldown');
    assert.equal(context.hostCooldownStates.get(host).failures, before.failures);
    assert.equal(context.hostCooldownStates.get(host).cooldownUntil, before.cooldownUntil);

    // Backoff clamps at HOST_MAX while failures escalate.
    let delay = 0;
    for (let index = 0; index < 12; index += 1) {
        state.now += delay || HOST_MAX;
        const gate = api.acquireHostCooldownGate(`${host}/probe-${index}.jpg`);
        if (gate.blocked) { state.now += gate.retryAfterMs; continue; }
        const result = api.recordHostCooldownResult(gate, {
            success: false,
            diagnostics: { status: 429, retryable: true },
        });
        delay = result.retryAfterMs;
        assert.ok(delay <= HOST_MAX, 'backoff never exceeds HOST_MAX');
    }
    assert.equal(delay, HOST_MAX, 'backoff reaches the maximum cap');

    // TTL expiry removes stale host state.
    state.now += HOST_TTL + 1;
    const afterTtl = api.acquireHostCooldownGate(`${host}/fresh.jpg`);
    assert.equal(afterTtl.blocked, false);
    assert.equal(context.hostCooldownStates.has(host), false, 'TTL expiry prunes stale state');
});
