#!/usr/bin/env node
/**
 * Chrome Web Store 提出用の zip を作る。
 *
 * extension/ 配下を再帰的に走査し、提出対象のファイルだけを集める。
 * ファイル一覧を手で列挙しないため、モジュール追加時も更新漏れが起きない。
 * manifest.json が zip のルートに来るよう、extension/ からの相対パスで格納する。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const JSZip = require('./extension/jszip.min.js');

const REPO_ROOT = __dirname;
const EXTENSION_DIR = path.join(REPO_ROOT, 'extension');
const DIST_DIR = path.join(REPO_ROOT, 'dist');

// 提出しないディレクトリ。拡張機能の実行に不要な開発・テスト・生成物を除外する。
const EXCLUDED_DIRS = new Set([
    '.git',
    '.github',
    '.vscode',
    '.idea',
    '_metadata',
    'build',
    'coverage',
    'dist',
    'doc',
    'docs',
    'logs',
    'node_modules',
    'sample',
    'samples',
    'test',
    'tests',
    '__tests__',
]);

// 提出しないファイル。LICENSE.txt は提出物に含めるため、拡張子だけで除外しない。
const EXCLUDED_FILE_PATTERNS = [
    /(^|\/)\.DS_Store$/i,
    /(^|\/)Thumbs\.db$/i,
    /(^|\/)package(?:-lock)?\.json$/i,
    /(^|\/)README(?:\.[^/]*)?$/i,
    /\.(?:log|map|zip|crx|pem|bak|tmp|swp|orig)$/i,
    /\.(?:test|spec)\.[^/]+$/i,
    /\.md$/i,
    /~$/,
];

function isExcluded(relativePath) {
    const parts = relativePath.split('/');
    if (parts.some(part => part.startsWith('.') || EXCLUDED_DIRS.has(part.toLowerCase()))) {
        return true;
    }
    return EXCLUDED_FILE_PATTERNS.some(pattern => pattern.test(relativePath));
}

/**
 * extension/ 配下の提出対象ファイルを相対パス順に集める。
 * @returns {{ absolutePath: string, relativePath: string }[]}
 */
function collectSubmissionFiles() {
    const files = [];
    const skipped = [];

    const walk = (directory, relativeDirectory) => {
        const entries = fs.readdirSync(directory, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const relativePath = relativeDirectory
                ? `${relativeDirectory}/${entry.name}`
                : entry.name;
            if (isExcluded(relativePath)) {
                skipped.push(relativePath);
                continue;
            }
            const absolutePath = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                walk(absolutePath, relativePath);
            } else if (entry.isFile()) {
                files.push({ absolutePath, relativePath });
            }
        }
    };

    walk(EXTENSION_DIR, '');
    files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return { files, skipped };
}

async function buildWebstoreZip() {
    if (!fs.existsSync(EXTENSION_DIR)) {
        throw new Error(`extension directory not found: ${EXTENSION_DIR}`);
    }
    const manifestPath = path.join(EXTENSION_DIR, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`manifest.json not found: ${manifestPath}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (typeof manifest.version !== 'string' || !manifest.version) {
        throw new Error('manifest.json must have a string version');
    }

    const { files, skipped } = collectSubmissionFiles();
    if (!files.some(file => file.relativePath === 'manifest.json')) {
        throw new Error('manifest.json must be at the zip root');
    }

    const zip = new JSZip();
    for (const file of files) {
        zip.file(file.relativePath, fs.readFileSync(file.absolutePath), {
            binary: true,
            date: new Date('2020-01-01T00:00:00Z'),
            createFolders: false,
        });
    }
    const buffer = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
        platform: 'UNIX',
    });

    fs.mkdirSync(DIST_DIR, { recursive: true });
    const outputPath = path.join(DIST_DIR, `aiMetaViewer-${manifest.version}-webstore.zip`);
    fs.writeFileSync(outputPath, buffer);

    console.log(`Created ${outputPath}`);
    console.log(`Files: ${files.length}`);
    console.log(`Manifest version: ${manifest.version}`);
    if (skipped.length > 0) {
        console.log(`Skipped: ${skipped.length}`);
        for (const item of skipped) console.log(`  - ${item}`);
    }
    return outputPath;
}

if (require.main === module) {
    buildWebstoreZip().catch(error => {
        console.error(`Build failed: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { buildWebstoreZip, collectSubmissionFiles, isExcluded };
