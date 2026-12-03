/*
 * Suppression defaults (spec REQ-2.1).
 *
 * The extension ships without a vendor suppression list: a PNG re-saved by
 * Paint.NET (or any other editor) still carries its generation record and must
 * keep its badge. A stored list that is exactly the old shipped default is
 * migrated to the new empty default, while a user-edited list is kept.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const loaderSource = fs.readFileSync(path.join(REPO, 'extension/settings_loader.js'), 'utf8');
const sharedSource = fs.readFileSync(path.join(REPO, 'extension/shared_diagnostics.js'), 'utf8');
const optionsSource = fs.readFileSync(path.join(REPO, 'extension/options.js'), 'utf8');

const LEGACY_KEYS = ['XML:com.adobe.xmp'];
const LEGACY_VENDORS = ['Adobe Photoshop', 'Adobe ImageReady', 'Celsys Studio Tool', 'GIMP', 'Paint.NET'];

function loadContentSettings(stored) {
    const writes = [];
    const context = vm.createContext({
        console,
        chrome: {
            storage: {
                sync: {
                    get: async () => stored,
                    set: async (values) => { writes.push(values); Object.assign(stored, values); },
                },
            },
            runtime: { onMessage: { addListener: () => {} } },
        },
    });
    context.window = context;
    vm.runInContext(sharedSource, context, { filename: 'shared_diagnostics.js' });
    vm.runInContext(loaderSource, context, { filename: 'settings_loader.js' });
    context.__writes = writes;
    return context;
}

function loadOptionsPage(stored) {
    const elements = {
        ignoredSoftware: { value: '' },
        ignoredMetadataKeys: { value: '' },
    };
    // Chrome の `chrome.storage.sync.get(defaults)` は既定を補完する。
    // スタブも同じ挙動にしないと、初回起動（空ストレージ）の経路を検証できない。
    const storageGet = async (defaults) => {
        if (!defaults || typeof defaults !== 'object') return stored;
        return { ...defaults, ...stored };
    };
    const context = vm.createContext({
        console,
        setTimeout,
        clearTimeout,
        confirm: () => true,
        document: {
            getElementById: id => elements[id] || null,
            querySelectorAll: () => [],
            querySelector: () => null,
            addEventListener: () => {},
        },
        chrome: {
            runtime: {
                getManifest: () => ({ version: '0.0.0-test' }),
                getURL: value => value,
                sendMessage: () => {},
                onMessage: { addListener: () => {} },
                lastError: null,
            },
            storage: {
                sync: {
                    get: storageGet,
                    set: async (values) => { Object.assign(stored, values); },
                },
            },
            i18n: { getMessage: () => '' },
        },
    });
    context.window = context;
    vm.createContext(context);
    vm.runInContext(optionsSource, context, { filename: 'options.js' });
    return { context, elements, stored };
}

test('the shipped defaults suppress no vendor and no metadata key', async () => {
    const context = loadContentSettings({});
    assert.deepEqual([...context.DEFAULT_SETTINGS.ignoredSoftware], []);
    assert.deepEqual([...context.DEFAULT_SETTINGS.ignoredMetadataKeys], []);
    const settings = await context.loadSettings();
    assert.deepEqual([...settings.ignoredSoftware], []);
    assert.deepEqual([...settings.ignoredMetadataKeys], []);
});

test('a stored list equal to the old default is migrated away', async () => {
    const context = loadContentSettings({
        ignoredSoftware: LEGACY_VENDORS.slice(),
        ignoredMetadataKeys: LEGACY_KEYS.slice(),
    });
    const settings = await context.loadSettings();
    assert.deepEqual([...settings.ignoredSoftware], []);
    assert.deepEqual([...settings.ignoredMetadataKeys], []);
});

test('the old default is recognised regardless of entry order', async () => {
    const context = loadContentSettings({ ignoredSoftware: LEGACY_VENDORS.slice().reverse() });
    const settings = await context.loadSettings();
    assert.deepEqual([...settings.ignoredSoftware], []);
});

test('a user-edited suppression list survives the migration', async () => {
    const context = loadContentSettings({
        ignoredSoftware: ['Adobe Photoshop', 'My Own Tool'],
        ignoredMetadataKeys: ['XML:com.adobe.xmp', 'Software'],
    });
    const settings = await context.loadSettings();
    assert.deepEqual([...settings.ignoredSoftware], ['Adobe Photoshop', 'My Own Tool']);
    assert.deepEqual([...settings.ignoredMetadataKeys], ['XML:com.adobe.xmp', 'Software']);
});

test('migration does not modify the stored object', () => {
    const context = loadContentSettings({});
    const stored = { ignoredSoftware: LEGACY_VENDORS.slice(), ignoredMetadataKeys: LEGACY_KEYS.slice() };
    const migrated = context.migrateLegacyDefaultSettings(stored);
    assert.deepEqual([...migrated.ignoredSoftware], []);
    assert.deepEqual([...stored.ignoredSoftware], LEGACY_VENDORS);
});

test('the options page shows an empty list after the migration', async () => {
    const { context, elements } = loadOptionsPage({
        ignoredSoftware: LEGACY_VENDORS.slice(),
        ignoredMetadataKeys: LEGACY_KEYS.slice(),
    });
    await context.loadSettings();
    assert.equal(elements.ignoredSoftware.value, '');
    assert.equal(elements.ignoredMetadataKeys.value, '');
});

test('the options page keeps a user-edited list', async () => {
    const { context, elements } = loadOptionsPage({
        ignoredSoftware: ['My Own Tool'],
        ignoredMetadataKeys: ['Software'],
    });
    await context.loadSettings();
    assert.equal(elements.ignoredSoftware.value, 'My Own Tool');
    assert.equal(elements.ignoredMetadataKeys.value, 'Software');
});

test('the options page defaults suppress no vendor either', () => {
    // 2 つの DEFAULT_SETTINGS は別ファイルにある。片方だけ戻る回帰を防ぐ。
    const { context } = loadOptionsPage({});
    // options.js の DEFAULT_SETTINGS はトップレベル const なので vm から読む。
    const defaults = vm.runInContext('DEFAULT_SETTINGS', context);
    assert.deepEqual([...defaults.ignoredSoftware], []);
    assert.deepEqual([...defaults.ignoredMetadataKeys], []);
});

test('a first run (empty storage) shows empty suppression lists', async () => {
    const { context, elements } = loadOptionsPage({});
    await context.loadSettings();
    assert.equal(elements.ignoredSoftware.value, '');
    assert.equal(elements.ignoredMetadataKeys.value, '');
});

test('resetting the options page writes the empty defaults, not the old list', async () => {
    const { context, stored } = loadOptionsPage({
        ignoredSoftware: ['Adobe Photoshop'],
        ignoredMetadataKeys: ['XML:com.adobe.xmp'],
    });
    await context.loadSettings();
    await context.resetSettings();
    assert.deepEqual([...stored.ignoredSoftware], []);
    assert.deepEqual([...stored.ignoredMetadataKeys], []);
});

test('the migration runs once, so an explicitly saved list survives a reload', async () => {
    const stored = {
        ignoredSoftware: ['Adobe Photoshop', 'Adobe ImageReady', 'Celsys Studio Tool', 'GIMP', 'Paint.NET'],
        ignoredMetadataKeys: ['XML:com.adobe.xmp'],
    };
    const context = loadContentSettings(stored);
    const first = await context.loadSettings();
    assert.deepEqual([...first.ignoredSoftware], [], 'the old default is migrated on the first load');
    assert.equal(context.__writes.some(write => write.suppressionDefaultsMigrated >= 2), true, 'the migration is recorded');

    // ユーザーが旧既定と同じ抑制リストを明示的に保存する。
    stored.ignoredSoftware = ['Adobe Photoshop', 'Adobe ImageReady', 'Celsys Studio Tool', 'GIMP', 'Paint.NET'];
    stored.ignoredMetadataKeys = ['XML:com.adobe.xmp'];
    const second = await context.loadSettings();
    assert.deepEqual([...second.ignoredSoftware], stored.ignoredSoftware, 'an explicit list is kept');
    assert.deepEqual([...second.ignoredMetadataKeys], stored.ignoredMetadataKeys);
});

test('the options page also migrates only once', async () => {
    const stored = { ignoredSoftware: ['GIMP'], ignoredMetadataKeys: ['XML:com.adobe.xmp'] };
    const { context, elements } = loadOptionsPage(stored);
    await context.loadSettings();
    assert.equal(Number(stored.suppressionDefaultsMigrated) >= 2, true, 'the marker is written');

    // 明示保存した旧既定値は、次の読み込みで消えない。
    stored.ignoredSoftware = ['Adobe Photoshop', 'Adobe ImageReady', 'Celsys Studio Tool', 'GIMP', 'Paint.NET'];
    stored.ignoredMetadataKeys = ['XML:com.adobe.xmp'];
    await context.loadSettings();
    assert.equal(elements.ignoredSoftware.value, 'Adobe Photoshop\nAdobe ImageReady\nCelsys Studio Tool\nGIMP\nPaint.NET');
    assert.equal(elements.ignoredMetadataKeys.value, 'XML:com.adobe.xmp');
});
