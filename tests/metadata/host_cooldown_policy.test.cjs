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
const scannerSource = fs.readFileSync(path.join(REPO, 'extension/scanner/core.js'), 'utf8');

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
        AbortController,
        Date: FakeDate,
        browserAPI: {
            storage: { local: storage },
            tabs: {
                query: async () => [{ id: 1 }],
                sendMessage: async (tabId, message) => { state.tabMessages.push({ tabId, ...message }); },
            },
        },
        hostCooldownStates: new Map(),
        hostCooldownGenerations: new Map(),
        hostCooldownClearCounters: new Map(),
        hostCooldownClearSeq: 0,
        hostPacingStates: new Map(),
        hostPacingTargetOrigins: new Map(),
        hostCooldownAlarmInFlight: new Set(),
        hostCooldownSaveTimer: null,
        hostCooldownSaveRetryTimer: null,
        hostCooldownSaveRetryDelayMs: 1000,
        hostCooldownNeedsSave: false,
        hostCooldownEpoch: 0,
        hostCooldownProbeSequence: 0,
        hostCooldownInitPromise: Promise.resolve(),
        debugLog: () => {},
        sleepWithAbort: async (ms, signal) => { if (signal?.aborted) { const e = new Error('aborted'); e.name='AbortError'; throw e; } state.now += ms; },
        setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return state.timers.length; },
        clearTimeout: id => { state.cleared.push(id); },
        HOST_COOLDOWN_BASE_MS: HOST_BASE,
        HOST_COOLDOWN_MAX_MS: HOST_MAX,
        HOST_COOLDOWN_TTL_MS: HOST_TTL,
        HOST_COOLDOWN_MAX_ENTRIES: HOST_MAX_ENTRIES,
        HOST_COOLDOWN_STORAGE_KEY: HOST_KEY,
        HOST_COOLDOWN_META_STORAGE_KEY: readProductionLiteral('HOST_COOLDOWN_META_STORAGE_KEY'),
        HOST_COOLDOWN_PROBE_WAIT_MS: readProductionLiteral('HOST_COOLDOWN_PROBE_WAIT_MS'),
        HOST_COOLDOWN_PROBE_STALE_MS: readProductionLiteral('HOST_COOLDOWN_PROBE_STALE_MS'),
        HOST_COOLDOWN_PROBE_FAILURE_LIMIT: readProductionLiteral('HOST_COOLDOWN_PROBE_FAILURE_LIMIT'),
        HOST_COOLDOWN_SAVE_RETRY_BASE_MS: readProductionLiteral('HOST_COOLDOWN_SAVE_RETRY_BASE_MS'),
        HOST_COOLDOWN_SAVE_RETRY_MAX_MS: readProductionLiteral('HOST_COOLDOWN_SAVE_RETRY_MAX_MS'),
        HOST_COOLDOWN_RETRY_AFTER_MAX_MS: HOST_RETRY_AFTER_MAX,
        HOST_COOLDOWN_FUTURE_SKEW_MS: readProductionLiteral('HOST_COOLDOWN_FUTURE_SKEW_MS'),
        HOST_COOLDOWN_MAX_GENERATIONS: readProductionLiteral('HOST_COOLDOWN_MAX_GENERATIONS'),
        HOST_COOLDOWN_ALARM_PREFIX: readProductionLiteral('HOST_COOLDOWN_ALARM_PREFIX'),
        HOST_PACING_DEFAULT_INTERVAL_MS: readProductionLiteral('HOST_PACING_DEFAULT_INTERVAL_MS'),
        HOST_PACING_MAX_INTERVAL_MS: readProductionLiteral('HOST_PACING_MAX_INTERVAL_MS'),
        HOST_PACING_MAX_INFLIGHT: readProductionLiteral('HOST_PACING_MAX_INFLIGHT'),
        HOST_PACING_UNPACED_MAX_INFLIGHT: readProductionLiteral('HOST_PACING_UNPACED_MAX_INFLIGHT'),
        HOST_PACING_MAX_ENTRIES: readProductionLiteral('HOST_PACING_MAX_ENTRIES'),
        HOST_PACING_STATE_TTL_MS: readProductionLiteral('HOST_PACING_STATE_TTL_MS'),
        HOST_PACING_PENALTY_DECAY_MS: readProductionLiteral('HOST_PACING_PENALTY_DECAY_MS'),
        HOST_PACING_MAX_PENALTY_LEVEL: readProductionLiteral('HOST_PACING_MAX_PENALTY_LEVEL'),
    };
    context.globalThis = context;
    vm.createContext(context);
    const names = [
        'parseRetryAfterMs',
        'parseRateLimitResetMs',
        'getResponseRateLimitDelayMs',
        'createPacingWaitAbortError',
        'createResponseStatusError',
        'getHostnameForCooldown',
        'createHostCooldownDeferredResult',
        'notifyTabsHostCooldownCleared',
        'notifyTabsHostsCooldownCleared',
        'getHostPacingState',
        'noteHostPacingTargetOrigin',
        'getHostPacingTargetEntry',
        'getHostPacingTargetIntervalMs',
        'isHostPacingTargetOrigin',
        'buildImageMetadataSuccessResult',
        'isHostPacingStateActive',
        'pruneHostPacingStates',
        'decayHostPacingPenalty',
        'getHostPacingIntervalMs',
        'getHostPacingBaseIntervalMs',
        'getHostPacingOrigin',
        'sleepWithAbort',
        'acquireHostPacingSlot',
        'noteHostPacingResponse',
        'pacedFetchForHost',
        'pacedFetch',
        'getAlarmsApi',
        'scheduleHostCooldownAlarm',
        'clearHostCooldownAlarm',
        'notifyTabsHostCooldownStarted',
        'probeHostCooldownAfterAlarm',
        'handleHostCooldownAlarm',
        'rememberHostCooldownGeneration',
        'bumpHostCooldownClearCounter',
        'retireHostCooldownHosts',
        'retireHostCooldownHost',
        'pruneHostCooldownStates',
        'flushHostCooldownStates',
        'scheduleHostCooldownSave',
        'loadHostCooldownStates',
        'waitForHostCooldownInit',
        'acquireHostCooldownGate',
        'releaseHostCooldownProbe',
        'clearHostCooldownHost',
        'isHostUnhealthyFailure',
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
    assert.equal(HOST_TTL, 60 * 60 * 1000);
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
    assert.match(contentSource, /if \(response && \(response\.hostCooldown === true \|\| response\.deferred === true\)\) \{[\s\S]{0,200}noteCandidateHostCooldown\(candidateOptions, cooledCandidateOrigins, candidateOrigin/);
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
    const { api, context, state } = loadHostHarness();
    const gate = api.acquireHostCooldownGate('https://initial.example.test/a.jpg');
    const result = api.recordHostCooldownResult(gate, {
        success: false,
        finalHost: 'https://final.example.test',
        diagnostics: { status: 429, retryable: true },
    });
    assert.equal(result.hostCooldown, true);
    assert.equal(context.hostCooldownStates.has('https://initial.example.test'), true, 'initial origin is cooled for the redirect path');
    assert.equal(api.acquireHostCooldownGate('https://initial.example.test/retry.jpg').blocked, true,
        'a retry through the initial origin is deferred by the cooled redirect path');
    assert.equal(api.acquireHostCooldownGate('https://final.example.test/b.jpg').blocked, true);
    assert.equal(api.acquireHostCooldownGate('https://final.example.test:8443/b.jpg').blocked, false, 'different port is distinct');
    assert.equal(api.acquireHostCooldownGate('http://final.example.test/b.jpg').blocked, false, 'different scheme is distinct');

    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate('https://initial.example.test/retry.jpg');
    assert.equal(probe.isProbe, true);
    api.recordHostCooldownResult(probe, { success: true, metadata: {} });
    assert.equal(api.acquireHostCooldownGate('https://initial.example.test/after.jpg').blocked, false,
        'probe success clears the initial origin cooldown');
    assert.equal(api.acquireHostCooldownGate('https://final.example.test/after.jpg').blocked, false,
        'probe success clears the redirect target cooldown');
});

test('manual clear wins over a seeded in-flight load and failed flush retries automatically', async () => {
    let resolveLoad;
    const storage = createStorage();
    const seededUntil = 1_000_000 + 120_000;
    storage.data.set(HOST_KEY, JSON.stringify([['https://cdn.example.test', {
        failures: 2,
        cooldownUntil: seededUntil,
        updatedAt: 1_000_000,
        lastStatus: 429,
    }]]));
    const originalGet = storage.get;
    storage.get = key => new Promise(resolve => { resolveLoad = () => resolve(originalGet(key)); });
    const harness = loadHostHarness({ storage });
    const loadPromise = harness.api.loadHostCooldownStates();
    await new Promise(r => setTimeout(r, 0));
    storage.get = originalGet;
    const clearPromise = harness.api.clearHostCooldownStates();
    resolveLoad();
    await Promise.all([loadPromise, clearPromise]);
    assert.equal(harness.context.hostCooldownStates.size, 0, 'seeded state is not rolled back by stale load');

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
    assert.ok(h2.state.timers.length > 0, 'a retry timer is scheduled after a failed save');
    const retryTimer = h2.state.timers[h2.state.timers.length - 1];
    await retryTimer.fn();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(h2.context.hostCooldownNeedsSave, false, 'automatic retry succeeds');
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
    const clearedMessage = state.tabMessages.find(m => m.action === 'hostCooldownCleared');
    assert.ok(Number.isFinite(clearedMessage.epoch) && Number.isFinite(clearedMessage.generation),
        'clear notification carries background epoch and generation');
    assert.match(contentSource, /request\.action === 'hostCooldownCleared'/);
    assert.match(contentSource, /handleHostCooldownClearedNotification\(request\)/);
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
        hostCooldownGenerations: new Map(),
        hostCooldownSyncEpoch: 0,
        Date,
    });
    vm.runInContext(contentSlice, contentCtx, { filename: 'content-failure-options.js' });

    const cases = [
        ['404', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 404, message: 'HTTP 404' }), { permanent: true }],
        ['401', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 401, message: 'HTTP 401' }), { permanent: false, transient: false }],
        ['400', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 400, message: 'HTTP 400' }), { permanent: true }],
        ['408', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 408, message: 'HTTP 408' }), { transient: true }],
        ['425', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 425, message: 'HTTP 425' }), { permanent: false, transient: false }],
        ['410', api.createAcquisitionFailureResult({ name: 'ResponseStatusError', status: 410, message: 'HTTP 410' }), { permanent: true }],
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
        [sliceUi('videoSourceKey'), sliceUi('hashVideoFailureIdentity'), sliceUi('getVideoAnalysisFailureIdentity'), sliceUi('isVideoAnalysisSuppressed'), sliceUi('applyVideoHostCooldown'), sliceUi('clearVideoAnalysisFailure')].join('\n'),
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
        PNG_INFO_PROBE_CACHE_LIMIT: 512,
        PNG_INFO_PROBE_FAILURE_TTL_MS: 30 * 1000,
        NON_PNG_LOCAL_FILE: /\.png$/i,
        HTTP_PARTIAL_CONTENT_STATUS: 206,
        HOST_COOLDOWN_RETRY_AFTER_MAX_MS: HOST_RETRY_AFTER_MAX,
        acquireHostCooldownGate: () => ({ host: 'https://cdn.example.test', blocked: true, isProbe: false, retryAfterMs: 4321, status: 429 }),
        waitForHostCooldownInit: async () => {},
        recordHostCooldownResult: () => {},
        releaseHostCooldownProbe: () => {},
        fetch: async () => { fetchCalls += 1; return { ok: true, status: 200 }; },
    });
    const names = ['pngInfoProbeCacheable', 'rememberPngInfoProbe', 'readPngInfoProbe', 'probePngInfo'];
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

test('silently pruned or expired host cooldown advances generation and notifies tabs', async () => {
    const { api, state, context } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const gate = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    const beforeGeneration = context.hostCooldownGenerations.get(host) || 0;

    state.now += HOST_TTL + 1;
    api.pruneHostCooldownStates(state.now);
    await new Promise(r => setTimeout(r, 0));
    assert.equal(context.hostCooldownStates.has(host), false, 'TTL prune removes the state');
    assert.ok((context.hostCooldownGenerations.get(host) || 0) > beforeGeneration,
        'TTL prune advances the host generation so old failed elements are released');
    assert.ok(state.tabMessages.some(message => message.action === 'hostCooldownCleared' && message.host === host),
        'TTL prune notifies tabs');

    const second = loadHostHarness({ storage: createStorage() });
    const host2 = 'https://cdn.example.test';
    const gate2 = second.api.acquireHostCooldownGate(`${host2}/b.jpg`);
    second.api.recordHostCooldownResult(gate2, { success: false, diagnostics: { status: 403, retryable: true } });
    const genBefore = second.context.hostCooldownGenerations.get(host2) || 0;
    second.state.now += readProductionLiteral('HOST_COOLDOWN_TTL_MS') + 1;
    const after = second.api.acquireHostCooldownGate(`${host2}/c.jpg`);
    await new Promise(r => setTimeout(r, 0));
    assert.equal(after.blocked, false, 'gate expiry probes through');
    assert.ok((second.context.hostCooldownGenerations.get(host2) || 0) > genBefore,
        'gate-time expiry advances generation and notifies');
    assert.ok(second.state.tabMessages.some(message => message.action === 'hostCooldownCleared' && message.host === host2));

    // A reload that drops TTL-expired persisted state also notifies tabs.
    const storage = createStorage();
    const oldNow = state.now;
    storage.data.set(HOST_KEY, JSON.stringify([[host, {
        failures: 1,
        cooldownUntil: oldNow - 1,
        updatedAt: oldNow - HOST_TTL - 1,
        lastStatus: 429,
    }]]));
    storage.data.set(readProductionLiteral('HOST_COOLDOWN_META_STORAGE_KEY'), JSON.stringify({
        epoch: 0,
        generations: [[host, 3]],
    }));
    const reloaded = loadHostHarness({ storage, now: oldNow });
    await reloaded.api.loadHostCooldownStates();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(reloaded.context.hostCooldownStates.has(host), false, 'expired persisted state is dropped on load');
    assert.ok((reloaded.context.hostCooldownGenerations.get(host) || 0) > 3,
        'dropping expired persisted state advances the host generation');
    assert.ok(reloaded.state.tabMessages.some(message => message.action === 'hostCooldownCleared' && message.host === host),
        'load-time expiry notifies tabs');
});

test('load restores active cooldown when the stored epoch is at least one', async () => {
    const storage = createStorage();
    const now = 1_000_000;
    storage.data.set(HOST_KEY, JSON.stringify([
        ['https://active.example.test', {
            failures: 1,
            cooldownUntil: now + 60_000,
            updatedAt: now,
            lastStatus: 429,
        }],
        ['https://expired.example.test', {
            failures: 1,
            cooldownUntil: now - 1,
            updatedAt: now - HOST_TTL - 1,
            lastStatus: 429,
        }],
    ]));
    storage.data.set(readProductionLiteral('HOST_COOLDOWN_META_STORAGE_KEY'), JSON.stringify({
        epoch: 4,
        generations: [['https://active.example.test', 2]],
    }));
    const harness = loadHostHarness({ storage, now });
    await harness.api.loadHostCooldownStates();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(harness.context.hostCooldownEpoch, 4, 'stored epoch is restored');
    assert.equal(harness.api.acquireHostCooldownGate('https://active.example.test/a.jpg').blocked, true,
        'active cooldown is restored even when the stored epoch is >= 1');
    assert.ok((harness.context.hostCooldownGenerations.get('https://expired.example.test') || 0) > 0,
        'expired entry advances generation');
    assert.ok(harness.state.tabMessages.some(message =>
        message.action === 'hostCooldownCleared' && message.host === 'https://expired.example.test'),
    'expired entry notifies tabs');
});

test('retire-time generation bump keeps failures from concurrent requests', () => {
    const { api, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const seed = api.acquireHostCooldownGate(`${host}/seed.jpg`);
    api.recordHostCooldownResult(seed, { success: false, diagnostics: { status: 429, retryable: true } });
    // Parallel request starts before the cooldown expires, then TTL expiry retires state.
    const parallel = api.acquireHostCooldownGate(`${host}/parallel.jpg`, { reserveProbe: false });
    assert.equal(parallel.blocked, true, 'the parallel request is deferred while cooling');
    // Simulate a gate acquired just before TTL expiry (not blocked because state was expired by caller path)
    state.now += HOST_TTL + 1;
    const expiryGate = api.acquireHostCooldownGate(`${host}/expiry.jpg`);
    assert.equal(expiryGate.blocked, false, 'TTL expiry opens the gate');
    assert.ok((api.acquireHostCooldownGate(`${host}/later.jpg`).blocked === false) ||
        (expiryGate.clearCounter === 0), 'clear counter stays at manual-clear baseline');

    const result = api.recordHostCooldownResult(expiryGate, {
        success: false,
        diagnostics: { status: 429, retryable: true },
    });
    assert.equal(result.hostCooldown, true, 'failure right after retire establishes a new cooldown');
    assert.equal(api.acquireHostCooldownGate(`${host}/next.jpg`).blocked, true, 'next gate is blocked again');
    void parallel;
});

test('manual clear still blocks in-flight results from recreating cooldown', async () => {
    const { api, context } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const seed = api.acquireHostCooldownGate(`${host}/seed.jpg`);
    api.recordHostCooldownResult(seed, { success: false, diagnostics: { status: 429, retryable: true } });
    const gate = api.acquireHostCooldownGate(`${host}/inflight.jpg`, { reserveProbe: false });
    assert.equal(gate.clearCounter, 0, 'gate captured the pre-clear marker');
    await api.clearHostCooldownStates();
    assert.ok((context.hostCooldownClearCounters.get(host) || 0) > 0, 'manual clear advances the host marker');
    const result = api.recordHostCooldownResult(gate, {
        success: false,
        diagnostics: { status: 429, retryable: true },
    });
    assert.equal(result.hostCooldown, undefined, 'pre-clear request cannot recreate cooldown');
    assert.equal(context.hostCooldownStates.has(host), false);
});

test('capacity prune retires idle hosts and batches one notification pass', async () => {
    const { api, context, state } = loadHostHarness();
    const now = 1_000_000;
    context.hostCooldownStates.clear();
    for (let index = 0; index < HOST_MAX_ENTRIES + 5; index += 1) {
        context.hostCooldownStates.set(`https://h${index}.example.test`, {
            failures: 1,
            cooldownUntil: now - 1,
            updatedAt: now,
            lastStatus: 429,
            redirectHost: '',
            probeInFlight: 0,
            probeId: 0,
        });
    }
    state.tabMessages.length = 0;
    api.pruneHostCooldownStates(now);
    await new Promise(r => setTimeout(r, 0));
    assert.equal(context.hostCooldownStates.size, HOST_MAX_ENTRIES, 'capacity is bounded');
    assert.ok((context.hostCooldownGenerations.get('https://h0.example.test') || 0) > 0,
        'pruned hosts advance generation');
    const clearMessages = state.tabMessages.filter(message => message.action === 'hostCooldownCleared');
    assert.equal(clearMessages.length, 1, 'prune batches notifications into one pass');
    assert.ok(Array.isArray(clearMessages[0].hosts) && clearMessages[0].hosts.length >= 5,
        'batched notification lists retired hosts');
});

test('generation map is bounded by HOST_COOLDOWN_MAX_GENERATIONS', () => {
    const { api, context } = loadHostHarness();
    const max = readProductionLiteral('HOST_COOLDOWN_MAX_GENERATIONS');
    for (let index = 0; index < max + 20; index += 1) {
        api.rememberHostCooldownGeneration(`https://g${index}.example.test`, 1);
    }
    assert.ok(context.hostCooldownGenerations.size <= max, 'generation map stays bounded');
});

test('X-RateLimit-Reset is parsed in seconds, milliseconds, and HTTP date forms', () => {
    const { api, state } = loadHostHarness();
    const now = state.now;
    assert.equal(api.parseRateLimitResetMs('5', now), 5000);
    assert.equal(api.parseRateLimitResetMs(String(Math.floor((now + 4000) / 1000)), now) > 0, true);
    assert.equal(api.parseRateLimitResetMs(String(now + 4000), now) > 0, true);
    assert.equal(api.parseRateLimitResetMs(new Date(now + 3000).toUTCString(), now) > 0, true);
    assert.equal(api.parseRateLimitResetMs('nonsense', now), 0);
    const error = api.createResponseStatusError({
        status: 429,
        headers: { get: name => (name.toLowerCase() === 'x-ratelimit-reset' ? String(Math.floor((now + 7000) / 1000)) : null) },
    }, 'HTTP 429');
    assert.equal(error.status, 429);
    assert.ok(error.retryAfterMs > 0, 'the reset header populates retryAfterMs when Retry-After is absent');
});

test('X-RateLimit-Reset epoch branches are explicit and past epochs do not wait', () => {
    const now = 1_700_000_000_000;
    const { api } = loadHostHarness({ now });
    assert.ok(api.parseRateLimitResetMs(String(Math.floor((now + 4000) / 1000)), now) > 3000,
        'epoch seconds are converted');
    assert.ok(api.parseRateLimitResetMs(String(now + 4000), now) > 3000,
        'epoch milliseconds are converted');
    assert.equal(api.parseRateLimitResetMs(String(Math.floor((now - 4000) / 1000)), now), 0,
        'a past epoch seconds value does not create a long wait');
    assert.equal(api.parseRateLimitResetMs(String(now - 4000), now), 0,
        'a past epoch milliseconds value does not create a long wait');
});

test('pacing releases slots on fetch errors and records 429 from paced fetch', async () => {
    const { api, context, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const realSetTimeout = context.setTimeout;
    context.setTimeout = (fn, ms) => { state.now += Number(ms) || 0; Promise.resolve().then(fn); return 1; };
    context.fetch = async () => { throw new Error('network down'); };
    await assert.rejects(api.pacedFetch(`${host}/a.jpg`, {}));
    assert.equal(context.hostPacingStates.get(host).inflight, 0, 'the slot is released on exception');

    context.fetch = async () => ({
        ok: false,
        status: 429,
        headers: { get: name => (name.toLowerCase() === 'retry-after' ? '5' : null) },
    });
    await api.pacedFetch(`${host}/b.jpg`, {});
    const pacing = context.hostPacingStates.get(host);
    assert.equal(pacing.penaltyLevel, 1, 'paced fetch records the 429 penalty');
    assert.ok(pacing.nextAllowedAt >= state.now + 4000, 'the Retry-After delay is applied to pacing');
    context.setTimeout = realSetTimeout;
});

test('image response shapes preserve empty and unsupported-format kinds', async () => {
    const { api, context } = loadHostHarness();
    const empty = api.buildImageMetadataSuccessResult({}, 'empty-confirmed');
    assert.equal(empty.analysisState, 'confirmed-empty');
    assert.equal(empty.parserState, 'empty-confirmed');
    const unsupported = api.buildImageMetadataSuccessResult({}, 'unsupported-format');
    assert.equal(unsupported.analysisState, 'confirmed-empty');
    assert.equal(unsupported.parserState, 'unsupported-format');
    const resolved = api.buildImageMetadataSuccessResult({ prompt: 'x' }, 'resolved');
    assert.equal(resolved.metadata.prompt, 'x');
    assert.equal(resolved.parserState, 'resolved');

    context.metadataCache = { get: async () => ({ cacheEntryState: 'unsupported-format' }) };
    context.resolveImageCacheRead = cachedMetadata => ({ cachedMetadata, skipResult: null });
    context.settings = {};
    context.STEALTH_CANDIDATE_STATE = 'stealth-candidate';
    context.isDebugDetectionEnabled = () => false;
    context.getAnalysisContext = () => null;
    const cached = await api.readCachedImageMetadataForRequest('https://cdn.example.test/a.png', {});
    assert.equal(cached.analysisState, 'confirmed-empty');
    assert.equal(cached.parserState, 'unsupported-format', 'cached unsupported-format survives the return path');
});

test('pacing prune keeps origins with future nextAllowedAt or penalty', () => {
    const { api, context } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const state = api.getHostPacingState(host);
    state.nextAllowedAt = 1_000_000 + 60_000;
    state.updatedAt = 0;
    api.pruneHostPacingStates(1_000_000);
    assert.equal(context.hostPacingStates.has(host), true, 'an origin still waiting for pacing is retained');
    state.nextAllowedAt = 0;
    state.penaltyLevel = 2;
    api.pruneHostPacingStates(2_000_000);
    assert.equal(context.hostPacingStates.has(host), true, 'an origin under penalty is retained');
    state.penaltyLevel = 0;
    state.updatedAt = 0;
    api.pruneHostPacingStates(3_000_000);
    assert.equal(context.hostPacingStates.has(host), false, 'idle expired origins are pruned');
});

test('same-origin pacing spaces requests and penalizes 429 without delaying other origins', async () => {
    const { api, context, state } = loadHostHarness();
    const starts = [];
    context.fetch = async url => {
        starts.push({ url, now: state.now });
        return { ok: true, status: 200, headers: { get: () => null } };
    };
    // 実際に時間を進めるため、待機は仮想時計を進める関数を使う。
    api.noteHostPacingTargetOrigin('https://cdn.example.test', 300, state.now);
    const realSetTimeout = context.setTimeout;
    context.setTimeout = (fn, ms) => { state.now += Number(ms) || 0; Promise.resolve().then(fn); return 1; };
    const first = await api.pacedFetch('https://cdn.example.test/a.jpg', {});
    const second = await api.pacedFetch('https://cdn.example.test/b.jpg', {});
    context.setTimeout = realSetTimeout;
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.ok(starts[1].now - starts[0].now >= 300, 'same-origin requests obey the 300ms spacing');
    const pacing = context.hostPacingStates.get('https://cdn.example.test');
    assert.ok(pacing, 'pacing state is tracked per origin');
    assert.equal(pacing.penaltyLevel, 0);

    const otherStart = state.now;
    await api.pacedFetch('https://other.example.test/x.jpg', {});
    assert.equal(starts[starts.length - 1].url, 'https://other.example.test/x.jpg');
    assert.equal(starts[starts.length - 1].now, otherStart, 'other origins are not delayed');

    api.noteHostPacingResponse('https://cdn.example.test', {
        status: 429,
        ok: false,
        headers: { get: name => (name.toLowerCase() === 'retry-after' ? '2' : null) },
    }, state.now);
    assert.equal(pacing.penaltyLevel, 1, '429 raises the penalty level');
    assert.equal(api.getHostPacingIntervalMs(pacing, state.now, 'https://cdn.example.test'), 600,
        'the interval doubles on 429');
    const decayAt = state.now + context.HOST_PACING_PENALTY_DECAY_MS * 2;
    api.noteHostPacingResponse('https://cdn.example.test', { status: 200, ok: true }, decayAt);
    assert.equal(pacing.penaltyLevel, 0, 'elapsed time and success decay the penalty');
});

test('rules and manifest support the host pacing and cooldown alarm wiring', () => {
    const extensionDir = path.join(REPO, 'extension');
    const rules = JSON.parse(fs.readFileSync(path.join(extensionDir, 'rules.json'), 'utf8'));
    const pixiv = rules.find(rule => rule.condition && rule.condition.urlFilter === '||i.pximg.net');
    assert.ok(pixiv && pixiv.action.type === 'modifyHeaders', 'the existing pixiv rule stays');
    const gelbooru = rules.find(rule => rule.condition && typeof rule.condition.regexFilter === 'string' &&
        rule.condition.regexFilter.includes('gelbooru'));
    assert.ok(gelbooru, 'the gelbooru rule exists');
    assert.equal(gelbooru.action.type, 'modifyHeaders');
    assert.deepEqual(gelbooru.action.requestHeaders.map(header => header.header), ['Referer']);
    assert.equal(gelbooru.action.requestHeaders[0].value, 'https://gelbooru.com/');
    assert.deepEqual(gelbooru.condition.resourceTypes, ['xmlhttprequest']);
    assert.match(gelbooru.condition.regexFilter, /img\[0-9\]\*/);
    assert.ok(gelbooru.condition.regexFilter.includes('images|samples'));
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
    assert.ok(manifest.permissions.includes('alarms'), 'alarms permission is declared');
    assert.match(backgroundSource, /alarmsApi\.onAlarm\.addListener/);
    assert.match(backgroundSource, /probeHostCooldownAfterAlarm/);
    assert.match(backgroundSource, /action: 'hostCooldownStarted'/);
    assert.match(uiSource, /function showHostCooldownNotice\(/);
    assert.match(contentSource, /action === 'hostCooldownStarted'/);
    assert.match(contentSource, /function reobserveCooledElementsAfterClear\(/);
    assert.match(contentSource, /observer\.unobserve\(element\);/);
    assert.match(contentSource, /observer\.observe\(element\);/);
    // 取得経路はすべてホストペーシングを通る。
    assert.match(backgroundSource.slice(backgroundSource.indexOf('async function probePngInfo(')), /hostFetch\(imageUrl/);
    assert.match(backgroundSource.slice(backgroundSource.indexOf('async function handleFetchVideoMetadata(')), /hostFetch\(videoUrl/);
    const imageSlice = backgroundSource.slice(
        backgroundSource.indexOf('async function handleFetchImageMetadata('),
    );
    assert.ok((imageSlice.match(/hostFetch\(/g) || []).length >= 5, 'image acquisition fetches are paced');
});

test('alarm probe forwards Retry-After into cooldown and pacing without mismatch', async () => {
    const { api, context, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const gate = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    context.fetch = async () => ({
        ok: false,
        status: 429,
        headers: { get: name => (name.toLowerCase() === 'retry-after' ? '120' : null) },
        body: { cancel: async () => {} },
    });
    state.now = context.hostCooldownStates.get(host).cooldownUntil + 100;
    const handled = await api.handleHostCooldownAlarm({ name: context.HOST_COOLDOWN_ALARM_PREFIX + host });
    assert.equal(handled, true);
    const updated = context.hostCooldownStates.get(host);
    assert.ok(updated, 'the cooldown remains active');
    const remaining = updated.cooldownUntil - state.now;
    assert.ok(remaining >= 119000 && remaining <= 121000, 'the cooldown uses the Retry-After delay');
    const pacing = context.hostPacingStates.get(host);
    assert.ok(pacing, 'pacing state exists');
    assert.ok(Math.abs(pacing.nextAllowedAt - updated.cooldownUntil) <= 1000,
        'pacing release aligns with the cooldown deadline');
});

test('pacing wait abort does not extend cooldown or count as a timeout', async () => {
    const { api, context, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const gate = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    const before = context.hostCooldownStates.get(host).cooldownUntil;
    state.now = before + 100;
    context.hostPacingStates.set(host, { nextAllowedAt: state.now + 60_000, inflight: 0, penaltyLevel: 0, lastPenaltyAt: 0 });
    let fetchCalls = 0;
    const alarmCreated = [];
    context.chrome = {
        runtime: {},
        alarms: {
            create: (name, info) => { alarmCreated.push({ name, info }); return Promise.resolve(); },
            clear: () => Promise.resolve(),
        },
    };
    context.fetch = async () => { fetchCalls += 1; throw new Error('must not fetch'); };
    context.setTimeout = (fn, ms) => {
        if (ms === 10000) Promise.resolve().then(fn);
        return 1;
    };
    const handled = await api.handleHostCooldownAlarm({ name: context.HOST_COOLDOWN_ALARM_PREFIX + host });
    assert.equal(handled, false, 'an unsent probe is not treated as a completed probe');
    assert.equal(fetchCalls, 0, 'no request was sent');
    const after = context.hostCooldownStates.get(host);
    assert.equal(after.cooldownUntil, before, 'the cooldown deadline is unchanged');
    assert.equal(after.probeInFlight, 0, 'the probe marker is released');
    assert.equal(after.lastStatus, 429, 'the last status is not replaced by timeout');
    const rescheduled = alarmCreated.find(entry => entry.name === context.HOST_COOLDOWN_ALARM_PREFIX + host);
    assert.ok(rescheduled, 'a pacing-wait abort reschedules the alarm');
    assert.ok(rescheduled.info.when >= state.now, 'the rescheduled alarm waits for the pacing release');
});

test('network exception probes also count toward the failure limit', async () => {
    const { api, context, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const gate = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    context.fetch = async () => { throw new TypeError('connection reset'); };
    const limit = context.HOST_COOLDOWN_PROBE_FAILURE_LIMIT;
    for (let i = 0; i < limit; i += 1) {
        const current = context.hostCooldownStates.get(host);
        if (!current) break;
        state.now = current.cooldownUntil + 100;
        await api.handleHostCooldownAlarm({ name: context.HOST_COOLDOWN_ALARM_PREFIX + host });
    }
    assert.equal(context.hostCooldownStates.has(host), false,
        'repeated network probe failures release the host at the same limit');
});

test('successful alarm probe clears cooldown and notifies tabs', async () => {
    const { api, context, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const gate = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(gate, { success: false, requestUrl: `${host}/a.jpg`, diagnostics: { status: 429, retryable: true } });
    state.now = context.hostCooldownStates.get(host).cooldownUntil + 100;
    context.fetch = async () => ({ ok: true, status: 206, headers: { get: () => null }, body: { cancel: async () => {} } });
    const handled = await api.handleHostCooldownAlarm({ name: context.HOST_COOLDOWN_ALARM_PREFIX + host });
    assert.equal(handled, true);
    assert.equal(context.hostCooldownStates.has(host), false, 'a healthy probe clears the host cooldown');
    await new Promise(r => setTimeout(r, 0));
    assert.ok(state.tabMessages.some(message => message.action === 'hostCooldownCleared' && message.host === host),
        'the clear notification is broadcast');
});

test('repeated 403 probe failures stop renewing cooldown indefinitely', async () => {
    const { api, context, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const gate = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    let fetchCalls = 0;
    context.fetch = async () => {
        fetchCalls += 1;
        return { ok: false, status: 403, headers: { get: () => null }, body: { cancel: async () => {} } };
    };
    const limit = context.HOST_COOLDOWN_PROBE_FAILURE_LIMIT;
    for (let i = 0; i < limit; i += 1) {
        const current = context.hostCooldownStates.get(host);
        if (!current) break;
        state.now = current.cooldownUntil + 100;
        await api.handleHostCooldownAlarm({ name: context.HOST_COOLDOWN_ALARM_PREFIX + host });
    }
    assert.equal(fetchCalls, limit, 'each alarm runs one probe');
    assert.equal(context.hostCooldownStates.has(host), false,
        'repeated non-429 probe failures release the host instead of renewing forever');
});

test('host pacing state map is bounded', () => {
    const { api, context } = loadHostHarness();
    const max = context.HOST_PACING_MAX_ENTRIES;
    for (let index = 0; index < max + 20; index += 1) {
        api.getHostPacingState(`https://h${index}.example.test`);
    }
    assert.ok(context.hostPacingStates.size <= max, 'pacing states do not grow without bound');
});

test('pacing enforces per-origin in-flight concurrency and releases slots', async () => {
    const { api, context, state } = loadHostHarness();
    // 間隔を 0 にして、上限だけが3本目を止めることを確かめる。
    context.HOST_PACING_DEFAULT_INTERVAL_MS = 0;
    const timers = [];
    context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    context.clearTimeout = () => {};
    const host = 'https://cdn.example.test';
    api.noteHostPacingTargetOrigin(host, 0, state.now);
    const resolvers = [];
    let calls = 0;
    context.fetch = () => new Promise(resolve => {
        calls += 1;
        resolvers.push(() => resolve({ ok: true, status: 200, headers: { get: () => null } }));
    });
    const pending = [
        api.pacedFetch(`${host}/a.jpg`, {}),
        api.pacedFetch(`${host}/b.jpg`, {}),
        api.pacedFetch(`${host}/c.jpg`, {}),
    ];
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    assert.equal(calls, 2, 'with zero spacing the in-flight cap alone stops the third request');
    assert.ok(timers.length > 0, 'the waiting request registers a pacing wait');
    resolvers.shift()();
    while (timers.length > 0) timers.shift().fn();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    assert.equal(calls, 3, 'releasing a slot admits the waiting request');
    while (resolvers.length > 0) resolvers.shift()();
    await Promise.all(pending);
    assert.equal(context.hostPacingStates.get(host).inflight, 0, 'all slots are released');
});

test('probeFailures and probeUrl persist across reload and continue the limit', async () => {
    const storage = createStorage();
    const { api, context, state } = loadHostHarness({ storage });
    const host = 'https://cdn.example.test';
    const probeUrl = `${host}/a.jpg`;
    const gate = api.acquireHostCooldownGate(probeUrl);
    api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    context.fetch = async () => ({ ok: false, status: 403, headers: { get: () => null }, body: { cancel: async () => {} } });
    state.now = context.hostCooldownStates.get(host).cooldownUntil + 100;
    await api.handleHostCooldownAlarm({ name: context.HOST_COOLDOWN_ALARM_PREFIX + host });
    assert.equal(context.hostCooldownStates.get(host).probeFailures, 1);
    await api.flushHostCooldownStates();

    const reloaded = loadHostHarness({ storage, now: state.now + 1000 });
    reloaded.context.fetch = context.fetch;
    await reloaded.api.loadHostCooldownStates();
    const restored = reloaded.context.hostCooldownStates.get(host);
    assert.ok(restored, 'cooldown state is restored');
    assert.equal(restored.probeUrl, probeUrl, 'probeUrl survives reload');
    assert.equal(restored.probeFailures, 1, 'probeFailures survives reload');
    reloaded.state.now = restored.cooldownUntil + 100;
    await reloaded.api.handleHostCooldownAlarm({ name: reloaded.context.HOST_COOLDOWN_ALARM_PREFIX + host });
    assert.equal(reloaded.context.hostCooldownStates.get(host).probeFailures, 2,
        'failure counting continues after reload');
});

test('started notification snapshots generation and timestamp before tab delivery', async () => {
    const { api, context, state } = loadHostHarness();
    let resolveQuery;
    const originalQuery = context.browserAPI.tabs.query;
    context.browserAPI.tabs.query = () => new Promise(resolve => { resolveQuery = () => resolve([{ id: 1 }]); });
    const host = 'https://cdn.example.test';
    const startedAt = state.now;
    const gate = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(gate, { success: false, diagnostics: { status: 429, retryable: true } });
    // Mutate state while tabs.query is pending: the message must keep the event snapshot.
    context.hostCooldownGenerations.set(host, 77);
    state.now += 9999;
    resolveQuery();
    await new Promise(r => setTimeout(r, 0));
    context.browserAPI.tabs.query = originalQuery;
    const message = state.tabMessages.find(entry => entry.action === 'hostCooldownStarted');
    assert.ok(message);
    assert.equal(message.generation, 0, 'generation is fixed at event time');
    assert.equal(message.startedAt, startedAt, 'startedAt is fixed at event time');
});

test('probe health classification treats network failures as unhealthy and non-host failures as healthy', () => {
    const { api, state } = loadHostHarness();
    const unhealthy = [
        { success: false, status: 408, diagnostics: { status: 408, retryable: true } },
        { success: false, status: 503, diagnostics: { status: 503, retryable: true } },
        { success: false, errorType: 'timeout', diagnostics: { category: 'acquisition', errorType: 'timeout', retryable: true } },
        { success: false, diagnostics: { category: 'acquisition', errorType: 'unknown', retryable: true } },
        { success: false, timedOut: true, diagnostics: { errorType: 'timeout', retryable: true } },
        { success: false, status: 429, diagnostics: { status: 429, retryable: true } },
        { success: false, status: 403, diagnostics: { status: 403, retryable: true } },
    ];
    for (const result of unhealthy) {
        assert.equal(api.isHostUnhealthyFailure(result), true, JSON.stringify(result));
    }
    const healthy = [
        { success: false, status: 404, diagnostics: { status: 404, retryable: false } },
        { success: false, status: 400, diagnostics: { status: 400, retryable: false } },
        { success: false, status: 401, diagnostics: { status: 401, retryable: false } },
        { success: false, error: 'init', diagnostics: { category: 'fatal-initialization', retryable: false } },
        { success: false, error: 'limit', diagnostics: { category: 'resource-limit', retryable: false } },
        { success: false, error: 'parser', diagnostics: { category: 'parser', retryable: false } },
        { success: false, analysisState: 'cancelled', diagnostics: { category: 'cancelled', errorType: 'abort' } },
    ];
    for (const result of healthy) {
        assert.equal(api.isHostUnhealthyFailure(result), false, JSON.stringify(result));
    }
    const host = 'https://cdn.example.test';
    const first = api.acquireHostCooldownGate(`${host}/a.jpg`);
    api.recordHostCooldownResult(first, { success: false, diagnostics: { status: 408, retryable: true } });
    // 408 does not create host cooldown non-probe; it only marks unhealthy for probes.
    assert.equal(api.acquireHostCooldownGate(`${host}/b.jpg`).blocked, false);
    state.now += HOST_BASE;
    const probeGate = api.acquireHostCooldownGate(`${host}/c.jpg`);
    // A probe with PNG/動画 network exception (unknown errorType + retryable) extends cooldown.
    const initial = api.acquireHostCooldownGate(`${host}/seed.jpg`);
    api.recordHostCooldownResult(initial, { success: false, diagnostics: { status: 429, retryable: true } });
    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate(`${host}/d.jpg`);
    assert.equal(probe.isProbe, true);
    const extended = api.recordHostCooldownResult(probe, {
        success: false,
        error: 'probe network failed',
        diagnostics: { category: 'acquisition', errorType: 'unknown', retryable: true },
    });
    assert.equal(extended.hostCooldown, true, 'unknown network failure extends the probe cooldown');
    void probeGate;
});

test('a non-probe completion does not clear an active probe marker', () => {
    const { api, state, context } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const early = api.acquireHostCooldownGate(`${host}/early.jpg`);
    const seed = api.acquireHostCooldownGate(`${host}/seed.jpg`);
    api.recordHostCooldownResult(seed, { success: false, diagnostics: { status: 429, retryable: true } });
    state.now += HOST_BASE;
    const probe = api.acquireHostCooldownGate(`${host}/probe.jpg`);
    assert.equal(probe.isProbe, true);
    const before = context.hostCooldownStates.get(host).probeId;
    // Old normal request finishes successfully/aborts while the probe is active.
    api.recordHostCooldownResult(early, { success: true, metadata: {} });
    assert.equal(context.hostCooldownStates.get(host).probeId, before, 'non-probe success keeps probe owner');
    assert.equal(context.hostCooldownStates.get(host).probeInFlight > 0, true);
    const blocked = api.acquireHostCooldownGate(`${host}/second.jpg`);
    assert.equal(blocked.blocked, true, 'second probe is still blocked');

    const earlyAbort = api.acquireHostCooldownGate(`${host}/early2.jpg`); // would be blocked? use existing early gate
    api.recordHostCooldownResult(early, { success: false, analysisState: 'cancelled', diagnostics: { category: 'cancelled', errorType: 'abort' } });
    assert.equal(context.hostCooldownStates.get(host).probeId, before, 'non-probe abort keeps probe owner');
    void earlyAbort;
});

test('probe ownership recovers after the stale timeout and long Retry-After uses single probe', () => {
    const { api, state, context } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const gate = api.acquireHostCooldownGate(`${host}/a.jpg`);
    const longDelay = HOST_RETRY_AFTER_MAX;
    api.recordHostCooldownResult(gate, {
        success: false,
        diagnostics: { status: 429, retryable: true, retryAfterMs: longDelay },
    });
    state.now += longDelay - 1;
    assert.equal(api.acquireHostCooldownGate(`${host}/x.jpg`).blocked, true);
    state.now += 1;
    // TTL must not expire together with the 30-minute Retry-After.
    const probe = api.acquireHostCooldownGate(`${host}/b.jpg`);
    assert.equal(probe.blocked, false, 'cooldown expiry at max Retry-After still allows probe');
    assert.equal(probe.isProbe, true, 'the first request after cooldown is a probe, not a normal burst');
    const second = api.acquireHostCooldownGate(`${host}/c.jpg`);
    assert.equal(second.blocked, true, 'other requests remain deferred during the probe');
    // Stale owner recovery: after PROBE_STALE_MS a new probe is allowed and old result ignored.
    state.now += readProductionLiteral('HOST_COOLDOWN_PROBE_STALE_MS') + 1;
    const newProbe = api.acquireHostCooldownGate(`${host}/d.jpg`);
    assert.equal(newProbe.isProbe, true, 'stale probe owner is recovered');
    assert.notEqual(newProbe.probeId, probe.probeId);
    const oldResult = api.recordHostCooldownResult(probe, { success: true, metadata: {} });
    assert.equal(oldResult.success, true);
    assert.equal(context.hostCooldownStates.has(host), true, 'old probe result does not clear the new probe cooldown state');
    assert.equal(context.hostCooldownStates.get(host).probeId, newProbe.probeId);
});

test('prune removes idle hosts first and keeps active cooldown/probe entries', () => {
    const { api, context } = loadHostHarness();
    const now = 1_000_000;
    context.hostCooldownStates.clear();
    for (let index = 0; index < HOST_MAX_ENTRIES; index += 1) {
        const isActive = index === 0;
        context.hostCooldownStates.set(`https://h${index}.example.test`, {
            failures: 1,
            cooldownUntil: isActive ? now + 60_000 : now - 1,
            updatedAt: now,
            lastStatus: 429,
            redirectHost: '',
            probeInFlight: index === 1 ? now : 0,
            probeId: index === 1 ? 1 : 0,
        });
    }
    api.pruneHostCooldownStates(now);
    assert.equal(context.hostCooldownStates.has('https://h0.example.test'), true, 'active cooldown is retained');
    assert.equal(context.hostCooldownStates.has('https://h1.example.test'), true, 'active probe is retained');
    assert.equal(context.hostCooldownStates.size <= HOST_MAX_ENTRIES, true);
});

test('clear generation blocks in-flight results from recreating cooldown', async () => {
    const { api, state, context, storage } = loadHostHarness();
    const host = 'https://cdn.example.test';
    const gate = api.acquireHostCooldownGate(`${host}/inflight.jpg`);
    await api.clearHostCooldownStates();
    const result = api.recordHostCooldownResult(gate, {
        success: false,
        diagnostics: { status: 429, retryable: true },
    });
    assert.equal(result.hostCooldown, undefined, 'pre-clear request cannot recreate cooldown');
    assert.equal(context.hostCooldownStates.has(host), false);
    assert.equal(storage.data.has(HOST_KEY), true, 'clear persisted generation and empty state');

    const gate2 = api.acquireHostCooldownGate(`${host}/after.jpg`);
    api.recordHostCooldownResult(gate2, { success: false, diagnostics: { status: 429, retryable: true } });
    assert.equal(api.acquireHostCooldownGate(`${host}/blocked.jpg`).blocked, true, 'post-clear failure records normally');
    void state;
});

test('redirect error responseUrl reaches finalHost in acquisition classification', () => {
    const { api } = loadHostHarness();
    const error = api.createResponseStatusError({
        status: 429,
        url: 'https://final.example.test/image.jpg',
        headers: { get: () => null },
    }, 'HTTP 429');
    assert.equal(error.responseUrl, 'https://final.example.test/image.jpg');
    const result = api.createAcquisitionFailureResult(error);
    assert.equal(result.finalHost, 'https://final.example.test');
    assert.equal(result.diagnostics.status, 429);
    assert.equal(result.diagnostics.retryable, true);
});

test('probePngInfo records 429 and network probe failures into host cooldown', async () => {
    async function runProbe(fetchImpl, gateState) {
        const cache = new Map();
        const recorded = [];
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
            PNG_INFO_PROBE_CACHE_LIMIT: 512,
            PNG_INFO_PROBE_FAILURE_TTL_MS: 30 * 1000,
            NON_PNG_LOCAL_FILE: /\.png$/i,
            HTTP_PARTIAL_CONTENT_STATUS: 206,
            HOST_COOLDOWN_RETRY_AFTER_MAX_MS: HOST_RETRY_AFTER_MAX,
            acquireHostCooldownGate: () => ({ host: 'https://cdn.example.test', blocked: false, isProbe: false, retryAfterMs: 0, ...gateState }),
            waitForHostCooldownInit: async () => {},
            recordHostCooldownResult: (gate, result) => {
                recorded.push(result);
                if (result && result.status === 429) {
                    result.hostCooldown = true;
                    result.retryAfterMs = 30000;
                }
                return result;
            },
            releaseHostCooldownProbe: () => {},
            fetch: fetchImpl,
        });
        const names = ['pngInfoProbeCacheable', 'rememberPngInfoProbe', 'readPngInfoProbe', 'probePngInfo'];
        vm.runInContext(
            [sliceFunction('parseRetryAfterMs'), ...names.map(sliceFunction)].join('\n')
            + '\nglobalThis.__probe = probePngInfo;',
            context,
            { filename: 'probe-cooldown.js' },
        );
        const result = await context.__probe('https://cdn.example.test/a.png');
        return { result, recorded };
    }
    const denied = await runProbe(async () => ({ ok: false, status: 429, headers: { get: () => '2' } }), {});
    assert.equal(denied.recorded.length, 1, '429 probe result is passed to host recorder');
    assert.equal(denied.result.hostCooldown, true);
    assert.equal(denied.result.retryAfterMs, 30000);

    const network = await runProbe(async () => { throw new TypeError('Failed to fetch'); }, {});
    assert.equal(network.recorded.length, 1, 'network probe exception is passed to host recorder');
    assert.equal(network.recorded[0].success, false);
    assert.equal(network.recorded[0].diagnostics.errorType, 'unknown');
    assert.equal(network.recorded[0].diagnostics.retryable, true);
});

test('video failure identity is hashed and success clears video failure state', () => {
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
    const cleared = [];
    const context = vm.createContext({
        URL,
        Date,
        String,
        Object,
        Array,
        RegExp,
        getSafeUrlId: value => `hash:${value.length}`,
        clearImageAnalysisFailure: (element, identity, targetKey) => cleared.push({ element, identity, targetKey }),
    });
    vm.runInContext(
        [sliceUi('videoSourceKey'), sliceUi('hashVideoFailureIdentity'), sliceUi('getVideoAnalysisFailureIdentity'), sliceUi('clearVideoAnalysisFailure')].join('\n'),
        context,
        { filename: 'video-identity.js' },
    );
    const longUrl = 'https://cdn.example.test/' + 'a'.repeat(300) + '.mp4';
    const identity = context.getVideoAnalysisFailureIdentity(longUrl);
    assert.match(identity, /^video:/);
    assert.ok(identity.length < 80, 'long video URLs are hashed into a bounded identity');
    const element = { tagName: 'VIDEO' };
    context.clearVideoAnalysisFailure(element, longUrl);
    assert.equal(cleared.length, 1);
    assert.equal(cleared[0].identity, identity);
    assert.match(uiSource, /analysis resolved'[\s\S]{0,1200}clearVideoAnalysisFailure\(element, url\)/);
    assert.match(uiSource, /analysis empty'[\s\S]{0,400}clearVideoAnalysisFailure\(element, url\)/);
});

test('pacing applies 300ms only to declared targets and adds an interval after 429 on unknown hosts', async () => {
    const { api, context, state } = loadHostHarness();
    context.setTimeout = (fn, ms) => { state.now += Number(ms) || 0; Promise.resolve().then(fn); return 1; };
    context.clearTimeout = () => {};
    const starts = [];
    context.fetch = async url => {
        starts.push({ url, now: state.now });
        return { ok: true, status: 200, headers: { get: () => null } };
    };
    const host = 'https://pixiv.example.test';
    await api.pacedFetch(`${host}/a.jpg`, {});
    await api.pacedFetch(`${host}/b.jpg`, {});
    assert.equal(starts[1].now, starts[0].now, 'undeclared origins have no start interval');
    assert.equal(api.getHostPacingIntervalMs(api.getHostPacingState(host), state.now, host), 0,
        'undeclared origins start with no interval');

    api.noteHostPacingTargetOrigin(host, 300, state.now);
    const before = starts.length;
    await api.pacedFetch(`${host}/c.jpg`, {});
    await api.pacedFetch(`${host}/d.jpg`, {});
    assert.ok(starts[before + 1].now - starts[before].now >= 300,
        'declared target origins keep the 300ms interval');

    const unknown = 'https://unknown.example.test';
    api.noteHostPacingResponse(unknown, {
        status: 429,
        ok: false,
        headers: { get: () => null },
    }, state.now);
    const unknownState = api.getHostPacingState(unknown);
    assert.ok(api.getHostPacingIntervalMs(unknownState, state.now, unknown) > 0,
        'an unknown host gains an interval after a 429');
    assert.ok(api.isHostPacingTargetOrigin(unknown, unknownState, state.now),
        'a 429 origin gets target-level concurrency');

    const expiry = state.now + context.HOST_PACING_STATE_TTL_MS + 1;
    assert.equal(api.getHostPacingTargetIntervalMs(host, expiry), 0,
        'target declarations expire so stale hints do not pin pacing forever');
});

test('pacing allows four in-flight requests for undeclared origins and two for declared targets', async () => {
    const { api, context, state } = loadHostHarness();
    context.HOST_PACING_DEFAULT_INTERVAL_MS = 0;
    const timers = [];
    context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    context.clearTimeout = () => {};
    const host = 'https://pixiv.example.test';
    const resolvers = [];
    let calls = 0;
    context.fetch = () => new Promise(resolve => {
        calls += 1;
        resolvers.push(() => resolve({ ok: true, status: 200, headers: { get: () => null } }));
    });
    const pending = Array.from({ length: 5 }, (_, index) =>
        api.pacedFetch(`${host}/f${index}.jpg`, {}));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    assert.equal(calls, 4, 'undeclared origins use the content-level concurrency cap of four');
    resolvers.shift()();
    while (timers.length > 0) timers.shift().fn();
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    assert.equal(calls, 5, 'a released slot admits the next undeclared request');
    while (resolvers.length > 0) resolvers.shift()();
    await Promise.all(pending);

    calls = 0;
    resolvers.length = 0;
    api.noteHostPacingTargetOrigin(host, 0, state.now);
    const targeted = Array.from({ length: 3 }, (_, index) =>
        api.pacedFetch(`${host}/t${index}.jpg`, {}));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    assert.equal(calls, 2, 'declared target origins keep the two in-flight cap');
    while (resolvers.length > 0) resolvers.shift()();
    while (timers.length > 0) timers.shift().fn();
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    while (resolvers.length > 0) resolvers.shift()();
    await Promise.all(targeted);
});

test('adapter requestIntervalMs hints flow from content messages into background pacing', () => {
    assert.match(contentSource, /adapterRequestIntervalMs > 0 \? \{ requestIntervalMs: adapterRequestIntervalMs \}/);
    assert.match(backgroundSource, /requestIntervalMs: request\.requestIntervalMs/);
    assert.match(backgroundSource, /noteHostPacingTargetOrigin\(getHostPacingOrigin\(imageUrl\), pacingHint\)/);
    assert.match(backgroundSource, /noteHostPacingTargetOrigin\(getHostPacingOrigin\(videoUrl\), pacingHint\)/);
    assert.match(uiSource, /requestIntervalMs: pacingHint/);
    assert.match(uiSource, /probePngInfoForModal[\s\S]*requestIntervalMs: pacingHint/);
    assert.match(scannerSource, /getAdapterPacingHintForUrl\(url\)/);
    assert.match(scannerSource, /requestIntervalMs: pacingHint/);
    assert.match(backgroundSource, /HOST_PACING_UNPACED_MAX_INFLIGHT = 4/);
});

test('a 429 without Retry-After delays the next start by the penalty interval', () => {
    const { api, context, state } = loadHostHarness();
    const host = 'https://pixiv.example.test';
    api.noteHostPacingResponse(host, {
        status: 429,
        ok: false,
        headers: { get: () => null },
    }, state.now);
    const pacing = context.hostPacingStates.get(host);
    assert.equal(pacing.penaltyLevel, 1);
    assert.ok(pacing.nextAllowedAt >= state.now + 600,
        'the doubled default interval is applied even without Retry-After');
    assert.equal(api.getHostPacingIntervalMs(pacing, state.now, host), 600);
});

test('target interval hints do not downgrade an existing declaration', () => {
    const { api, context, state } = loadHostHarness();
    const host = 'https://cdn.example.test';
    api.noteHostPacingTargetOrigin(host, 300, state.now);
    api.noteHostPacingTargetOrigin(host, 100, state.now);
    assert.equal(api.getHostPacingTargetIntervalMs(host, state.now), 300,
        'a smaller later declaration does not remove the existing protection');
    api.noteHostPacingTargetOrigin(host, 500, state.now);
    assert.equal(api.getHostPacingTargetIntervalMs(host, state.now), 500,
        'a larger declaration raises the interval');
    assert.equal(context.hostPacingTargetOrigins.get(host).intervalMs, 500);
});
