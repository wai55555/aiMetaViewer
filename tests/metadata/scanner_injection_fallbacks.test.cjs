/*
 * スキャナは「ページをスキャン」した任意のタブへ注入される。常駐の content
 * script が入っていないページ（対応ホスト一覧の外）では、その環境が用意する
 * `debugLog` / `sendMessageToBrave` / 設定が無い。無いまま実行すると最初の
 * ログ呼び出しで ReferenceError になり、スキャン全体が失敗する。
 *
 * ここでは注入される最初のファイル（scanner/utils.js）が用意する代替と、
 * 設定の読み方（保存値 → 既定値）を固定する。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const utilsSource = fs.readFileSync(path.join(REPO, 'extension/scanner/utils.js'), 'utf8');
const scannerSource = fs.readFileSync(path.join(REPO, 'extension/scanner.js'), 'utf8');
const controllerSource = fs.readFileSync(path.join(REPO, 'extension/scanner/controller.js'), 'utf8');

function loadUtils({ withHelpers = false } = {}) {
    const sent = [];
    const logs = [];
    const context = {
        console,
        Promise,
        Error,
        chrome: {
            runtime: {
                sendMessage: (message, callback) => {
                    sent.push(message);
                    callback({ success: true, message });
                },
                lastError: null,
            },
        },
    };
    if (withHelpers) {
        context.debugLog = (...args) => logs.push(args);
        context.sendMessageToBrave = (message) => Promise.resolve({ adapted: message });
    }
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(utilsSource, context, { filename: 'scanner/utils.js' });
    return { context, sent, logs };
}

test('the scanner gets a no-op debugLog on pages without the content script', () => {
    const { context } = loadUtils();
    assert.equal(typeof context.debugLog, 'function');
    assert.doesNotThrow(() => context.debugLog('[AI Meta Viewer] Scan complete: 0 candidates'));
});

test('the scanner gets a message helper that mirrors the content-script contract', async () => {
    const { context, sent } = loadUtils();
    const response = await context.sendMessageToBrave({ action: 'fetchImageMetadata', imageUrl: 'u' });
    assert.deepEqual(response, {
        success: true,
        message: { action: 'fetchImageMetadata', imageUrl: 'u' },
    });
    assert.equal(sent.length, 1);
});

test('the fallbacks are not installed when the page already provides them', async () => {
    const { context, sent, logs } = loadUtils({ withHelpers: true });
    context.debugLog('kept');
    assert.deepEqual(logs, [['kept']]);
    const response = await context.sendMessageToBrave({ action: 'x' });
    assert.deepEqual(response, { adapted: { action: 'x' } });
    assert.equal(sent.length, 0, 'the fallback is not used');
});

test('the scanner reads settings from storage when the content script is absent', () => {
    // scanner.js は IIFE 内で設定を読む。フォールバックの配線をソースで固定する。
    assert.match(scannerSource, /if \(typeof loadSettings === 'function'\) return await loadSettings\(\);/);
    assert.match(scannerSource, /if \(window\.settings\) return window\.settings;/);
    assert.match(scannerSource, /await chrome\.storage\.sync\.get\(null\)/);
    assert.match(scannerSource, /const defaults = window\.DEFAULT_SETTINGS \|\| SCANNER_SETTINGS_DEFAULTS;/);
    assert.match(scannerSource, /minImageSize: 120,/);
    // 最初に走る executeScan のログは、そのまま呼んでも止まらない。
    assert.match(controllerSource, /debugLog\('\[AI Meta Viewer\] Starting scan with settings:', settings\);/);
});
