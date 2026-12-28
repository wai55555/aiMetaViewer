/*
 * 放置したページで View Metadata が無反応になる件の再発防止。
 *
 * 遅延注入クライアントの失敗ラッチが、ユーザーのクリックまで塞いでしまう
 * 構造への対策:
 *  - クリック起点の ensure は抑制されず、自動呼び出しの失敗を消費しない
 *  - 失敗は時間で減衰する（古い失敗は上限判定に数えない）
 *  - pageshow／可視化の契機で、期限切れの要求と古い失敗を棚卸しする
 *  - タイマーを待たず、期限切れの進行中要求はその場で切り離す
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const extensionDir = path.join(REPO, 'extension');
const runtimeSource = fs.readFileSync(path.join(extensionDir, 'content_runtime.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const badgeSource = fs.readFileSync(path.join(extensionDir, 'badge_controller.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const stylesSource = fs.readFileSync(path.join(extensionDir, 'styles.css'), 'utf8');

function loadRuntime() {
    const context = vm.createContext({ console, Promise, Error, URL, Number, Object, Array, String, setTimeout, clearTimeout });
    context.window = context;
    vm.runInContext(runtimeSource, context, { filename: 'content_runtime.js' });
    return context;
}

function createClockClient(context, overrides = {}) {
    const state = { clock: 0, sendCount: 0, url: 'https://example.test/page', response: () => ({ success: false }) };
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: async () => {
            state.sendCount += 1;
            return state.response();
        },
        isReady: () => false,
        getUrl: () => state.url,
        now: () => state.clock,
        ...overrides,
    });
    return { client, state };
}

test('a click is not suppressed after automatic failures exhaust the budget', async () => {
    const context = loadRuntime();
    const { client, state } = createClockClient(context);

    // 自動呼び出しの失敗が上限まで溜まる（3 回）。
    for (let attempt = 0; attempt < 3; attempt += 1) {
        await assert.rejects(client.ensure(), /Lazy module injection failed/);
    }
    assert.equal(state.sendCount, 3);
    // 自動呼び出しはクールダウン中に抑制される。
    await assert.rejects(client.ensure(), error => error.suppressed === true);

    // クリック起点は抑制されず、必ず送信を試みる。
    const before = state.sendCount;
    await assert.rejects(client.ensure({ userInitiated: true }), /Lazy module injection failed/);
    assert.equal(state.sendCount, before + 1, 'the click sends its own request');
});

test('a click failure does not consume the automatic retry budget', async () => {
    const context = loadRuntime();
    const { client, state } = createClockClient(context);
    // クリック起点の失敗は数えない。
    await assert.rejects(client.ensure({ userInitiated: true }), /Lazy module injection failed/);
    assert.equal(client.failureCount(), 0, 'user failures are not counted');

    // 自動呼び出しは従来どおり数える（抑制の仕組みは残す）。
    await assert.rejects(client.ensure(), /Lazy module injection failed/);
    assert.equal(client.failureCount(), 1);
    assert.equal(state.sendCount, 2);
});

test('old failures do not count towards the retry budget', async () => {
    const context = loadRuntime();
    const { client, state } = createClockClient(context);
    const decayed = context.LAZY_MODULE_RETRY_DEFAULTS.failureDecayMs;
    assert.equal(decayed > context.LAZY_MODULE_RETRY_DEFAULTS.failureCooldownMs, true, 'decay is longer than the cooldown');

    // 2 回失敗 → 時間経過（減衰） → もう 1 回失敗、では上限に届かない。
    for (let attempt = 0; attempt < 2; attempt += 1) {
        await assert.rejects(client.ensure(), /Lazy module injection failed/);
    }
    assert.equal(client.failureCount(), 2);
    state.clock += decayed + 1;
    await assert.rejects(client.ensure(), /Lazy module injection failed/);
    assert.equal(client.failureCount(), 1, 'the old failures are dropped');

    // 上限に達していないので、次の自動呼び出しも送信される。
    const before = state.sendCount;
    await assert.rejects(client.ensure(), /Lazy module injection failed/);
    assert.equal(state.sendCount, before + 1);
});

test('pageshow drops a request that outlived the request timeout', async () => {
    const context = loadRuntime();
    let sendCount = 0;
    let clock = 0;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: () => {
            sendCount += 1;
            return new Promise(() => {}); // 応答が返らない
        },
        isReady: () => false,
        getUrl: () => 'https://example.test/hanging',
        now: () => clock,
        // 実タイマーの待ち時間を短くする（遷移の検証内容は同じ）。
        requestTimeoutMs: 60,
    });

    const pending = client.ensure().catch(() => {});
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sendCount, 1);
    // 同じ要求はまだ共有される（期限内）。
    clock += 10;
    client.ensure().catch(() => {});
    assert.equal(sendCount, 1, 'a live request is still shared');

    // 期限を超えたら、タイマーの発火を待たずに棚卸しで切り離す。
    clock += 60;
    const result = client.healthCheck('pageshow');
    assert.equal(result.discardedRequest, true);
    const next = client.ensure().catch(() => {});
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sendCount, 2, 'a fresh request starts immediately');
    await Promise.all([pending, next]);
});

test('healthCheck marks the module unready when the flag has no implementation', () => {
    const context = loadRuntime();
    let flag = true;
    let cleared = 0;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: async () => ({ success: true }),
        isReady: () => flag,
        isModuleUsable: () => false,
        markNotReady: () => { flag = false; cleared += 1; },
        getUrl: () => 'https://example.test/page',
        now: () => 0,
    });
    const result = client.healthCheck('visible');
    assert.equal(result.markedUnready, true);
    assert.equal(cleared, 1);
    assert.equal(client.isLoaded(), false);
});

test('the resident side shows its own notice only when the UI module is missing', () => {
    // 常駐側に通知の実装がある（styles.css の見た目も含む）。
    assert.match(badgeSource, /function showResidentNotification\(message, durationMs\)/);
    assert.match(stylesSource, /\.ai-meta-resident-notice \{/);
    assert.match(badgeSource, /if \(typeof window\.showErrorNotification === 'function'\) \{/);
    // 失敗通知は短い理由コード付きの文面を出す（案内の表示時間も渡す）。
    assert.match(badgeSource, /showResidentNotification\(failure\.message, failure\.durationMs\);/);
    assert.match(badgeSource, /Could not open the metadata window\. Reload the page to reconnect the extension\. \(E-CONTEXT\)/);

    // クリック直後の処理中表示は、成功・失敗のどちらでも戻す。
    assert.match(badgeSource, /function markBadgeBusy\(badge\)/);
    assert.match(badgeSource, /const restoreBadge = markBadgeBusy\(badge\);/);
    assert.match(badgeSource, /restoreBadge\(\);/);
    assert.match(stylesSource, /\.ai-meta-badge\[data-busy="true"\] \{/);
    // 解析中バッジとは別の見た目（テキストも別）。
    assert.match(badgeSource, /badge\.textContent = 'Opening…';/);
});

test('the lifecycle health check covers the lazy client as well', () => {
    assert.match(contentSource, /function runLifecycleHealthCheck\(reason\) \{/);
    assert.match(contentSource, /viewportAnalysisQueue\.healthCheck\(reason\);/);
    assert.match(contentSource, /lazyUiModule\.healthCheck\(reason\);/);
    assert.match(contentSource, /window\.addEventListener\('pageshow', \(\) => \{\s*runLifecycleHealthCheck\('pageshow'\);/);
    assert.match(contentSource, /runLifecycleHealthCheck\('visible'\)/);
    // クリックはユーザー起点として ensure する。
    assert.match(badgeSource, /await ensureLazyUiModule\(\{ userInitiated: true \}\);/);
    assert.match(contentSource, /function ensureLazyUiModule\(options = \{\}\) \{/);
});

test('the frame URL probe writes the page state only when the URL matches', () => {
    const probeIndex = backgroundSource.indexOf('const urlProbe = await chrome.scripting.executeScript');
    const mismatchIndex = backgroundSource.indexOf('probedUrl !== expectedUrl');
    assert.ok(probeIndex > 0 && mismatchIndex > probeIndex, 'the probe runs before the mismatch check');
    const probeSource = backgroundSource.slice(probeIndex, mismatchIndex);
    // 照合と書き込みは 1 回の呼び出しの中で、一致したときだけ書き込む。
    const guardIndex = probeSource.indexOf('if (actual !== expected) return actual;');
    assert.ok(guardIndex > 0, 'a mismatch returns before writing');
    for (const write of ['__aiMetaViewerExpectedLazyUrl', '__aiMetaViewerAbortUiModule', '__aiMetaViewerUiModuleReady']) {
        assert.ok(probeSource.indexOf(write) > guardIndex, `${write} is written only after the match`);
    }
    // 別呼び出しへの分割が無い（照合と書き込みの間にナビゲーションが挟まらない）。
    const afterMismatch = backgroundSource.slice(mismatchIndex, backgroundSource.indexOf('files: config.scripts'));
    assert.equal(afterMismatch.includes('__aiMetaViewerExpectedLazyUrl'), false, 'no second write after the check');
});

/* ------------------------------------- 常駐側の通知と処理中表示（挙動） */

function loadBadgeController() {
    const created = [];
    const appended = [];
    const timers = [];
    const context = {
        console,
        Map, Set, WeakMap, WeakSet, Promise, JSON, Math, Object, Array,
        String, Number, Boolean, RegExp, Error, Date,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        IntersectionObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
        chrome: {
            runtime: { onMessage: { addListener: () => {} }, sendMessage: () => {}, lastError: null },
            storage: {
                local: { get: () => {}, set: () => {} },
                sync: { get: () => {}, set: () => {} },
                onChanged: { addListener: () => {} },
            },
        },
        document: {
            body: { appendChild: node => { appended.push(node); node.parentNode = { removeChild() {} }; node.isConnected = true; } },
            addEventListener: () => {},
            removeEventListener: () => {},
            createElement: tag => {
                const node = {
                    tagName: String(tag).toUpperCase(),
                    className: '',
                    style: {},
                    dataset: {},
                    attributes: {},
                    textContent: '',
                    isConnected: false,
                    setAttribute(name, value) { this.attributes[name] = value; },
                    getAttribute(name) { return this.attributes[name] ?? null; },
                    removeAttribute(name) { delete this.attributes[name]; },
                    addEventListener() {},
                    appendChild() {},
                    remove() { this.removed = true; },
                    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
                };
                created.push(node);
                return node;
            },
            documentElement: { style: {} },
            querySelectorAll: () => [],
            getElementById: () => null,
        },
        navigator: { userAgent: 'node' },
        location: { hostname: 'example.test', href: 'https://example.test/' },
        settings: { showAnalyzingBadge: true },
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(badgeSource, context, { filename: 'badge_controller.js' });
    return { context, created, appended, timers };
}

function clickHarness(context, { failure, uiNotification = null }) {
    const listeners = {};
    const badge = {
        _metadata: { parameters: 'steps: 20' },
        _originalUrl: 'https://example.test/a.png',
        _mediaType: 'image',
        _postId: '',
        textContent: 'View Metadata',
        dataset: {},
        setAttribute(name, value) { this.dataset[name] = value; },
        removeAttribute(name) { delete this.dataset[name]; },
        addEventListener: (type, handler) => { listeners[type] = handler; },
    };
    context.ensureLazyUiModule = failure
        ? async () => { throw new Error('injection failed'); }
        : async () => ({ success: true });
    if (uiNotification) context.showErrorNotification = uiNotification;
    context.attachBadgeClickHandler(badge);
    return { badge, click: () => listeners.click({ preventDefault() {}, stopPropagation() {} }) };
}

test('a failed click shows the resident notice when the UI module is missing', async () => {
    const { context, created } = loadBadgeController();
    const { badge, click } = clickHarness(context, { failure: true });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1, 'the resident notice is shown');
    assert.match(notices[0].textContent, /Could not open the metadata window/);
    assert.equal(notices[0].attributes.role, 'status', 'it does not steal focus');
    // 処理中表示は必ず元に戻る（失敗時）。
    assert.equal(badge.textContent, 'View Metadata');
    assert.equal(badge.dataset.busy, undefined);
});

test('a failed click does not double-notify when the UI module is loaded', async () => {
    const { context, created } = loadBadgeController();
    const notified = [];
    const { click } = clickHarness(context, {
        failure: true,
        uiNotification: message => notified.push(message),
    });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(notified.length, 1, 'the UI notification is used');
    assert.equal(created.filter(node => node.className === 'ai-meta-resident-notice').length, 0, 'no second notice');
});

test('the click shows a busy label and restores it after success', async () => {
    const { context } = loadBadgeController();
    const { badge, click } = clickHarness(context, { failure: false });
    context.createModal = async () => ({ appendChild() {}, classList: { add() {} } });
    // クリック直後（await の前）に処理中表示へ変わる。
    const promise = click();
    assert.equal(badge.textContent, 'Opening…');
    assert.equal(badge.dataset.busy, 'true');
    await promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge.textContent, 'View Metadata', 'the label is restored');
    assert.equal(badge.dataset.busy, undefined);
    assert.equal(badge._modalCreationInFlight, false);
});

/* ------------------------------- 処理中表示の復元と常駐通知の重複（P2-1/P3-1） */

test('the click watchdog restores the badge when the modal never comes back', async () => {
    const { context, timers } = loadBadgeController();
    const { badge, click } = clickHarness(context, { failure: true });
    // 生成が返らない状態にする。
    context.ensureLazyUiModule = () => new Promise(() => {});
    context.__aiMetaViewerModalWatchdogMs = 50;

    const promise = click();
    assert.equal(badge.textContent, 'Opening…');
    // ウォッチドッグを発火させる（実時間は待たない）。
    const watchdog = timers.find(timer => timer.ms === 50);
    assert.ok(watchdog, 'the watchdog is scheduled');
    watchdog.fn();
    assert.equal(badge.textContent, 'View Metadata', 'the label is restored by the watchdog');
    assert.equal(badge.dataset.busy, undefined);
    assert.equal(badge._modalCreationInFlight, false, 'the next click is accepted');
    void promise;
});

test('a late completion of the first click does not put the badge back to busy', async () => {
    const { context, timers } = loadBadgeController();
    let resolveFirst;
    let call = 0;
    context.ensureLazyUiModule = () => {
        call += 1;
        if (call === 1) return new Promise(resolve => { resolveFirst = resolve; });
        throw new Error('injection failed');
    };
    context.__aiMetaViewerModalWatchdogMs = 50;
    const { badge, click } = clickHarness(context, { failure: false });
    context.ensureLazyUiModule = () => {
        call += 1;
        if (call === 1) return new Promise(resolve => { resolveFirst = resolve; });
        throw new Error('injection failed');
    };

    // 1 回目: 生成が返らないままウォッチドッグで復元される。
    const first = click();
    const watchdog = timers.find(timer => timer.ms === 50);
    watchdog.fn();
    assert.equal(badge.textContent, 'View Metadata');

    // 2 回目: すぐ失敗して復元される。
    const second = click();
    await second;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge.textContent, 'View Metadata');

    // 1 回目が後から完了しても、表示を「Opening…」に戻さない。
    resolveFirst({ success: true });
    await first;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge.textContent, 'View Metadata');
    assert.equal(badge.dataset.busy, undefined);
});

test('rapid failures keep a single resident notice', async () => {
    const { context, created } = loadBadgeController();
    const notices = () => created.filter(node => node.className === 'ai-meta-resident-notice');
    const first = clickHarness(context, { failure: true });
    await first.click();
    const second = clickHarness(context, { failure: true });
    await second.click();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(notices().length, 1, 'only one notice is added');
    assert.match(notices()[0].textContent, /Could not open the metadata window/);
});

test('a user retry after a failed click shows the resident notice again', async () => {
    const { context, created } = loadBadgeController();
    const notices = () => created.filter(node => node.className === 'ai-meta-resident-notice');
    const { click } = clickHarness(context, { failure: true });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(notices().length, 1, 'the first failure is shown');

    context.hideResidentNotification();
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(notices().length, 2,
        'the same failure after a user retry is shown again instead of being suppressed forever');
    assert.match(notices()[1].textContent, /Could not open the metadata window/);
});

test('a user retry near the notice limit resets the resident notice lifespan', async () => {
    const { context, created, timers } = loadBadgeController();
    let clock = 1_000_000;
    context.Date = { now: () => clock };
    const invalidated = new Error('Extension context invalidated');
    invalidated.code = 'transient-extension-context';
    const { click } = clickBadgeWithError(context, invalidated);
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(timers[timers.length - 1].ms, 10_000, 'the first notice has the full lifetime');

    clock += 9_500;
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(created.filter(node => node.className === 'ai-meta-resident-notice').length, 1,
        'the same notice element is reused');
    assert.equal(timers[timers.length - 1].ms, 10_000,
        'a user retry near the limit receives the full display lifetime again');
});

test('a user retry after a failed click shows the UI error notice again', async () => {
    const { context } = loadBadgeController();
    const notified = [];
    const { click } = clickHarness(context, {
        failure: true,
        uiNotification: (...args) => notified.push(args),
    });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    await click();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(notified.length, 2, 'the UI error notice is requested on each user retry');
    assert.equal(notified[0][2]?.allowRepeat, true);
    assert.equal(notified[1][2]?.allowRepeat, true);
});

/* ------------------------------------------- ライフサイクル棚卸しの分離（P3-2） */

test('a throwing queue health check does not skip the lazy client check', () => {
    const start = contentSource.indexOf('function runLifecycleHealthCheck(reason) {');
    assert.ok(start > 0, 'the lifecycle hook exists');
    let depth = 0;
    let end = -1;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') {
            depth -= 1;
            if (depth === 0) { end = index + 1; break; }
        }
    }
    assert.ok(end > start, 'the function is closed');
    const calls = [];
    const context = {
        viewportAnalysisQueue: { healthCheck: () => { calls.push('queue'); throw new Error('queue broke'); } },
        lazyUiModule: { healthCheck: reason => calls.push(`client:${reason}`) },
        debugLog: () => {},
    };
    vm.createContext(context);
    vm.runInContext(
        `${contentSource.slice(start, end)}\nglobalThis.__run = runLifecycleHealthCheck;`,
        context
    );
    context.__run('pageshow');
    assert.deepEqual(calls, ['queue', 'client:pageshow'], 'both checks run in the same lifecycle event');
});

/* --------- 放置後のコンテキスト無効化・タイムアウト再試行・孤立検出 --------- */

function clickBadgeWithError(context, thrown) {
    const listeners = {};
    const badge = {
        _metadata: { parameters: 'steps: 20' },
        _originalUrl: 'https://example.test/a.png',
        _mediaType: 'image',
        _postId: '',
        textContent: 'View Metadata',
        dataset: {},
        setAttribute(name, value) { this.dataset[name] = value; },
        removeAttribute(name) { delete this.dataset[name]; },
        addEventListener: (type, handler) => { listeners[type] = handler; },
    };
    let ensured = 0;
    context.ensureLazyUiModule = async () => { ensured += 1; throw thrown; };
    context.attachBadgeClickHandler(badge);
    return { badge, ensured: () => ensured, click: () => listeners.click({ preventDefault() {}, stopPropagation() {} }) };
}

test('an invalidated extension context asks for a page reload with a reason code', async () => {
    const { context, created } = loadBadgeController();
    const invalidated = new Error('Extension context invalidated');
    invalidated.code = 'transient-extension-context';
    const { click } = clickBadgeWithError(context, invalidated);
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /Reload the page to reconnect the extension/);
    assert.match(notices[0].textContent, /\(E-CONTEXT\)$/);
});

test('a timeout failure carries its own reason code', async () => {
    const { context, created } = loadBadgeController();
    const timeout = new Error('Lazy module injection failed');
    timeout.code = 'lazy-module-injection-timeout';
    const { click } = clickBadgeWithError(context, timeout);
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /\(E-TIMEOUT\)$/);
});

test('an orphaned resident script is detected before asking for the UI module', async () => {
    const { context, created } = loadBadgeController();
    context.isExtensionContextOrphaned = () => true;
    const { ensured, click } = clickBadgeWithError(context, new Error('should not be used'));
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ensured(), 0, 'the injection request is skipped');
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /\(E-CONTEXT\)$/);
});

test('a user-initiated timeout is retried once and can still succeed', async () => {
    const context = loadRuntime();
    let sends = 0;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: () => {
            sends += 1;
            if (sends === 1) return new Promise(() => {});
            return Promise.resolve({ success: true });
        },
        isReady: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
        requestTimeoutMs: 5,
    });
    const result = await client.ensure({ userInitiated: true });
    assert.equal(result.success, true);
    assert.equal(sends, 2, 'the timed-out request is retried once');
});

test('a user-initiated timeout stops after one retry', async () => {
    const context = loadRuntime();
    let sends = 0;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: () => { sends += 1; return new Promise(() => {}); },
        isReady: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
        requestTimeoutMs: 5,
    });
    await assert.rejects(client.ensure({ userInitiated: true }), error => error.code === 'lazy-module-injection-timeout');
    assert.equal(sends, 2, 'retried exactly once');
});

test('an automatic timeout is not retried', async () => {
    const context = loadRuntime();
    let sends = 0;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: () => { sends += 1; return new Promise(() => {}); },
        isReady: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
        requestTimeoutMs: 5,
    });
    await assert.rejects(client.ensure(), /Lazy module injection failed/);
    assert.equal(sends, 1);
});

test('a ready flag without the module body is not treated as loaded', async () => {
    const context = loadRuntime();
    let sends = 0;
    let notReady = 0;
    // 再注入で実体（createModal 相当）が現れる形にする。
    let body = false;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: async () => { sends += 1; body = true; return { success: true }; },
        isReady: () => true,
        isModuleUsable: () => body,
        markNotReady: () => { notReady += 1; },
        getUrl: () => 'https://example.test/page',
        now: () => 0,
    });
    const result = await client.ensure();
    assert.equal(result.success, true);
    assert.equal(sends, 1, 'the module is injected again when only the flag is set');
    assert.equal(notReady, 1);
    assert.equal(client.isLoaded(), true);
});

test('a success response without the module body is reported as a failure', async () => {
    const context = loadRuntime();
    let sends = 0;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: async () => { sends += 1; return { success: true }; },
        isReady: () => false,
        isModuleUsable: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
    });
    await assert.rejects(client.ensure(), error => error.code === 'lazy-module-injection-failed');
    assert.equal(client.isLoaded(), false);
});

test('orphan detection keeps Brave contexts valid and flags invalidated ones', () => {
    const start = contentSource.indexOf('function isExtensionContextOrphaned() {');
    assert.ok(start > 0);
    let depth = 0;
    let end = start;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') { depth -= 1; if (depth === 0) { end = index + 1; break; } }
    }
    const helperStart = contentSource.indexOf('function getExtensionMessageErrorText(error) {');
    const helper = contentSource.slice(helperStart, contentSource.indexOf('\n}', helperStart) + 2);
    const patternStart = contentSource.indexOf('const ORPHANED_CONTEXT_ERROR_PATTERNS');
    const patterns = contentSource.slice(patternStart, contentSource.indexOf(']);', patternStart) + 3);
    const source = `${patterns}\n${helper}\n${contentSource.slice(start, end)}\nglobalThis.__orphaned = isExtensionContextOrphaned;`;
    const run = chrome => {
        const ctx = { chrome, Error };
        vm.createContext(ctx);
        vm.runInContext(source, ctx);
        return ctx.__orphaned();
    };
    // Brave: runtime.id は undefined でも有効（getManifest が同期で返る）。
    assert.equal(run({ runtime: { id: undefined, sendMessage: () => {}, getManifest: () => ({ version: '2.0.2' }) } }), false);
    // Chrome の有効なコンテキスト（id あり）。
    assert.equal(run({ runtime: { id: 'abcdef', sendMessage: () => {} } }), false);
    // 無効化: id が消え、同期 API が投げる。
    assert.equal(run({
        runtime: {
            id: undefined,
            sendMessage: () => {},
            getManifest: () => { throw new Error('Extension context invalidated'); },
        },
    }), true);
    // runtime 自体が消えた場合。
    assert.equal(run(undefined), true);
});

/* ------------- 再試行中の並行クリック・相乗り・孤立時の既存実体（P2） ------------- */

function badgeClickHarness(context, { ensure } = {}) {
    const listeners = {};
    const badge = {
        _metadata: { parameters: 'steps: 20' },
        _originalUrl: 'https://example.test/a.png',
        _mediaType: 'image',
        _postId: '',
        textContent: 'View Metadata',
        dataset: {},
        setAttribute(name, value) { this.dataset[name] = value; },
        removeAttribute(name) { delete this.dataset[name]; },
        addEventListener: (type, handler) => { listeners[type] = handler; },
    };
    if (ensure) context.ensureLazyUiModule = ensure;
    context.attachBadgeClickHandler(badge);
    return { badge, click: () => listeners.click({ preventDefault() {}, stopPropagation() {} }) };
}

test('a re-click during a retrying injection does not run a second modal creation', async () => {
    const { context, timers } = loadBadgeController();
    let ensures = 0;
    let resolveEnsure;
    let modalCalls = 0;
    context.ensureLazyUiModule = () => {
        ensures += 1;
        return new Promise((resolve) => { resolveEnsure = resolve; });
    };
    const { badge, click } = badgeClickHarness(context);
    const first = click();
    await new Promise(resolve => setImmediate(resolve));
    // watchdog は 1 回の注入タイムアウト＋再試行（2×8 秒）より長く待つ。
    assert.ok(timers.some(timer => timer.ms >= 16000), 'the watchdog covers the retry window');
    click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ensures, 1, 'the second click does not start another injection');
    assert.equal(modalCalls, 0, 'no modal creation while the injection is pending');
    context.createModal = async () => {
        modalCalls += 1;
        return { appendChild() {}, classList: { add() {} } };
    };
    resolveEnsure({ success: true });
    await first;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(modalCalls, 1, 'only one modal creation runs');
    assert.equal(badge._modalCreationInFlight, false);
});

test('a late completion of a timed-out click does not clear the guard of a newer click', async () => {
    const { context, timers } = loadBadgeController();
    const resolvers = [];
    context.ensureLazyUiModule = () => new Promise((resolve) => { resolvers.push(resolve); });
    context.__aiMetaViewerModalWatchdogMs = 50;
    const { badge, click } = badgeClickHarness(context);
    void click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge._modalCreationInFlight, true);
    // ウォッチドッグが発火してガードを解放する。
    timers.find(timer => timer.ms === 50).fn();
    assert.equal(badge._modalCreationInFlight, false, 'the next click is accepted');
    // 2 回目のクリックが始まる。
    const second = click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge._modalCreationInFlight, true, 'the second click holds the guard');
    // 1 回目が遅れて完了しても、2 回目のガードは落とさない。
    resolvers[0]({ success: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge._modalCreationInFlight, true, 'the first completion does not release the guard');
    resolvers[1]({ success: true });
    await second;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge._modalCreationInFlight, false);
});

test('a user click joining an automatic timeout retries once and succeeds', async () => {
    const context = loadRuntime();
    let sends = 0;
    let mode = 'hang';
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: () => {
            sends += 1;
            if (sends === 1) return new Promise(() => {});
            mode = 'ok';
            return Promise.resolve({ success: true });
        },
        isReady: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
        requestTimeoutMs: 5,
    });
    // ホバー等の自動要求が先行する。
    const auto = client.ensure();
    auto.catch(() => {});
    // 自動要求に相乗りするユーザー起点の ensure。
    const joined = client.ensure({ userInitiated: true });
    const result = await joined;
    assert.equal(result.success, true);
    assert.equal(sends, 2, 'the joined user request is retried once after the timeout');
    await assert.rejects(auto, error => error.code === 'lazy-module-injection-timeout');
    assert.equal(mode, 'ok');
});

test('two user requests joining one hanging request both succeed on retry', async () => {
    const context = loadRuntime();
    let sends = 0;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: () => {
            sends += 1;
            if (sends === 1) return new Promise(() => {});
            return Promise.resolve({ success: true });
        },
        isReady: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
        requestTimeoutMs: 5,
    });
    const first = client.ensure({ userInitiated: true });
    const second = client.ensure({ userInitiated: true });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.success, true);
    assert.equal(b.success, true);
    // 最初の 1 回 + 再試行 1 回（2 つ目の相乗りは同じ再試行を共有する）。
    assert.equal(sends, 2, 'the retry is shared by both joined requests');
});

test('a user click joining an automatic failure is not counted towards the automatic budget', async () => {
    const context = loadRuntime();
    let resolveSend;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: () => new Promise((resolve) => { resolveSend = resolve; }),
        isReady: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
        requestTimeoutMs: 5000,
    });
    // 自動要求が先行し、ユーザー操作がそれに相乗りする。
    const auto = client.ensure().catch(() => {});
    const joined = client.ensure({ userInitiated: true }).catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    resolveSend({ success: false });
    await joined;
    await auto;
    // 相乗りしたユーザー操作の失敗は自動側の失敗回数に数えない。
    assert.equal(client.failureCount(), 0);
});

test('an orphaned context still opens the modal when the module body exists', async () => {
    const { context, created, appended } = loadBadgeController();
    context.isExtensionContextOrphaned = () => true;
    const modal = { id: 'modal-node', appendChild() {}, classList: { add() {} } };
    context.createModal = async () => modal;
    let ensures = 0;
    const { badge, click } = badgeClickHarness(context, {
        ensure: async () => { ensures += 1; return { success: true }; },
    });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ensures, 0, 'no injection request is sent');
    assert.ok(appended.includes(modal), 'the modal is appended to the page');
    assert.equal(created.filter(node => node.className === 'ai-meta-resident-notice').length, 0, 'no error notice');
    assert.equal(badge._modalCreationInFlight, false);
});

test('an orphaned context without the module body guides a reload', async () => {
    const { context, created } = loadBadgeController();
    context.isExtensionContextOrphaned = () => true;
    let ensures = 0;
    const { click } = badgeClickHarness(context, {
        ensure: async () => { ensures += 1; return { success: true }; },
    });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ensures, 0, 'the injection request is not sent');
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /\(E-CONTEXT\)$/);
});

/* ---------------- 一過性エラーの切り分け・理由保持・孤立判定の境界（P3） */

test('a service worker transient error suggests retrying instead of a reload', async () => {
    const { context, created } = loadBadgeController();
    const transient = new Error('Could not establish connection. Receiving end does not exist.');
    transient.code = 'transient-extension-context';
    const { click } = badgeClickHarness(context, { ensure: async () => { throw transient; } });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /\(E-RETRY\)$/);
    assert.equal(/Reload the page/.test(notices[0].textContent), false);
});

test('the injection failure reason from the background is preserved', async () => {
    const context = loadRuntime();
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: async () => ({ success: false, error: 'navigation-mismatch' }),
        isReady: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
    });
    await assert.rejects(client.ensure(), error => error.code === 'lazy-module-injection-failed' && error.reason === 'navigation-mismatch');
});

test('orphan detection treats a missing or empty runtime id as usable without probing', () => {
    const start = contentSource.indexOf('function isExtensionContextOrphaned() {');
    let depth = 0;
    let end = start;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') { depth -= 1; if (depth === 0) { end = index + 1; break; } }
    }
    const patternStart = contentSource.indexOf('const ORPHANED_CONTEXT_ERROR_PATTERNS');
    const patterns = contentSource.slice(patternStart, contentSource.indexOf(']);', patternStart) + 3);
    const helperStart = contentSource.indexOf('function getExtensionMessageErrorText(error) {');
    const helper = contentSource.slice(helperStart, contentSource.indexOf('\n}', helperStart) + 2);
    const source = `${patterns}\n${helper}\n${contentSource.slice(start, end)}\nglobalThis.__orphaned = isExtensionContextOrphaned;`;
    const run = chrome => {
        const ctx = { chrome, Error };
        vm.createContext(ctx);
        vm.runInContext(source, ctx);
        return ctx.__orphaned();
    };
    let probed = 0;
    // id が null・空文字なら、getManifest を呼ばずに非孤立とする。
    assert.equal(run({ runtime: { id: null, sendMessage: () => {}, getManifest: () => { probed += 1; return {}; } } }), false);
    assert.equal(run({ runtime: { id: '', sendMessage: () => {}, getManifest: () => { probed += 1; return {}; } } }), false);
    assert.equal(probed, 0, 'the probe is not run for null/empty ids');
    // 無効化パターンに一致しない例外では孤立としない。
    assert.equal(run({
        runtime: {
            id: undefined,
            sendMessage: () => {},
            getManifest: () => { throw new Error('something else went wrong'); },
        },
    }), false);
});

test('the reload guidance stays visible longer than a normal failure', async () => {
    const { context, timers } = loadBadgeController();
    const invalidated = new Error('Extension context invalidated');
    invalidated.code = 'transient-extension-context';
    const { click } = badgeClickHarness(context, { ensure: async () => { throw invalidated; } });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const noticeTimers = timers.filter(timer => timer.ms >= 4000);
    assert.ok(noticeTimers.some(timer => timer.ms === 10000), 'the E-CONTEXT notice has a longer lifetime');
    assert.equal(context.showErrorNotification, undefined, 'the resident notice path is used');
});

test('the retry option cannot be disabled from outside through ensure options', async () => {
    const context = loadRuntime();
    let sends = 0;
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: () => { sends += 1; return new Promise(() => {}); },
        isReady: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
        requestTimeoutMs: 5,
    });
    // 外部から attempt を渡しても再試行は無効化されない（内部専用にした）。
    await assert.rejects(client.ensure({ userInitiated: true, attempt: 1 }), error => error.code === 'lazy-module-injection-timeout');
    assert.equal(sends, 2, 'the user-initiated retry still happens');
});

test('isLoaded reports false when the flag is set but the body is missing', async () => {
    const context = loadRuntime();
    const client = context.createLazyModuleClient({
        moduleName: 'ui',
        sendMessage: async () => ({ success: true }),
        isReady: () => true,
        isModuleUsable: () => false,
        getUrl: () => 'https://example.test/page',
        now: () => 0,
    });
    assert.equal(client.isLoaded(), false);
});

test('a generic failure is reported with the UI reason code', async () => {
    const { context, created } = loadBadgeController();
    const { click } = badgeClickHarness(context, {
        ensure: async () => { throw new Error('unexpected'); },
    });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /\(E-UI\)$/);
});

test('the UI notification receives the reason-coded message', async () => {
    const { context } = loadBadgeController();
    const notified = [];
    context.showErrorNotification = (message, durationMs) => notified.push({ message, durationMs });
    context.ensureLazyUiModule = async () => { throw new Error('injection failed'); };
    const { click } = badgeClickHarness(context);
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(notified.length, 1);
    assert.match(notified[0].message, /Could not open the metadata window\. \(E-UI\)$/);
});

/* ----------- 一過性エラーの種別保持、失敗理由の消費、非孤立時の修復（r2） ----------- */

function loadTransientHarness(lastErrorMessage) {
    const patternsStart = contentSource.indexOf('const TRANSIENT_EXTENSION_CONTEXT_ERROR_CODE');
    const patternsEnd = contentSource.indexOf('function setSafeContentField', patternsStart);
    const sendStart = contentSource.indexOf('async function sendMessageToBrave(message) {');
    let depth = 0;
    let sendEnd = sendStart;
    for (let index = contentSource.indexOf('{', sendStart); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') { depth -= 1; if (depth === 0) { sendEnd = index + 1; break; } }
    }
    const source = `${contentSource.slice(patternsStart, patternsEnd)}\n${contentSource.slice(sendStart, sendEnd)}`;
    const chrome = {
        runtime: {
            sendMessage: (message, callback) => {
                chrome.runtime.lastError = { message: lastErrorMessage };
                callback(undefined);
                chrome.runtime.lastError = null;
            },
            lastError: null,
        },
    };
    const ctx = { chrome, Error, Promise, debugLog: () => {} };
    vm.createContext(ctx);
    vm.runInContext(source, ctx);
    return ctx;
}

test('a receiving-end lastError becomes a retry hint, not a reload prompt', async () => {
    const transient = loadTransientHarness('Could not establish connection. Receiving end does not exist.');
    const error = await transient.sendMessageToBrave({ action: 'ensureModule' }).catch(caught => caught);
    assert.equal(error.code, 'transient-extension-context', 'the existing code is kept');
    assert.equal(error.transientKind, 'service-worker');

    const { context, created } = loadBadgeController();
    const { click } = badgeClickHarness(context, { ensure: async () => { throw error; } });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /\(E-RETRY\)$/);
});

test('an invalidated lastError still guides a reload end to end', async () => {
    const transient = loadTransientHarness('Extension context invalidated.');
    const error = await transient.sendMessageToBrave({ action: 'ensureModule' }).catch(caught => caught);
    assert.equal(error.code, 'transient-extension-context');
    assert.equal(error.transientKind, 'invalidated');

    const { context, created } = loadBadgeController();
    const { click } = badgeClickHarness(context, { ensure: async () => { throw error; } });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /\(E-CONTEXT\)$/);
});

test('an injection failure reason from the background is surfaced in the notice and log', async () => {
    const { context, created } = loadBadgeController();
    const logged = [];
    context.debugLog = (...args) => logged.push(args);
    const failure = new Error('Lazy module injection failed');
    failure.code = 'lazy-module-injection-failed';
    failure.reason = 'style-injection-failed';
    const { click } = badgeClickHarness(context, { ensure: async () => { throw failure; } });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].textContent, /\(E-RETRY\)$/);
    const modalLog = logged.find(args => args[0] === '[AI Meta Viewer] Modal open failed.');
    assert.ok(modalLog, 'the failure is logged');
    assert.equal(modalLog[1].reason, 'E-RETRY');
    assert.equal(modalLog[1].cause, 'style-injection-failed');
});

test('an unusable module response suggests a retry', async () => {
    const { context, created } = loadBadgeController();
    const failure = new Error('Lazy module injection failed');
    failure.code = 'lazy-module-injection-failed';
    failure.reason = 'not-usable';
    const { click } = badgeClickHarness(context, { ensure: async () => { throw failure; } });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    const notices = created.filter(node => node.className === 'ai-meta-resident-notice');
    assert.match(notices[0].textContent, /\(E-RETRY\)$/);
});

test('an existing module body still goes through ensure when the context is valid', async () => {
    const { context } = loadBadgeController();
    context.isExtensionContextOrphaned = () => false;
    let ensures = 0;
    context.ensureLazyUiModule = async () => { ensures += 1; return { success: true }; };
    context.createModal = async () => ({ appendChild() {}, classList: { add() {} } });
    const { click } = badgeClickHarness(context);
    await click();
    await new Promise(resolve => setImmediate(resolve));
    // 注入済みでも ensure を通す（style 注入失敗などから修復できる）。
    assert.equal(ensures, 1);
});

test('the reload guidance duration is passed to the UI notification as well', async () => {
    const { context } = loadBadgeController();
    const notified = [];
    context.showErrorNotification = (message, durationMs) => notified.push({ message, durationMs });
    const invalidated = new Error('Extension context invalidated');
    invalidated.code = 'transient-extension-context';
    invalidated.transientKind = 'invalidated';
    const { click } = badgeClickHarness(context, { ensure: async () => { throw invalidated; } });
    await click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(notified.length, 1);
    assert.match(notified[0].message, /\(E-CONTEXT\)$/);
    assert.equal(notified[0].durationMs, 10000);
});

test('orphan detection does not treat an unrelated thrown error as orphaned', () => {
    const start = contentSource.indexOf('function isExtensionContextOrphaned() {');
    let depth = 0;
    let end = start;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') { depth -= 1; if (depth === 0) { end = index + 1; break; } }
    }
    const helperStart = contentSource.indexOf('function getExtensionMessageErrorText(error) {');
    const helper = contentSource.slice(helperStart, contentSource.indexOf('\n}', helperStart) + 2);
    const patternStart = contentSource.indexOf('const ORPHANED_CONTEXT_ERROR_PATTERNS');
    const patterns = contentSource.slice(patternStart, contentSource.indexOf(']);', patternStart) + 3);
    const source = `${patterns}\n${helper}\n${contentSource.slice(start, end)}\nglobalThis.__orphaned = isExtensionContextOrphaned;`;
    // chrome.runtime へのアクセス自体が無関係な例外を投げる場合。
    const ctx = {
        chrome: {
            get runtime() { throw new Error('boom'); },
        },
        Error,
    };
    vm.createContext(ctx);
    vm.runInContext(source, ctx);
    assert.equal(ctx.__orphaned(), false);
});
