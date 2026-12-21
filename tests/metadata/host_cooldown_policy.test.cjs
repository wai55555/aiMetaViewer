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
    const state = { now, timers: [], cleared: [] };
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
        browserAPI: { storage: { local: storage } },
        hostCooldownStates: new Map(),
        hostCooldownSaveTimer: null,
        hostCooldownNeedsSave: false,
        hostCooldownInitPromise: Promise.resolve(),
        debugLog: () => {},
        setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return state.timers.length; },
        clearTimeout: id => { state.cleared.push(id); },
        HOST_COOLDOWN_BASE_MS: HOST_BASE,
        HOST_COOLDOWN_MAX_MS: HOST_MAX,
        HOST_COOLDOWN_TTL_MS: HOST_TTL,
        HOST_COOLDOWN_MAX_ENTRIES: HOST_MAX_ENTRIES,
        HOST_COOLDOWN_STORAGE_KEY: HOST_KEY,
        HOST_COOLDOWN_PROBE_STALE_MS: readProductionLiteral('HOST_COOLDOWN_PROBE_STALE_MS'),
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
        'pruneHostCooldownStates',
        'flushHostCooldownStates',
        'scheduleHostCooldownSave',
        'loadHostCooldownStates',
        'waitForHostCooldownInit',
        'acquireHostCooldownGate',
        'releaseHostCooldownProbe',
        'recordHostCooldownResult',
        'clearHostCooldownStates',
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
    forged.data.set(HOST_KEY, JSON.stringify([['cdn.example.test', {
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
    assert.match(backgroundSource, /retryable: error\?\.name === 'AbortError' \? false : retryable/);
    assert.match(backgroundSource, /if \(e\.status === 403 \|\| e\.status === 429\) throw e;/);
    assert.match(contentSource, /if \(response && \(response\.hostCooldown === true \|\| response\.deferred === true\)\) break;/);
    assert.match(contentSource, /'retry-suppressed', 'persisted-empty', 'host-cooldown', 'permanent-failure'/);
    assert.match(backgroundSource, /'retry-suppressed', 'persisted-empty', 'host-cooldown', 'permanent-failure'/);
    assert.match(contentSource, /console\.log\(safeText\)/);
});
