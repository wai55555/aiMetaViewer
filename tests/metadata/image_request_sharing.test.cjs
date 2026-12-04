/*
 * In-flight image analysis sharing.
 *
 * Two requests for the same URL share one analysis only when they ask for the
 * same thing. A request that needs a forced stealth scan must not be answered
 * with the plain result, and must still receive its own result after the
 * running analysis finishes.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const backgroundSource = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');

function loadRequestImageMetadata({ handler }) {
    const start = backgroundSource.indexOf('function requestImageMetadata(');
    const end = backgroundSource.indexOf('function requestVideoMetadata(', start);
    if (start < 0 || end < 0) throw new Error('requestImageMetadata source not found');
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
        // 実行時間の上限はこのテストの対象外（別テストで挙動を固定する）。
        ANALYSIS_REQUEST_TIMEOUT_MS: 180000,
        createAnalysisTimeout: () => ({ timedOut: () => false, clear: () => {}, result: () => ({}) }),
        isDebugDetectionEnabled: () => false,
        debugLog: () => {},
        applyMetadataDisplayGate: value => value,
        handleFetchImageMetadata: handler,
    });
    vm.runInContext(backgroundSource.slice(start, end), context, { filename: 'request-image-metadata.js' });
    return context;
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

test('a forced stealth request made during a plain analysis gets its own result', async () => {
    const gate = deferred();
    const calls = [];
    let context = null;
    const handler = (url) => {
        // The running analysis reads the flags of its in-flight entry, which is
        // exactly what makes sharing across different requests unsafe.
        const entry = context.inFlightAnalyses.get(url);
        calls.push(entry ? entry.forceStealth : null);
        if (calls.length === 1) return gate.promise;
        return { success: true, forceStealth: entry ? entry.forceStealth : null };
    };
    context = loadRequestImageMetadata({ handler });

    const first = context.requestImageMetadata('https://example.test/a.png', { forceStealth: false });
    const second = context.requestImageMetadata('https://example.test/a.png', { forceStealth: true });
    gate.resolve({ success: true });
    const [plain, forced] = await Promise.all([first, second]);

    assert.equal(calls.length, 2, 'the second request runs its own analysis');
    assert.deepEqual(calls, [false, true], 'each analysis sees its own forceStealth flag');
    assert.deepEqual(plain, { success: true }, 'the first request keeps its own result');
    assert.ok(forced, 'the later request receives a result');
    assert.notEqual(forced, plain, 'the later request does not receive the shared result');
    assert.equal(forced.forceStealth, true);
});

test('identical requests still share one analysis', async () => {
    const gate = deferred();
    const calls = [];
    const context = loadRequestImageMetadata({
        handler: () => {
            calls.push(1);
            return gate.promise;
        },
    });
    const first = context.requestImageMetadata('https://example.test/b.png', { forceStealth: false });
    const second = context.requestImageMetadata('https://example.test/b.png', { forceStealth: false });
    gate.resolve({ success: true, shared: true });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(calls.length, 1);
    assert.equal(a, b);
});

test('the in-flight entry is released once every request settled', async () => {
    const context = loadRequestImageMetadata({ handler: async () => ({ success: true }) });
    await context.requestImageMetadata('https://example.test/c.png', {});
    assert.equal(context.inFlightAnalyses.size, 0);
});

test('a request that must skip animated WebP does not share a plain analysis', async () => {
    const gate = deferred();
    const calls = [];
    let context = null;
    const handler = (url) => {
        const entry = context.inFlightAnalyses.get(url);
        calls.push(entry ? entry.skipAnimatedWebp : null);
        if (calls.length === 1) return gate.promise;
        return { success: true, skipAnimatedWebp: entry ? entry.skipAnimatedWebp : null };
    };
    context = loadRequestImageMetadata({ handler });

    const plain = context.requestImageMetadata('https://example.test/d.webp', { skipAnimatedWebp: false });
    const skipping = context.requestImageMetadata('https://example.test/d.webp', { skipAnimatedWebp: true });
    gate.resolve({ success: true });
    await plain;
    const result = await skipping;

    assert.deepEqual(calls, [false, true], 'each analysis keeps its own skipAnimatedWebp flag');
    assert.equal(result.skipAnimatedWebp, true);
});

test('a Level 2 analysis marks its result so the badge can tell it apart', async () => {
    const context = loadRequestImageMetadata({ handler: async () => ({ success: true, metadata: {} }) });
    context.settings = { debugForceFullFetch: true };
    const forced = await context.requestImageMetadata('https://example.test/full.png', {});
    assert.equal(forced.fullFetch, true, 'a full-fetch result is marked');

    const normalContext = loadRequestImageMetadata({ handler: async () => ({ success: true, metadata: {} }) });
    normalContext.settings = {};
    const normal = await normalContext.requestImageMetadata('https://example.test/head.png', {});
    assert.equal(normal.fullFetch, undefined, 'a normal result is not marked');
});
