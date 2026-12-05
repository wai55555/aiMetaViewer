/*
 * 待機列からあふれた画像を捨てたままにしない。
 *
 * 画面内に留まったままの要素は IntersectionObserver が再発火しないため、
 * 列の上限で捨てられた画像は「解析が一度も走らない」状態になりうる。
 * 捨てた要素は少し後に observe し直し、解析の機会を作る（回数に上限あり）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');

function loadRequeue() {
    const start = contentSource.indexOf('    requeueDropped(img) {');
    assert.ok(start > 0, 'requeueDropped is present');
    // メソッドの終わり（次のメソッド開始前の `    },`）までを切り出す。
    // 末尾のカンマはメソッド区切りなので含めない。
    const end = contentSource.indexOf('\n    },', start) + '\n    }'.length;
    const body = contentSource
        .slice(start, end)
        .replace('    requeueDropped(img) {', 'function requeueDropped(img) {');
    const timers = [];
    const observed = [];
    const processed = new WeakSet();
    const state = {
        pending: new Map(),
        running: new Set(),
        observer: {
            unobserve: img => observed.push(['unobserve', img, null]),
            observe: img => observed.push(['observe', img, null]),
        },
    };
    const context = vm.createContext({
        queueRequeueAttempts: new WeakMap(),
        QUEUE_REQUEUE_DELAY_MS: 1500,
        QUEUE_REQUEUE_MAX_ATTEMPTS: 5,
        processedImages: processed,
        logImageDiagnostic: () => {},
        setTimeout: (callback, ms) => {
            timers.push({ callback, ms });
            return timers.length;
        },
    });
    vm.runInContext(`${body}\nglobalThis.__requeue = requeueDropped;`, context);
    const requeue = img => context.__requeue.call(state, img);
    const runTimers = () => {
        // 実行中に積まれたタイマーも順に処理する。
        while (timers.length > 0) {
            const timer = timers.shift();
            timer.callback();
        }
    };
    return { requeue, timers, observed, state, processed, runTimers };
}

function makeImg({ connected = true } = {}) {
    return { src: 'https://example.test/a.jpg', isConnected: connected };
}

test('a dropped image is observed again after the delay', () => {
    const harness = loadRequeue();
    const img = makeImg();
    harness.requeue(img);
    assert.equal(harness.timers.length, 1, 'one requeue is scheduled');
    assert.equal(harness.timers[0].ms, 1500);
    assert.deepEqual(harness.observed, [], 'nothing happens before the delay');
    harness.runTimers();
    assert.deepEqual(harness.observed.map(entry => entry[0]), ['unobserve', 'observe']);
});

test('the requeue attempts are capped per element', () => {
    const harness = loadRequeue();
    const img = makeImg();
    for (let attempt = 0; attempt < 6; attempt += 1) harness.requeue(img);
    assert.equal(harness.timers.length, 5, 'only five attempts are scheduled');
    // 待ち時間は試行ごとに伸びる（最後は 7500ms）。
    assert.deepEqual(harness.timers.map(timer => timer.ms), [1500, 3000, 4500, 6000, 7500]);
});

test('an image that is gone, queued, running or processed is not requeued', () => {
    for (const setup of ['disconnected', 'pending', 'running', 'processed']) {
        const harness = loadRequeue();
        const img = makeImg({ connected: setup !== 'disconnected' });
        if (setup === 'pending') harness.state.pending.set(img, {});
        if (setup === 'running') harness.state.running.add(img);
        if (setup === 'processed') harness.processed.add(img);
        harness.requeue(img);
        harness.runTimers();
        assert.deepEqual(harness.observed, [], setup);
    }
});

test('the queue limit hands every dropped image to the requeue path', () => {
    const start = contentSource.indexOf('    enforceQueueLimit() {');
    assert.ok(start > 0, 'enforceQueueLimit is present');
    const end = contentSource.indexOf('\n    },', start);
    const body = contentSource.slice(start, end);
    // 捨てたままにすると、画面内に残った要素は二度と解析されない。
    assert.match(body, /this\.requeueDropped\(farthest\);/);
});
