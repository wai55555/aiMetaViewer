/*
 * ホスト冷却通知の表示制御。
 *
 * 冷却明けの再試行で再び冷却に入るたびに通知が出し直され、画面右下に残り続ける
 * 問題への対策。ここでは通知の表示だけを対象に、
 *  - 同一ページ内で同一ホストの通知は一度だけ
 *  - 表示は最大10秒（残り時間が短ければ従来どおり冷却解除で消す）
 *  - 閉じるボタンで即座に消え、閉じた後も再表示しない
 * を固定する。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');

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
    const node = {
        tagName,
        id: '',
        className: '',
        type: '',
        style: {},
        dataset: {},
        attributes: {},
        children: [],
        parentNode: null,
        _textContent: '',
        get textContent() { return this._textContent; },
        set textContent(value) {
            this._textContent = String(value);
            this.children = [];
        },
        setAttribute(name, value) { this.attributes[name] = value; },
        appendChild(child) {
            child.parentNode = this;
            this.children.push(child);
            if (child.id) document._nodesById.set(child.id, child);
            return child;
        },
        removeChild(child) {
            const index = this.children.indexOf(child);
            if (index >= 0) this.children.splice(index, 1);
            child.parentNode = null;
            if (child.id && document._nodesById.get(child.id) === child) {
                document._nodesById.delete(child.id);
            }
            return child;
        },
        addEventListener(type, handler) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(handler);
        },
        dispatch(type, event = {}) {
            for (const handler of listeners.get(type) || []) handler(event);
        },
    };
    return node;
}

function sliceContentFunction(name) {
    const start = contentSource.indexOf(`function ${name}(`);
    assert.ok(start > 0, `${name} exists in content.js`);
    let depth = 0;
    for (let index = contentSource.indexOf('{', start); index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') {
            depth -= 1;
            if (depth === 0) return contentSource.slice(start, index + 1);
        }
    }
    throw new Error(`${name} unclosed`);
}

function loadNoticeApi() {
    const document = {
        _nodesById: new Map(),
        _created: [],
        getElementById(id) { return this._nodesById.get(id) || null; },
        createElement(tagName) {
            const node = createNode(tagName, this);
            this._created.push(node);
            return node;
        },
    };
    document.body = createNode('body', document);

    const timers = [];
    const cleared = [];
    let now = 1_000_000;
    const context = {
        document,
        Date: { now: () => now },
        setTimeout(fn, ms) {
            const id = timers.length + 1;
            timers.push({ id, fn, ms, cleared: false });
            return id;
        },
        clearTimeout(id) {
            const timer = timers.find(item => item.id === id);
            if (timer) timer.cleared = true;
            cleared.push(id);
        },
        Set,
        String,
        Number,
        Math,
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(
        [
            sliceUiFunction('showHostCooldownNotice'),
            sliceUiFunction('hideHostCooldownNotice'),
        ].join('\n') + '\nglobalThis.__noticeApi = { showHostCooldownNotice, hideHostCooldownNotice };',
        context,
        { filename: 'ui-host-cooldown-notice.js' },
    );
    return {
        api: context.__noticeApi,
        document,
        timers,
        cleared,
        setNow(value) { now = value; },
        runTimer(index) {
            const timer = timers[index];
            if (timer && !timer.cleared) timer.fn();
        },
    };
}

function loadContentNoticeBridge() {
    const calls = { show: [], hide: [], hideOptions: [] };
    let releaseUi = () => {};
    let uiReady = Promise.resolve();
    const context = {
        window: {
            showHostCooldownNotice(host, retryAfterMs, options) {
                calls.show.push({ host, retryAfterMs, options });
            },
            hideHostCooldownNotice(host, options) {
                calls.hide.push(host);
                calls.hideOptions.push(options);
            },
        },
        Promise,
        String,
        Number,
        Date,
        console,
        hostCooldownStartedHosts: new Map(),
        ensureLazyUiModule() { return uiReady; },
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(
        [
            sliceContentFunction('showHostCooldownNotice'),
            sliceContentFunction('hideHostCooldownNotice'),
            sliceContentFunction('hideAllHostCooldownNotices'),
        ].join('\n') + '\nglobalThis.__contentNoticeBridge = { showHostCooldownNotice, hideHostCooldownNotice, hideAllHostCooldownNotices };',
        context,
        { filename: 'content-host-cooldown-bridge.js' },
    );
    return {
        api: context.__contentNoticeBridge,
        calls,
        startedHosts: context.hostCooldownStartedHosts,
        deferUi() {
            uiReady = new Promise(resolve => { releaseUi = resolve; });
        },
        releaseUi() { releaseUi(); },
    };
}

test('the same host notice is shown only once per page even after cooldown restarts', () => {
    const { api, document, timers } = loadNoticeApi();
    api.showHostCooldownNotice('www.sega.jp', 60_000);
    const first = document.getElementById('ai-meta-host-cooldown-notice');
    assert.ok(first, 'the first cooldown shows a notice');
    assert.equal(timers.length, 1);

    api.hideHostCooldownNotice('www.sega.jp');
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null, 'cooldown clear hides it');

    api.showHostCooldownNotice('www.sega.jp', 60_000);
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null,
        'a later cooldown for the same host does not show the notice again');
    assert.equal(document._created.filter(node => node.id === 'ai-meta-host-cooldown-notice').length, 1,
        'no replacement notice is created');
    assert.equal(timers.length, 1, 'no new display timer is scheduled');
});

test('the notice disappears at 10 seconds at the latest, and earlier when the cooldown ends', () => {
    const { api, document, timers } = loadNoticeApi();
    api.showHostCooldownNotice('www.sega.jp', 60_000);
    assert.equal(timers[0].ms, 10_000, 'long cooldowns cap the notice display at 10 seconds');
    timers[0].fn();
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null,
        'the notice is removed after the capped display time');

    api.showHostCooldownNotice('cdn.example.test', 4_000);
    assert.equal(timers.length, 2);
    assert.equal(timers[1].ms, 5_000, 'shorter cooldowns keep the existing end-of-cooldown timer');
    api.hideHostCooldownNotice('cdn.example.test');
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null,
        'a cleared cooldown removes the notice before its timer');
});

test('the close button removes the notice immediately and prevents re-showing for that host', () => {
    const { api, document, cleared } = loadNoticeApi();
    api.showHostCooldownNotice('www.sega.jp', 60_000);
    const notice = document.getElementById('ai-meta-host-cooldown-notice');
    const closeButton = notice.children.find(child => child.className === 'ai-meta-host-cooldown-close');
    assert.ok(closeButton, 'the notice has a close button');
    assert.equal(closeButton.textContent, '×');

    closeButton.dispatch('click', { stopPropagation() {} });
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null,
        'clicking close removes the notice immediately');
    assert.ok(cleared.length >= 1, 'the display timer is cleared when closed');

    api.showHostCooldownNotice('www.sega.jp', 60_000);
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null,
        'a closed host is not shown again on the same page');
});

test('host spelling with and without a scheme refers to the same notice', () => {
    const { api, document } = loadNoticeApi();
    api.showHostCooldownNotice('https://www.sega.jp', 60_000);
    const notice = document.getElementById('ai-meta-host-cooldown-notice');
    assert.ok(notice);
    assert.equal(notice.dataset.host, 'www.sega.jp', 'the displayed host is stored without a scheme');
    assert.match(notice.textContent, /www\.sega\.jp is temporarily rate limited/);

    api.hideHostCooldownNotice('https://www.sega.jp');
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null,
        'a scheme-bearing clear hides the scheme-less notice immediately');

    api.showHostCooldownNotice('cdn.example.test', 60_000);
    api.hideHostCooldownNotice('https://cdn.example.test');
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null,
        'the clear path matches regardless of the host spelling');
});

test('a different scheme origin does not clear the displayed notice', () => {
    const { api, document } = loadNoticeApi();
    api.showHostCooldownNotice('www.sega.jp', 60_000, { origin: 'https://www.sega.jp' });
    const notice = document.getElementById('ai-meta-host-cooldown-notice');
    assert.ok(notice);
    assert.equal(notice.dataset.origin, 'https://www.sega.jp');

    api.hideHostCooldownNotice('www.sega.jp', { origin: 'http://www.sega.jp' });
    assert.ok(document.getElementById('ai-meta-host-cooldown-notice'),
        'a clear for another scheme origin leaves the displayed notice intact');

    api.hideHostCooldownNotice('www.sega.jp', { origin: 'https://www.sega.jp' });
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null,
        'a clear for the displayed origin removes the notice');
});

test('a stale element is cleaned before the same-host suppression check', () => {
    const { api, document, timers, setNow } = loadNoticeApi();
    setNow(1_000);
    api.showHostCooldownNotice('stale.example.test', 60_000);
    assert.ok(document.getElementById('ai-meta-host-cooldown-notice'));

    // タイマーが遅延して10秒を過ぎても要素が残っている状態で同じホストが再通知する。
    setNow(12_000);
    api.showHostCooldownNotice('stale.example.test', 60_000);
    assert.equal(document.getElementById('ai-meta-host-cooldown-notice'), null,
        'the expired element is removed even though the host was already recorded');
    assert.equal(timers[0].cleared, true, 'the stale timer is cleared');
});

test('content clear calls the UI with a scheme-less host', () => {
    const { api, calls, startedHosts } = loadContentNoticeBridge();
    startedHosts.set('https://www.sega.jp', { cooldownUntil: Date.now() + 60_000, retryAfterMs: 60_000 });
    api.hideHostCooldownNotice('https://www.sega.jp');
    assert.deepEqual(calls.hide, ['www.sega.jp'],
        'the content clear path passes the same host spelling used for display');
    assert.equal(calls.hideOptions[0]?.origin, 'https://www.sega.jp',
        'the content clear path carries the origin for scheme-specific matching');
    api.hideAllHostCooldownNotices();
    assert.deepEqual(calls.hide, ['www.sega.jp', undefined], 'clear-all keeps calling without a host filter');
});

test('a delayed injection does not show a notice after the cooldown is cleared', async () => {
    const { api, calls, startedHosts, deferUi, releaseUi } = loadContentNoticeBridge();
    const host = 'https://www.sega.jp';
    startedHosts.set(host, { cooldownUntil: Date.now() + 60_000, retryAfterMs: 60_000 });
    deferUi();
    api.showHostCooldownNotice(host, 60_000);

    // UI 注入の完了前に冷却が解除された。
    startedHosts.delete(host);
    releaseUi();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.show, [], 'a cleared cooldown is not shown from the stale pending display');
});

test('a delayed injection shows the current remaining cooldown when it is still active', async () => {
    const { api, calls, startedHosts, deferUi, releaseUi } = loadContentNoticeBridge();
    const host = 'https://www.sega.jp';
    const updatedUntil = Date.now() + 4_000;
    startedHosts.set(host, { cooldownUntil: Date.now() + 60_000, retryAfterMs: 60_000 });
    deferUi();
    api.showHostCooldownNotice(host, 60_000);

    startedHosts.set(host, { cooldownUntil: updatedUntil, retryAfterMs: 4_000 });
    releaseUi();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.show.length, 1);
    assert.equal(calls.show[0].host, 'www.sega.jp');
    assert.equal(calls.show[0].options?.origin, 'https://www.sega.jp',
        'the display call carries the origin for later scheme-specific clearing');
    assert.ok(calls.show[0].retryAfterMs > 0 && calls.show[0].retryAfterMs <= 4_000,
        'the current remaining time is passed instead of the stale initial value');
});

test('a chain of hosts keeps the single notice element bounded to 10 seconds', () => {
    const { api, document, timers, setNow } = loadNoticeApi();
    setNow(1_000);
    api.showHostCooldownNotice('first.example.test', 60_000);
    assert.equal(timers[0].ms, 10_000);

    setNow(9_000);
    api.showHostCooldownNotice('second.example.test', 60_000);
    assert.ok(document.getElementById('ai-meta-host-cooldown-notice'));
    assert.equal(timers[1].ms, 2_000,
        'replacing the host keeps the remaining lifetime of the existing element');
});
