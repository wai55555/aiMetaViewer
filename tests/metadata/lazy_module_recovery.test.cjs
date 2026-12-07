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
        requestTimeoutMs: 8000,
    });

    const pending = client.ensure().catch(() => {});
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sendCount, 1);
    // 同じ要求はまだ共有される（期限内）。
    clock += 1000;
    client.ensure().catch(() => {});
    assert.equal(sendCount, 1, 'a live request is still shared');

    // 期限を超えたら、タイマーの発火を待たずに棚卸しで切り離す。
    clock += 8000;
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
    assert.match(badgeSource, /function showResidentNotification\(message\)/);
    assert.match(stylesSource, /\.ai-meta-resident-notice \{/);
    assert.match(badgeSource, /if \(typeof window\.showErrorNotification === 'function'\) \{/);
    assert.match(badgeSource, /showResidentNotification\('Could not open the metadata window\.'\);/);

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

test('the frame URL probe does not touch the page state before the match', () => {
    const probeIndex = backgroundSource.indexOf('const urlProbe = await chrome.scripting.executeScript');
    const mismatchIndex = backgroundSource.indexOf('probedUrl !== expectedUrl');
    const stateWriteIndex = backgroundSource.indexOf('window.__aiMetaViewerAbortUiModule = false;');
    assert.ok(probeIndex > 0 && mismatchIndex > probeIndex && stateWriteIndex > mismatchIndex,
        'the state write happens only after the URL match');
    const probeSource = backgroundSource.slice(probeIndex, mismatchIndex);
    assert.equal(probeSource.includes('__aiMetaViewerUiModuleReady'), false, 'the probe only reads the URL');
    assert.equal(probeSource.includes('__aiMetaViewerExpectedLazyUrl'), false, 'the probe does not write expected URL');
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
