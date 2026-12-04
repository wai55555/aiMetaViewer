/*
 * コンソール出力は「デバッグログを有効化」しているときだけ。
 *
 * これまで一部の経路（パーサのフォールバック、Service Worker 側の診断受け口）が
 * 設定を見ずに console.log を出していた。拡張のログはすべて debugMode に従う。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const extensionDir = path.join(REPO, 'extension');
const adaptersSource = fs.readFileSync(path.join(extensionDir, 'adapters.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const parserSource = fs.readFileSync(path.join(extensionDir, 'parser.js'), 'utf8');
const uiSource = fs.readFileSync(path.join(extensionDir, 'ui.js'), 'utf8');

/** adapters.js を読み、console.log を収集する */
function loadAdapters({ debugMode }) {
    const lines = [];
    const context = {
        console: { log: (...args) => lines.push(args.map(value => typeof value === 'object' ? JSON.stringify(value) : String(value)).join(' ')) },
        URL,
        URLSearchParams,
        WeakMap,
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
        Math,
        setTimeout: (callback) => setTimeout(callback, 0),
        clearTimeout,
        fetch: async () => ({ ok: true, status: 200, json: async () => [], text: async () => '' }),
        sessionStorage: (() => {
            const store = new Map();
            return { getItem: key => (store.has(key) ? store.get(key) : null), setItem: (key, value) => store.set(key, String(value)) };
        })(),
        location: { hostname: 'chan.sankakucomplex.com', pathname: '/ja/posts', search: '?tags=x', href: 'https://chan.sankakucomplex.com/ja/posts?tags=x', origin: 'https://chan.sankakucomplex.com' },
        document: { title: '', getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, addEventListener: () => {} },
    };
    context.window = context;
    context.settings = { debugMode };
    vm.createContext(context);
    vm.runInContext(adaptersSource, context, { filename: 'adapters.js' });
    return { context, lines };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 30));

test('adapters.js stays silent when debug logging is off', async () => {
    const { lines } = loadAdapters({ debugMode: false });
    await flush();
    assert.deepEqual(lines, [], 'no console output at all');
});

test('adapters.js announces itself when debug logging is on', async () => {
    const { lines } = loadAdapters({ debugMode: true });
    await flush();
    assert.equal(lines.length, 1, 'exactly one announcement line');
    assert.match(lines[0], /adapters\.js loaded/);
});

test('the parser has no unconditional console fallback', () => {
    assert.equal(/else \{\s*console\.log/.test(parserSource), false);
    assert.equal(/console\.log\(`\[AI Meta Viewer\] extractMetadata/.test(parserSource), false);
});

test('the service worker only relays adapter diagnostics with debug logging on', () => {
    const index = backgroundSource.indexOf("request.action === 'adapterDiagnostics'");
    assert.ok(index > 0);
    const block = backgroundSource.slice(index, index + 300);
    assert.match(block, /if \(settings\?\.debugMode !== true\) \{/);
    assert.match(block, /return false;/);
});

test('adapter logging is decided in one place', () => {
    assert.match(adaptersSource, /function mediaBoardDebugEnabled\(\)/);
    assert.match(adaptersSource, /if \(!mediaBoardDebugEnabled\(\)\) return;/);
    // 設定が分かった時点でデバッグ無効ならポーリングをやめる。
    assert.match(adaptersSource, /window\.settings\.debugMode !== true\) \{[\s\S]{0,80}return;/);
});

test('the local-page DOM log is gated by debugMode and the file scheme', () => {
    // content.js の window.debugLog を実際に動かし、DOM へ出す条件を確かめる。
    const source = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
    const start = source.indexOf('window.debugLog = function (...args) {');
    const end = source.indexOf('\n};', start);
    assert.ok(start > 0 && end > start, 'window.debugLog is defined in content.js');
    const body = source.slice(start, end + 3);

    function run({ debugMode, ready = true, protocol = 'file:' }) {
        const appended = [];
        const makeNode = (tag) => ({
            tagName: tag,
            children: [],
            style: {},
            textContent: '',
            scrollTop: 0,
            scrollHeight: 0,
            appendChild(child) { this.children.push(child); child.parent = this; return child; },
            removeChild(child) { this.children = this.children.filter(node => node !== child); return child; },
            get firstChild() { return this.children[0] || null; },
        });
        const document = {
            body: makeNode('body'),
            createElement: tag => makeNode(tag),
        };
        const context = vm.createContext({
            console,
            document,
            Date,
            window: { settings: { debugMode }, location: { protocol } },
            contentSettingsReady: ready,
            debugLogContainer: null,
            MAX_DEBUG_LOGS: 20,
            baseDebugLog: () => {},
            toSafeContentDiagnostic: () => ({ redacted: false }),
            formatSafeContentDiagnostic: () => 'diagnostic',
        });
        vm.runInContext(body, context, { filename: 'content-debug-log.js' });
        context.window.debugLog('x');
        const container = context.debugLogContainer;
        void appended;
        return { container, body: document.body };
    }

    // debugMode が true で file:// のときだけ DOM に出す。
    const shown = run({ debugMode: true });
    assert.ok(shown.container, 'the debug container is created');
    assert.equal(shown.body.children.includes(shown.container), true);
    assert.equal(shown.container.children.length, 1, 'the entry is appended');

    assert.equal(run({ debugMode: false }).container, null, 'no container without debugMode');
    assert.equal(run({ debugMode: true, protocol: 'https:' }).container, null, 'no container outside file://');
    assert.equal(run({ debugMode: true, ready: false }).container, null, 'no container before the settings load');
});

test('the video analysis path reports what it found, behind the same gate', () => {
    assert.match(uiSource, /function videoDebug\(message, detail\)/);
    assert.match(uiSource, /if \(!window\.settings \|\| window\.settings\.debugMode !== true\) return;/);
    assert.match(uiSource, /videoDebug\('analysis start'/);
    assert.match(uiSource, /videoDebug\('analysis resolved'/);
    assert.match(uiSource, /videoDebug\('analysis empty'/);
});
