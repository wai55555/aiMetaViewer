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
    const context = {
        document,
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
        runTimer(index) {
            const timer = timers[index];
            if (timer && !timer.cleared) timer.fn();
        },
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
