/*
 * 解析キューが詰まったまま回復しない状態への対策。
 *
 * - 応答が返らない解析は上限時間で「見切る」（枠を解放し、未確定のまま再監視へ戻す）
 * - bfcache 復活や SPA 遷移の契機でキューの健全性を確かめる
 * - ナビゲーションでは processedImages だけでなくキュー側の状態も畳む
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');

/** オブジェクトリテラル内のメソッドを `function` として切り出す。 */
function sliceMethod(name) {
    const start = contentSource.indexOf(`    ${name}(`);
    assert.ok(start > 0, `${name} is present`);
    const bodyStart = contentSource.indexOf('{', start);
    let depth = 0;
    for (let index = bodyStart; index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') {
            depth -= 1;
            if (depth === 0) {
                const text = contentSource.slice(start, index + 1)
                    .replace(`    ${name}(`, `function ${name}(`);
                return text;
            }
        }
    }
    throw new Error(`${name} is not closed`);
}

function loadQueue({ images = [], observer } = {}) {
    const cleared = [];
    const cancelled = [];
    const observed = [];
    const processed = new Map();
    const analyzedSources = new Map();
    const timers = [];
    const clearedTimers = [];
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
        Date,
        JSON,
        Promise,
        Error,
        RUNNING_ANALYSIS_TIMEOUT_MS: 4 * 60 * 1000,
        RUNNING_ANALYSIS_TIMEOUT_MS_OVERRIDE: undefined,
        processedImages: processed,
        imageAnalyzedSources: analyzedSources,
        clearImageAnalyzingBadge: img => cleared.push(img),
        cancelActiveAnalysis: (img, reason) => cancelled.push({ img, reason }),
        logImageDiagnostic: () => {},
        debugLog: () => {},
        document: {
            querySelectorAll: () => images,
            images,
        },
        setTimeout: (fn, ms) => {
            timers.push({ fn, ms });
            return timers.length;
        },
        clearTimeout: id => {
            clearedTimers.push(id);
        },
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(
        `${sliceMethod('abandon')}\n${sliceMethod('healthCheck')}\n${sliceMethod('resetForNavigation')}
         globalThis.__methods = { abandon, healthCheck, resetForNavigation };`,
        context,
        { filename: 'analysis-queue.js' }
    );
    const queue = {
        running: new Map(),
        pending: new Map(),
        afterRunCallbacks: new Map(),
        sequence: 3,
        pacingTimer: null,
        lastStartAt: 1234,
        observer: observer || {
            observe: img => observed.push(img),
            unobserve: () => {},
        },
        drained: 0,
        drain() { this.drained += 1; },
    };
    queue.abandon = context.__methods.abandon.bind(queue);
    queue.healthCheck = context.__methods.healthCheck.bind(queue);
    queue.resetForNavigation = context.__methods.resetForNavigation.bind(queue);
    return { queue, cleared, cancelled, observed, processed, analyzedSources, timers, clearedTimers };
}

function makeImg({ connected = true } = {}) {
    return { src: 'https://example.test/a.jpg', isConnected: connected, currentSrc: '' };
}

test('a stalled analysis releases its slot and goes back to the intersection check', () => {
    const harness = loadQueue();
    const img = makeImg();
    const guard = { abandoned: false };
    harness.queue.running.set(img, { startedAt: Date.now(), timer: null, guard });
    harness.processed.set(img, null);
    let afterRunCalls = 0;
    harness.queue.afterRunCallbacks.set(img, [() => { afterRunCalls += 1; }]);

    assert.equal(harness.queue.abandon(img, 'stalled'), true);
    assert.equal(afterRunCalls, 1, 'a pending re-analysis request is not lost');
    assert.equal(harness.queue.running.has(img), false, 'the slot is released');
    assert.equal(guard.abandoned, true, 'the late response is marked abandoned');
    assert.equal(harness.processed.has(img), false, 'it is not left as processed');
    assert.equal(harness.cleared.length, 1, 'the analyzing badge is removed');
    assert.equal(harness.cancelled.length, 1, 'the background request is cancelled');
    assert.equal(harness.observed.length, 1, 'the image is observed again');
    assert.equal(harness.queue.drained, 1, 'the next waiting analysis can start');
    // 二重の見切りは何もしない。
    assert.equal(harness.queue.abandon(img, 'stalled'), false);
});

test('the health check clears pacing, stale and detached entries', () => {
    const stale = makeImg();
    const detached = makeImg({ connected: false });
    const pendingDetached = makeImg({ connected: false });
    const queued = makeImg();
    const freeImage = makeImg();
    const harness = loadQueue({ images: [queued, freeImage] });
    harness.queue.pacingTimer = 7;
    const staleGuard = { abandoned: false };
    harness.queue.running.set(stale, {
        startedAt: Date.now() - (5 * 60 * 1000),
        timer: 3,
        guard: staleGuard,
    });
    harness.queue.running.set(detached, { startedAt: Date.now(), timer: 4, guard: { abandoned: false } });
    harness.queue.pending.set(pendingDetached, { sequence: 1 });
    harness.queue.pending.set(queued, { sequence: 2 });

    harness.queue.healthCheck('pageshow');

    assert.equal(harness.clearedTimers.includes(7), true, 'the pacing timer is cleared');
    assert.equal(staleGuard.abandoned, true, 'a stale running entry is abandoned');
    assert.equal(harness.queue.running.size, 0, 'detached running entries are released');
    assert.equal(harness.queue.pending.has(pendingDetached), false, 'detached pending entries are dropped');
    assert.equal(harness.queue.pending.has(queued), true, 'connected pending entries stay');
    assert.equal(harness.observed.includes(freeImage), true, 'images are observed again');
    assert.equal(harness.observed.includes(queued), false, 'queued images are left to the drain');
    assert.equal(harness.queue.drained >= 1, true);
});

test('a navigation resets the queue together with the processed markers', () => {
    const img = makeImg();
    const harness = loadQueue();
    harness.queue.running.set(img, { startedAt: Date.now(), timer: null, guard: { abandoned: false } });
    harness.queue.pending.set(makeImg(), { sequence: 1 });
    harness.queue.afterRunCallbacks.set(img, [() => {}]);
    harness.queue.pacingTimer = 9;

    harness.queue.resetForNavigation('spa-url-change');

    assert.equal(harness.queue.running.size, 0);
    assert.equal(harness.queue.pending.size, 0);
    assert.equal(harness.queue.afterRunCallbacks.size, 0);
    assert.equal(harness.queue.sequence, 0);
    assert.equal(harness.clearedTimers.includes(9), true, 'the pacing timer is cleared');
    assert.equal(harness.cleared.length, 1, 'the analyzing badge is removed');
    assert.equal(harness.cancelled.length, 1, 'the in-flight request is cancelled');
});

/* ----------------------------------------------- バッジを巻き戻さない配線 */

test('the analysis checks the abandoned guard before touching the badge', () => {
    const guardIndex = contentSource.indexOf('requestOptions.guard && requestOptions.guard.abandoned === true');
    const badgeIndex = contentSource.indexOf('if (responseState === \'resolved\') {', guardIndex);
    assert.ok(guardIndex > 0, 'the guard is consulted');
    assert.ok(badgeIndex > guardIndex, 'the guard is checked before the badge is applied');
    assert.match(contentSource, /analysisOutcome = 'cancelled';\s*logImageDiagnostic\('analysis-cancelled'/);
});

test('the queue arms the watchdog when it starts an analysis', () => {
    const start = contentSource.slice(
        contentSource.indexOf('    start(img, entry) {'),
        contentSource.indexOf('    start(img, entry) {') + 2500
    );
    assert.match(start, /const guard = \{ abandoned: false \};/);
    assert.match(start, /setTimeout\(\(\) => this\.abandon\(img, 'stalled'\), RUNNING_ANALYSIS_TIMEOUT_MS\)/);
    assert.match(start, /checkImageMetadata\(img, \{ action, guard \}\)/);
    assert.match(start, /clearTimeout\(runningEntry\.timer\)/);
});

/* ------------------------------------------- background 側の保持上限 */

function loadAnalysisTimeout() {
    const start = backgroundSource.indexOf('function createAnalysisTimeout(controller, timeoutMs)');
    assert.ok(start > 0, 'createAnalysisTimeout is present');
    let depth = 0;
    let end = -1;
    for (let index = backgroundSource.indexOf('{', start); index < backgroundSource.length; index += 1) {
        if (backgroundSource[index] === '{') depth += 1;
        else if (backgroundSource[index] === '}') {
            depth -= 1;
            if (depth === 0) { end = index + 1; break; }
        }
    }
    const timers = [];
    const clearedTimers = [];
    const context = {
        setTimeout: (fn, ms) => {
            timers.push({ fn, ms });
            return timers.length;
        },
        clearTimeout: id => {
            clearedTimers.push(id);
            if (timers[id - 1]) timers[id - 1].cleared = true;
        },
    };
    vm.createContext(context);
    vm.runInContext(
        `${backgroundSource.slice(start, end)}\nglobalThis.__timeout = createAnalysisTimeout;`,
        context
    );
    return { createTimeout: context.__timeout, timers, clearedTimers };
}

test('a request that holds the gate too long is cut off with a retryable result', () => {
    const { createTimeout, timers } = loadAnalysisTimeout();
    let aborted = 0;
    const controller = { abort: () => { aborted += 1; } };
    const guard = createTimeout(controller, 180000);
    assert.equal(timers[0].ms, 180000);
    assert.equal(guard.timedOut(), false);
    timers[0].fn();
    assert.equal(aborted, 1, 'the analysis is aborted');
    assert.equal(guard.timedOut(), true);
    const result = guard.result();
    assert.equal(result.success, false);
    assert.equal(result.analysisState, 'unresolved');
    assert.equal(result.timedOut, true);
    assert.equal(result.diagnostics.retryable, true, 'the caller can retry');

    // 速く終わった場合はタイマーを止める（誤発しない）。
    const fastController = { abort: () => { throw new Error('should not abort'); } };
    const fast = createTimeout(fastController, 180000);
    fast.clear();
    assert.equal(timers[timers.length - 1].cleared, true);
    assert.equal(fast.timedOut(), false);
});

test('both request paths arm and clear the timeout', () => {
    const imageStart = backgroundSource.indexOf('function requestImageMetadata(');
    const imageEnd = backgroundSource.indexOf('function requestVideoMetadata(', imageStart);
    const imageSource = backgroundSource.slice(imageStart, imageEnd);
    assert.match(imageSource, /analysisTimeout = createAnalysisTimeout\(entry\.controller, ANALYSIS_REQUEST_TIMEOUT_MS\);/);
    assert.match(imageSource, /if \(analysisTimeout\.timedOut\(\)\) return analysisTimeout\.result\(\);/);
    assert.match(imageSource, /if \(analysisTimeout\) analysisTimeout\.clear\(\);/);

    const videoStart = backgroundSource.indexOf('function requestVideoMetadata(');
    const videoEnd = backgroundSource.indexOf('function videoMetadataCacheUrl(', videoStart);
    const videoSource = backgroundSource.slice(videoStart, videoEnd);
    assert.match(videoSource, /analysisTimeout = createAnalysisTimeout\(entry\.controller, ANALYSIS_REQUEST_TIMEOUT_MS\);/);
    assert.match(videoSource, /if \(analysisTimeout\.timedOut\(\)\) return analysisTimeout\.result\(\);/);
    assert.match(videoSource, /if \(analysisTimeout\) analysisTimeout\.clear\(\);/);
});

test('the content watchdog waits longer than the background cutoff', () => {
    const contentTimeout = contentSource.match(/const RUNNING_ANALYSIS_TIMEOUT_MS = ([^;]+);/);
    const backgroundTimeout = backgroundSource.match(/const ANALYSIS_REQUEST_TIMEOUT_MS = ([^;]+);/);
    assert.ok(contentTimeout && backgroundTimeout);
    const evaluate = source => vm.runInNewContext(source.replace(/\/\/.*$/gm, ''), {});
    const content = evaluate(contentTimeout[1]);
    const background = evaluate(backgroundTimeout[1]);
    assert.equal(background < content, true, `background ${background} < content ${content}`);
    assert.equal(content >= 60 * 1000, true, 'minutes, not seconds');
});

test('the lifecycle hooks run the health check', () => {
    assert.match(contentSource, /window\.addEventListener\('pageshow', \(\) => \{\s*runLifecycleHealthCheck\('pageshow'\);/);
    assert.match(contentSource, /runLifecycleHealthCheck\('visible'\)/);
    // 契機は解析キューと遅延注入クライアントで共通。
    assert.match(contentSource, /viewportAnalysisQueue\.healthCheck\(reason\);/);
    assert.match(contentSource, /lazyUiModule\.healthCheck\(reason\);/);
    assert.match(contentSource, /startQueueLifecycleWatch\(\);/);
    assert.match(contentSource, /viewportAnalysisQueue\.resetForNavigation\('spa-url-change'\);/);
});

/* ------------------------- 見切り後の再開と、旧解析の遅れた応答の後始末 */

function loadStartHarness() {
    const timers = [];
    const clearedTimers = [];
    const deferreds = [];
    const analysisClears = [];
    const processed = new Map();
    const analyzedSources = new Map();
    const processedImagesRef = processed;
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
        Date,
        JSON,
        Promise,
        Error,
        RUNNING_ANALYSIS_TIMEOUT_MS: 4 * 60 * 1000,
        imageSourceRechecks: new Set(),
        activeImageRequests: new Set(),
        processedImages: processedImagesRef,
        imageAnalyzedSources: analyzedSources,
        clearActiveAnalysis: img => analysisClears.push(img),
        logImageDiagnostic: () => {},
        debugLog: () => {},
        setTimeout: (fn, ms) => {
            timers.push({ fn, ms });
            return timers.length;
        },
        clearTimeout: id => {
            clearedTimers.push(id);
        },
        checkImageMetadata: () => {
            let resolve;
            let reject;
            const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
            deferreds.push({ promise, resolve, reject });
            return promise;
        },
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(
        `${sliceMethod('start')}\nglobalThis.__start = start;`,
        context,
        { filename: 'queue-start.js' }
    );
    const queue = {
        running: new Map(),
        afterRunCallbacks: new Map(),
        observer: { observe: () => {}, unobserve: () => {} },
        drains: 0,
        drain() { this.drains += 1; },
        abandon: null,
    };
    queue.start = context.__start.bind(queue);
    return { queue, timers, clearedTimers, deferreds, analysisClears, processed };
}

test('a late response from an abandoned analysis leaves the restarted one alone', async () => {
    const harness = loadStartHarness();
    const img = makeImg();
    const guard = { abandoned: false };

    // 旧解析（見切られる側）。
    harness.queue.start(img, { hover: false });
    const first = harness.deferreds[0];
    const firstEntry = harness.queue.running.get(img);
    assert.ok(firstEntry, 'the first analysis is registered');

    // 見切り: 枠を解放し、遅延応答に破棄の印を付ける。
    harness.queue.running.delete(img);
    firstEntry.guard.abandoned = true;

    // 再開した解析。
    harness.queue.start(img, { hover: false });
    const second = harness.deferreds[1];
    const secondEntry = harness.queue.running.get(img);
    assert.ok(secondEntry && secondEntry !== firstEntry, 'a new entry is registered');

    // 旧解析の遅れた応答が後始末を走らせる。
    first.resolve({ success: true, metadata: {} });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(harness.queue.running.get(img), secondEntry, 'the restarted analysis stays registered');
    assert.equal(harness.clearedTimers.includes(secondEntry.timer), false, 'its watchdog is not cleared');
    assert.equal(harness.analysisClears.includes(img), false, 'the shared markers are not cleared by the old run');

    // 再開した解析が終われば、通常どおり片付く。
    second.resolve({ success: false, analysisState: 'failure' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(harness.queue.running.has(img), false, 'the restarted analysis cleans up when it settles');
});

test('the response cleanup only touches the shared markers of the current run', () => {
    const guardIndex = contentSource.indexOf('function isCurrentImageAnalysisRun(img, runId)');
    assert.ok(guardIndex > 0, 'the ownership check exists');
    assert.match(contentSource, /return imageAnalysisRunIds\.get\(img\) === runId;/);
    // 応答後と例外時の共有マーカー削除は、現在の解析のものだけ。
    const cleanups = contentSource.match(/if \(isCurrentImageAnalysisRun\(img, runId\)\) activeImageRequests\.delete\(img\);/g) || [];
    assert.equal(cleanups.length, 2, 'both cleanup points are guarded');
    const bare = contentSource.match(/^\s*activeImageRequests\.delete\(img\);/gm) || [];
    assert.equal(bare.length, 0, 'no unguarded cleanup is left');
});
