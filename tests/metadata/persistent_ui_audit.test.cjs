/*
 * 常駐表示（通知・ステータス）の表示時間と閉じる手段。
 *
 * 消えるタイマーが無い、再表示でタイマーが延び続ける、閉じる手段が無い、
 * 自動処理だけで出続ける、といった常駐表示の問題を固定する。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
const badgeSource = fs.readFileSync(path.join(REPO, 'extension/badge_controller.js'), 'utf8');

function sliceUiFunction(name) {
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

function createNode(tagName, document) {
    const listeners = new Map();
    return {
        tagName: String(tagName).toUpperCase(),
        id: '',
        className: '',
        type: '',
        style: {},
        dataset: {},
        attributes: {},
        children: [],
        parentNode: null,
        isConnected: false,
        _textContent: '',
        get textContent() { return this._textContent; },
        set textContent(value) {
            this._textContent = String(value);
            this.children = [];
        },
        setAttribute(name, value) { this.attributes[name] = value; },
        getAttribute(name) { return this.attributes[name] ?? null; },
        removeAttribute(name) { delete this.attributes[name]; },
        appendChild(child) {
            child.parentNode = this;
            child.isConnected = true;
            this.children.push(child);
            if (child.id) document._nodesById.set(child.id, child);
            return child;
        },
        removeChild(child) {
            const index = this.children.indexOf(child);
            if (index >= 0) this.children.splice(index, 1);
            child.parentNode = null;
            child.isConnected = false;
            if (child.id && document._nodesById.get(child.id) === child) {
                document._nodesById.delete(child.id);
            }
            return child;
        },
        remove() {
            if (this.parentNode) this.parentNode.removeChild(this);
            else this.isConnected = false;
        },
        addEventListener(type, handler) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(handler);
        },
        dispatch(type, event = {}) {
            for (const handler of listeners.get(type) || []) handler(event);
        },
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    };
}

function createHarness(extraContext = {}) {
    const document = {
        _nodesById: new Map(),
        _created: [],
        getElementById(id) { return this._nodesById.get(id) || null; },
        createElement(tagName) {
            const node = createNode(tagName, this);
            this._created.push(node);
            return node;
        },
        addEventListener: () => {},
        removeEventListener: () => {},
        querySelectorAll: () => [],
        documentElement: { style: {} },
    };
    document.body = createNode('body', document);
    document.body.isConnected = true;

    const timers = [];
    const intervals = [];
    let nextTimerId = 1;
    let nextIntervalId = 1;
    const clearTimer = id => {
        const timer = timers.find(item => item.id === id);
        if (timer) timer.cleared = true;
    };
    const clearIntervalFn = id => {
        const interval = intervals.find(item => item.id === id);
        if (interval) interval.cleared = true;
    };
    const context = {
        console,
        Map, Set, WeakMap, WeakSet, Promise, JSON, Math, Object, Array,
        String, Number, Boolean, RegExp, Error, Date,
        document,
        setTimeout(fn, ms) {
            const id = nextTimerId++;
            timers.push({ id, fn, ms, cleared: false });
            return id;
        },
        clearTimeout: clearTimer,
        setInterval(fn, ms) {
            const id = nextIntervalId++;
            intervals.push({ id, fn, ms, cleared: false });
            return id;
        },
        clearInterval: clearIntervalFn,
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
        navigator: { userAgent: 'node' },
        location: { hostname: 'example.test', href: 'https://example.test/' },
        settings: { showAnalyzingBadge: true },
        ...extraContext,
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    return { context, document, timers, intervals };
}

function loadErrorNotificationApi() {
    const harness = createHarness();
    vm.runInContext(
        sliceUiFunction('showErrorNotification')
        + '\nglobalThis.__errorNoticeApi = { showErrorNotification };',
        harness.context,
        { filename: 'ui-error-notification.js' },
    );
    return harness;
}

function loadBadgeController() {
    const harness = createHarness();
    vm.runInContext(badgeSource, harness.context, { filename: 'badge_controller.js' });
    return harness;
}

test('the error notification is capped, removed without transitionend, and closed once per message', () => {
    const { context, document, timers } = loadErrorNotificationApi();
    const api = context.__errorNoticeApi;

    api.showErrorNotification('boom', 60_000);
    assert.equal(document.body.children.length, 1);
    const notification = document.body.children[0];
    assert.equal(timers[0].ms, 10_000, 'long durations are capped at 10 seconds');

    // 同じ文面の再表示は増やさない。
    api.showErrorNotification('boom', 60_000);
    assert.equal(document.body.children.length, 1);
    assert.equal(timers.length, 1, 'a duplicate message does not extend the timer');

    timers[0].fn();
    assert.equal(notification.style.opacity, '0');
    assert.equal(timers[1].ms, 500, 'a fallback removal timer is scheduled even without transitionend');
    timers[1].fn();
    assert.equal(document.body.children.length, 0, 'the element is removed without a CSS transition event');

    api.showErrorNotification('boom', 60_000);
    assert.equal(document.body.children.length, 0, 'the same message is not shown again on this page');
});

test('the error notification close button removes it immediately and suppresses repeats', () => {
    const { context, document } = loadErrorNotificationApi();
    const api = context.__errorNoticeApi;
    api.showErrorNotification('close me', 3000);
    const notification = document.body.children[0];
    const closeButton = notification.children.find(
        child => child.className === 'ai-meta-error-notification-close',
    );
    assert.ok(closeButton, 'the error notification has a close button');
    assert.equal(closeButton.textContent, '×');

    closeButton.dispatch('click', { stopPropagation() {} });
    assert.equal(document.body.children.length, 0, 'clicking close removes it immediately');

    api.showErrorNotification('close me', 3000);
    assert.equal(document.body.children.length, 0, 'a closed message is not shown again');
});

test('an explicit repeat can show the same error notification again', () => {
    const { context, document } = loadErrorNotificationApi();
    const api = context.__errorNoticeApi;
    api.showErrorNotification('retry me', 3000);
    const first = document.body.children[0];
    const closeFirst = first.children.find(
        child => child.className === 'ai-meta-error-notification-close',
    );
    closeFirst.dispatch('click', { stopPropagation() {} });
    assert.equal(document.body.children.length, 0);

    api.showErrorNotification('retry me', 3000, { allowRepeat: true });
    assert.equal(document.body.children.length, 1,
        'an explicit repeat bypasses the once-per-message suppression');
    const second = document.body.children[0];
    const closeSecond = second.children.find(
        child => child.className === 'ai-meta-error-notification-close',
    );
    closeSecond.dispatch('click', { stopPropagation() {} });
    api.showErrorNotification('retry me', 3000, { allowRepeat: true });
    assert.equal(document.body.children.length, 1,
        'each explicit repeat is shown again');
});

test('the resident notice does not extend forever and has a close button', () => {
    const { context, document, timers } = loadBadgeController();

    const first = context.showResidentNotification('resident message', 4000);
    assert.ok(first);
    assert.equal(document.body.children.length, 1);
    assert.equal(timers.filter(timer => !timer.cleared).length, 1);
    context.showResidentNotification('resident message', 4000);
    assert.equal(document.body.children.length, 1, 'the same message keeps a single notice');
    assert.equal(timers.filter(timer => !timer.cleared).length, 1,
        'a repeated message does not extend the timer');

    context.showResidentNotification('another resident message', 60_000);
    assert.equal(document.body.children.length, 1, 'a different message reuses the single slot');
    const active = timers.filter(timer => !timer.cleared);
    assert.ok(active.length >= 1);
    assert.ok(active.every(timer => timer.ms <= 10_000),
        'active display timers never exceed 10 seconds');

    const notice = document.body.children[0];
    const closeButton = notice.children.find(
        child => child.className === 'ai-meta-resident-notice-close',
    );
    assert.ok(closeButton, 'the resident notice has a close button');
    closeButton.dispatch('click', { stopPropagation() {} });
    assert.equal(document.body.children.length, 0, 'clicking close removes it immediately');

    context.showResidentNotification('another resident message', 60_000);
    assert.equal(document.body.children.length, 0, 'a closed message is not shown again');
});

test('the site status waiting notice has a 10-second cap and a close button that suppresses repeats', () => {
    const { context, document, timers } = loadBadgeController();
    const status = context.__aiMetaViewerSiteStatus;

    status.waiting(Date.now() + 90_000, 'post pages');
    assert.equal(document.body.children.length, 1);
    const element = document.body.children[0];
    assert.match(element.textContent, /retrying in 1:\d\d$/);
    const maxTimer = timers.find(timer => !timer.cleared && timer.ms > 0 && timer.ms <= 10_000);
    assert.ok(maxTimer, 'the waiting notice has a bounded display timer');

    const closeButton = element.children.find(
        child => child.className === 'ai-meta-site-status-close',
    );
    assert.ok(closeButton, 'the waiting notice has a close button');
    closeButton.dispatch('click', { stopPropagation() {} });
    assert.equal(document.body.children.length, 0, 'clicking close removes it immediately');

    status.waiting(Date.now() + 90_000, 'post pages');
    assert.equal(document.body.children.length, 0, 'the same waiting label is not shown again');
});

test('the site status waiting notice disappears after its maximum display time', () => {
    const { context, document, timers } = loadBadgeController();
    const status = context.__aiMetaViewerSiteStatus;

    status.waiting(Date.now() + 90_000, 'api');
    assert.equal(document.body.children.length, 1);
    const maxTimer = timers.find(timer => !timer.cleared && timer.ms > 0 && timer.ms <= 10_000);
    assert.ok(maxTimer);
    maxTimer.fn();
    assert.equal(document.body.children.length, 0, 'the status is removed at the display cap');

    status.waiting(Date.now() + 90_000, 'api');
    assert.equal(document.body.children.length, 0, 'the label does not reappear after the cap');
});

test('an already-expired site status wait does not consume its label', () => {
    const { context, document } = loadBadgeController();
    const status = context.__aiMetaViewerSiteStatus;
    status.waiting(Date.now() - 1, 'api');
    assert.equal(document.body.children.length, 0);
    status.waiting(Date.now() + 60_000, 'api');
    assert.equal(document.body.children.length, 1,
        'a label is not consumed by a wait that was already expired');
});

test('an expired wait for another label does not hide the active status', () => {
    const { context, document } = loadBadgeController();
    const status = context.__aiMetaViewerSiteStatus;
    status.waiting(Date.now() + 60_000, 'post pages');
    assert.equal(document.body.children.length, 1);
    status.waiting(Date.now() - 1, 'api');
    assert.equal(document.body.children.length, 1,
        'the active wait for a different label remains visible');
    assert.match(document.body.children[0].textContent, /\(post pages\)/);
});

test('the site status busy notice has a bounded display and can be closed', () => {
    const { context, document, timers } = loadBadgeController();
    const status = context.__aiMetaViewerSiteStatus;

    status.busy('resolving originals... (2)');
    assert.equal(document.body.children.length, 1);
    const maxTimer = timers.find(timer => !timer.cleared && timer.ms > 0 && timer.ms <= 10_000);
    assert.ok(maxTimer, 'the busy notice has a bounded display timer');
    const element = document.body.children[0];
    const closeButton = element.children.find(
        child => child.className === 'ai-meta-site-status-close',
    );
    assert.ok(closeButton, 'the busy notice has a close button');

    closeButton.dispatch('click', { stopPropagation() {} });
    assert.equal(document.body.children.length, 0, 'clicking close removes it immediately');
    status.busy('resolving originals... (3)');
    assert.equal(document.body.children.length, 0, 'busy does not reappear after being closed');
});
