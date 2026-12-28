/*
 * 台帳 P3 の性質テスト。
 *
 * - scanner の URL グループ化は、アダプター解決済み origin と同一サイトの
 *   配信先だけをペーシング対象にし、外部フォールバック origin を登録しない
 * - adapter pacing origin の再記録は挿入順を更新し、TTL 失効や
 *   eviction で最近使った origin が古い扱いにならない
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
const scannerCoreSource = fs.readFileSync(path.join(REPO, 'extension/scanner/core.js'), 'utf8');
const scannerUtilsSource = fs.readFileSync(path.join(REPO, 'extension/scanner/utils.js'), 'utf8');

function sliceFunctionFrom(source, name) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} is present`);
    let depth = 0;
    for (let index = source.indexOf('{', start); index < source.length; index += 1) {
        if (source[index] === '{') depth += 1;
        else if (source[index] === '}') {
            depth -= 1;
            if (depth === 0) return source.slice(start, index + 1);
        }
    }
    throw new Error(`${name} is not closed`);
}

function readContentLiteral(name) {
    const match = contentSource.match(new RegExp(`const ${name} = ([^;]+);`));
    assert.ok(match, `${name} is declared in content.js`);
    return Function(`"use strict"; return (${match[1]});`)();
}

function loadScannerPacingHarness({ adapters, baseURI = 'https://page.test/' } = {}) {
    const remembered = [];
    const context = {
        console,
        URL,
        Map,
        Set,
        Object,
        Array,
        String,
        Number,
        Boolean,
        RegExp,
        Error,
        document: { baseURI },
        SiteAdapters: adapters || [],
        processedImages: new Map(),
        rememberAdapterPacingUrls(urls) {
            for (const url of (Array.isArray(urls) ? urls : [urls])) remembered.push(url);
        },
        isLikelyAdapterMediaOrigin(url) {
            try {
                const host = new URL(url, baseURI).hostname.toLowerCase();
                return host === 'page.test' || host.endsWith('.page.test');
            } catch (_) {
                return false;
            }
        },
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(
        sliceFunctionFrom(scannerUtilsSource, 'resolveOriginalUrls') + '\n'
        + sliceFunctionFrom(scannerCoreSource, 'groupImagesByUrl') + '\n'
        + 'globalThis.__scanner = { resolveOriginalUrls, groupImagesByUrl };',
        context,
        { filename: 'scanner-pacing.js' },
    );
    return { context, remembered };
}

function loadPacingOriginsHarness() {
    const context = {
        URL,
        Map,
        Array,
        Number,
        Date,
        Math,
        document: { baseURI: 'https://page.test/' },
        adapterPacingOrigins: null,
        ADAPTER_PACING_ORIGIN_TTL_MS: readContentLiteral('ADAPTER_PACING_ORIGIN_TTL_MS'),
        ADAPTER_PACING_ORIGIN_MAX_ENTRIES: readContentLiteral('ADAPTER_PACING_ORIGIN_MAX_ENTRIES'),
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    const names = [
        'getCandidateOriginKey',
        'getAdapterPacingOriginSet',
        'pruneAdapterPacingOrigins',
        'rememberAdapterPacingOrigin',
    ];
    vm.runInContext(
        names.map(name => sliceFunctionFrom(contentSource, name)).join('\n') + '\n'
        + `globalThis.__pacing = { ${names.join(', ')} };`,
        context,
        { filename: 'adapter-pacing-origins.js' },
    );
    return context;
}

test('scanner registers adapter-resolved origins but not external fallback origins', () => {
    const adapter = {
        match: () => true,
        requestIntervalMs: 300,
        resolve: () => null,
    };
    const { context, remembered } = loadScannerPacingHarness({ adapters: [adapter] });

    const externalImg = {
        src: 'https://external.test/embed.jpg',
        currentSrc: 'https://external.test/embed.jpg',
        closest: () => null,
    };
    const grouped = context.__scanner.groupImagesByUrl([externalImg]);
    assert.equal(grouped.urlToImagesMap.has(externalImg.src), true, 'the fallback URL is still scanned');
    assert.deepEqual(remembered, [], 'an external fallback origin is not registered for pacing');

    const sameSiteImg = {
        src: 'https://cdn.page.test/original.jpg',
        currentSrc: 'https://cdn.page.test/original.jpg',
        closest: () => null,
    };
    context.__scanner.groupImagesByUrl([sameSiteImg]);
    assert.deepEqual(remembered, [sameSiteImg.src], 'a same-site fallback origin keeps pacing');

    remembered.length = 0;
    const original = 'https://cdn.other.test/original.jpg';
    adapter.resolve = () => original;
    const resolvedImg = {
        src: 'https://page.test/thumb.jpg',
        currentSrc: '',
        closest: () => null,
    };
    const resolvedGrouped = context.__scanner.groupImagesByUrl([resolvedImg]);
    assert.equal(resolvedGrouped.urlToImagesMap.has(original), true);
    assert.deepEqual(remembered, [original],
        'an adapter-resolved original on another domain is registered');
});

test('scanner does not register an external parent-link fallback origin', () => {
    const { context, remembered } = loadScannerPacingHarness({ adapters: null });
    context.SiteAdapters = undefined;
    const img = {
        src: 'https://cdn.page.test/thumb.jpg',
        currentSrc: '',
        closest: selector => (selector === 'a' ? { href: 'https://external.test/photo.jpg' } : null),
    };
    const grouped = context.__scanner.groupImagesByUrl([img]);
    assert.equal(grouped.urlToImagesMap.has('https://external.test/photo.jpg'), true,
        'the parent-link fallback is still scanned');
    assert.deepEqual(remembered, [], 'an external parent-link fallback is not registered for pacing');
});

test('refreshed adapter pacing origins move to the end of the eviction order', () => {
    const context = loadPacingOriginsHarness();
    const { rememberAdapterPacingOrigin, getAdapterPacingOriginSet } = context.__pacing;
    const max = context.ADAPTER_PACING_ORIGIN_MAX_ENTRIES;
    const ttl = context.ADAPTER_PACING_ORIGIN_TTL_MS;
    const now = 1_000_000;
    const refreshed = 'https://refresh.test/a.jpg';
    const refreshedOrigin = 'https://refresh.test';

    rememberAdapterPacingOrigin(refreshed, now);
    for (let index = 0; index < max - 2; index += 1) {
        rememberAdapterPacingOrigin(`https://h${index}.test/a.jpg`, now);
    }
    rememberAdapterPacingOrigin(refreshed, now + 500);
    rememberAdapterPacingOrigin('https://last.test/a.jpg', now + 500);
    assert.equal(getAdapterPacingOriginSet().size, max);
    rememberAdapterPacingOrigin('https://overflow.test/a.jpg', now + 500);

    assert.equal(getAdapterPacingOriginSet().size, max, 'capacity stays bounded');
    assert.equal(getAdapterPacingOriginSet().has(refreshedOrigin), true,
        'the recently re-recorded origin is kept instead of the untouched oldest origin');
    assert.equal(getAdapterPacingOriginSet().has('https://h0.test'), false,
        'the untouched oldest origin is evicted');
    assert.equal(getAdapterPacingOriginSet().has('https://refresh.test'), true,
        'TTL refresh keeps the re-recorded origin alive');
    void ttl;
});

test('a TTL-expired origin re-recorded later is not evicted as the oldest entry', () => {
    const context = loadPacingOriginsHarness();
    const { rememberAdapterPacingOrigin, getAdapterPacingOriginSet, pruneAdapterPacingOrigins } = context.__pacing;
    const max = context.ADAPTER_PACING_ORIGIN_MAX_ENTRIES;
    const ttl = context.ADAPTER_PACING_ORIGIN_TTL_MS;
    const now = 2_000_000;
    const staleUrl = 'https://stale.test/a.jpg';
    const staleOrigin = 'https://stale.test';
    const oldFreshOrigin = 'https://old-fresh.test';

    rememberAdapterPacingOrigin(staleUrl, now - ttl - 1);
    rememberAdapterPacingOrigin('https://old-fresh.test/a.jpg', now - 1000);
    // TTL 切れだった origin を再記録すると、古い挿入位置ではなく末尾へ移る。
    rememberAdapterPacingOrigin(staleUrl, now);
    for (let index = 0; index < max - 2; index += 1) {
        rememberAdapterPacingOrigin(`https://n${index}.test/a.jpg`, now);
    }
    assert.equal(getAdapterPacingOriginSet().size, max);
    pruneAdapterPacingOrigins(now);
    assert.equal(getAdapterPacingOriginSet().has(staleOrigin), true,
        'the refreshed timestamp keeps the origin within TTL');
    rememberAdapterPacingOrigin('https://overflow2.test/a.jpg', now);
    assert.equal(getAdapterPacingOriginSet().has(staleOrigin), true,
        'the re-recorded origin is not treated as the oldest insertion');
    assert.equal(getAdapterPacingOriginSet().has(oldFreshOrigin), false,
        'the entry inserted before the re-record is evicted instead');
});
