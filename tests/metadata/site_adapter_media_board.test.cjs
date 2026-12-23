/*
 * 署名付き原本を公開 API で解決する画像ボード系列のアダプター。
 *
 * サムネイルから原本 URL を組み立てることはできない（署名がパス依存で、失効も約 1 時間）。
 * そのため resolve() は同期のまま「取得済みなら返す／未取得なら取得を開始して null」とし、
 * 取得完了後に拡張へ再解析を要求する。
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
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const uiSource = fs.readFileSync(path.join(extensionDir, 'ui.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));

const HOSTS = [
    'chan.sankakucomplex.com',
    'beta.sankakucomplex.com',
    'www.sankakucomplex.com',
    'sankaku.app',
];
const MD5 = 'd4308efcd331eb032d2b36b83e48fced';

function flush() {
    // 直列キュー（待ち → fetch → 後処理）が何段か挟まるので、複数回まわす。
    let chain = Promise.resolve();
    for (let i = 0; i < 10; i++) {
        chain = chain.then(() => new Promise(resolve => setTimeout(resolve, 2)));
    }
    return chain;
}

/** API 応答（実データの形） */
function apiPost(overrides = {}) {
    return {
        id: 'AZrKYmJ63M5',
        md5: MD5,
        file_ext: 'png',
        file_type: 'image/png',
        file_url: `https://s.sankakucomplex.com/o/d4/30/${MD5}.png?e=1796087410&m=signature`,
        ...overrides,
    };
}

function loadAdapters(hostname, {
    posts = [apiPost()],
    ok = true,
    apiStatus = null,
    pageStatus = null,
    now = { value: 1_000_000 },
    pageHtml = '',
    pathname = '/',
    search = '',
} = {}) {
    const calls = [];
    const reanalyzed = [];
    class DateStub extends Date {
        static now() { return now.value; }
    }
    const context = {
        console,
        URL,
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
        Math,
        Date: DateStub,
        // 遅延は捨てるが、マイクロタスクより後に流す（同期実行だと待ち合わせの競合が再現しない）。
        setTimeout: (callback) => setTimeout(callback, 0),
        clearTimeout: () => {},
        fetch: async (url, options) => {
            calls.push({ url, credentials: options?.credentials });
            if (String(url).includes('sankakuapi.com')) {
                const status = apiStatus === null ? (ok ? 200 : 404) : apiStatus;
                // 実 API と同じく tags で絞る。個別照会（id:／md5:）に無関係な
                // 投稿を返すと、別投稿の原本が割り当たる回帰を見逃す。
                const tags = (() => {
                    try {
                        return new URL(String(url)).searchParams.get('tags') || '';
                    } catch (error) {
                        return '';
                    }
                })();
                const selected = /^(?:id|md5):/.test(tags)
                    ? posts.filter(post => tags === `id:${post.id}` || tags === `md5:${post.md5}`)
                    : posts;
                return { ok: status >= 200 && status < 300, status, json: async () => selected };
            }
            // 投稿ページの取得（フォールバック）
            const status = pageStatus === null ? 200 : pageStatus;
            return { ok: status >= 200 && status < 300, status, text: async () => pageHtml };
        },
        sessionStorage: (() => {
            const store = new Map();
            return {
                getItem: key => (store.has(key) ? store.get(key) : null),
                setItem: (key, value) => store.set(key, String(value)),
                removeItem: key => store.delete(key),
            };
        })(),
        location: {
            hostname,
            pathname,
            search,
            href: `https://${hostname}${pathname}${search}`,
            origin: `https://${hostname}`,
        },
        URLSearchParams,
        document: {
            title: '',
            getElementById: () => null,
            querySelectorAll: () => [],
            querySelector: () => null,
            addEventListener: () => {},
        },
    };
    context.window = context;
    context.__aiMetaViewerReanalyze = element => { reanalyzed.push(element); };
    const sessionStore = context.sessionStorage;
    vm.createContext(context);
    vm.runInContext(adaptersSource, context, { filename: 'adapters.js' });
    const adapter = context.SiteAdapters.find(candidate => {
        try { return candidate.match() === true; } catch (error) { return false; }
    }) || null;
    return { context, adapter, calls, reanalyzed, now, sessionStore };
}

/** 一覧の投稿（article[data-id] の中のサムネイル） */
function listThumb({ src = `https://v.sankakucomplex.com/data/preview/d4/30/${MD5}.avif?e=1&token=x`, id = 'AZrKYmJ63M5', tags = null } = {}) {
    const article = id
        ? { getAttribute: name => (name === 'data-id' ? id : null) }
        : null;
    const tagged = tags == null
        ? null
        : { getAttribute: name => (name === 'data-tags' ? tags : null) };
    return {
        tagName: 'IMG',
        isConnected: true,
        currentSrc: src,
        src,
        closest: selector => {
            if (selector === 'article[data-id]') return article;
            if (selector === 'article[data-tags]') return tagged;
            if (selector === 'a[href*="/posts/"]') return null;
            return null;
        },
    };
}

test('the adapter matches the supported hosts only', () => {
    for (const host of HOSTS) {
        const { adapter } = loadAdapters(host);
        assert.ok(adapter, `${host} must match`);
        assert.equal(adapter.ignoreSizeLimits, true, 'list thumbnails are the entry point');
        assert.equal(adapter.requestIntervalMs, 300, 'original lookups are paced');
    }
    for (const host of ['example.test', 'sankakucomplex.com', 'notsankaku.app', 'chan.sankakucomplex.com.evil.test']) {
        const { adapter } = loadAdapters(host);
        assert.equal(adapter, null, `${host} must not match`);
    }
});

test('the first resolve returns null, then the signed original after the lookup lands', async () => {
    const { adapter, calls, reanalyzed } = loadAdapters(HOSTS[0]);
    const thumb = listThumb();

    assert.equal(adapter.resolve(thumb), null, 'nothing is known on the first pass');
    await flush();
    assert.equal(calls.length, 1, 'exactly one API lookup is started');
    assert.match(calls[0].url, /^https:\/\/sankakuapi\.com\/v2\/posts\?tags=id%3AAZrKYmJ63M5&limit=1$/);
    assert.equal(reanalyzed.length, 1, 'the extension is asked to re-analyse the element');
    assert.equal(reanalyzed[0], thumb);

    const resolved = adapter.resolve(thumb);
    assert.equal(resolved, apiPost().file_url, 'the signed original is returned from memory');
    assert.equal(calls.length, 1, 'the cached entry is reused');
});

test('the thumbnail md5 is used when the post id cannot be read', async () => {
    const { adapter, calls } = loadAdapters(HOSTS[3]);
    const thumb = listThumb({ id: null });
    assert.equal(adapter.resolve(thumb), null);
    await flush();
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, new RegExp(`tags=md5%3A${MD5}`));
    assert.equal(adapter.resolve(thumb), apiPost().file_url);
});

test('video posts route to the video path instead of the image path', async () => {
    const video = apiPost({
        file_ext: 'mp4',
        file_type: 'video/mp4',
        file_url: `https://v.sankakucomplex.com/data/d4/30/${MD5}.mp4?e=1&m=signature`,
    });
    const { adapter } = loadAdapters(HOSTS[0], { posts: [video] });
    const thumb = listThumb();

    assert.equal(adapter.resolve(thumb), null, 'unknown yet');
    assert.deepEqual([...adapter.videoCandidates(thumb)], [], 'unknown yet');
    await flush();

    assert.equal(adapter.resolve(thumb), null, 'the image path never gets a video URL');
    assert.deepEqual([...adapter.videoCandidates(thumb)], [video.file_url]);
    assert.equal(adapter.videoOriginal(thumb), video.file_url);
    assert.equal(adapter.isAnalysisExcluded(thumb), true, 'the poster is not analysed as an image');
});

test('the cached original expires with the signature lifetime', async () => {
    const { adapter, calls, now } = loadAdapters(HOSTS[0]);
    const thumb = listThumb();
    adapter.resolve(thumb);
    await flush();
    assert.equal(adapter.resolve(thumb), apiPost().file_url);

    now.value += 46 * 60 * 1000; // TTL (45 分) を超える
    assert.equal(adapter.resolve(thumb), null, 'an expired URL is never reused');
    await flush();
    assert.equal(calls.length, 2, 'the original is looked up again');
    assert.equal(adapter.resolve(thumb), apiPost().file_url);
});

test('a failed or empty lookup leaves the element unresolved', async () => {
    const notFound = loadAdapters(HOSTS[0], { ok: false });
    const thumb = listThumb();
    assert.equal(notFound.adapter.resolve(thumb), null);
    await flush();
    assert.equal(notFound.adapter.resolve(thumb), null);

    // file_url が返らない投稿（ログイン必須扱い）も同様。
    const gated = loadAdapters(HOSTS[0], { posts: [{ id: 'AZrKYmJ63M5', md5: MD5, file_ext: 'mp4' }] });
    assert.equal(gated.adapter.resolve(thumb), null);
    await flush();
    assert.equal(gated.adapter.resolve(thumb), null);
    assert.deepEqual([...gated.adapter.videoCandidates(thumb)], []);
});

test('the extension exposes and wires the re-analysis hook', () => {
    assert.match(contentSource, /function reanalyzeElement\(element\)/);
    assert.match(contentSource, /window\.__aiMetaViewerReanalyze = reanalyzeElement;/);
    assert.match(contentSource, /viewportAnalysisQueue\.enqueue\(element\);/);
    // 動画候補の引き渡しは継ぎ目を通る（ui.js 未読込でも空振りしない）。
    assert.match(contentSource, /videoCandidateSeam\.request\(element\)/);
    assert.match(contentSource, /videoCandidateSeam\.markStarted\(\)/);
    assert.match(contentSource, /observeCandidate: element => \{\n\s*const observe = window\.observeVideoCandidate;/);
    // 解析中に原本が確定したケースを取りこぼさない（already-running で捨てられる）。
    assert.match(contentSource, /afterRunCallbacks: new Map\(\)/);
    assert.match(contentSource, /viewportAnalysisQueue\.afterRunCallbacks\.set\(element, \[run\]\)/);
    assert.match(contentSource, /const afterRun = this\.afterRunCallbacks\.get\(img\);/);
    assert.match(uiSource, /window\.observeVideoCandidate = observeVideoCandidate;/);
    assert.match(uiSource, /window\.enqueueVideoAnalysis = enqueueVideoAnalysis;/);
});

test('the content script is declared for every supported host', () => {
    const always = manifest.content_scripts.find(entry => entry.matches.includes('<all_urls>'));
    const conditional = manifest.content_scripts.find(entry => entry !== always);
    for (const host of HOSTS) {
        assert.ok(
            conditional.matches.includes(`*://${host}/*`),
            `${host} must be declared`
        );
    }
    assert.deepEqual(conditional.js, ['adapters.js']);
});

test('the media-board host table does not overlap the other engine families', () => {
    // ホスト表が重なると先勝ちで別のアダプターが動くため、境界を固定する。
    const { context } = loadAdapters(HOSTS[0]);
    const overlaps = [
        'danbooru.donmai.us', 'safebooru.donmai.us', 'gelbooru.com', 'rule34.xxx',
        'civitai.com', 'civitai.red', 'pixiv.net', 'discord.com',
        'sankakucomplex.com', 'chan.sankakucomplex.com.evil.test', 'sankaku.app.evil.test',
    ];
    for (const host of overlaps) {
        assert.equal(
            vm.runInContext(`MEDIA_BOARD_HOSTS.test(${JSON.stringify(host)})`, context),
            false,
            `${host} must not be claimed by the media-board adapter`
        );
    }
});

test('a login-gated post (no file_url) stays unresolved and asks for no image analysis', async () => {
    const gated = loadAdapters(HOSTS[0], { posts: [{ id: 'AZrKYmJ63M5', md5: MD5, file_ext: 'mp4', redirect_to_signup: true }] });
    const thumb = listThumb();
    assert.equal(gated.adapter.resolve(thumb), null);
    await flush();
    assert.equal(gated.adapter.resolve(thumb), null);
    assert.deepEqual([...gated.adapter.videoCandidates(thumb)], []);
    // 原本が未確定のうちはプレビューを解析しない（1 往復の無駄を避ける）。
    assert.equal(gated.adapter.isAnalysisExcluded(thumb), true, 'unknown posts skip the preview analysis');

    // 投稿として認識できない画像（広告・ナビ）は除外しない。
    const notAPost = {
        tagName: 'IMG',
        isConnected: true,
        currentSrc: 'https://example.test/banner.png',
        src: '',
        closest: () => null,
    };
    assert.equal(gated.adapter.isAnalysisExcluded(notAPost), false);
});

test('a post page resolves the signed original from the DOM with no request', () => {
    const { adapter, calls } = loadAdapters(HOSTS[0], { pathname: '/ja/posts/AZrKYmJ63M5' });
    const anchor = {
        getAttribute: name => (name === 'href'
            ? `https://s.sankakucomplex.com/data/d4/30/${MD5}.png?e=1&amp;m=page-signature`
            : null),
    };
    const img = {
        tagName: 'IMG',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/sample/d4/30/sample-${MD5}.webp`,
        src: '',
        closest: selector => (selector === '#image-link, #highres' ? anchor : null),
    };
    assert.equal(
        adapter.resolve(img),
        `https://s.sankakucomplex.com/data/d4/30/${MD5}.png?e=1&m=page-signature`,
        'the entity-escaped href is decoded and returned'
    );
    assert.equal(calls.length, 0, 'no network is needed on a post page');
});

test('a video on a post page routes to the video path without a request', () => {
    const { adapter, calls } = loadAdapters(HOSTS[0], { pathname: '/ja/posts/AZrKYmJ63M5' });
    const anchor = {
        getAttribute: name => (name === 'href'
            ? `https://s.sankakucomplex.com/data/d4/30/${MD5}.mp4?e=1&m=page`
            : null),
    };
    const video = {
        tagName: 'VIDEO',
        isConnected: true,
        closest: selector => (selector === '#image-link, #highres' ? anchor : null),
    };
    assert.deepEqual([...adapter.videoCandidates(video)], [`https://s.sankakucomplex.com/data/d4/30/${MD5}.mp4?e=1&m=page`]);
    assert.equal(adapter.resolve(video), null, 'the image path never gets a video URL');
    assert.equal(calls.length, 0);
});

test('an API miss falls back to the post page with the page session', async () => {
    const pageHtml = [
        '<html><body>',
        `<a id="highres" href="https://s.sankakucomplex.com/data/d4/30/${MD5}.gif?e=2&amp;m=page">original</a>`,
        '</body></html>',
    ].join('');
    const { adapter, calls } = loadAdapters(HOSTS[0], {
        posts: [],
        pathname: '/ja/posts?tags=ai-created',
        pageHtml,
    });
    const thumb = listThumb();

    assert.equal(adapter.resolve(thumb), null, 'unknown on the first pass');
    await flush();
    await flush();
    await flush();

    assert.equal(
        adapter.resolve(thumb),
        `https://s.sankakucomplex.com/data/d4/30/${MD5}.gif?e=2&m=page`,
        'the signed original comes from the post page'
    );
    const apiCall = calls.find(call => call.url.includes('sankakuapi.com'));
    const pageCall = calls.find(call => call.url.includes('/ja/posts/'));
    assert.ok(apiCall && pageCall, 'API then post page');
    assert.equal(pageCall.url, `${'https://' + HOSTS[0]}/ja/posts/AZrKYmJ63M5`);
    assert.equal(pageCall.credentials, 'same-origin', 'the page session is used');
    assert.equal(apiCall.credentials, 'omit', 'the public API stays anonymous');
});

test('the post page fallback is skipped on hosts without the legacy locale route', async () => {
    const { adapter, calls } = loadAdapters(HOSTS[3], {
        posts: [],
        pathname: '/posts/AZrKYmJ63M5',
        pageHtml: `<a id="image-link" href="https://s.sankakucomplex.com/data/d4/30/${MD5}.png">x</a>`,
    });
    adapter.resolve(listThumb());
    await flush();
    await flush();
    assert.equal(calls.some(call => call.url.includes('/posts/')), false, 'no legacy route is guessed');
    assert.equal(adapter.resolve(listThumb()), null);
});

test('the post page parse does not depend on attribute order', async () => {
    const pageHtml = `<a href="https://s.example-cdn.test/data/d4/30/${MD5}.png?e=3&amp;m=sig" id="image-link" class="sample">x</a>`;
    const { adapter } = loadAdapters(HOSTS[0], {
        posts: [],
        pathname: '/ja/posts?tags=x',
        pageHtml,
    });
    adapter.resolve(listThumb());
    await flush();
    await flush();
    await flush();
    assert.ok(
        String(adapter.resolve(listThumb())).includes(`${MD5}.png`),
        'href before id still resolves'
    );
});

test('the post page parse falls back to any original URL in the HTML', async () => {
    const pageHtml = [
        '<html><head>',
        `<meta property="og:image" content="https://v.example-cdn.test/data/preview/d4/30/${MD5}.avif?e=1">`,
        '</head><body><script>window.__X = {"file_url":"https:\/\/s.example-cdn.test\/data\/d4\/30\/' + MD5 + '.webp?e=9"};</script></body></html>',
    ].join('');
    const { adapter } = loadAdapters(HOSTS[0], {
        posts: [],
        pathname: '/ja/posts?tags=x',
        pageHtml,
    });
    adapter.resolve(listThumb());
    await flush();
    await flush();
    await flush();
    const resolved = adapter.resolve(listThumb());
    assert.ok(String(resolved).includes(`${MD5}.webp`), 'the non-preview URL is chosen');
    assert.equal(String(resolved).includes('/preview/'), false, 'preview URLs are never used');
});

test('a page with only preview URLs leaves the post unresolved', async () => {
    const pageHtml = `<img src="https://v.example-cdn.test/data/preview/d4/30/${MD5}.avif?e=1"><img src="https://v.example-cdn.test/data/sample/d4/30/sample-${MD5}.webp?e=1">`;
    const { adapter } = loadAdapters(HOSTS[0], {
        posts: [],
        pathname: '/ja/posts?tags=x',
        pageHtml,
    });
    adapter.resolve(listThumb());
    await flush();
    await flush();
    await flush();
    assert.equal(adapter.resolve(listThumb()), null);
});

test('protocol-relative and relative original links are resolved', async () => {
    for (const href of [
        `//s.example-cdn.test/data/d4/30/${MD5}.png?e=4&m=sig`,
        `/data/d4/30/${MD5}.png?e=4&m=sig`,
    ]) {
        const pageHtml = `<a id="highres" href="${href}">original</a>`;
        const { adapter } = loadAdapters(HOSTS[0], {
            posts: [],
            pathname: '/ja/posts?tags=x',
            pageHtml,
        });
        adapter.resolve(listThumb());
        await flush();
        await flush();
        await flush();
        const resolved = String(adapter.resolve(listThumb()));
        assert.ok(resolved.includes(`${MD5}.png`), `${href} must resolve (got ${resolved})`);
        assert.match(resolved, /^https:\/\//, 'the result is absolute');
    }
});

test('the post page budget is per URL, so paged-in listings get their own allowance', async () => {
    const { adapter, context } = loadAdapters(HOSTS[0], {
        posts: [],
        pathname: '/ja/posts?tags=x',
        pageHtml: '',
    });
    // 1 回目で URL が記録される。
    adapter.resolve(listThumb({ id: 'WarmUpPost01' }));
    await flush();
    await flush();
    assert.equal(vm.runInContext('mediaBoardPageFallbackCount', context), 1);

    // 同じ URL では積み上がる。
    vm.runInContext('mediaBoardPageFallbackCount = 5', context);
    adapter.resolve(listThumb({ id: 'SecondPost0001' }));
    await flush();
    await flush();
    assert.equal(vm.runInContext('mediaBoardPageFallbackCount', context), 6);

    // 自動ページ送りで URL が変わったら回数は戻る。
    context.location.href = 'https://chan.sankakucomplex.com/ja/posts?tags=x&page=2';
    adapter.resolve(listThumb({ id: 'PagedInPost01' }));
    await flush();
    await flush();
    assert.equal(vm.runInContext('mediaBoardPageFallbackCount', context), 1);
});

test('a 429 pauses the API instead of hammering it', async () => {
    const { adapter, calls, now } = loadAdapters(HOSTS[0], { apiStatus: 429, posts: [] });
    adapter.resolve(listThumb({ id: 'FirstPost001' }));
    await flush();
    await flush();
    assert.equal(calls.filter(call => call.url.includes('sankakuapi.com')).length, 1, 'the first call happens');
    assert.equal(adapter.resolve(listThumb({ id: 'FirstPost001' })), null, 'no original is learnt');

    // 停止中は別の投稿でも API を叩かない。
    adapter.resolve(listThumb({ id: 'SecondPost01' }));
    await flush();
    await flush();
    assert.equal(calls.filter(call => call.url.includes('sankakuapi.com')).length, 1, 'still paused');

    // 待ち時間が過ぎたら再開する。
    now.value += 61 * 1000;
    adapter.resolve(listThumb({ id: 'ThirdPost001' }));
    await flush();
    await flush();
    assert.equal(calls.filter(call => call.url.includes('sankakuapi.com')).length, 2, 'resumes after the pause');
});

test('a 429 on the post page pauses only that path', async () => {
    const { adapter, calls, now } = loadAdapters(HOSTS[0], {
        apiStatus: 200,
        posts: [],
        pageStatus: 429,
        pathname: '/ja/posts?tags=x',
        pageHtml: '',
    });
    adapter.resolve(listThumb({ id: 'PagePost0001' }));
    await flush();
    await flush();
    await flush();
    const pageCalls = () => calls.filter(call => call.url.includes('/ja/posts/')).length;
    assert.equal(pageCalls(), 1, 'the page fetch happens once');

    adapter.resolve(listThumb({ id: 'PagePost0002' }));
    await flush();
    await flush();
    await flush();
    assert.equal(pageCalls(), 1, 'the page path stays paused');

    now.value += 11 * 60 * 1000;
    adapter.resolve(listThumb({ id: 'PagePost0003' }));
    await flush();
    await flush();
    await flush();
    assert.equal(pageCalls(), 2, 'resumes after the pause');
});

test('the listing API covers posts without any per-post lookup', async () => {
    const { adapter, calls } = loadAdapters(HOSTS[0], {
        posts: [apiPost()],
        pathname: '/ja/posts',
        search: '?tags=animated+ai-created',
    });
    const perPost = () => calls.filter(call => decodeURIComponent(call.url).includes('tags=id:')).length;
    const listing = () => calls.filter(call => call.url.includes('limit=100')).length;

    // match() が予備取得を開始するので、先に終わらせる（実機でも数百 ms で終わる）。
    await flush();

    // カーソル（keyset）1 本だけ。page 指定は空配列を返すことがあるので使わない（実測）。
    assert.equal(listing(), 1, 'the listing prime makes one cursor request');
    const listingUrls = calls.filter(call => call.url.includes('limit=100')).map(call => decodeURIComponent(call.url));
    assert.ok(listingUrls.every(url => url.includes('/v2/posts/keyset?')), 'only the cursor endpoint is used');
    assert.ok(listingUrls.every(url => url.includes('tags=animated+ai-created')), 'the listing tags are reused');
    assert.equal(adapter.resolve(listThumb()), apiPost().file_url, 'the listing result is used');
    assert.equal(perPost(), 0, 'no per-post request was needed');
});

test('a 429 on the listing pauses the API before any per-post lookup', async () => {
    const { adapter, calls } = loadAdapters(HOSTS[0], {
        posts: [apiPost()],
        apiStatus: 429,
        pathname: '/ja/posts',
        search: '?tags=animated+ai-created',
    });
    const apiCalls = () => calls.filter(call => call.url.includes('sankakuapi.com')).length;
    await flush();
    await flush();
    assert.equal(apiCalls(), 1, 'the listing was attempted once');
    adapter.resolve(listThumb());
    await flush();
    await flush();
    assert.equal(apiCalls(), 1, 'per-post lookups stay paused');
    assert.equal(adapter.resolve(listThumb()), null);
});

test('a video-tagged post never costs a post-page fetch', async () => {
    const { adapter, calls } = loadAdapters(HOSTS[0], {
        posts: [],
        pathname: '/ja/posts?tags=animated',
        pageHtml: '',
    });
    const videoPost = listThumb({ id: 'VideoPost001', tags: '1girl animated video solo' });
    adapter.resolve(videoPost);
    await flush();
    await flush();
    await flush();
    assert.equal(calls.some(call => call.url.includes('/ja/posts/')), false, 'no page fetch for a video post');
    assert.equal(adapter.resolve(videoPost), null);
});

test('a repeated 429 widens only the affected channel interval', async () => {
    const { adapter, sessionStore } = loadAdapters(HOSTS[0], { apiStatus: 429, posts: [] });
    const state = () => JSON.parse(sessionStore.getItem('aiMetaViewerMediaBoardBackoff') || '{}');

    adapter.resolve(listThumb({ id: 'RateLimited01' }));
    await flush();
    await flush();
    assert.equal(state().apiPenalty, 1000, 'the first 429 sets a 1s interval');

    // 休止が明けてから再度 429 を受けると倍になる。
    sessionStore.setItem('aiMetaViewerMediaBoardBackoff', JSON.stringify({ api: 0, apiPenalty: 1000 }));
    adapter.resolve(listThumb({ id: 'RateLimited02' }));
    await flush();
    await flush();
    assert.equal(state().apiPenalty, 2000, 'the interval keeps doubling');
    assert.equal(state().pagePenalty, undefined, 'the page channel is untouched');
});

test('the adapter asks the extension to stop at animated WebP', () => {
    const { adapter } = loadAdapters(HOSTS[0]);
    assert.equal(adapter.skipAnimatedWebp, true, 'the site opts into the early stop');

    // content script がメッセージに載せ、background が解析へ引き継ぐ。
    assert.match(contentSource, /if \(adapter\.skipAnimatedWebp === true\) result\.adapterSkipsAnimatedWebp = true;/);
    assert.match(contentSource, /\.\.\.\(adapterSkipsAnimatedWebp \? \{ skipAnimatedWebp: true \} : \{\}\),/);
    assert.match(backgroundSource, /skipAnimatedWebp: request\.skipAnimatedWebp === true,/);
    assert.match(backgroundSource, /const skipAnimatedWebp = requestContext\?\.skipAnimatedWebp === true;/);
});

test('a failed lookup is retried after a minute instead of being stuck for the TTL', async () => {
    const { adapter, calls, now } = loadAdapters(HOSTS[0], { apiStatus: 500, posts: [] });
    adapter.resolve(listThumb());
    await flush();
    await flush();
    const afterFirst = calls.length;
    assert.ok(afterFirst >= 1, 'the lookup was attempted');

    // 失敗直後は再試行しない（同じページで連打しない）。
    adapter.resolve(listThumb());
    await flush();
    assert.equal(calls.length, afterFirst, 'no immediate retry');

    // 60 秒を過ぎたら再試行する（45 分引きずらない）。
    now.value += 61 * 1000;
    adapter.resolve(listThumb());
    await flush();
    await flush();
    assert.ok(calls.length > afterFirst, 'retried after the failed-record TTL');
});

test('a second signature for the same post keeps the live URL', () => {
    // 一覧の予備取得や再取得は、同じ投稿を別署名の URL で返すことがある。
    // 上書きすると進行中の解析が「URL が変わった」と判断して結果を捨てる。
    const { context } = loadAdapters(HOSTS[0]);
    const store = (md5, url) => vm.runInContext(
        `mediaBoardStoreRecord('id:A', { id: 'A', md5: '${md5}', fileUrl: '${url}', ext: 'png', at: Date.now() })`,
        context
    );
    assert.equal(store('m1', 'https://example.test/u1.png'), true, 'the first record is stored');
    assert.equal(store('m1', 'https://example.test/u2.png'), false, 'the same post keeps the live URL');
    assert.equal(vm.runInContext("mediaBoardCache.get('id:A').fileUrl", context), 'https://example.test/u1.png');
    assert.equal(store('m2', 'https://example.test/u3.png'), true, 'a different post replaces it');
    assert.equal(vm.runInContext("mediaBoardCache.get('id:A').fileUrl", context), 'https://example.test/u3.png');
});

test('video analysis compares the post identity, not the signature', () => {
    // 署名クエリは再発行で変わるので、URL 文字列ではなく md5 で比較する。
    assert.match(uiSource, /function videoSourceKey\(value\)/);
    assert.match(uiSource, /const sourceSame = videoSourceKey\(currentSource\) === videoSourceKey\(url\);/);
    assert.match(uiSource, /videoDebug\('analysis skipped'/);
    assert.match(uiSource, /videoDebug\('analysis failed'/);
});

test('a pending post shows Analyzing instead of silently doing nothing', () => {
    // 順序が逆だと excluded が先に返り、Analyzing が一度も出ない。
    const pendingIndex = contentSource.indexOf('isAnalysisPending?.(img)');
    const excludedIndex = contentSource.indexOf('isAnalysisExcluded?.(img)');
    assert.ok(pendingIndex > 0 && excludedIndex > pendingIndex, 'pending is evaluated before excluded');
    assert.match(contentSource, /ensurePendingAnalyzingBadge\(img\);/);
    assert.match(contentSource, /if \(settings\.showAnalyzingBadge === false\) return null;/);
    assert.match(contentSource, /window\.__aiMetaViewerAnalysisSettled = element =>/);
    // アダプターは解決失敗でも Analyzing を片付ける。
    assert.match(adaptersSource, /window\.__aiMetaViewerAnalysisSettled\?\.\(element\);/);
});

/* ------------------------------------------------------------------ 原本の権威 */

const OTHER_MD5 = 'ffffffffffffffffffffffffffffffff';

function pageAnchor(href) {
    return { getAttribute: name => (name === 'href' ? href : null) };
}

test('an unrelated image does not borrow the page original', async () => {
    const { adapter, context, calls } = loadAdapters(HOSTS[0], { pathname: '/ja/posts/AZrKYmJ63M5' });
    const original = `https://s.sankakucomplex.com/data/d4/30/${MD5}.png?e=1&m=page`;
    context.document.getElementById = id => (id === 'image-link' ? pageAnchor(original) : null);

    // 本文の外にある画像（アバター等）。リンクの内側にも無く MD5 も違う。
    const avatar = {
        tagName: 'IMG',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/preview/aa/bb/sample-${OTHER_MD5}.png`,
        src: '',
        closest: () => null,
    };
    assert.equal(adapter.resolve(avatar), null, 'the page original is not assigned');
    // 待機列が流れた後も、借り受けも別投稿の記録も残らない。
    await flush();
    assert.equal(adapter.resolve(avatar), null, 'still not assigned after the queue settles');
    assert.equal(calls.length, 1, 'only the avatar lookup ran');
    assert.match(calls[0].url, new RegExp(`tags=md5%3A${OTHER_MD5}`));
    assert.equal(calls.some(call => call.url.includes(MD5)), false, 'the post was never requested for the avatar');

    // 逆に、リンクの内側に無くても同じ MD5 を持つ画像はその原本。
    const main = {
        tagName: 'IMG',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/preview/d4/30/sample-${MD5}.png?e=1`,
        src: '',
        closest: () => null,
    };
    assert.equal(adapter.resolve(main), original);
});

test('a video element still uses the page original when it is not wrapped', () => {
    const { adapter, context } = loadAdapters(HOSTS[0], { pathname: '/ja/posts/AZrKYmJ63M5' });
    const original = `https://s.sankakucomplex.com/data/d4/30/${MD5}.mp4?e=1&m=page`;
    context.document.getElementById = id => (id === 'image-link' ? pageAnchor(original) : null);
    const video = { tagName: 'VIDEO', isConnected: true, closest: () => null };
    assert.deepEqual([...adapter.videoCandidates(video)], [original]);
    assert.equal(adapter.resolve(video), null, 'the image path never gets a video URL');
});

test('a post page with a DOM original is analysed without the API', async () => {
    const { adapter, calls } = loadAdapters(HOSTS[0], { ok: false, pathname: '/ja/posts/AZrKYmJ63M5' });
    const original = `https://s.sankakucomplex.com/data/d4/30/${MD5}.png?e=1&m=page`;
    const anchor = pageAnchor(original);
    const img = {
        tagName: 'IMG',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/preview/d4/30/sample-${MD5}.webp`,
        src: '',
        closest: selector => (selector === '#image-link, #highres' ? anchor : null),
    };
    assert.equal(adapter.isAnalysisPending(img), false, 'not waiting for the API');
    assert.equal(adapter.isAnalysisExcluded(img), false, 'the DOM original is analysed');
    assert.equal(adapter.resolve(img), original);
    await flush();
    // API は失敗する設定だが、そもそも 1 度も呼ばれない（DOM 原本で完結する）。
    assert.deepEqual(calls, [], 'no lookup is needed for the DOM original');

    // 動画ポストのポスターは従来どおり画像として解析しない。
    const videoAnchor = pageAnchor(`https://s.sankakucomplex.com/data/d4/30/${MD5}.mp4?e=1&m=page`);
    const poster = {
        tagName: 'IMG',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/preview/d4/30/sample-${MD5}.webp`,
        src: '',
        closest: selector => (selector === '#image-link, #highres' ? videoAnchor : null),
    };
    assert.equal(adapter.isAnalysisExcluded(poster), true);
});

test('another post URL found in the page HTML is not stored as the original', async () => {
    const pageHtml = [
        '<html><body>',
        // サイドバー等、別投稿の原本らしい URL（要求した投稿の MD5 を含まない）。
        `<script>window.__X = {"file_url":"https://s.example-cdn.test/data/ab/cd/${OTHER_MD5}.png"};</script>`,
        '</body></html>',
    ].join('');
    const { adapter, calls } = loadAdapters(HOSTS[0], {
        posts: [],
        pathname: '/ja/posts',
        search: '?tags=x',
        pageHtml,
    });
    const thumb = listThumb();
    assert.equal(adapter.resolve(thumb), null);
    await flush();
    await flush();
    await flush();
    assert.equal(adapter.resolve(thumb), null, 'a URL that is not this post is never adopted');
    // 一覧ページの条件が効いていること（事前取得が走る）。
    assert.equal(calls.some(call => call.url.includes('/keyset?')), true, 'the listing is primed');
    assert.equal(
        calls.some(call => /tags=(?:id%3A|md5%3A)/.test(call.url)),
        true,
        'the post was looked up individually'
    );
});

test('a second VIDEO element on a post page does not borrow the page original', async () => {
    const { adapter, context, calls } = loadAdapters(HOSTS[0], { pathname: '/ja/posts/AZrKYmJ63M5' });
    const original = `https://s.sankakucomplex.com/data/d4/30/${MD5}.mp4?e=1&m=page`;
    context.document.getElementById = id => (id === 'image-link' ? pageAnchor(original) : null);

    // 本文の動画（MD5 が一致する）はその原本。
    const main = {
        tagName: 'VIDEO',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/preview/d4/30/sample-${MD5}.webp`,
        src: '',
        closest: () => null,
    };
    assert.deepEqual([...adapter.videoCandidates(main)], [original]);
    assert.equal(adapter.videoOriginal(main), original);

    // 関連動画のプレビュー等（MD5 が違う）には割り当てない。
    const related = {
        tagName: 'VIDEO',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/preview/aa/bb/sample-${OTHER_MD5}.webp`,
        src: '',
        closest: () => null,
    };
    assert.deepEqual([...adapter.videoCandidates(related)], [], 'no original for another video');
    assert.equal(adapter.videoOriginal(related), '', 'no original for another video');

    // 未ロードで MD5 が読めない VIDEO は従来どおりページの原本を使う。
    const unloaded = { tagName: 'VIDEO', isConnected: true, currentSrc: '', src: '', closest: () => null };
    assert.deepEqual([...adapter.videoCandidates(unloaded)], [original]);

    // 待機列が流れた後も、本文の原本が別動画へ割り当たらない。
    return flush().then(() => {
        assert.equal(adapter.videoOriginal(related), '', 'still no original for another video');
        assert.equal(calls.some(call => call.url.includes(MD5)), false, 'the post was never requested for the other video');
    });
});

test('an uppercase MD5 in the thumbnail still resolves the DOM original', async () => {
    const upper = MD5.toUpperCase();
    const { adapter, context, calls } = loadAdapters(HOSTS[0], { pathname: '/ja/posts/AZrKYmJ63M5' });
    const original = `https://s.sankakucomplex.com/data/d4/30/${MD5}.png?e=1&m=page`;
    context.document.getElementById = id => (id === 'image-link' ? pageAnchor(original) : null);
    // リンクの内側には無い形にして、MD5 照合の経路を通す。
    const thumb = {
        tagName: 'IMG',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/preview/d4/30/sample-${upper}.png?e=1`,
        src: '',
        closest: () => null,
    };
    assert.equal(adapter.resolve(thumb), original, 'the DOM original is used for an uppercase md5');

    // 表記ゆれでキャッシュキーが分かれないこと（同じ投稿は 1 回だけ照会する）。
    const listing = loadAdapters(HOSTS[0], { pathname: '/' });
    const upperThumb = listThumb({
        src: `https://v.sankakucomplex.com/data/preview/d4/30/sample-${upper}.avif?e=1`,
        id: null,
    });
    const lowerThumb = listThumb({
        src: `https://v.sankakucomplex.com/data/preview/d4/30/sample-${MD5}.avif?e=1`,
        id: null,
    });
    assert.equal(listing.adapter.resolve(upperThumb), null);
    await flush();
    assert.equal(listing.adapter.resolve(lowerThumb), apiPost().file_url, 'the same entry is reused');
    assert.equal(listing.calls.length, 1, 'the post is looked up once');
    void calls;
});

test('a signed href without an extension is not returned as an image URL', () => {
    const { adapter, context } = loadAdapters(HOSTS[0], { pathname: '/ja/posts/AZrKYmJ63M5' });
    const original = `https://s.sankakucomplex.com/data/d4/30/${MD5}?e=1&m=page`;
    context.document.getElementById = id => (id === 'image-link' ? pageAnchor(original) : null);
    const anchor = pageAnchor(original);
    const img = {
        tagName: 'IMG',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/preview/d4/30/sample-${MD5}.webp`,
        src: '',
        closest: selector => (selector === '#image-link, #highres' ? anchor : null),
    };
    assert.equal(adapter.resolve(img), null, 'an unclassified original is not analysed as an image');
    const video = {
        tagName: 'VIDEO',
        isConnected: true,
        currentSrc: `https://v.sankakucomplex.com/data/preview/d4/30/sample-${MD5}.webp`,
        src: '',
        closest: selector => (selector === '#image-link, #highres' ? anchor : null),
    };
    assert.deepEqual([...adapter.videoCandidates(video)], [], 'and not as a video either');
});

/* ------------------------------------------------- 429 の減衰・ゲート・一覧状態 */

function readInternals(context, expression) {
    return vm.runInContext(expression, context);
}

test('a rate-limit penalty decays while no 429 recurs and still grows on a new one', () => {
    const { context, now } = loadAdapters(HOSTS[0]);
    vm.runInContext('mediaBoardApplyBackoff("api", 1000)', context);
    assert.equal(readInternals(context, 'mediaBoardPenalty("api")'), 1000);

    // 429 が続く間は倍々で広がる。
    vm.runInContext('mediaBoardApplyBackoff("api", 1000)', context);
    assert.equal(readInternals(context, 'mediaBoardPenalty("api")'), 2000);

    // さらに重なると 4000 まで上がる。
    vm.runInContext('mediaBoardApplyBackoff("api", 1000)', context);
    assert.equal(readInternals(context, 'mediaBoardPenalty("api")'), 4000);

    // 429 が無い時間が続くと、60 秒で半分ずつ下がる。
    now.value += 60000;
    assert.equal(readInternals(context, 'mediaBoardPenalty("api")'), 2000);
    now.value += 60000;
    assert.equal(readInternals(context, 'mediaBoardPenalty("api")'), 1000);

    // 減衰後の 429 は、保存済みの生値（4000）ではなく、いま有効な値から倍にする。
    vm.runInContext('mediaBoardApplyBackoff("api", 1000)', context);
    assert.equal(readInternals(context, 'mediaBoardPenalty("api")'), 2000);
});

test('requests queued behind a 429 are not sent', async () => {
    const { adapter, calls } = loadAdapters(HOSTS[0], { posts: [], apiStatus: 429 });
    const thumbs = ['B1', 'B2', 'B3', 'B4'].map(id => listThumb({ id }));
    for (const thumb of thumbs) adapter.resolve(thumb);
    await flush();
    await flush();
    await flush();

    const apiCalls = calls.filter(call => call.url.includes('sankakuapi.com'));
    assert.equal(apiCalls.length, 1, 'only the request that hit the 429 is sent');
});

test('a gated API result is not cached as a failure', async () => {
    const { adapter, context, calls, now } = loadAdapters(HOSTS[0], { posts: [], apiStatus: 429 });
    // 1 件目が 429 を受け、2 件目はその間にキューへ並ぶ（送信されずに返る）。
    const first = listThumb({ id: 'C1' });
    const second = listThumb({ id: 'C2' });
    adapter.resolve(first);
    adapter.resolve(second);
    await flush();
    await flush();

    const apiCalls = calls.filter(call => call.url.includes('sankakuapi.com'));
    assert.equal(apiCalls.length, 1, 'only the first lookup is sent');
    const skipped = readInternals(context, 'mediaBoardCache.get("id:C2")');
    assert.equal(
        Boolean(skipped && skipped.failed),
        false,
        'a request that was never sent is not recorded as a failure'
    );

    // 待機が明ければ、送らなかった投稿を引き直す。
    now.value += 120000;
    adapter.resolve(second);
    await flush();
    assert.equal(calls.filter(call => call.url.includes(`id%3AC2`)).length >= 1, true);
});

test('a full three-page prime stays in the cache', async () => {
    const { adapter, context, now } = loadAdapters(HOSTS[0], {
        pathname: '/ja/posts',
        search: '?tags=x',
        posts: [],
    });
    // カーソルでページを決める（カーソルを渡さない実装は 1 ページ目を繰り返す）。
    const pageForCursor = cursor => (cursor === 'cursor-2' ? 3 : cursor === 'cursor-1' ? 2 : 1);
    const requestedPages = [];
    context.fetch = async (url) => {
        if (!String(url).includes('/keyset?')) return { ok: false, status: 404 };
        const cursor = new URL(String(url)).searchParams.get('next') || '';
        const page = pageForCursor(cursor);
        requestedPages.push(page);
        const data = Array.from({ length: 100 }, (_, index) => {
            const serial = String((page - 1) * 100 + index + 1).padStart(32, '0');
            return {
                id: `P${page}_${index}`,
                md5: serial,
                file_ext: 'png',
                file_type: 'image/png',
                file_url: `https://s.sankakucomplex.com/data/ab/cd/${serial}.png`,
            };
        });
        return {
            ok: true,
            status: 200,
            json: async () => ({ data, meta: page < 3 ? { next: `cursor-${page}` } : {} }),
        };
    };

    adapter.match();
    await flush();
    for (let index = 0; index < 2; index += 1) {
        now.value += 20 * 1000; // 一覧の再取得間隔を空ける
        adapter.match();
        await flush();
    }
    assert.deepEqual(requestedPages, [1, 2, 3], 'the cursor advances through three pages');

    // 3 ページ分（id: と md5: の両方）がキャッシュに残っている。
    for (const pageNumber of [1, 2, 3]) {
        const idKey = `id:P${pageNumber}_0`;
        const record = readInternals(context, `mediaBoardCache.get(${JSON.stringify(idKey)})`);
        assert.ok(record && record.fileUrl, `${idKey} survives the prime`);
        const md5Key = `md5:${String((pageNumber - 1) * 100 + 1).padStart(32, '0')}`;
        assert.ok(
            readInternals(context, `mediaBoardCache.get(${JSON.stringify(md5Key)})`),
            `${md5Key} survives`
        );
    }
    // 上限は 3 ページ分（600 キー）より十分大きい。
    assert.equal(readInternals(context, 'MEDIA_BOARD_CACHE_MAX_ENTRIES') >= 1000, true);
});

test('a listing response that arrives after a URL change does not update the new listing', async () => {
    const { context, adapter } = loadAdapters(HOSTS[0], {
        pathname: '/ja/posts',
        search: '?tags=first',
        posts: [],
    });
    let releaseFirst = null;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
    const originalFetch = context.fetch;
    let keysetCalls = 0;
    context.fetch = async (url, options) => {
        if (String(url).includes('/keyset?')) {
            keysetCalls += 1;
            if (keysetCalls === 1) {
                await firstGate;
                return { ok: true, status: 200, json: async () => ({ data: [], meta: { next: 'cursor-first' } }) };
            }
            return { ok: true, status: 200, json: async () => ({ data: [], meta: { next: 'cursor-second' } }) };
        }
        return originalFetch(url, options);
    };

    adapter.match();
    await new Promise(resolve => setTimeout(resolve, 5));
    // 一覧の URL（tags）が変わる。
    context.location.search = '?tags=second';
    context.location.href = `https://${HOSTS[0]}/ja/posts?tags=second`;
    adapter.match();
    await new Promise(resolve => setTimeout(resolve, 5));
    releaseFirst();
    await flush();
    await flush();

    assert.equal(readInternals(context, 'mediaBoardListingState.next'), 'cursor-second');
    assert.equal(readInternals(context, 'mediaBoardListingState.url').includes('tags=second'), true);
});

test('a page fallback that is not sent does not consume the attempt budget', async () => {
    // (a) 入口のゲートで止まる場合。
    const gated = loadAdapters(HOSTS[0], { posts: [], pathname: '/ja/posts/AZrKYmJ63M5' });
    vm.runInContext('mediaBoardApplyBackoff("page", 60000)', gated.context);
    const beforeGate = readInternals(gated.context, 'mediaBoardPageFallbackCount');
    await vm.runInContext(`mediaBoardPageFallback("AZrKYmJ63M5", "${MD5}")`, gated.context);
    assert.equal(readInternals(gated.context, 'mediaBoardPageFallbackCount'), beforeGate);

    // (b) 送信直前のバジェット確認で止まる場合（待機中に予算が埋まる）。
    const budgeted = loadAdapters(HOSTS[0], { posts: [], pathname: '/ja/posts/AZrKYmJ63M5' });
    const beforeBudget = readInternals(budgeted.context, 'mediaBoardPageFallbackCount');
    const originalSetTimeout = budgeted.context.setTimeout;
    budgeted.context.setTimeout = (callback, ms) => originalSetTimeout(() => {
        // 待っている間に、5 分あたりの予算を使い切る。
        vm.runInContext(
            'mediaBoardPageTimestamps = new Array(MEDIA_BOARD_PAGE_BUDGET_MAX).fill(Date.now())',
            budgeted.context
        );
        callback();
    }, 0);
    await vm.runInContext(`mediaBoardPageFallback("AZrKYmJ63M5", "${MD5}")`, budgeted.context);
    assert.equal(
        readInternals(budgeted.context, 'mediaBoardPageFallbackCount'),
        beforeBudget,
        'a send that was skipped is refunded'
    );
});

test('updating a cached entry keeps it from being evicted first', () => {
    const { context } = loadAdapters(HOSTS[0]);
    vm.runInContext(`
        mediaBoardCacheSet('a', { at: 1 });
        mediaBoardCacheSet('b', { at: 2 });
        mediaBoardCacheSet('a', { at: 3 });
        for (let index = 0; index < MEDIA_BOARD_CACHE_MAX_ENTRIES - 1; index += 1) {
            mediaBoardCacheSet('k' + index, { at: 4 });
        }
        globalThis.__cacheKeys = [...mediaBoardCache.keys()];
    `, context);
    const keys = readInternals(context, '__cacheKeys');
    assert.equal(keys.includes('a'), true, 'the refreshed entry survives');
    assert.equal(keys.includes('b'), false, 'the untouched oldest entry is evicted');
});

test('lookups are paced by the declared intervals', async () => {
    const { adapter, context } = loadAdapters(HOSTS[0], {
        pathname: '/ja/posts/AZrKYmJ63M5',
        posts: [],
    });
    // 遅延を捨てずに記録する（実時間は待たない）。
    const delays = [];
    const originalSetTimeout = context.setTimeout;
    context.setTimeout = (callback, ms) => {
        delays.push(ms);
        return originalSetTimeout(callback, 0);
    };
    context.Math.random = () => 0;

    adapter.resolve(listThumb());
    await flush();
    const api = delays.filter(ms => ms === 350);
    assert.equal(api.length >= 1, true, `the API lookup waits its interval: ${JSON.stringify(delays)}`);

    delays.length = 0;
    await vm.runInContext(`mediaBoardPageFallback("AZrKYmJ63M5", "${MD5}")`, context);
    const min = readInternals(context, 'MEDIA_BOARD_PAGE_MIN_DELAY_MS');
    const page = delays.filter(ms => ms >= min);
    assert.equal(page.length >= 1, true, `the page fetch waits at least ${min}ms: ${JSON.stringify(delays)}`);
});

test('a penalty stored before the timestamp existed still decays', () => {
    const { context, now } = loadAdapters(HOSTS[0]);
    const key = readInternals(context, 'MEDIA_BOARD_BACKOFF_KEY');
    // 更新前の版が保存した形（時刻キーなし）。
    context.sessionStorage.setItem(key, JSON.stringify({ apiPenalty: 12000 }));
    assert.equal(readInternals(context, 'mediaBoardPenalty("api")'), 12000);
    // 読み込んだ時点から減衰が始まる。
    now.value += 60000;
    assert.equal(readInternals(context, 'mediaBoardPenalty("api")'), 6000);
    now.value += 120000;
    // 合計 3 分 → 1/8。
    assert.equal(readInternals(context, 'mediaBoardPenalty("api")'), 1500);
});

/* ------------------------------------------------------ 解析中の表示（解析対象） */

function loadAnalyzingBadgeRule() {
    const start = contentSource.indexOf('function shouldShowAnalyzingBadge(');
    assert.ok(start > 0, 'the rule is defined in content.js');
    let depth = 0;
    let end = -1;
    const bodyStart = contentSource.indexOf('{', start);
    for (let index = bodyStart; index < contentSource.length; index += 1) {
        const character = contentSource[index];
        if (character === '{') depth += 1;
        else if (character === '}') {
            depth -= 1;
            if (depth === 0) { end = index + 1; break; }
        }
    }
    assert.ok(end > 0, 'the rule is closed');
    const context = vm.createContext({});
    vm.runInContext(
        `${contentSource.slice(start, end)}\nglobalThis.__rule = shouldShowAnalyzingBadge;`,
        context,
        { filename: 'analyzing-badge-rule.js' }
    );
    return context.__rule;
}

test('an adapter-resolved image shows Analyzing on a page that is not Pixiv', () => {
    const rule = loadAnalyzingBadgeRule();
    // 一覧のサムネイル（アダプターが原本を解決済み）。キャッシュの温冷で変わらない。
    assert.equal(rule({ isPixiv: false, isLocalFile: false, isLinkedImage: true }, {}), true);
    // Pixiv・ローカルは従来どおり。
    assert.equal(rule({ isPixiv: true, isLocalFile: false, isLinkedImage: false }, {}), true);
    assert.equal(rule({ isPixiv: false, isLocalFile: true, isLinkedImage: false }, {}), true);
    // アダプター対象外の画像は従来どおり出さない。
    assert.equal(rule({ isPixiv: false, isLocalFile: false, isLinkedImage: false }, {}), false);
    // 全サイト設定は引き続きすべてで出す。
    assert.equal(rule({ isPixiv: false, isLocalFile: false, isLinkedImage: false }, { analyzeEverywhere: true }), true);
    assert.equal(rule(null, {}), false);
});

test('the analyzing decision reads the adapter-resolved flag', () => {
    assert.match(contentSource, /const shouldShowBadge = shouldShowAnalyzingBadge\(\{ isPixiv, isLocalFile, isLinkedImage \}, settings\);/);
    // 待機中の表示と同じ設定で止められる。
    assert.match(contentSource, /!shouldShowBadge \|\| !settings\.showAnalyzingBadge/);
});

/* --------------------------------------- 保留中の Analyzing を待っている間は保つ */

function loadPendingKeeper() {
    const start = contentSource.indexOf('function createPendingAnalyzingBadgeKeeper(options)');
    assert.ok(start > 0, 'the keeper is present');
    let depth = 0;
    const bodyStart = contentSource.indexOf('{', start);
    let end = -1;
    for (let index = bodyStart; index < contentSource.length; index += 1) {
        if (contentSource[index] === '{') depth += 1;
        else if (contentSource[index] === '}') {
            depth -= 1;
            if (depth === 0) { end = index + 1; break; }
        }
    }
    assert.ok(end > start, 'the keeper is closed');
    const context = vm.createContext({});
    vm.runInContext(
        `${contentSource.slice(start, end)}\nglobalThis.makeKeeper = createPendingAnalyzingBadgeKeeper;`,
        context
    );
    return context.makeKeeper;
}

function keeperHarness({ pending = true, connected = true, showOk = true } = {}) {
    let now = 0;
    const timers = [];
    const shown = [];
    const state = { pending, connected };
    let hideCount = 0;
    const keeper = loadPendingKeeper()({
        img: { get isConnected() { return state.connected; } },
        intervalMs: 20000,
        maxAgeMs: 5 * 60 * 1000,
        now: () => now,
        setTimer: (callback, ms) => {
            timers.push({ callback, ms, at: now, cancelled: false });
            return timers.length - 1;
        },
        clearTimer: id => { if (timers[id]) timers[id].cancelled = true; },
        isStillPending: () => state.pending,
        show: () => {
            if (!showOk) return false;
            shown.push(now);
            return true;
        },
        hide: () => { hideCount += 1; },
    });
    const advance = ms => {
        now += ms;
        const next = timers.filter(timer => !timer.cancelled && timer.at + timer.ms <= now);
        for (const timer of next) {
            timer.cancelled = true;
            timer.callback();
        }
    };
    return { keeper, timers, shown, state, advance, hides: () => hideCount };
}

test('the pending badge is kept while the resolution is still pending', () => {
    const harness = keeperHarness();
    assert.equal(harness.shown.length, 1, 'the badge is shown once');
    harness.advance(20000);
    assert.equal(harness.hides(), 0, 'still pending: the badge stays');
    harness.advance(20000);
    assert.equal(harness.hides(), 0);
    assert.equal(harness.keeper.isRunning(), true);
});

test('the pending badge stops after the per-element 5 minute cap', () => {
    const harness = keeperHarness();
    harness.advance(20000 * 14); // 280 秒
    assert.equal(harness.hides(), 0);
    harness.advance(20000); // 300 秒 = 上限
    assert.equal(harness.hides(), 1, 'the badge is cleared at the cap');
    assert.equal(harness.keeper.isRunning(), false);
});

test('the pending badge stops when the resolution arrives or the element leaves', () => {
    const arrived = keeperHarness();
    arrived.state.pending = false;
    arrived.advance(20000);
    assert.equal(arrived.hides(), 1);
    assert.equal(arrived.keeper.isRunning(), false);

    const removed = keeperHarness();
    removed.state.connected = false;
    removed.advance(20000);
    assert.equal(removed.hides(), 1);
});

test('no keeper runs when the badge cannot be shown', () => {
    const harness = keeperHarness({ showOk: false });
    assert.equal(harness.shown.length, 0);
    assert.equal(harness.keeper.isRunning(), false);
    harness.advance(60000);
    assert.equal(harness.hides(), 0);
});

test('a video analysis shows an analyzing badge until it finishes', () => {
    // 動画は取得に時間がかかるので、画像と同じ Analyzing を出す。
    assert.match(uiSource, /function showVideoAnalyzingBadge\(element\)/);
    assert.match(uiSource, /const analyzingBadge = showVideoAnalyzingBadge\(element\);/);
    assert.match(uiSource, /if \(analyzingBadge\) \{\s*try \{ removeAnalyzingBadge\(analyzingBadge\); \} catch \(error\) \{ \/\* ignore \*\/ \}\s*\}/);
    assert.match(uiSource, /if \(window\.settings && window\.settings\.showAnalyzingBadge === false\) return null;/);
});

/* ------------------------------------- 引き継いだ Analyzing を必ず片付ける */

function loadContentHelper(name, endMarker) {
    const start = contentSource.indexOf(`function ${name}(`);
    assert.ok(start > 0, `${name} is present`);
    // 終端マーカー（`\n}\n`）は閉じ括弧を含めて切り出す。
    const end = contentSource.indexOf(endMarker, start);
    assert.ok(end > start, `${name} end marker`);
    const sliceEnd = endMarker === '\n}\n' ? end + 2 : end;
    const context = vm.createContext({ Object, Array, String, Boolean, WeakMap, Map });
    vm.runInContext(
        `${contentSource.slice(start, sliceEnd)}\nglobalThis.__helper = ${name};`,
        context,
        { filename: `${name}.js` }
    );
    return { helper: context.__helper, context };
}

test('an adopted analyzing badge is registered so the run can clear it', () => {
    const { helper } = loadContentHelper('createAnalyzingBadgeStateForRun', '\n}\n');
    const registered = new Map();
    const register = (img, state) => registered.set(img, state);
    const img = { id: 'img' };
    const badge = { id: 'badge' };

    const adopted = helper(img, 7, badge, register);
    assert.equal(adopted.badge, badge);
    assert.equal(adopted.runId, 7);
    assert.equal(registered.get(img), adopted, 'the run owns the adopted badge');

    // 引き継ぎが無い場合は登録しない（既存の解析中バッジを消さない）。
    registered.clear();
    const fresh = helper(img, 8, null, register);
    assert.equal(fresh.badge, null);
    assert.equal(registered.size, 0);
});

test('the analysis clears the adopted badge when it finishes', () => {
    // 引き継いだ状態は runId 付きで登録され、finally の clearImageAnalyzingBadge(img, runId)
    // と一致する（一致しないとバッジが残る）。
    assert.match(contentSource, /const analyzingBadgeState = createAnalyzingBadgeStateForRun\(\s*img,\s*runId,\s*takePendingAnalyzingBadge\(img\),\s*\(target, state\) => imageAnalyzingBadgeStates\.set\(target, state\),\s*\);/);
    assert.match(contentSource, /clearImageAnalyzingBadge\(img, runId\);/);
});

test('a broken adapter does not stop the pending check for the others', () => {
    const start = contentSource.indexOf('function adapterAnalysisPending(img)');
    const end = contentSource.indexOf('\n}\n', start) + 3;
    assert.ok(start > 0 && end > start, 'adapterAnalysisPending is present');
    const context = vm.createContext({ Array, String, Boolean });
    vm.runInContext(
        `${contentSource.slice(start, end)}\nglobalThis.__pending = adapterAnalysisPending;`,
        context,
        { filename: 'adapter-pending.js' }
    );
    const img = {};
    const throwingAdapter = {
        match: () => { throw new Error('broken adapter'); },
        isAnalysisPending: () => true,
    };
    const pendingAdapter = {
        match: () => true,
        isAnalysisPending: () => true,
    };
    // 先頭のアダプターが例外を投げても、後続が保留中なら true。
    context.window = { SiteAdapters: [throwingAdapter, pendingAdapter] };
    assert.equal(context.__pending(img), true);

    // isAnalysisPending が投げる場合も後続を見る。
    const throwingPending = { match: () => true, isAnalysisPending: () => { throw new Error('boom'); } };
    context.window.SiteAdapters = [throwingPending, pendingAdapter];
    assert.equal(context.__pending(img), true);

    // どのアダプターも保留でなければ false。
    context.window.SiteAdapters = [throwingAdapter, { match: () => false, isAnalysisPending: () => true }];
    assert.equal(context.__pending(img), false);
});
