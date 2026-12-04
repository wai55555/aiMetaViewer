/*
 * バッジのクリックが「無反応のまま」残らないこと。
 *
 * 症状: モーダルが一度も開かないまま、そのページでバッジを何度クリックしても
 * 反応しなくなる（再読み込みで復帰）。原因はクリック経路に「永久に待つ」箇所が
 * あったことで、
 *  - chrome.storage のコールバックが来ない（拡張コンテキスト無効化）
 *  - 遅延注入のメッセージ応答が来ない（Service Worker 無応答）
 *  - 生成中フラグ（_modalCreationInFlight）が戻らない
 * のいずれでも同じ症状になる。ここでは上限で打ち切られることを固定する。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const extensionDir = path.join(REPO, 'extension');
const uiSource = fs.readFileSync(path.join(extensionDir, 'ui.js'), 'utf8');
const badgeSource = fs.readFileSync(path.join(extensionDir, 'badge_controller.js'), 'utf8');
const runtimeSource = fs.readFileSync(path.join(extensionDir, 'content_runtime.js'), 'utf8');

function loadUi({ storageGet }) {
    const context = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Promise,
        Map,
        Set,
        Object,
        Array,
        String,
        Number,
        Boolean,
        JSON,
        RegExp,
        Error,
        Date,
        URL,
        chrome: {
            runtime: { lastError: undefined, sendMessage: (message, callback) => callback({ success: false }) },
            storage: { sync: { get: storageGet, set: () => {} } },
        },
    };
    context.window = context;
    context.__aiMetaViewerStorageTimeoutMs = 30;
    vm.createContext(context);
    vm.runInContext(uiSource, context, { filename: 'ui.js' });
    return context;
}

test('section state loading gives up instead of hanging forever', async () => {
    // コールバックが永久に来ない storage（拡張コンテキスト無効化の再現）。
    const context = loadUi({ storageGet: () => { /* never calls back */ } });
    const started = Date.now();
    const states = await context.window.sectionStateStore.load();
    assert.ok(Date.now() - started < 1000, 'the call is bounded');
    assert.deepEqual(Object.keys(states), [], 'it falls back to the last known (empty) map');
});

test('saving section state is also bounded', async () => {
    const context = loadUi({ storageGet: () => { /* never calls back */ } });
    const result = await context.window.sectionStateStore.mergeAndSave({ positive: true });
    assert.equal(result, false, 'a stuck save reports failure instead of hanging');
});

test('the badge click releases its in-flight guard even if creation never settles', async () => {
    // 8000ms のウォッチドッグを 20ms に短縮して挙動だけを見る。
    const context = {
        console,
        setTimeout,
        clearTimeout,
        Map,
        Set,
        WeakMap,
        Promise,
        JSON,
        Object,
        Array,
        String,
        Number,
        Boolean,
        RegExp,
        Error,
        Date,
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        IntersectionObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
        chrome: {
            runtime: { onMessage: { addListener: () => {} }, sendMessage: () => {}, lastError: null },
            storage: { local: { get: () => {}, set: () => {} }, sync: { get: () => {}, set: () => {} }, onChanged: { addListener: () => {} } },
        },
        document: {
            body: { appendChild() {}, removeChild() {} },
            addEventListener: () => {},
            removeEventListener: () => {},
            createElement: () => ({ classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, appendChild() {} }),
            documentElement: { style: {} },
        },
        navigator: { userAgent: 'node' },
        location: { hostname: 'example.test', href: 'https://example.test/' },
    };
    context.window = context;
    context.__aiMetaViewerModalWatchdogMs = 20;
    vm.createContext(context);
    vm.runInContext(badgeSource, context, { filename: 'badge_controller.js' });

    // 遅延注入が永久に解決しない状態を再現する。
    context.ensureLazyUiModule = () => new Promise(() => {});
    const listeners = {};
    const badge = {
        _metadata: { parameters: 'steps: 20' },
        _originalUrl: 'https://example.test/a.png',
        _mediaType: 'image',
        _postId: '',
        addEventListener: (type, handler) => { listeners[type] = handler; },
    };
    context.attachBadgeClickHandler(badge);
    assert.equal(typeof listeners.click, 'function');

    listeners.click({ preventDefault() {}, stopPropagation() {} });
    assert.equal(badge._modalCreationInFlight, true, 'the click is in flight');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(badge._modalCreationInFlight, false, 'the guard is released by the watchdog');
});

test('the lazy module request is bounded so a silent service worker cannot hang the click', () => {
    assert.match(runtimeSource, /requestTimeoutMs: 8000/);
    assert.match(runtimeSource, /Promise\.race\(\[/);
    assert.match(uiSource, /STORAGE_CALL_TIMEOUT_MS/);
    assert.match(uiSource, /Chrome storage operation timed out/);
    assert.match(badgeSource, /__aiMetaViewerModalWatchdogMs/);
});

/*
 * メタデータ更新時にバッジ要素を作り直すと、クリックの最中に DOM から
 * 消えて操作が落ちる。同じ要素を使い回すことを固定する。
 */
test('a refreshed badge reuses the same element instead of being replaced', async () => {
    const created = [];
    const listeners = new Map();
    const makeNode = tag => {
        const node = {
            tagName: tag,
            children: [],
            style: {},
            dataset: {},
            attributes: {},
            isConnected: false,
            parentNode: null,
            _text: '',
            onclick: null,
            set className(value) { this._className = value; },
            get className() { return this._className || ''; },
            classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
            setAttribute(name, value) { this.attributes[name] = String(value); },
            getAttribute(name) { return this.attributes[name] ?? null; },
            removeAttribute(name) { delete this.attributes[name]; },
            addEventListener(type, handler) {
                const key = `${type}`;
                if (!listeners.has(this)) listeners.set(this, new Map());
                const own = listeners.get(this);
                if (!own.has(key)) own.set(key, []);
                own.get(key).push(handler);
                this._listenerCount = (this._listenerCount || 0) + 1;
            },
            removeEventListener() {},
            appendChild(child) {
                child.parentNode = this;
                child.isConnected = true;
                this.children.push(child);
                return child;
            },
            removeChild(child) {
                const index = this.children.indexOf(child);
                if (index >= 0) this.children.splice(index, 1);
                child.isConnected = false;
                return child;
            },
            remove() { if (this.parentNode) this.parentNode.removeChild(this); },
            querySelector: () => null,
            querySelectorAll: () => [],
        };
        setText(node);
        created.push(node);
        return node;
    };
    function setText(node) {
        Object.defineProperty(node, 'textContent', {
            configurable: true,
            get() { return node._text; },
            set(value) { node._text = String(value); },
        });
    }

    const body = makeNode('body');
    const element = {
        tagName: 'IMG',
        isConnected: true,
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
        closest: () => null,
    };
    const context = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Map,
        Set,
        WeakMap,
        Promise,
        JSON,
        Object,
        Array,
        String,
        Number,
        Boolean,
        RegExp,
        Error,
        Date,
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        IntersectionObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
        chrome: {
            runtime: { onMessage: { addListener: () => {} }, sendMessage: () => {}, lastError: null },
            storage: { local: { get: () => {}, set: () => {} }, sync: { get: () => {}, set: () => {} }, onChanged: { addListener: () => {} } },
        },
        document: {
            body,
            addEventListener: () => {},
            removeEventListener: () => {},
            createElement: tag => makeNode(tag),
            documentElement: { style: {} },
            elementFromPoint: () => element,
        },
        navigator: { userAgent: 'node' },
        location: { hostname: 'example.test', href: 'https://example.test/' },
    };
    context.window = context;
    context.window.innerHeight = 1000;
    context.window.innerWidth = 1000;
    context.window.getComputedStyle = () => ({ display: 'block' });
    context.window.addEventListener = () => {};
    context.window.removeEventListener = () => {};
    vm.createContext(context);
    vm.runInContext(badgeSource, context, { filename: 'badge_controller.js' });

    assert.equal(context.addBadgeToElement(element, { parameters: 'first' }, 'https://example.test/p1.png'), true);
    const firstBadge = context.processedImages.get(element).badge;
    assert.ok(firstBadge, 'the badge is created');
    assert.equal(body.children.length, 1);
    const listenersBefore = firstBadge._listenerCount;

    // 原本 URL が変わった（プレビュー → 原本）ケース。
    assert.equal(context.addBadgeToElement(element, { parameters: 'second' }, 'https://example.test/p2.png'), true);
    const secondBadge = context.processedImages.get(element).badge;
    assert.equal(secondBadge, firstBadge, 'the same element is reused');
    assert.equal(body.children.length, 1, 'nothing is detached and re-added');
    assert.equal(firstBadge._originalUrl, 'https://example.test/p2.png');
    assert.equal(firstBadge._metadata.parameters, 'second');
    assert.equal(firstBadge._listenerCount, listenersBefore, 'listeners are not duplicated');
});

/* --------------------------------------- クリックを奪わない・失敗を黙らせない */

test('the analyzing badge never swallows a click meant for the result badge', () => {
    const css = fs.readFileSync(path.join(extensionDir, 'styles.css'), 'utf8');
    // 解析中バッジは情報表示だけ。pointer-events を切らないと、同じ位置に
    // 重なった「View Metadata」のクリックを奪ってしまう。
    assert.match(css, /\.ai-meta-badge\.ai-meta-badge-analyzing \{\s*pointer-events: none;\s*\}/);
});

test('applying a result badge clears the analyzing badge for that element', () => {
    assert.match(badgeSource, /if \(typeof clearImageAnalyzingBadge === 'function'\) clearImageAnalyzingBadge\(el\);/);
    // 画像経路と要素経路の両方で片付ける。
    const calls = badgeSource.match(/clearImageAnalyzingBadge\(el\)/g) || [];
    assert.equal(calls.length >= 2, true, 'both badge paths clear it');
});

test('a failed click reports the error instead of doing nothing visible', () => {
    const context = {
        console,
        setTimeout,
        clearTimeout,
        Map,
        Set,
        WeakMap,
        Promise,
        JSON,
        Object,
        Array,
        String,
        Number,
        Boolean,
        RegExp,
        Error,
        Date,
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        IntersectionObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
        chrome: {
            runtime: { onMessage: { addListener: () => {} }, sendMessage: () => {}, lastError: null },
            storage: { local: { get: () => {}, set: () => {} }, sync: { get: () => {}, set: () => {} }, onChanged: { addListener: () => {} } },
        },
        document: {
            body: { appendChild() {}, removeChild() {} },
            addEventListener: () => {},
            removeEventListener: () => {},
            createElement: () => ({ classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, appendChild() {} }),
            documentElement: { style: {} },
        },
        navigator: { userAgent: 'node' },
        location: { hostname: 'example.test', href: 'https://example.test/' },
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(badgeSource, context, { filename: 'badge_controller.js' });

    context.ensureLazyUiModule = async () => ({ success: true });
    context.createModal = async () => { throw new Error('section build failed'); };
    const notifications = [];
    context.showErrorNotification = message => notifications.push(message);

    const listeners = {};
    const badge = {
        _metadata: { parameters: 'steps: 20' },
        _originalUrl: 'https://example.test/a.png',
        _mediaType: 'image',
        _postId: '',
        addEventListener: (type, handler) => { listeners[type] = handler; },
    };
    context.attachBadgeClickHandler(badge);
    return listeners.click({ preventDefault() {}, stopPropagation() {} })
        .then(() => new Promise(resolve => setTimeout(resolve, 10)))
        .then(() => {
            assert.equal(notifications.length, 1, 'the user is told the window could not open');
            assert.equal(badge._modalCreationInFlight, false, 'the guard is released');
        });
});

test('the modal still opens when a section cannot be built, and the reason is kept', () => {
    // 構築は個別に隔離し、失敗した内容はログと通知に残す（空のモーダルだけにしない）。
    const start = uiSource.indexOf('function buildModalModel(metadata, notify)');
    assert.ok(start > 0, 'buildModalModel is present');
    let depth = 0;
    let end = -1;
    for (let index = uiSource.indexOf('{', start); index < uiSource.length; index += 1) {
        if (uiSource[index] === '{') depth += 1;
        else if (uiSource[index] === '}') {
            depth -= 1;
            if (depth === 0) { end = index + 1; break; }
        }
    }
    assert.ok(end > start, 'buildModalModel is closed');
    const logs = [];
    const notices = [];
    const context = {
        console,
        Object,
        Array,
        String,
        Error,
        buildSections: () => { throw new Error('bad record shape'); },
        buildGrid: () => [{ key: 'Seed', value: '1' }],
        attributionLabel: () => 'ComfyUI',
        debugLog: (...args) => logs.push(args),
    };
    vm.createContext(context);
    vm.runInContext(
        `${uiSource.slice(start, end)}\nglobalThis.__build = buildModalModel;`,
        context,
        { filename: 'build-modal-model.js' }
    );
    const result = context.__build({ bad: true }, (message, type) => notices.push([message, type]));
    assert.deepEqual(Array.from(result.sectionModel), [], 'the failed part falls back to empty');
    assert.deepEqual(Array.from(result.gridRows), [{ key: 'Seed', value: '1' }], 'other parts still work');
    assert.equal(result.generatorName, 'ComfyUI');
    assert.equal(result.buildFailures.length, 1);
    assert.equal(result.buildFailures[0].label, 'sections');
    assert.equal(result.buildFailures[0].message, 'bad record shape');
    assert.equal(logs.length, 1, 'the failure is logged');
    assert.equal(notices.length, 1, 'the user is told');
});
