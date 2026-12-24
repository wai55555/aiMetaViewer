#!/usr/bin/env node
/**
 * Chrome Web Store 提出用の zip を作る。
 *
 * 原則として Git の追跡ファイル（extension/ 配下）だけを集めるため、
 * .gitignore 済みの開発物や未追跡の一時ファイルは混入しない。Git が使えない
 * 配布物では extension/ を走査し、同じ除外規則を適用する。
 * manifest.json が zip のルートに来るよう、extension/ からの相対パスで格納する。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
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
    /(^|\/)(?:test|debug)_[^/]*\.js$/i,
    /(^|\/)(?:credentials?|secrets?)(?:\.[^/]*)?$/i,
    /(^|\/)prod\.env$/i,
    /\.env(?:\.[^/]*)?$/i,
    /\.(?:log|map|zip|crx|pem|key|p12|pfx|bak|tmp|swp|orig)$/i,
    /\.(?:test|spec)\.[^/]+$/i,
    /\.(?:md|webp)$/i,
    /~$/,
];

function isExcluded(relativePath) {
    const parts = relativePath.split('/');
    if (parts.some(part => part.startsWith('.') || EXCLUDED_DIRS.has(part.toLowerCase()))) {
        return true;
    }
    return EXCLUDED_FILE_PATTERNS.some(pattern => pattern.test(relativePath));
}

function isSafeRelativePath(relativePath) {
    return typeof relativePath === 'string' &&
        relativePath.length > 0 &&
        !relativePath.startsWith('/') &&
        !relativePath.includes('\\') &&
        !relativePath.split('/').includes('..');
}

/**
 * Git 管理下の extension ファイルを返す。Git が無い/リポジトリ外なら null。
 * @returns {string[]|null}
 */
function getTrackedExtensionFiles() {
    try {
        const output = execFileSync('git', ['ls-files', '-z', '--', 'extension'], {
            cwd: REPO_ROOT,
            encoding: 'buffer',
        });
        if (!output || output.length === 0) return null;
        return output.toString('utf8')
            .split('\0')
            .filter(Boolean)
            .map(file => file.replace(/^extension\//, ''))
            .filter(isSafeRelativePath);
    } catch (_) {
        return null;
    }
}

/**
 * extension/ 配下の未追跡・非除外ファイル。新規ランタイムを git add し忘れた
 * まま zip を作ると無警告で欠落するため、収録はしないが警告する。
 * @returns {string[]}
 */
function findUntrackedExtensionFiles() {
    try {
        const output = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', 'extension'], {
            cwd: REPO_ROOT,
            encoding: 'buffer',
        });
        if (!output || output.length === 0) return [];
        return output.toString('utf8')
            .split('\0')
            .filter(Boolean)
            .map(file => file.replace(/^extension\//, ''))
            .filter(file => isSafeRelativePath(file) && !isExcluded(file))
            .sort();
    } catch (_) {
        return [];
    }
}

function statSubmissionFile(relativePath) {
    const absolutePath = path.join(EXTENSION_DIR, relativePath);
    let stat;
    try {
        stat = fs.lstatSync(absolutePath);
    } catch (_) {
        throw new Error(`tracked submission file is missing from the working tree: ${relativePath}`);
    }
    if (stat.isSymbolicLink()) {
        throw new Error(`symbolic links are not allowed in the webstore zip: ${relativePath}`);
    }
    if (!stat.isFile()) {
        throw new Error(`submission entry is not a regular file: ${relativePath}`);
    }
    return { absolutePath, relativePath };
}

function walkSubmissionFiles() {
    const files = [];
    const skipped = [];
    const walk = (directory, relativeDirectory) => {
        const entries = fs.readdirSync(directory, { withFileTypes: true });
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            const relativePath = relativeDirectory
                ? `${relativeDirectory}/${entry.name}`
                : entry.name;
            if (isExcluded(relativePath)) {
                skipped.push(relativePath);
                continue;
            }
            const absolutePath = path.join(directory, entry.name);
            if (entry.isSymbolicLink()) {
                throw new Error(`symbolic links are not allowed in the webstore zip: ${relativePath}`);
            }
            if (entry.isDirectory()) {
                walk(absolutePath, relativePath);
            } else if (entry.isFile()) {
                files.push({ absolutePath, relativePath });
            }
        }
    };
    walk(EXTENSION_DIR, '');
    return { files, skipped };
}

/**
 * extension/ 配下の提出対象ファイルを決定的な相対パス順に集める。
 * Git 管理下なら追跡ファイルだけを使う。
 * @returns {{ files: {absolutePath: string, relativePath: string}[], skipped: string[] }}
 */
function collectSubmissionFiles() {
    const tracked = getTrackedExtensionFiles();
    if (tracked) {
        const files = [];
        const skipped = [];
        for (const relativePath of tracked) {
            if (isExcluded(relativePath)) {
                skipped.push(relativePath);
                continue;
            }
            files.push(statSubmissionFile(relativePath));
        }
        files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
        return { files, skipped, untracked: findUntrackedExtensionFiles() };
    }
    const walked = walkSubmissionFiles();
    walked.files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
    walked.untracked = [];
    return walked;
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(pattern) {
    return new RegExp('^' + escapeRegExp(pattern).replace(/\\\*/g, '.*').replace(/\\\?/g, '.') + '$');
}

/**
 * manifest が参照するファイルが提出物に含まれているか検証する。
 * 欠落したまま「起動しない zip」を作らないための最後のゲート。
 * @param {Object} manifest
 * @param {{relativePath: string}[]} files
 */
function validateManifestFiles(manifest, files) {
    const names = new Set(files.map(file => file.relativePath));
    const required = new Set();
    const add = value => { if (typeof value === 'string' && value) required.add(value); };
    add(manifest.background?.service_worker);
    add(manifest.options_ui?.page);
    add(manifest.options_page);
    add(manifest.action?.default_popup);
    for (const value of Object.values(manifest.icons || {})) add(value);
    for (const value of Object.values(manifest.action?.default_icon || {})) add(value);
    for (const script of manifest.content_scripts || []) {
        for (const value of script.js || []) add(value);
        for (const value of script.css || []) add(value);
    }
    for (const resource of manifest.web_accessible_resources || []) {
        for (const value of resource.resources || []) required.add(value);
    }
    for (const pattern of required) {
        const matches = pattern.includes('*') || pattern.includes('?')
            ? [...names].some(name => globToRegExp(pattern).test(name))
            : names.has(pattern);
        if (!matches) throw new Error(`manifest references a missing submission file: ${pattern}`);
    }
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

    const { files, skipped, untracked } = collectSubmissionFiles();
    if (!files.some(file => file.relativePath === 'manifest.json')) {
        throw new Error('manifest.json must be at the zip root');
    }
    validateManifestFiles(manifest, files);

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
    console.log(`Files (${files.length}):`);
    for (const file of files) console.log(`  - ${file.relativePath}`);
    console.log(`Manifest version: ${manifest.version}`);
    if (skipped.length > 0) {
        console.log(`Skipped: ${skipped.length}`);
        for (const item of skipped) console.log(`  - ${item}`);
    }
    if (untracked.length > 0) {
        console.warn(`WARNING: ${untracked.length} untracked extension file(s) are NOT included; add them to git if they are runtime files:`);
        for (const item of untracked) console.warn(`  - ${item}`);
    }
    return outputPath;
}

if (require.main === module) {
    buildWebstoreZip().catch(error => {
        console.error(`Build failed: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = {
    buildWebstoreZip,
    collectSubmissionFiles,
    findUntrackedExtensionFiles,
    isExcluded,
    validateManifestFiles,
};
