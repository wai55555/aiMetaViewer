/*
 * Web Store zip ビルダーの提出範囲。
 *
 * - Git 追跡下の extension ファイルだけを採用し、開発物や秘密情報を混入させない
 * - manifest.json をルートに含め、参照ファイルの欠落を検出する
 * - 収録順はロケール非依存の固定順にする
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const build = require('../../build.js');

test('webstore collection uses tracked extension files and excludes development artifacts', () => {
    const { files, untracked } = build.collectSubmissionFiles();
    assert.ok(Array.isArray(untracked), 'untracked runtime candidates are reported');
    const names = files.map(file => file.relativePath);
    assert.ok(names.includes('manifest.json'), 'manifest is at the zip root');
    assert.ok(names.includes('LICENSE.txt'), 'the license is part of the submission');
    assert.ok(names.includes('scanner/core.js'), 'runtime subdirectories are included');
    assert.equal(names.some(name => name.startsWith('tests/') || name.startsWith('docs/')), false);
    assert.equal(names.some(name => name === '_metadata' || name.startsWith('_metadata/')), false);
    assert.equal(names.some(name => /(^|\/)(?:test|debug)_/i.test(name)), false);
    assert.equal(names.some(name => /\.(?:log|webp|key|p12|pem|env)$/i.test(name)), false);
    assert.deepEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        'the archive order does not depend on the runtime locale');
    for (const file of files) {
        if (file.relativePath !== 'manifest.json') {
            assert.ok(!path.isAbsolute(file.relativePath));
            assert.ok(!file.relativePath.split('/').includes('..'));
        }
    }
});

test('webstore exclusions cover gitignored development and secret files', () => {
    for (const name of [
        'test_variant.js',
        'debug_probe.js',
        'credentials.json',
        'prod.env',
        'secret.key',
        'certificate.p12',
        'preview.webp',
        'notes.md',
        'console.log',
    ]) {
        assert.equal(build.isExcluded(name), true, `${name} must be excluded`);
    }
    for (const name of ['manifest.json', 'LICENSE.txt', 'scanner/core.js', 'icons/icon16.png']) {
        assert.equal(build.isExcluded(name), false, `${name} must be included`);
    }
});

test('manifest references are validated against the submission file set', () => {
    const files = [{ relativePath: 'manifest.json' }, { relativePath: 'background.js' }];
    const manifest = {
        background: { service_worker: 'background.js' },
        content_scripts: [{ js: ['content.js'] }],
    };
    assert.throws(() => build.validateManifestFiles(manifest, files), /content\.js/);
    assert.doesNotThrow(() => build.validateManifestFiles(
        { ...manifest, content_scripts: [{ js: ['background.js'] }] },
        files,
    ));
    assert.doesNotThrow(() => build.validateManifestFiles({
        ...manifest,
        content_scripts: [],
        web_accessible_resources: [{ resources: ['icons/*'] }],
    }, [...files, { relativePath: 'icons/icon16.png' }]));
});

test('untracked runtime files are warned and omitted from the webstore zip', async () => {
    const JSZip = require('../../extension/jszip.min.js');
    const extensionDir = path.join(__dirname, '../../extension');
    const suffix = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const runtimeName = `zz_untracked_runtime_fixture_${suffix}.js`;
    const excludedName = `zz_untracked_notes_fixture_${suffix}.md`;
    const runtimeFixture = path.join(extensionDir, runtimeName);
    const excludedFixture = path.join(extensionDir, excludedName);

    const warnings = [];
    const logs = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    const originalMkdirSync = fs.mkdirSync;
    const originalWriteFileSync = fs.writeFileSync;
    let writtenPath = '';
    let zipBuffer = null;
    let runtimeCreated = false;
    let excludedCreated = false;
    try {
        fs.writeFileSync(runtimeFixture, '// untracked runtime fixture\n', { flag: 'wx' });
        runtimeCreated = true;
        fs.writeFileSync(excludedFixture, '# untracked notes fixture\n', { flag: 'wx' });
        excludedCreated = true;
        console.warn = (...args) => warnings.push(args.join(' '));
        console.log = (...args) => logs.push(args.join(' '));
        fs.mkdirSync = () => {};
        fs.writeFileSync = (file, data) => {
            writtenPath = String(file);
            zipBuffer = data;
        };
        await build.buildWebstoreZip();
    } finally {
        console.warn = originalWarn;
        console.log = originalLog;
        fs.mkdirSync = originalMkdirSync;
        fs.writeFileSync = originalWriteFileSync;
        for (const [file, created] of [[runtimeFixture, runtimeCreated], [excludedFixture, excludedCreated]]) {
            if (!created) continue;
            try { fs.unlinkSync(file); } catch (_) { /* cleanup failure must not hide the test error */ }
        }
    }

    assert.equal(fs.existsSync(runtimeFixture), false, 'the runtime fixture is cleaned up');
    assert.equal(fs.existsSync(excludedFixture), false, 'the excluded fixture is cleaned up');
    assert.ok(warnings.some(line => line.includes('WARNING:') && line.includes('untracked extension file')),
        'a warning is emitted when untracked runtime files are omitted');
    assert.ok(warnings.includes(`  - ${runtimeName}`),
        'the warning lists the omitted relative path');
    assert.equal(warnings.some(line => line.includes(excludedName)), false,
        'excluded untracked files are not reported');
    assert.equal(logs.some(line => line.includes(runtimeName)), false,
        'the untracked runtime file is not listed as included');
    assert.match(writtenPath, /aiMetaViewer-[^-]+-webstore\.zip$/);
    assert.ok(Buffer.isBuffer(zipBuffer), 'the zip is generated in memory');
    const archive = await JSZip.loadAsync(zipBuffer);
    assert.equal(archive.file(runtimeName), null, 'the untracked runtime file is not in the zip');
    assert.equal(archive.file(excludedName), null, 'the excluded untracked file is not in the zip');
});
