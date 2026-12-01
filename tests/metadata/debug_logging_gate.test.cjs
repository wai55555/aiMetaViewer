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
    // ローカルページの DOM ログも debugMode のみで出す（従来どおり）。
    assert.match(uiSource, /__aiMetaViewerStorageTimeoutMs/);
});

test('the video analysis path reports what it found, behind the same gate', () => {
    assert.match(uiSource, /function videoDebug\(message, detail\)/);
    assert.match(uiSource, /if \(!window\.settings \|\| window\.settings\.debugMode !== true\) return;/);
    assert.match(uiSource, /videoDebug\('analysis start'/);
    assert.match(uiSource, /videoDebug\('analysis resolved'/);
    assert.match(uiSource, /videoDebug\('analysis empty'/);
});
