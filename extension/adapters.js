// adapters.js - Site-specific image URL resolvers

/**
 * Pixivで解析対象外とするGIF URLを判定する。
 * @param {string} value - URL文字列
 * @returns {boolean} - GIFならtrue
 */
// アダプター群がこのページに注入されたかを 1 行だけ残す（サポート用）。
// 設定は後から読み込まれるため、準備できるまで少し待つ。
(function announceAdaptersLoaded(attempt) {
    try {
        if (window.settings && window.settings.debugMode !== true) {
            // デバッグログが無効なら何も出さず、待ち続けもしない。
            return;
        }
        if (window.settings && window.settings.debugMode === true) {
            let patternCount = 0;
            let hostPattern = false;
            try {
                const matches = (chrome?.runtime?.getManifest?.().content_scripts?.[0]?.matches) || [];
                patternCount = matches.length;
                hostPattern = matches.some(pattern => String(pattern).includes(String(location.hostname || '').split('.').slice(-2).join('.')));
            } catch (error) {
                // manifest が読めない場合は 0 のまま。
            }
            console.log('[AI Meta Viewer] adapters.js loaded', {
                host: String(location.hostname || ''),
                patternCount,
                hostPattern,
            });
            return;
        }
    } catch (error) {
        return;
    }
    if (attempt < 30) setTimeout(() => announceAdaptersLoaded(attempt + 1), 100);
})(0);

function isPixivGifUrl(value) {
    return /\.gif(?:[?#]|$)/i.test(String(value || ''));
}

const pixivAdImageUrlCache = new WeakMap();

function normalizePixivImageUrl(value, baseUrl) {
    if (!value) return null;
    try {
        const url = new URL(value, baseUrl);
        url.search = '';
        url.hash = '';
        url.pathname = url.pathname.replace(/^\/c\/[^/]+\//, '/');
        return `${url.origin}${url.pathname}`;
    } catch (e) {
        return null;
    }
}

/**
 * Pixivの検索データに含まれる広告枠の画像URLを取得する。
 * @param {Document} document - PixivページのDocument
 * @returns {Set<string>} 正規化済みの広告画像URL
 */
function getPixivAdImageUrls(document) {
    const nextData = document?.getElementById('__NEXT_DATA__');
    if (!nextData) return new Set();

    const serializedData = nextData.textContent;
    const cached = pixivAdImageUrlCache.get(nextData);
    if (cached?.serializedData === serializedData) return cached.urls;

    const urls = new Set();
    try {
        const data = JSON.parse(serializedData);
        const preloadedStateStr = data.props?.pageProps?.serverSerializedPreloadedState;
        if (preloadedStateStr) {
            const state = JSON.parse(preloadedStateStr);
            const searchResults = state.search?.illust?.data;
            if (Array.isArray(searchResults)) {
                for (const work of searchResults) {
                    if (work?.isAdContainer !== true) continue;
                    const imageUrls = [work.url, work.thumbnailUrl, ...Object.values(work.urls || {})];
                    for (const imageUrl of imageUrls) {
                        const normalizedUrl = normalizePixivImageUrl(imageUrl, document.location?.href);
                        if (normalizedUrl) urls.add(normalizedUrl);
                    }
                }
            }
        }
    } catch (e) {
        // ページのデータ形式が変わった場合も、他の広告判定は続ける。
    }

    pixivAdImageUrlCache.set(nextData, { serializedData, urls });
    return urls;
}

function isPixivAdUrl(value) {
    if (!value) return false;
    try {
        const url = new URL(value, window.location.href);
        return url.hostname === 'ads-pixiv.net' || url.hostname.endsWith('.ads-pixiv.net') ||
            /^\/ads(?:\/|$)/i.test(url.pathname);
    } catch (e) {
        return false;
    }
}

function isPixivAdImage(img) {
    const parentLink = img.closest('a');
    const imageUrls = [img.currentSrc, img.src];
    if (imageUrls.some(isPixivAdUrl) || isPixivAdUrl(parentLink?.href)) return true;

    if (img.closest('[data-ad-container], [data-ad-slot], [data-gtm-recommend-ad], .ad-container, .pixiv-ad, .advertisement')) {
        return true;
    }

    const adImageUrls = getPixivAdImageUrls(img.ownerDocument || document);
    return imageUrls.some(url => {
        const normalizedUrl = normalizePixivImageUrl(url, window.location.href);
        return normalizedUrl && adImageUrls.has(normalizedUrl);
    });
}

// --- Civitai ドメイン ---
// civitai.red は civitai.com の完全なミラー（同じ Next.js アプリ・同じ画像 CDN・
// 同じ /api/download/models を中継する）なので、ページのドメインだけを広げる。
// 画像 CDN の候補は従来どおり image-b1/b2.civitai.com を使う。
const CIVITAI_PAGE_HOSTS = /(^|\.)civitai\.(?:com|red)$/i;

/**
 * Civitai のページかどうか（本家とミラーを同一視する）。
 * @param {string} hostname
 * @param {string} title
 * @returns {boolean}
 */
function isCivitaiPageHost(hostname, title) {
    if (CIVITAI_PAGE_HOSTS.test(String(hostname || ''))) return true;
    return typeof title === 'string' && title.includes('Civitai');
}

/**
 * Civitai API（/api/download/models/...）の origin。
 * ミラー上では同じミラーへ投げる（civitai.com が使えない環境でも動くように）。
 * @returns {string}
 */
function civitaiApiOrigin() {
    try {
        const origin = String(window.location.origin || '');
        if (/^https?:\/\//i.test(origin) && CIVITAI_PAGE_HOSTS.test(String(window.location.hostname || ''))) {
            return origin;
        }
    } catch (error) {
        // location が読めない場合は本家にフォールバックする。
    }
    return 'https://civitai.com';
}

// --- Danbooru 2.x 系 ---
// 投稿ページは画像コンテナに data-file-url を持つ。一覧ページのサムネイルは
// cdn.<host>/180x180/<xx>/<yy>/<md5>.jpg で、原本は同じ CDN の
// original/<xx>/<yy>/<md5>.<ext>。サムネイルからは拡張子が分からないため候補を順に試す
// （実測で最多の JPG を先頭に置く）。
// Danbooru 本体とその all-ages ミラー、danbooru.org も同じ 2.x 系の URL レイアウト
// （/180x180/ → /original/<xx>/<yy>/<md5>.<ext>）。
const DANBOORU_HOSTS = /(^|\.)(?:aibooru\.online|danbooru\.donmai\.us|safebooru\.donmai\.us|danbooru\.org)$/i;
const DANBOORU_ORIGINAL_EXTENSIONS = Object.freeze(['jpg', 'png', 'webp']);
// サムネイルを配信する CDN ホスト（対象サイト本体と配信ドメイン）。
const DANBOORU_MEDIA_HOSTS = /(^|\.)(?:aibooru\.online|aibooru\.download|donmai\.us|danbooru\.org)$/i;
// 動画投稿の原本候補。mp4 が大半で、webm も少数ある（一覧サムネイルからは区別できない）。
const DANBOORU_VIDEO_EXTENSIONS = Object.freeze(['mp4', 'webm']);
const DANBOORU_VIDEO_FILE = /\.(?:mp4|m4v|mov|webm|mkv)$/i;
// 一覧のサムネイルには拡張子が無いので、タグで動画投稿を見分ける。
const DANBOORU_VIDEO_TAGS = /(?:^|\s)(?:video|animated)(?:\s|$)/;
// 本家 Danbooru は /180x180/<2hex>/<2hex>/<32hex>.jpg、短縮IDの派生サイトは
// /180x180/<shortId>.jpg のようにディレクトリを持たない。どちらも原本は
// /original/<prefix><id>.<ext> になる。
const DANBOORU_THUMB_PATTERN =
    /\/\/([^/]+)\/(?:180x180|inline-preview|preview|sample)\/(?:([0-9a-f]{2})\/([0-9a-f]{2})\/(?:sample-)?([0-9a-f]{32})|([A-Za-z0-9]{12}))\.[a-z0-9]+/i;

/**
 * サムネイル URL から原本の候補を作る。
 * @param {string} src
 * @returns {string[]|null}
 */
function danbooruOriginalCandidates(src, extensions = DANBOORU_ORIGINAL_EXTENSIONS) {
    const match = String(src || '').match(DANBOORU_THUMB_PATTERN);
    if (!match) return null;
    const host = match[1];
    const dirA = match[2];
    const dirB = match[3];
    const fileId = match[4] || match[5];
    const directoryPrefix = dirA && dirB ? `${dirA}/${dirB}/` : '';
    return extensions.map(ext => `https://${host}/original/${directoryPrefix}${fileId}.${ext}`);
}

/**
 * 動画投稿の原本候補（無ければ空配列）。
 * 投稿ページは画像コンテナの data-file-url が原本を指すので確定（1 件）。
 * 一覧ページはサムネイルの md5 とタグ（video / animated）から mp4 / webm を組み立てる。
 * @param {Element} element - img / video
 * @returns {string[]}
 */
function danbooruVideoCandidates(element) {
    if (!element) return [];
    const fromDom = danbooruFileUrlFromDom(element);
    if (fromDom && DANBOORU_VIDEO_FILE.test(fromDom)) return [fromDom];
    const article = typeof element.closest === 'function' ? element.closest('article[data-tags]') : null;
    const tags = article ? String(article.getAttribute('data-tags') || '') : '';
    if (!DANBOORU_VIDEO_TAGS.test(tags)) return [];
    const candidates = danbooruOriginalCandidates(
        element.currentSrc || element.src,
        DANBOORU_VIDEO_EXTENSIONS
    );
    return Array.isArray(candidates) ? candidates : [];
}

/**
 * 動画投稿の第一候補（無ければ空文字）。
 * @param {Element} element
 * @returns {string}
 */
function danbooruVideoOriginal(element) {
    const candidates = danbooruVideoCandidates(element);
    return candidates.length > 0 ? candidates[0] : '';
}

/**
 * 投稿ページの data-file-url（画像コンテナ）を読む。
 * @param {Element} img
 * @returns {string}
 */
function danbooruFileUrlFromDom(img) {
    if (!img || typeof img.closest !== 'function') return '';
    const holder = img.closest('[data-file-url]');
    if (!holder) return '';
    return holder.getAttribute('data-file-url') || '';
}

// --- Gelbooru 系 ---
// 投稿ページは <img id="image" src="https://imgN.<host>/images/<dir>/<hash>.<ext>"> で原本を出す。
// 一覧ページのサムネイルは同じホストの
// /thumbnails/<dir...>/thumbnail_<hash>.<ext>、大きい画像は /samples/<dir...>/sample_<hash>.<ext>。
// 原本は必ず /images/<dir...>/<hash>.<ext> なので、ディレクトリを保ったまま置き換える。
// ハッシュの長さはサイトにより 32 (md5) / 40 (sha1) と異なるため、長さは問わない。
const GELBOORU_HOSTS = /(^|\.)(?:gelbooru\.com|safebooru\.org|rule34\.xxx|xbooru\.com)$/i;
const GELBOORU_THUMB_PATTERN =
    /\/\/([^/]+)\/(?:thumbnails|samples)\/((?:[^/]+\/)+)(?:thumbnail_|sample_)?([0-9a-z]+)\.([a-z0-9]+)(?:[?#]|$)/i;
// 原本の拡張子はサムネイルと一致しないことがある（例: thumbnail .jpg / original .jpeg）。
const GELBOORU_ORIGINAL_EXTENSIONS = Object.freeze(['png', 'jpeg', 'jpg', 'webp', 'gif']);
// 動画投稿の原本候補。一覧のポスターから拡張子を推定する。
const GELBOORU_VIDEO_EXTENSIONS = Object.freeze(['mp4', 'webm']);
const GELBOORU_VIDEO_FILE = /\.(?:mp4|m4v|mov|webm|mkv)$/i;
// Gelbooru 系は一覧の投稿へ video タグを付ける。animated だけの投稿は
// アニメーション画像のことがあるため動画扱いにしない。
const GELBOORU_VIDEO_TAG = /(?:^|\s)video(?:\s|$)/i;

/**
 * Gelbooru 系のサムネイル/サンプル URL から原本の候補を作る。
 * @param {string} src
 * @returns {string[]|null}
 */
function gelbooruOriginalCandidates(src, extensionsOverride = null) {
    const match = String(src || '').match(GELBOORU_THUMB_PATTERN);
    if (!match) return null;
    const host = match[1];
    const directories = match[2];
    const hash = match[3];
    const extension = match[4].toLowerCase();
    const extensions = Array.isArray(extensionsOverride)
        ? extensionsOverride
        : [extension, ...GELBOORU_ORIGINAL_EXTENSIONS]
            .filter((value, index, list) => value && list.indexOf(value) === index);
    return extensions.map(ext => `https://${host}/images/${directories}${hash}.${ext}`);
}

/**
 * 要素に付いた投稿タグ（title 属性など）を返す。
 * @param {Element} element
 * @returns {string}
 */
function gelbooruElementTags(element) {
    if (!element) return '';
    const read = node => {
        if (!node) return '';
        const title = typeof node.getAttribute === 'function' ? node.getAttribute('title') : '';
        if (typeof title === 'string' && title) return title;
        if (typeof node.title === 'string' && node.title) return node.title;
        return '';
    };
    const direct = read(element);
    if (direct) return direct;
    const article = typeof element.closest === 'function' ? element.closest('article') : null;
    if (article && typeof article.querySelector === 'function') {
        const image = article.querySelector('img');
        const title = (typeof image?.getAttribute === 'function' ? image.getAttribute('title') : '') || image?.title || '';
        if (title) return title;
        const articleTitle = typeof article.getAttribute === 'function' ? article.getAttribute('title') : '';
        if (articleTitle) return articleTitle;
    }
    return '';
}

/**
 * Gelbooru 系の動画原本候補。投稿ページの <video>/<source> はその URL を優先し、
 * 一覧のポスターは動画タグがある場合だけ /images/... の mp4/webm を試す。
 * @param {Element} element
 * @returns {string[]}
 */
function gelbooruVideoCandidates(element) {
    if (!element) return [];
    const results = [];
    const push = value => {
        if (typeof value !== 'string' || !value) return;
        if (!GELBOORU_VIDEO_FILE.test(value)) return;
        if (!results.includes(value)) results.push(value);
    };
    if (element.tagName === 'VIDEO') {
        if (typeof element.currentSrc === 'string') push(element.currentSrc);
        if (typeof element.src === 'string') push(element.src);
        if (typeof element.querySelectorAll === 'function') {
            for (const source of element.querySelectorAll('source[src]')) {
                push(source.getAttribute?.('src') || source.src);
            }
        }
        if (results.length === 0) {
            const poster = typeof element.getAttribute === 'function' ? element.getAttribute('poster') : '';
            if (poster) {
                const derived = gelbooruOriginalCandidates(poster, GELBOORU_VIDEO_EXTENSIONS);
                if (derived) return derived;
            }
        }
        return results;
    }
    if (!GELBOORU_VIDEO_TAG.test(gelbooruElementTags(element))) return [];
    const derived = gelbooruOriginalCandidates(element.currentSrc || element.src, GELBOORU_VIDEO_EXTENSIONS);
    return Array.isArray(derived) ? derived : [];
}

function gelbooruVideoOriginal(element) {
    const candidates = gelbooruVideoCandidates(element);
    return candidates.length > 0 ? candidates[0] : '';
}

// --- 署名付き原本を API で解決する画像ボード系列 ---
// サムネイルから原本 URL を組み立てることはできない（署名がパス依存で、失効も約 1 時間）。
// そこで投稿 ID（または MD5）から公開 API を引いて署名付き原本を取得し、短い TTL で
// メモリに持つ。取得は非同期なので resolve() は 1 回目に null を返し、取得完了後に
// 拡張側へ再解析を要求する。
const MEDIA_BOARD_HOSTS =
    /(^|\.)(?:chan\.sankakucomplex\.com|beta\.sankakucomplex\.com|www\.sankakucomplex\.com|sankaku\.app)$/i;
const MEDIA_BOARD_API = 'https://sankakuapi.com/v2/posts';
const MEDIA_BOARD_ORIGINAL_TTL_MS = 45 * 60 * 1000; // 署名の失効（約 60 分）より短く
// 取得できなかった結果の保持時間。429 や一時的な失敗を 45 分引きずると、
// 制限が解けたあとも「表示されない」ままになるため短くする。
const MEDIA_BOARD_FAILED_TTL_MS = 60 * 1000;
// 外部実測との突き合わせで決めた値。すべて直列（同時 1）で回す。
//  - API: 約 3 req/秒（Zerex の BASE_RPS=3、gallery-dl の現行実装は待ちなし直列）
//  - 投稿ページ HTML: 3〜6 秒のランダム待ち（gallery-dl の HTML 時代の wait-min/max）
//  - ページ側は 5 分で 100 回まで（Hydrus のバースト上限）
const MEDIA_BOARD_API_INTERVAL_MS = 350;
// 実測: 250ms 間隔では 429（ユーザー実機）、3〜6 秒では 120 件連続で 0 件。
// 間を取って 1.8〜2.4 秒から始め、429 を受けたらペナルティで 3〜6 秒帯へ移行する。
const MEDIA_BOARD_PAGE_MIN_DELAY_MS = 1800;
const MEDIA_BOARD_PAGE_MAX_DELAY_MS = 2400;
const MEDIA_BOARD_PAGE_BUDGET_MAX = 100;
const MEDIA_BOARD_PAGE_BUDGET_WINDOW_MS = 5 * 60 * 1000;
const MEDIA_BOARD_API_BACKOFF_MS = 60 * 1000;
const MEDIA_BOARD_PAGE_BACKOFF_MS = 2 * 60 * 1000;
const MEDIA_BOARD_BACKOFF_KEY = 'aiMetaViewerMediaBoardBackoff';
// 一覧 API を 1 回だけ引いて投稿表を作る（個別照会を大幅に減らす）。
const MEDIA_BOARD_LISTING_LIMIT = 100;
const MEDIA_BOARD_LISTING_MAX_PAGES = 3;
const MEDIA_BOARD_LISTING_MIN_INTERVAL_MS = 15000;
const MEDIA_BOARD_LISTING_SETTLE_MS = 2000;
let mediaBoardListingState = { url: '', nextPage: 1, next: '', fetched: 0, running: false, lastAt: 0 };
let mediaBoardListingPromise = null;
// mediaBoardListingPromise がどの一覧状態のためのものか（URL 変更の検出に使う）。
let mediaBoardListingPromiseState = null;
const MEDIA_BOARD_HTTP_TOO_MANY = 429;

/** 429 の記憶（F5 でリセットされないようタブ単位で保持する） */
function mediaBoardReadBackoff() {
    try {
        const raw = sessionStorage.getItem(MEDIA_BOARD_BACKOFF_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
        return {};
    }
}

function mediaBoardWriteBackoff(state) {
    try {
        sessionStorage.setItem(MEDIA_BOARD_BACKOFF_KEY, JSON.stringify(state));
    } catch (error) {
        // 保存できなくても動作は継続する。
    }
}

function mediaBoardBackoffRemaining(channel) {
    const state = mediaBoardReadBackoff();
    const until = Number(state[channel]) || 0;
    return Math.max(0, until - Date.now());
}

/**
 * 429 応答から待ち時間を読む。gallery-dl と同じく X-RateLimit-Reset を優先し、
 * 無ければ既定値を使う。`_tags-explicit-limit` は恒久（待っても解けない）。
 * @param {Response} response
 * @returns {{until: number|null, permanent: boolean}}
 */
async function mediaBoardReadRateLimit(response) {
    let until = null;
    let permanent = false;
    try {
        const reset = response?.headers?.get?.('X-RateLimit-Reset');
        if (reset != null && String(reset).trim() !== '') {
            const value = Number(String(reset).trim());
            if (Number.isFinite(value) && value > 0) {
                // 1e9 以上は epoch 秒、それ未満は「残り秒」とみなす。
                until = value > 1e9 ? value * 1000 : Date.now() + value * 1000;
            }
        }
    } catch (error) {
        until = null;
    }
    try {
        // 429 の本文は手掛かりが数文字入るだけなので、読む量に上限を置く。
        const body = typeof response?.clone === 'function'
            ? (await response.clone().text()).slice(0, MEDIA_BOARD_BODY_INSPECT_BYTES)
            : '';
        if (body && body.includes('_tags-explicit-limit')) permanent = true;
    } catch (error) {
        // 本文が読めなくても待ち時間の判定は続行する。
    }
    return { until, permanent };
}

function mediaBoardApplyBackoff(channel, ms, untilOverride = null) {
    const state = mediaBoardReadBackoff();
    const requested = Number(untilOverride) > Date.now() ? Number(untilOverride) : Date.now() + ms;
    const until = Math.max(Number(state[channel]) || 0, requested);
    state[channel] = until;
    // 429 が再発するたびに、その経路の間隔を倍々で広げる（1000ms から
    // 12000ms まで）。倍々の元は「いま有効な間隔」なので、静かな期間で
    // 減衰した後に 1 回だけ 429 が来ても最大値へ跳ねない。
    const penaltyKey = `${channel}Penalty`;
    const currentPenalty = mediaBoardPenalty(channel);
    const nextPenalty = Math.min(Math.max(currentPenalty * 2, 1000), 12000);
    state[penaltyKey] = nextPenalty;
    state[`${penaltyKey}At`] = Date.now();
    mediaBoardWriteBackoff(state);
    mediaBoardDebug('rate limited', {
        channel,
        waitSeconds: Math.round((until - Date.now()) / 1000),
        nextIntervalMs: nextPenalty,
    });
    // 待っていることが分かるよう、右上に控えめに出す（終われば自動で消える）。
    try {
        if (typeof window.__aiMetaViewerSiteStatus?.waiting === 'function') {
            window.__aiMetaViewerSiteStatus.waiting(until, channel === 'page' ? 'post pages' : 'api');
        }
    } catch (error) {
        // 表示の失敗は取得処理に影響させない。
    }
}

// 429 が起きないまま経過すると、追加間隔をこの時間で半減させる。
const MEDIA_BOARD_PENALTY_DECAY_MS = 60 * 1000;

/**
 * 429 を経験した経路の追加間隔（0 なら通常）。
 *
 * 最後の 429 からの経過時間に応じて連続的に減衰させる（60 秒で半分）。
 * 429 が続く間は applyBackoff が都度書き戻すため、拡大は維持される。
 * @param {'api'|'page'} channel
 * @returns {number} 追加で待つミリ秒
 */
function mediaBoardPenalty(channel) {
    const state = mediaBoardReadBackoff();
    const penaltyKey = `${channel}Penalty`;
    const penalty = Number(state[penaltyKey]) || 0;
    if (penalty <= 0) return 0;
    const atKey = `${penaltyKey}At`;
    let at = Number(state[atKey]) || 0;
    if (!at) {
        // 更新前の版が保存した値には時刻が無い。ここで時刻を補い、以降は
        // 減衰が効くようにする（補わないと 429 が来るまで全額のまま残る）。
        at = Date.now();
        state[atKey] = at;
        mediaBoardWriteBackoff(state);
    }
    const elapsed = Date.now() - at;
    if (elapsed <= 0) return penalty;
    const decayed = penalty / Math.pow(2, elapsed / MEDIA_BOARD_PENALTY_DECAY_MS);
    return decayed < 1 ? 0 : Math.round(decayed);
}
const MEDIA_BOARD_VIDEO_EXT = /\.(?:mp4|m4v|mov|webm|mkv)$/i;
// API が知らない投稿（ログインでしか見えない等）は投稿ページから原本を拾う。
// 投稿ページは HTML が重いので 1 ページあたりの回数を絞るが、自動ページ送りで
// 同じ URL のまま項目が増えるサイトがあるため、URL が変わったら回数を戻す。
const MEDIA_BOARD_PAGE_FALLBACK_MAX = 120;
// 送信しなかった（ゲート待ち・予算切れ）ことを表す戻り値。null と区別して、
// 実際には送っていない要求を「取得失敗」としてキャッシュしないために使う。
const MEDIA_BOARD_SKIPPED = Object.freeze({ skipped: true });
let mediaBoardPageFallbackCount = 0;
let mediaBoardPageFallbackUrl = '';

// 応答本文の検査に読む上限（429 の本文と投稿ページ HTML）。
const MEDIA_BOARD_BODY_INSPECT_BYTES = 64 * 1024;
const MEDIA_BOARD_HTML_INSPECT_BYTES = 512 * 1024;
// キャッシュは Service Worker が生きている間ずっと残る。上限を置いて古い
// エントリから捨てる（挿入順 = 古い順）。1 投稿は id: と md5: の 2 キーを持つ
// ため、一覧の最大取り込み数（3 ページ × 100 件 × 2 キー = 600）より十分
// 大きくしないと、事前取得したばかりの投稿が捨てられる。
const MEDIA_BOARD_CACHE_MAX_ENTRIES = 1000;
const mediaBoardCache = new Map();

/**
 * メディアボードの照合結果キャッシュへ書く。上限を超えたら最古を捨てる。
 * @param {string} key
 * @param {Object} value
 */
function mediaBoardCacheSet(key, value) {
    // 既存キーの更新は挿入順を変えないため、一度消してから入れ直す。
    // これをしないと、よく更新されるエントリが「最古」のまま捨てられる。
    mediaBoardCache.delete(key);
    if (mediaBoardCache.size >= MEDIA_BOARD_CACHE_MAX_ENTRIES) {
        const oldest = mediaBoardCache.keys().next();
        if (!oldest.done) mediaBoardCache.delete(oldest.value);
    }
    mediaBoardCache.set(key, value);
}
let mediaBoardMatchLogged = false;

/**
 * 調査用ログ。既存の debugLog は既知フィールド以外を落とすため、
 * ここはデバッグログ有効時にコンソールへ直接出す（コンソールで mediaBoard で絞れる）。
 */
let mediaBoardDebugSent = 0;
/** デバッグログが有効か（すべての出力はこれ 1 か所で判定する） */
function mediaBoardDebugEnabled() {
    return typeof window !== 'undefined' && Boolean(window.settings) && window.settings.debugMode === true;
}

function mediaBoardDebug(message, detail) {
    try {
        if (!mediaBoardDebugEnabled()) return;
        const payload = { label: `mediaBoard ${message}`, ...(detail || {}) };
        // Service Worker 側のコンソール（background.js の行）へ送る。
        if (mediaBoardDebugSent < 400 && typeof window.__aiMetaViewerAdapterDiagnostics === 'function') {
            mediaBoardDebugSent += 1;
            window.__aiMetaViewerAdapterDiagnostics(payload);
        }
        // ページ側のコンソールにも出す（isolated world）。
        // DevTools でオブジェクトを展開しなくても読めるよう、JSON 文字列でも出す。
        if (mediaBoardDebugSent <= 400) {
            let text = '';
            try { text = JSON.stringify(payload).slice(0, 800); } catch (e) { text = ''; }
            console.log(`[AI Meta Viewer] ${payload.label}`, text || detail || {});
        }
    } catch (error) {
        // ログ失敗は本処理に影響させない。
    }
}
const mediaBoardPending = new Map();
const mediaBoardQueue = { chain: Promise.resolve(), pending: 0 };
let mediaBoardPageTimestamps = [];

/** 投稿 ID（article の data-id）を読む */
function mediaBoardPostId(element) {
    if (!element || typeof element.closest !== 'function') return '';
    const article = element.closest('article[data-id]');
    if (article) return String(article.getAttribute('data-id') || '');
    const link = element.closest('a[href*="/posts/"]');
    const href = link ? String(link.getAttribute('href') || '') : '';
    const match = href.match(/\/posts\/([A-Za-z0-9]{6,})\/?(?:[?#]|$)/);
    return match ? match[1] : '';
}

/**
 * サムネイル URL から MD5 を読む。
 *
 * 返す値は小文字にそろえる。URL 側は大文字で書かれることがあり、比較
 * （原本 href の照合）とキャッシュキー（`md5:`）の両方で同じ表記を使う。
 * @param {Element} element
 * @returns {string} 32 桁の小文字 hex。読めなければ空文字
 */
function mediaBoardMd5(element) {
    const value = String(element?.currentSrc || element?.src || '');
    const match = value.match(/\/data\/(?:preview|sample)\/(?:[0-9a-f]{2}\/){2}(?:sample-)?([0-9a-f]{32})/i);
    return match ? match[1].toLowerCase() : '';
}

/** 探索キー（投稿 ID 優先、無ければ MD5） */
function mediaBoardKey(element) {
    const id = mediaBoardPostId(element);
    if (id) return `id:${id}`;
    const md5 = mediaBoardMd5(element);
    return md5 ? `md5:${md5}` : '';
}

/** 相対 / プロトコル相対の URL を絶対 URL にする */
function mediaBoardAbsoluteUrl(value) {
    const text = mediaBoardDecode(value).trim();
    if (/^https?:\/\//i.test(text)) return text;
    if (text.startsWith('//')) return `https:${text}`;
    if (text.startsWith('/')) return `${window.location.origin}${text}`;
    return '';
}

function mediaBoardDecode(value) {
    return String(value || '').replace(/&amp;/g, '&').replace(/&#38;/g, '&');
}

/**
 * 投稿ページは原本リンク（#image-link / #highres）に署名付き URL を持つ。
 * 表示中の画像はサンプルなので、その祖先リンクをそのまま使う。
 * @param {Element} element
 * @returns {{fileUrl: string, ext: string}|null}
 */
function mediaBoardSignedFromDom(element) {
    if (!element || typeof element.closest !== 'function') return null;
    const inline = element.closest('#image-link, #highres');
    const anchor = inline ||
        (typeof document.getElementById === 'function'
            ? (document.getElementById('image-link') || document.getElementById('highres'))
            : null);
    if (!anchor || typeof anchor.getAttribute !== 'function') return null;
    const href = mediaBoardDecode(anchor.getAttribute('href'));
    if (!/^https?:\/\/[^/]+\/data\//i.test(href)) return null;
    // 文書全体から拾った原本リンクは、その要素の原本だと確認できる場合だけ使う。
    // MD5 が読めるなら一致を必須にする（IMG のアバターや、本文以外の VIDEO
    // 要素に本文の原本を割り当てない）。MD5 が読めない場合だけ、従来どおり
    // ページのリンクを VIDEO に限って使う（ポスターはリンクの内側に無い）。
    if (!inline) {
        const md5 = mediaBoardMd5(element);
        if (md5) {
            if (!href.toLowerCase().includes(md5)) return null;
        } else if (String(element.tagName || '').toUpperCase() !== 'VIDEO') {
            return null;
        }
    }
    const ext = (href.match(/\.([a-z0-9]+)(?:[?#]|$)/i) || [])[1];
    const normalizedExt = String(ext || '').toLowerCase();
    // 拡張子が読めない URL は画像か動画か決められない。画像経路へ流すと
    // 動画を画像として取得してしまうので、分類が付くまで返さない。
    if (!normalizedExt) return null;
    return { fileUrl: href, ext: normalizedExt };
}

/** 旧 UI のロケール接頭辞（/ja/ 等）。無ければ新 UI とみなす */
function mediaBoardLegacyLocale() {
    const match = String(window.location.pathname || '').match(/^\/([a-z]{2}(?:-[a-z]{2})?)\//i);
    return match ? match[1] : '';
}

/**
 * 投稿ページ HTML から署名付き原本を拾う（API が知らない投稿向け）。
 * @param {string} id
 * @param {string} md5
 * @returns {Promise<Object|null>}
 */
async function mediaBoardPageFallback(id, md5) {
    const locale = mediaBoardLegacyLocale();
    if (!id || !locale) return null;
    const currentUrl = String(window.location.href || '');
    if (currentUrl !== mediaBoardPageFallbackUrl) {
        mediaBoardPageFallbackUrl = currentUrl;
        mediaBoardPageFallbackCount = 0;
    }
    if (mediaBoardPageFallbackCount >= MEDIA_BOARD_PAGE_FALLBACK_MAX) {
        mediaBoardDebug('page fallback budget exhausted', {
            id,
            used: mediaBoardPageFallbackCount,
            max: MEDIA_BOARD_PAGE_FALLBACK_MAX,
        });
        return null;
    }
    const url = `${window.location.origin}/${locale}/posts/${encodeURIComponent(id)}`;
    if (mediaBoardGate('page') > 0) return null;
    if (!mediaBoardPageBudgetAllows()) {
        mediaBoardDebug('page budget exhausted', { id, max: MEDIA_BOARD_PAGE_BUDGET_MAX });
        mediaBoardApplyBackoff('page', MEDIA_BOARD_PAGE_BACKOFF_MS);
        return null;
    }
    mediaBoardPageFallbackCount += 1;
    let response = null;
    try {
        response = await mediaBoardRunSerial(() => fetch(url, { credentials: 'same-origin' }), 'page');
    } catch (error) {
        mediaBoardDebug('page fetch failed', { id, error: String(error && error.message || error) });
        return null;
    }
    // 送信しなかった要求は予算を戻す（バックオフ明けに取り戻せるようにする）。
    if (response === MEDIA_BOARD_SKIPPED) {
        mediaBoardPageFallbackCount = Math.max(0, mediaBoardPageFallbackCount - 1);
        return null;
    }
    if (response && response.status === MEDIA_BOARD_HTTP_TOO_MANY) {
        const limit = await mediaBoardReadRateLimit(response);
        mediaBoardApplyBackoff('page', MEDIA_BOARD_PAGE_BACKOFF_MS, limit.until);
        return null;
    }
    mediaBoardDebug('page fetch', {
        id,
        ok: Boolean(response && response.ok),
        status: response && response.status,
        redirected: Boolean(response && response.redirected),
    });
    // ログイン切れ等で別ページへ飛んだ場合は、その HTML を原本として扱わない。
    if (!response || !response.ok || response.redirected === true) return null;
    const html = (await response.text()).slice(0, MEDIA_BOARD_HTML_INSPECT_BYTES);
    if (typeof html !== 'string' || html.length === 0) return null;

    // 1) 原本リンク（#image-link / #highres）。属性順に依存しないようタグ単位で見る。
    const anchorHrefs = [];
    for (const tag of html.match(/<a\b[^>]*>/gi) || []) {
        if (!/id="(?:image-link|highres)"/i.test(tag)) continue;
        const href = tag.match(/href="([^"]+)"/i);
        if (href) anchorHrefs.push(mediaBoardAbsoluteUrl(href[1]));
    }
    // 2) それ以外は HTML 全体から原本らしい URL を拾う（プレビュー/サンプルを除く）。
    const htmlUrls = [];
    const urlPattern = /(?:https?:)?\/\/[^\s"'<>]*\/(?:data|o)\/[^\s"'<>]+|\/(?:data|o)\/[^\s"'<>]+/gi;
    for (const raw of html.match(urlPattern) || []) {
        const absolute = mediaBoardAbsoluteUrl(raw);
        if (absolute) htmlUrls.push(absolute);
    }
    const isOriginalLike = url => /\.(?:png|jpe?g|gif|webp|mp4|webm|m4v|mov|mkv)(?:[?#]|$)/i.test(url) &&
        !/\/(?:preview|sample)\//i.test(url);
    // `#image-link` / `#highres` はその投稿ページ自身の原本。HTML 全体から拾う URL は
    // サイドバー等の別投稿のこともあるため、要求した投稿の MD5 を含むときだけ採る。
    const anchorCandidates = anchorHrefs.filter(Boolean).filter(isOriginalLike);
    const scrapedCandidates = htmlUrls.filter(isOriginalLike);
    const candidates = anchorCandidates.concat(scrapedCandidates);
    const chosen = anchorCandidates[0] ||
        (md5
            ? scrapedCandidates.find(href => href.toLowerCase().includes(md5)) || null
            : null);
    if (typeof mediaBoardDebug === 'function') {
        const hosts = [...new Set(candidates.map(url => {
            const match = url.match(/^https?:\/\/([^/]+)/i);
            return match ? match[1] : '?';
        }))];
        mediaBoardDebug('page parse', {
            id,
            htmlLength: html.length,
            hasImageLink: /id="image-link"/i.test(html),
            hasHighres: /id="highres"/i.test(html),
            hasOriginalHost: /s\.sankakucomplex\.com/i.test(html),
            anchorCount: anchorHrefs.length,
            candidateCount: candidates.length,
            candidateHosts: hosts.slice(0, 3),
            chosen: Boolean(chosen),
        });
    }
    if (!chosen) return null;
    const ext = (chosen.match(/\.([a-z0-9]+)(?:[?#]|$)/i) || [])[1];
    return {
        id,
        md5,
        fileUrl: chosen,
        ext: String(ext || '').toLowerCase(),
        at: Date.now(),
    };
}

function mediaBoardCachedFresh(record) {
    if (!record) return false;
    const ttl = record.failed ? MEDIA_BOARD_FAILED_TTL_MS : MEDIA_BOARD_ORIGINAL_TTL_MS;
    return (Date.now() - record.at) < ttl;
}

/** 429 を受けたらその経路を止める。止まっている間は問い合わせない */
function mediaBoardGate(channel) {
    const remaining = mediaBoardBackoffRemaining(channel);
    if (remaining <= 0) return 0;
    mediaBoardDebug('skipped while rate limited', { channel, waitSeconds: Math.round(remaining / 1000) });
    return remaining;
}

function mediaBoardSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(ms, 15000))));
}

/** 投稿ページの取得量が 5 分で上限に達していないか（Hydrus のバースト上限に倣う） */
function mediaBoardPageBudgetAllows() {
    const now = Date.now();
    mediaBoardPageTimestamps = mediaBoardPageTimestamps.filter(at => now - at < MEDIA_BOARD_PAGE_BUDGET_WINDOW_MS);
    return mediaBoardPageTimestamps.length < MEDIA_BOARD_PAGE_BUDGET_MAX;
}

/** 解決待ちの件数を右上に出す（429 の待機表示中は触らない） */
function mediaBoardUpdateBusyPill() {
    try {
        const status = window.__aiMetaViewerSiteStatus;
        if (!status || typeof status.busy !== 'function') return;
        if (mediaBoardBackoffRemaining('page') > 0 || mediaBoardBackoffRemaining('api') > 0) return;
        status.busy(mediaBoardQueue.pending > 0 ? `AI Meta Viewer · resolving originals… (${mediaBoardQueue.pending})` : '');
    } catch (error) {
        // 表示の失敗は取得処理に影響させない。
    }
}

/**
 * すべての取得を直列に流す（同時アクセス 1）。
 * @param {Function} task
 * @param {'api'|'page'} kind
 * @returns {Promise<any>}
 */
async function mediaBoardRunSerial(task, kind) {
    mediaBoardQueue.pending += 1;
    mediaBoardUpdateBusyPill();
    const run = mediaBoardQueue.chain.then(async () => {
        // 429 で保存した追加間隔は API 経路でも効かせる。固定 350ms に戻すと
        // バックオフ明けに同じ間隔で 429 を再発させる。
        let delay = MEDIA_BOARD_API_INTERVAL_MS + mediaBoardPenalty('api');
        if (kind === 'page') {
            delay = MEDIA_BOARD_PAGE_MIN_DELAY_MS +
                Math.random() * (MEDIA_BOARD_PAGE_MAX_DELAY_MS - MEDIA_BOARD_PAGE_MIN_DELAY_MS) +
                mediaBoardPenalty('page');
        }
        await mediaBoardSleep(delay);
        // 待っている間に、先に流れた要求が 429 を保存していることがある。
        // 送信直前に確認し、止まっている間は送らない。
        if (mediaBoardGate(kind) > 0) return MEDIA_BOARD_SKIPPED;
        if (kind === 'page') {
            if (!mediaBoardPageBudgetAllows()) return MEDIA_BOARD_SKIPPED;
            mediaBoardPageTimestamps.push(Date.now());
        }
        return task();
    });
    mediaBoardQueue.chain = run.then(() => undefined, () => undefined);
    try {
        return await run;
    } finally {
        mediaBoardQueue.pending -= 1;
        mediaBoardUpdateBusyPill();
    }
}

/** 取得完了後に拡張へ再解析を要求する */
function mediaBoardRequestReanalysis(element) {
    if (!element || !element.isConnected) return;
    try {
        const hasHook = typeof window.__aiMetaViewerReanalyze === 'function';
        mediaBoardDebug('reanalysis requested', {
            hasHook,
            tag: element.tagName,
            connected: element.isConnected,
        });
        if (hasHook) window.__aiMetaViewerReanalyze(element);
    } catch (error) {
        // 再解析の要求失敗は取得結果を壊さない。
    }
}

/** API の 1 投稿からキャッシュ用レコードを作る（作れなければ null） */
function mediaBoardRecordFromPost(post, fallback = {}) {
    if (!post || typeof post !== 'object') return null;
    const fileUrl = typeof post.file_url === 'string' && post.file_url ? post.file_url : '';
    if (!fileUrl) return null;
    return {
        id: typeof post.id === 'string' ? post.id : (fallback.id || ''),
        md5: typeof post.md5 === 'string' ? post.md5 : (fallback.md5 || ''),
        fileUrl,
        ext: String(post.file_ext || '').toLowerCase(),
        at: Date.now(),
    };
}

/** レコードを ID / MD5 の両方で引けるように保存する */
function mediaBoardStoreRecord(key, record) {
    if (!record) return false;
    // 同じ投稿には署名の違う URL が複数あり得る（API と投稿ページ、再取得）。
    // 新しい署名で上書きすると、進行中の解析が「URL が変わった」と判断して
    // 結果を捨ててしまうため、生きている既存レコードを優先する。
    // エイリアス（id:／md5:）にも同じガードを掛ける。ここだけ無条件に書くと、
    // 古い取得結果が新しい署名のレコードを上書きしてしまう。
    const storeGuarded = storeKey => {
        if (!storeKey) return false;
        const existing = mediaBoardCache.get(storeKey);
        if (existing && existing.fileUrl && mediaBoardCachedFresh(existing)) {
            if (!record.md5 || !existing.md5 || existing.md5 === record.md5) return false;
        }
        mediaBoardCacheSet(storeKey, record);
        return true;
    };
    let stored = storeGuarded(key);
    if (record.id) stored = storeGuarded(`id:${record.id}`) || stored;
    if (record.md5) stored = storeGuarded(`md5:${record.md5}`) || stored;
    return stored;
}

/** 一覧ページの tags（サイトのクエリをそのまま使う） */
function mediaBoardListingTags() {
    try {
        const params = new URLSearchParams(String(window.location.search || ''));
        const tags = params.get('tags');
        return typeof tags === 'string' ? tags.trim() : '';
    } catch (error) {
        return '';
    }
}

/**
 * 一覧 API を 1 回引いて投稿表を作る。
 * 個別の ?tags=id: 照会を減らすのが目的で、失敗しても個別経路が動く。
 */
function mediaBoardPrimeListing() {
    const tags = mediaBoardListingTags();
    const locale = mediaBoardLegacyLocale();
    if (!tags || !locale) return null;
    const currentUrl = String(window.location.href || '');
    if (mediaBoardListingState.url !== currentUrl) {
        mediaBoardListingState = { url: currentUrl, nextPage: 1, next: '', fetched: 0, running: false, lastAt: 0 };
    }
    // 進行中の要求は、同じ一覧状態のためのものだけを共有する。URL（tags）が
    // 変わって新しい状態ができた場合は、古い応答を待たずに新しい要求を出す。
    if (mediaBoardListingPromise && mediaBoardListingPromiseState === mediaBoardListingState) {
        return mediaBoardListingPromise;
    }
    if (mediaBoardListingState.fetched >= MEDIA_BOARD_LISTING_MAX_PAGES) return null;
    if (mediaBoardGate('api') > 0) return null;
    if (Date.now() - mediaBoardListingState.lastAt < MEDIA_BOARD_LISTING_MIN_INTERVAL_MS) return null;

    const runState = mediaBoardListingState;
    runState.running = true;
    runState.lastAt = Date.now();
    const page = runState.nextPage;
    mediaBoardListingPromise = (async () => {
        // カーソル（keyset）だけを使う。実測で page 指定は 200 で空配列を返すことがあり
        // （同じ URL が数分後には 100 件返る）、予備取得の当てにならないため
        // フォールバックは持たない（R12）。
        if (mediaBoardGate('api') > 0) return;
        const cursor = runState.next;
        const keyset = new URLSearchParams({ tags, limit: String(MEDIA_BOARD_LISTING_LIMIT) });
        if (cursor) keyset.set('next', cursor);
        const url = `${MEDIA_BOARD_API}/keyset?${keyset.toString()}`;
        let response = null;
        try {
            response = await mediaBoardRunSerial(() => fetch(url, { credentials: 'omit' }), 'api');
        } catch (error) {
            mediaBoardDebug('listing fetch failed', { error: String(error && error.message || error) });
            return;
        }
        if (response && response.status === MEDIA_BOARD_HTTP_TOO_MANY) {
            const limit = await mediaBoardReadRateLimit(response);
            if (limit.permanent) {
                runState.fetched = MEDIA_BOARD_LISTING_MAX_PAGES;
                return;
            }
            mediaBoardApplyBackoff('api', MEDIA_BOARD_API_BACKOFF_MS, limit.until);
            return;
        }
        if (!response || !response.ok) return;
        let payload = null;
        try {
            payload = await response.json();
        } catch (error) {
            return;
        }
        const posts = Array.isArray(payload) ? payload : (payload?.data || []);
        let added = 0;
        for (const post of posts) {
            const record = mediaBoardRecordFromPost(post);
            if (record && mediaBoardStoreRecord(`id:${record.id}`, record)) added += 1;
        }
        // URL が変わっていたら、古い応答をカーソル等へ反映しない
        // （別の tags で得たカーソルを次の検索に使わない）。
        if (runState !== mediaBoardListingState) {
            mediaBoardDebug('listing response dropped', { page, posts: posts.length, added });
            return;
        }
        if (payload?.meta?.next) {
            runState.next = String(payload.meta.next);
        } else {
            // 続きが無い一覧は、同じ先頭ページを取り直さずに終了する。
            runState.fetched = MEDIA_BOARD_LISTING_MAX_PAGES;
        }
        mediaBoardDebug('listing primed', { page, posts: posts.length, added });
        if (payload?.meta?.next) runState.fetched += 1;
        runState.nextPage = page + 1;
    })().catch(() => {}).finally(() => {
        runState.running = false;
        if (mediaBoardListingPromiseState === runState) mediaBoardListingPromise = null;
    });
    mediaBoardListingPromiseState = runState;
    return mediaBoardListingPromise;
}

/**
 * 一覧の取り込みが終わるまで少し待つ（終われば個別照会を省ける）。
 * @returns {Promise<void>}
 */
function mediaBoardSettleListing() {
    const promise = mediaBoardListingPromise || mediaBoardPrimeListing();
    if (!promise) return Promise.resolve();
    return Promise.race([
        promise.then(() => undefined).catch(() => undefined),
        new Promise(resolve => setTimeout(resolve, MEDIA_BOARD_LISTING_SETTLE_MS)),
    ]);
}

/** 投稿 ID / MD5 から署名付き原本を取得する（同時実行と結果を共有） */
function mediaBoardLookup(key, element, md5Hint = '') {
    const cached = mediaBoardCache.get(key);
    if (mediaBoardCachedFresh(cached)) return Promise.resolve(cached);
    if (mediaBoardPending.has(key)) return mediaBoardPending.get(key);
    const tag = key.startsWith('md5:') ? `md5:${key.slice(4)}` : `id:${key.slice(3)}`;
    const postId = key.startsWith('id:') ? key.slice(3) : '';
    // 一覧のタグで動画と分かる投稿は、投稿ページ取得（重い）を省く。
    const videoTagged = (() => {
        try {
            if (!element || typeof element.closest !== 'function') return false;
            const article = element.closest('article[data-tags]');
            const tags = article ? String(article.getAttribute('data-tags') || '') : '';
            return /(?:^|\s)video(?:\s|$)/i.test(tags);
        } catch (error) {
            return false;
        }
    })();
    const md5 = (key.startsWith('md5:') ? key.slice(4) : md5Hint) || '';
    mediaBoardDebug('lookup start', { key, host: String(window.location.hostname || '') });
    const promise = (async () => {
        // 一覧 API の結果で足りるならここで終わる（個別照会を 1 回節約）。
        await mediaBoardSettleListing();
        const primed = mediaBoardCache.get(key);
        if (mediaBoardCachedFresh(primed)) return primed;
        if (mediaBoardGate('api') > 0) {
            // レート制限の待ち時間は「解決待ち」ではない。待機表示を固着させない
            // ため、この投稿は今回あきらめる（次回の解析で再試行する）。
            mediaBoardDebug('api gated', { key, waitMs: mediaBoardGate('api') });
            return null;
        }
        let response = null;
        try {
            response = await mediaBoardRunSerial(
                () => fetch(`${MEDIA_BOARD_API}?tags=${encodeURIComponent(tag)}&limit=1`, { credentials: 'omit' }),
                'api'
            );
        } catch (error) {
            mediaBoardDebug('api fetch failed', { key, error: String(error && error.message || error) });
        }
        // 送信しなかった要求は「取得できなかった」わけではない。失敗として
        // キャッシュすると、待機が明けても再試行されなくなる。
        if (response === MEDIA_BOARD_SKIPPED) return null;
        if (response && response.status === MEDIA_BOARD_HTTP_TOO_MANY) {
            const limit = await mediaBoardReadRateLimit(response);
            if (limit.permanent) {
                mediaBoardDebug('search limit reached', { key });
                mediaBoardCacheSet(key, { fileUrl: '', ext: '', at: Date.now(), failed: true });
                return null;
            }
            mediaBoardApplyBackoff('api', MEDIA_BOARD_API_BACKOFF_MS, limit.until);
            return null;
        }
        mediaBoardDebug('api result', { key, ok: Boolean(response && response.ok), status: response && response.status });
        if (response && response.ok) {
            let payload = null;
            try {
                payload = await response.json();
            } catch (error) {
                // 不正な JSON は取得失敗として扱い、下の失敗キャッシュへ流す。
                mediaBoardDebug('api json invalid', { key });
            }
            const post = Array.isArray(payload) ? payload[0] : payload?.data?.[0];
            if (post) {
                const record = mediaBoardRecordFromPost(post, { id: postId, md5 });
                if (record && mediaBoardStoreRecord(key, record)) return record;
            }
        }
        if (videoTagged) {
            mediaBoardDebug('page fallback skipped', { key, reason: 'video-tag' });
            mediaBoardCacheSet(key, { fileUrl: '', ext: '', at: Date.now(), failed: true });
            return null;
        }
        // API が知らない投稿は投稿ページから拾う（ログイン済みのセッションで取得）。
        // 待ち合わせは mediaBoardPageFallback 内の直列ランナーが行う。
        const fromPage = await mediaBoardPageFallback(postId || '', md5);
        mediaBoardDebug('page fallback result', {
            key,
            locale: mediaBoardLegacyLocale(),
            found: Boolean(fromPage),
        });
        if (fromPage) {
            mediaBoardStoreRecord(key, fromPage);
            return fromPage;
        }
        // 取得できない結果も一定時間は保持し、同じ投稿を何度も叩かない。
        mediaBoardCacheSet(key, { fileUrl: '', ext: '', at: Date.now(), failed: true });
        return null;
    })().catch(() => null).finally(() => {
        mediaBoardPending.delete(key);
    });
    mediaBoardPending.set(key, promise);
    promise.then(record => {
        if (record) {
            mediaBoardRequestReanalysis(element);
            return;
        }
        // 解決できなかった場合も「待機中の表示」を片付ける。
        try {
            window.__aiMetaViewerAnalysisSettled?.(element);
        } catch (error) {
            // 表示の後始末失敗は無視する。
        }
    });
    return promise;
}

/** キャッシュ（未取得なら取得を開始） */
function mediaBoardResolveElement(element) {
    const key = mediaBoardKey(element);
    if (!key) return null;
    const cached = mediaBoardCache.get(key);
    if (mediaBoardCachedFresh(cached)) return cached;
    mediaBoardLookup(key, element, mediaBoardMd5(element));
    return null;
}

// --- サイト別アダプター ---
window.SiteAdapters = [
    // Discord
    {
        match: () => window.location.hostname.includes('discord.com'),
        resolve: (img) => {
            // 1. 親リンクからの判定 (cdn.discordapp.com)
            const parentLink = img.closest('a');
            if (parentLink && parentLink.href) {
                const href = parentLink.href;
                if (href.includes('cdn.discordapp.com') && parentLink.className.includes('originalLink')) {
                    return href;
                }
            }

            // 2. ネストされた構造からの判定
            let container = img.closest('[class*="imageWrapper"]');
            if (!container) {
                let parent = img.parentElement;
                for (let i = 0; i < 4; i++) {
                    if (!parent) break;
                    if (parent.querySelector('a[class*="originalLink"]')) {
                        container = parent;
                        break;
                    }
                    parent = parent.parentElement;
                }
            }

            if (container) {
                const discordLink = container.querySelector('a[class*="originalLink"]');
                if (discordLink && discordLink.href && discordLink.href.includes('cdn.discordapp.com')) {
                    return discordLink.href;
                }
            }

            // 3. サムネイル画像からオリジナル URL への変換
            // media.discordapp.net/attachments/... -> cdn.discordapp.com/attachments/...
            const src = img.currentSrc || img.src;
            if (src && src.includes('media.discordapp.net/attachments/')) {
                try {
                    // サムネイル URL の例:
                    // https://media.discordapp.net/attachments/1284860627151753359/1326573297953148968/00103-4200756156.png?ex=694e00e8&is=694caf68&hm=506f8bf4eed254c2f3d60a8eac9bfb89e6c6c21302bcff3b59153b271ad0f59e&=&format=webp&quality=lossless&width=273&height=173
                    // オリジナル URL:
                    // https://cdn.discordapp.com/attachments/1284860627151753359/1326573297953148968/00103-4200756156.png?ex=694e00e8&is=694caf68&hm=506f8bf4eed254c2f3d60a8eac9bfb89e6c6c21302bcff3b59153b271ad0f59e&

                    const url = new URL(src);
                    const pathname = url.pathname;

                    // /attachments/ 以降を抽出
                    const attachmentsMatch = pathname.match(/\/attachments\/(.+)$/);
                    if (attachmentsMatch) {
                        const attachmentsPath = attachmentsMatch[1];

                        // クエリパラメータから幅・高さ・フォーマット等を除去（これらがあるとメタデータが削除されたWebPが返されるため）
                        const params = new URLSearchParams(url.search);
                        params.delete('format');
                        params.delete('quality');
                        params.delete('width');
                        params.delete('height');

                        // 末尾の空パラメータ等を掃除
                        let newQuery = params.toString();
                        newQuery = newQuery.replace(/(&|\?)?=+$/, '').replace(/=(&|$)/g, '$1');

                        const originalUrl = `https://cdn.discordapp.com/attachments/${attachmentsPath}${newQuery ? '?' + newQuery : ''}`;

                        if (typeof debugLog === 'function') {
                            debugLog('[AI Meta Viewer] Discord thumbnail converted:', {
                                thumbnail: src.substring(0, 80),
                                original: originalUrl.substring(0, 80)
                            });
                        }

                        return originalUrl;
                    }
                } catch (e) {
                    console.error('[AI Meta Viewer] Discord thumbnail conversion error:', e);
                }
            }

            return null;
        },
        deepScan: () => null,
        getBadgeTargets: () => null
    },
    // Pixiv
    {
        match: () => window.location.hostname.includes('pixiv.net'),
        isAnalysisExcluded: (img) => {
            const parentLink = img.closest('a');
            return isPixivGifUrl(img.currentSrc || img.src) ||
                isPixivGifUrl(parentLink?.href) ||
                isPixivAdImage(img);
        },
        resolve: (img) => {
            // 1. 既存の img-original リンクチェック
            const parentLink = img.closest('a');
            if (parentLink && parentLink.href && parentLink.href.includes('img-original') &&
                !isPixivGifUrl(parentLink.href)) {
                return parentLink.href;
            }

            // 2. サムネイルからオリジナルURLを推測
            const src = img.currentSrc || img.src;
            if (src.includes('i.pximg.net') && (src.includes('img-master') || src.includes('custom-thumb'))) {
                try {
                    const url = new URL(src);
                    let pathname = url.pathname;
                    pathname = pathname.replace(/^\/c\/[^/]+\//, '/');
                    pathname = pathname.replace(/\/(img-master|custom-thumb)\//, '/img-original/');

                    const match = pathname.match(/^(.+\/)(\d+(?:-[a-f0-9]+)?_p\d+).*\.(jpg|png|webp)$/);
                    if (match) {
                        const basePath = match[1];
                        const fileBase = match[2];

                        return [
                            `${url.origin}${basePath}${fileBase}.png`,
                            `${url.origin}${basePath}${fileBase}.jpg`,
                            `${url.origin}${basePath}${fileBase}.webp`
                        ];
                    }
                } catch (e) { }
            }
            return null;
        },
        deepScan: (document) => {
            const nextData = document.getElementById('__NEXT_DATA__');
            if (!nextData) return null;
            try {
                const data = JSON.parse(nextData.textContent);
                const candidates = [];
                const preloadedStateStr = data.props?.pageProps?.serverSerializedPreloadedState;
                if (!preloadedStateStr) return null;

                const state = JSON.parse(preloadedStateStr);

                // イラスト・マンガ
                if (state.illust) {
                    for (const id in state.illust) {
                        const illust = state.illust[id];
                        if (illust.isAdContainer !== true && illust.urls && illust.urls.original && !isPixivGifUrl(illust.urls.original)) {
                            const ext = illust.urls.original.split('.').pop();
                            candidates.push({
                                type: 'image',
                                url: illust.urls.original,
                                thumbnailUrl: illust.urls.regular || illust.urls.medium,
                                filename: `pixiv_${id}_original.${ext}`,
                                isAI: illust.aiType === 2
                            });

                            if (illust.pageCount > 1) {
                                for (let i = 1; i < illust.pageCount; i++) {
                                    candidates.push({
                                        type: 'image',
                                        url: illust.urls.original.replace('_p0', `_p${i}`),
                                        thumbnailUrl: (illust.urls.regular || illust.urls.medium).replace('_p0', `_p${i}`),
                                        filename: `pixiv_${id}_p${i}.${ext}`,
                                        isAI: illust.aiType === 2
                                    });
                                }
                            }
                        }
                    }
                }

                // うごイラ
                if (state.ugoiraMeta) {
                    for (const id in state.ugoiraMeta) {
                        const meta = state.ugoiraMeta[id];
                        if (meta.src) {
                            candidates.push({
                                type: 'archive',
                                url: meta.src,
                                filename: `pixiv_${id}_ugoira.zip`,
                                metadata: { frames: meta.frames },
                                isAI: state.illust?.[id]?.aiType === 2
                            });
                        }
                    }
                }

                // 検索結果 (Hydration)
                if (Array.isArray(state.search?.illust?.data)) {
                    state.search.illust.data.forEach(work => {
                        if (work.isAdContainer !== true && work.url && !isPixivGifUrl(work.url)) {
                            const originalUrl = work.url.replace(/\/c\/[^/]+\//, '/').replace(/\/img-master\//, '/img-original/').replace(/_(square|master)1200/, '');
                            candidates.push({
                                type: 'image',
                                url: originalUrl,
                                thumbnailUrl: work.url,
                                filename: `pixiv_${work.id}_original.${originalUrl.split('.').pop()}`,
                                isAI: work.aiType === 2
                            });
                        }
                    });
                }

                return candidates.length > 0 ? candidates : null;
            } catch (e) {
                console.error('[AI Meta Viewer] Pixiv deepScan error:', e);
                return null;
            }
        },
        getBadgeTargets: () => null
    },
    // Danbooru 2.x 系
    {
        match: () => DANBOORU_HOSTS.test(String(window.location.hostname || '')),
        // 一覧のサムネイル（150x180 程度）が解析の入口なので、サイズ下限では弾かない。
        ignoreSizeLimits: true,
        // 一覧をスクロールしただけで原本へ連続アクセスしないよう、解析の開始間隔を空ける
        // （hover は対象外。ユーザー操作は即時に始める）。
        requestIntervalMs: 300,
        // 動画そのものを表示している要素（投稿ページの <video> コンテナ）だけ画像解析から外す。
        // 一覧のポスターはタグ推定なので、gif / zip を巻き込まないよう除外しない。
        isAnalysisExcluded: (img) => {
            const fromDom = danbooruFileUrlFromDom(img);
            return Boolean(fromDom && DANBOORU_VIDEO_FILE.test(fromDom));
        },
        // 原本を解決できなかったサムネイルを、画像本体として解析しないための判定。
        // 解析対象ホストのサムネイルパスだけに限定し、外部埋め込みの原本まで止めない。
        // 既知の形状（既知の CDN ホスト・既知のサイズ段）だけを対象にする。
        // 未知のホストやサイズ段は安全側に倒して判定外（従来どおり解析）とし、
        // 誤って原本まで除外しないことを優先する。
        isThumbnailUrl: (src) => {
            try {
                const url = new URL(String(src || ''));
                if (!DANBOORU_MEDIA_HOSTS.test(url.hostname)) return false;
                return /\/(?:180x180|inline-preview|preview|sample|samples|thumbnails?)\//i.test(url.pathname);
            } catch (_) {
                return false;
            }
        },
        // 存在が確認できた候補で打ち切る（存在しない拡張子を次々に試さない）。
        continueOnConfirmedEmpty: false,
        // 動画経路から参照される原本（投稿ページの <video>、一覧のポスター）。
        // 一覧は mp4 / webm の候補を返し、動画側が順に試す。
        videoOriginal: (element) => danbooruVideoOriginal(element),
        videoCandidates: (element) => danbooruVideoCandidates(element),
        resolve: (img) => {
            const fromDom = danbooruFileUrlFromDom(img);
            // 動画の URL は画像経路へ流さない（形式判定で失敗するだけ）。
            if (fromDom) return DANBOORU_VIDEO_FILE.test(fromDom) ? null : fromDom;
            // 一覧の動画投稿もポスターを画像として解決しない。
            if (danbooruVideoOriginal(img)) return null;
            return danbooruOriginalCandidates(img?.currentSrc || img?.src);
        },
    },
    // Gelbooru 系（Gelbooru / Safebooru / rule34 / xbooru）
    {
        match: () => GELBOORU_HOSTS.test(String(window.location.hostname || '')),
        // 一覧のサムネイル（150x200 程度）が解析の入口なので、サイズ下限では弾かない。
        ignoreSizeLimits: true,
        // 一覧をスクロールしただけで原本へ連続アクセスしないよう、解析の開始間隔を空ける。
        requestIntervalMs: 300,
        // 原本を解決できなかったサムネイルを、画像本体として解析しないための判定。
        // サイトのサムネイル形状（末尾パターン）に一致する URL だけを対象にする。
        // ファイル名のドリフト等で一致しない形状は判定外（従来どおり解析）に倒す。
        isThumbnailUrl: (src) => {
            try {
                const url = new URL(String(src || ''));
                if (!GELBOORU_HOSTS.test(url.hostname)) return false;
                return /\/(?:thumbnails|samples)\/(?:.+\/)?(?:thumbnail_|sample_)?[0-9a-z]+\.[a-z0-9]+$/i.test(url.pathname);
            } catch (_) {
                return false;
            }
        },
        // 存在が確認できた候補で打ち切る（存在しない拡張子を次々に試さない）。
        continueOnConfirmedEmpty: false,
        // 動画投稿は動画経路へ回し、画像経路には流さない。
        videoCandidates: (element) => gelbooruVideoCandidates(element),
        videoOriginal: (element) => gelbooruVideoOriginal(element),
        resolve: (img) => {
            if (gelbooruVideoOriginal(img)) return null;
            return gelbooruOriginalCandidates(img?.currentSrc || img?.src);
        },
    },
    // 署名付き原本を API で解決する画像ボード
    {
        match: () => {
            const host = String(window.location.hostname || '');
            const matched = MEDIA_BOARD_HOSTS.test(host);
            if (matched) mediaBoardPrimeListing();
            if (!mediaBoardMatchLogged && window.settings) {
                mediaBoardMatchLogged = true;
                mediaBoardDebug('match evaluated', { host, matched });
            }
            return matched;
        },
        // 一覧のサムネイルが入口なのでサイズ下限は適用しない。
        ignoreSizeLimits: true,
        // 原本解決は 1 枚につき API 1 回。連続アクセスを緩める。
        requestIntervalMs: 300,
        // アニメーション WebP は生成メタデータを持たず、走査だけ重い。
        // 判定できた時点で打ち切る（このサイト限定の宣言）。
        skipAnimatedWebp: true,
        // 原本の解決待ちかどうか（UI 側で Analyzing を出すために使う）。
        isAnalysisPending: (element) => {
            if (!mediaBoardKey(element)) return false;
            // DOM に原本リンクがあるなら解決済み（API の完了を待たない）。
            if (mediaBoardSignedFromDom(element)) return false;
            const record = mediaBoardResolveElement(element);
            // 解決済み（画像・動画）も、解決不能と確定したものも「待機中」ではない。
            if (record && (record.fileUrl || record.failed === true)) return false;
            return true;
        },
        // 動画と分かっている投稿のポスターは画像として解析しない。
        isAnalysisExcluded: (element) => {
            // 投稿として認識できる要素だけが対象（広告やナビの画像はそのまま解析する）。
            if (!mediaBoardKey(element)) return false;
            // DOM の原本リンクで確定しているなら、API の成否に関わらず解析する。
            // 動画ポストのポスターだけは画像として解析しない。
            const fromDom = mediaBoardSignedFromDom(element);
            if (fromDom) return MEDIA_BOARD_VIDEO_EXT.test(`.${fromDom.ext}`);
            const record = mediaBoardResolveElement(element);
            // 原本が未確定のうちはプレビューを解析しない。1 往復の無駄と
            // 「中身が無い」結果を避け、原本が確定したら再解析で拾う。
            if (!record || !record.fileUrl) return true;
            return MEDIA_BOARD_VIDEO_EXT.test(`.${record.ext}`);
        },
        resolve: (element) => {
            // 投稿ページは原本リンクが DOM にあるので通信しない。
            const fromDom = mediaBoardSignedFromDom(element);
            if (fromDom) mediaBoardDebug('resolve from dom', { ext: fromDom.ext });
            if (fromDom) return MEDIA_BOARD_VIDEO_EXT.test(`.${fromDom.ext}`) ? null : fromDom.fileUrl;
            const record = mediaBoardResolveElement(element);
            mediaBoardDebug('resolve cache', {
                key: mediaBoardKey(element),
                hasRecord: Boolean(record),
                hasUrl: Boolean(record && record.fileUrl),
                ext: record && record.ext,
            });
            if (!record || !record.fileUrl) return null;
            // 動画は動画経路（videoCandidates）が担当する。
            if (MEDIA_BOARD_VIDEO_EXT.test(`.${record.ext}`)) return null;
            return record.fileUrl;
        },
        videoCandidates: (element) => {
            const fromDom = mediaBoardSignedFromDom(element);
            if (fromDom) return MEDIA_BOARD_VIDEO_EXT.test(`.${fromDom.ext}`) ? [fromDom.fileUrl] : [];
            const record = mediaBoardResolveElement(element);
            return record && record.fileUrl && MEDIA_BOARD_VIDEO_EXT.test(`.${record.ext}`)
                ? [record.fileUrl]
                : [];
        },
        videoOriginal: (element) => {
            const fromDom = mediaBoardSignedFromDom(element);
            if (fromDom) return MEDIA_BOARD_VIDEO_EXT.test(`.${fromDom.ext}`) ? fromDom.fileUrl : '';
            const record = mediaBoardResolveElement(element);
            return record && record.fileUrl && MEDIA_BOARD_VIDEO_EXT.test(`.${record.ext}`)
                ? record.fileUrl
                : '';
        },
    },
    // Civitai
    {
        match: () => isCivitaiPageHost(window.location.hostname, document.title),
        resolve: (img) => {
            const src = img.currentSrc || img.src;

            // 1. image.civitai.com (プロキシ/サムネイル用ドメイン) の処理
            if (src.includes('image.civitai.com')) {
                // パスから UUID を抽出する
                // 例: https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/9daebb64-42ff-4292-9f25-6dfe8de3a665/width=450/image.jpeg
                // パターンの構成: ドメイン / プロフィールID等 / UUID / オプション...
                const uuidMatch = src.match(/image\.civitai\.com\/[^/]+\/([a-f0-9-]{36})\//i);
                if (uuidMatch) {
                    const uuid = uuidMatch[1];
                    // メタデータが保持されているオリジナル保存先の候補を生成
                    // 現在は b2 が主流だが、b1 なども存在する可能性があるため複数試行する
                    return [
                        `https://image-b2.civitai.com/file/civitai-media-cache/${uuid}/original`,
                        `https://image-b1.civitai.com/file/civitai-media-cache/${uuid}/original`,
                        src.replace(/\/width=\d+/, '') // フォールバック: パラメータ除去のみ
                    ];
                }

                // UUIDが見つからない場合は単にパラメータ除去（旧ロジック互換）
                return src.replace(/\/width=\d+/, '');
            }

            // 2. 既に image-b2.civitai.com 等の直接 URL の場合
            if (src.includes('image-b1.civitai.com') || src.includes('image-b2.civitai.com')) {
                // 既に original 指定があるか、そうでない場合は末尾を /original にして試行
                if (src.endsWith('/original')) return src;

                const baseUrl = src.split('/').slice(0, -1).join('/');
                return [`${baseUrl}/original`, src];
            }

            return null;
        },
        deepScan: (document) => {
            const nextData = document.getElementById('__NEXT_DATA__');
            if (!nextData) {
                debugLog('[AI Meta Viewer] Civitai deepScan: __NEXT_DATA__ not found');
                return null;
            }
            try {
                const data = JSON.parse(nextData.textContent);
                const candidates = [];
                const queries = data.props?.pageProps?.trpcState?.json?.queries || [];
                debugLog('[AI Meta Viewer] Civitai deepScan: Found', queries.length, 'queries');

                // 最新バージョンを特定するため、modelVersions を持つクエリを探す
                let modelData = null;
                for (const query of queries) {
                    if (query.state?.data?.modelVersions) {
                        modelData = query.state.data;
                        break;
                    }
                }

                if (!modelData) {
                    debugLog('[AI Meta Viewer] Civitai deepScan: No modelData found');
                    return null;
                }

                const latestVersionId = modelData?.modelVersions?.[0]?.id;
                debugLog('[AI Meta Viewer] Civitai deepScan: Latest version ID:', latestVersionId);

                queries.forEach(query => {
                    const queryData = query.state?.data;
                    if (!queryData) return;

                    // モデルファイル
                    if (queryData.modelVersions) {
                        queryData.modelVersions.forEach(version => {
                            const isLatestVersion = version.id === latestVersionId;
                            let safetensorsSelected = false;

                            if (version.files) {
                                version.files.forEach(file => {
                                    if (file.url) {
                                        // URLまたはファイル名でsafetensorsか判定 (クエリパラメータ除去)
                                        const cleanUrl = file.url.split('?')[0].toLowerCase();
                                        const fileName = (file.name || '').toLowerCase();
                                        const isSafetensors = cleanUrl.endsWith('.safetensors') || fileName.endsWith('.safetensors');

                                        // URL タイプの診断ログ
                                        const isCivitaiApiUrl = /civitai\.(?:com|red)\/api\/download\/models\//i.test(file.url);
                                        const isCloudflareCDN = file.url.includes('cloudflarestorage.com');
                                        const urlType = isCivitaiApiUrl ? '✓ Civitai API' : isCloudflareCDN ? '⚠ Cloudflare CDN' : '? Other';

                                        // 最新バージョンの最初のsafetensorsのみ自動選択
                                        const autoSelect = isLatestVersion && isSafetensors && !safetensorsSelected;
                                        if (autoSelect) safetensorsSelected = true;

                                        candidates.push({
                                            type: 'archive',
                                            url: file.url,
                                            filename: file.name || (typeof getFilenameFromUrl === 'function' ? getFilenameFromUrl(file.url) : 'model.safetensors'),
                                            metadata: {
                                                versionName: version.name,
                                                modelName: queryData.name,
                                                size: file.sizeKB * 1024
                                            },
                                            isAI: false, // 修正: AI画像として扱わないことで、scanner.jsのデフォルト全選択ロジックを回避し、autoSelectのみに依存させる
                                            autoSelect: autoSelect, // trueまたはfalseを明示
                                            isCivitaiModel: isSafetensors, // 特殊フラグ
                                            modelName: queryData.name, // ZIP化に使用
                                            modelVersionId: version.id // Civitai API URL 構築用
                                        });
                                        debugLog('[AI Meta Viewer] Civitai deepScan: Added safetensors:', file.name, 'autoSelect:', autoSelect, 'isLatestVersion:', isLatestVersion, 'urlType:', urlType, 'url:', file.url.substring(0, 100));
                                    }
                                });
                            }
                        });
                    }

                    // ギャラリー画像
                    if (queryData.items && Array.isArray(queryData.items)) {
                        queryData.items.forEach(item => {
                            if (item.url && /^https?:\/\/image(?:-b\d+)?\.civitai\.(?:com|red)\//i.test(item.url)) {
                                candidates.push({
                                    type: 'image',
                                    url: item.url,
                                    thumbnailUrl: item.url + (item.url.includes('?') ? '&' : '?') + 'width=450',
                                    filename: typeof getFilenameFromUrl === 'function' ? getFilenameFromUrl(item.url) : 'image.png',
                                    metadata: item.meta || null,
                                    isAI: true, // ギャラリー画像はデフォルト選択対象
                                    isCivitaiImage: true,
                                    modelName: modelData?.name || 'Civitai'
                                });
                            }
                        });
                        debugLog('[AI Meta Viewer] Civitai deepScan: Added', queryData.items.length, 'gallery images');
                    }
                });

                debugLog('[AI Meta Viewer] Civitai deepScan: Total candidates:', candidates.length,
                    'Archives:', candidates.filter(c => c.type === 'archive').length,
                    'Images:', candidates.filter(c => c.type === 'image').length);
                return candidates.length > 0 ? candidates : null;
            } catch (e) {
                console.error('[AI Meta Viewer] Civitai deepScan error:', e);
                return null;
            }
        },
        getBadgeTargets: (document) => {
            // Civitai ダウンロードボタンを高精度に特定する

            // 1. 直接的な .safetensors 拡張子リンク
            const directLinks = Array.from(document.querySelectorAll('a[href*=".safetensors"]'));

            // 2. Civitai API ダウンロード URL を含むリンク
            const apiLinks = Array.from(document.querySelectorAll('a')).filter(el => {
                const href = el.href || '';
                return href.includes('/api/download/models/');
            });

            // 3. "Download" テキストを持つボタンやリンク (React コンポーネント対策)
            const textLinks = Array.from(document.querySelectorAll('a, button')).filter(el => {
                const text = (el.textContent || '').trim();
                return text === 'Download' || text.startsWith('Download (');
            });

            // 重複を除去して返す
            const allTargets = [...directLinks, ...apiLinks, ...textLinks];
            const uniqueTargets = Array.from(new Set(allTargets));

            debugLog('[AI Meta Viewer] getBadgeTargets: Found', uniqueTargets.length, 'unique targets');
            uniqueTargets.forEach((target, index) => {
                const href = target.href || 'no-href';
                const text = (target.textContent || '').trim().substring(0, 30);
                debugLog(`[AI Meta Viewer] Target ${index}: [${target.tagName}] ${text} - ${href.substring(0, 60)}`);
            });

            return uniqueTargets;
        }
    },
];

/**
 * safetensors 候補をダウンロードボタン要素とマッチングし、バッジを付与する。
 * @param {Array} safetensorsCandidates - deepScan で見つかった候補の配列
 * @param {Array} targets - getBadgeTargets で見つかった DOM 要素の配列
 * @param {Function|null} fetchMetadataCallback - メタデータ取得関数
 */
function processCandidatesWithTargets(safetensorsCandidates, targets, fetchMetadataCallback) {
    safetensorsCandidates.forEach(candidate => {
        const modelVersionId = candidate.modelVersionId;
        debugLog(`[AI Meta Viewer] Processing candidate: ${candidate.filename}, modelVersionId: ${modelVersionId}`);

        let matchedElement = null;
        let apiUrlForFetch = null;

        // 戦略1: modelVersionId による厳格なマッチング (最優先)
        if (modelVersionId) {
            matchedElement = targets.find(el => {
                const href = el.href || '';
                return href.includes(`/models/${modelVersionId}`) || href.includes(`/download/models/${modelVersionId}`);
            }) || null;
            if (matchedElement) {
                apiUrlForFetch = matchedElement.href; // 厳格マッチで見つかった場合はそのhrefを使用
                debugLog(`[AI Meta Viewer] ✓ Strict match by modelVersionId (${modelVersionId}): ${matchedElement.href.substring(0, 100)}`);
            }
        }

        if (!matchedElement) {
            debugLog(`[AI Meta Viewer] ⚠ Strict match failed for ${candidate.filename}. Trying text matching...`);
            const downloadText = (candidate.filename || '').replace('.safetensors', '').toLowerCase();

            matchedElement = targets.find(el => {
                const text = (el.textContent || '').toLowerCase();
                // 1. ボタンに "Download" という単語が含まれていること
                // 2. さらにファイル名の一部（拡張子無し）が含まれていること
                return text.includes('download') && text.includes(downloadText);
            }) || null;

            if (matchedElement) {
                debugLog(`[AI Meta Viewer] ✓ Matched by text content (fallback): ${matchedElement.textContent.trim().substring(0, 30)}`);
            }
        }

        // 戦略3: ターゲットが1つしかない場合、それを Civitai API URL ならマッチとみなす
        // (ただし、候補が「最新バージョン」かつ「自動選択されている」場合は優先度を上げる)
        if (!matchedElement && targets.length === 1) {
            const el = targets[0];
            const href = el.href || '';
            const text = (el.textContent || '').toLowerCase();
            if (href.includes('/api/download/models/') || text.includes('download')) {
                matchedElement = el;
                debugLog(`[AI Meta Viewer] ✓ Single target fallback: ${href.substring(0, 60)}`);
            }
        }

        if (!matchedElement) {
            // debugLog(`[AI Meta Viewer] ⚠ Could not find any matching element for: ${candidate.filename}`);
            return;
        }

        // 既処理の要素はスキップ
        if (matchedElement && typeof processedImages !== 'undefined' && processedImages.has(matchedElement)) {
            const existingEntry = processedImages.get(matchedElement);
            if (existingEntry && existingEntry.badge && modelVersionId) {
                // DOM上のバッジ要素から情報を取得（badge_controller.jsで作られたDOM要素）
                const badgeEl = existingEntry.badge instanceof HTMLElement ? existingEntry.badge : matchedElement.querySelector('.ai-meta-badge');
                if (badgeEl) {
                    const currentBadgeUrl = badgeEl.getAttribute('data-api-url') || '';
                    if (currentBadgeUrl.includes(modelVersionId)) {
                        // 同じメタデータのバッジが既に付いているのでスキップ
                        return;
                    }
                }
                // 別のメタデータのバッジが付いている場合は削除
                removeBadge(matchedElement);
            } else if (existingEntry) {
                // バッジがあるが詳細不明な場合も一応削除
                removeBadge(matchedElement);
            }
        }

        // apiUrl がまだ構築されていなければ構築しておく
        // (matchedElement.href が利用可能な場合はそれを優先し、無ければ ID から生成)
        if (!apiUrlForFetch) {
            if (matchedElement && matchedElement.href && matchedElement.href.includes('/api/download/models/')) {
                apiUrlForFetch = matchedElement.href;
            } else if (modelVersionId) {
                // クエリパラメータを最小限にして 404 を防ぐ（サーバー側のリダイレクトに任せる）
                apiUrlForFetch = `${civitaiApiOrigin()}/api/download/models/${modelVersionId}`;
            }
        }

        if (typeof fetchMetadataCallback === 'function' && apiUrlForFetch) {
            debugLog(`[AI Meta Viewer] Fetching real metadata via callback for: ${candidate.filename}, url: ${apiUrlForFetch}`);
            fetchMetadataCallback(apiUrlForFetch).then(fetchResult => {
                // コールバックは応答全体を返す。素のメタデータを返す実装も
                // 受けられるよう、形を見て応答へ包み直す。
                const response = toMetadataResponse(fetchResult);
                const realMetadata = response?.metadata;
                if (realMetadata && Object.keys(realMetadata).length > 0) {
                    debugLog(`[AI Meta Viewer] ✓ Got real metadata, adding badge. Keys: ${Object.keys(realMetadata).join(', ')}`);

                    if (typeof applyMetadataResultToBadge === 'function') {
                        const applied = applyMetadataResultToBadge(matchedElement, response, {
                            originalUrl: candidate.url,
                        });
                        const badge = applied.added ? processedImages.get(matchedElement)?.badge : null;
                        // 登録済みバッジにソースURLを記録して後で比較できるようにする
                        if (badge && modelVersionId) {
                            badge.setAttribute('data-api-url', apiUrlForFetch);
                        }
                    } else if (typeof addBadgeToElement === 'function') {
                        const added = addBadgeToElement(matchedElement, realMetadata, candidate.url);
                        const badge = added ? processedImages.get(matchedElement)?.badge : null;
                        if (badge && modelVersionId) {
                            badge.setAttribute('data-api-url', apiUrlForFetch);
                        }
                    }
                } else {
                    debugLog(`[AI Meta Viewer] ⚠ Real metadata empty, removing any existing badge for: ${candidate.filename}`);
                    removeBadge(matchedElement);
                }
            }).catch(err => {
                console.error(`[AI Meta Viewer] Metadata fetch error for ${candidate.filename}:`, err.message);
            });
        }
        else {
            debugLog(`[AI Meta Viewer] Element found but no fetchMetadataCallback provided. Skipping badge.`);
        }
    });
}

/**
 * コールバックの戻り値を解析応答の形へ揃える。応答（metadata を持つ）は
 * そのまま、素のメタデータは resolved の応答として包む。
 * @param {Object|null} value
 * @returns {Object|null}
 */
function toMetadataResponse(value) {
    if (!value || typeof value !== 'object') return null;
    if (value.metadata && typeof value.metadata === 'object') return value;
    return {
        success: true,
        analysisState: 'resolved',
        metadata: value,
    };
}

/**
 * 各アダプターの deepScan を実行し、対応するダウンロードボタンにバッジを付与する。
 * @param {Function|null} fetchMetadataCallback - メタデータ取得関数 (apiUrl) => Promise<object|null>
 *   戻り値は解析応答（`metadata` を持つ）でも、素のメタデータでもよい。
 *   渡された場合はその関数で本物のメタデータを取得してバッジを付与する。
 *   渡されない場合はバッジ付与を行わない（ドライラン）。
 */
function executeDeepScanAndAddBadges(fetchMetadataCallback = null) {
    if (typeof SiteAdapters === 'undefined') {
        debugLog('[AI Meta Viewer] SiteAdapters not available');
        return;
    }

    for (const adapter of SiteAdapters) {
        if (adapter.match() && typeof adapter.deepScan === 'function') {
            try {
                const candidates = adapter.deepScan(document);
                if (!candidates || !Array.isArray(candidates)) continue;

                debugLog(`[AI Meta Viewer] executeDeepScanAndAddBadges: Found ${candidates.length} candidates`);
                candidates.forEach((c, i) => {
                    debugLog(`[AI Meta Viewer] Candidate ${i}: type=${c.type}, isCivitaiModel=${c.isCivitaiModel}, hasMetadata=${!!c.metadata}, filename=${c.filename}`);
                });

                // safetensors ファイルの候補のみを対象にする
                const safetensorsCandidates = candidates.filter(c =>
                    c.type === 'archive' && c.isCivitaiModel && c.metadata
                );
                debugLog(`[AI Meta Viewer] Filtered to ${safetensorsCandidates.length} safetensors candidates with metadata`);

                if (safetensorsCandidates.length === 0) {
                    debugLog('[AI Meta Viewer] No safetensors candidates with metadata found');
                    continue;
                }

                // ダウンロードボタンを取得（リトライ付き）
                // Civitai は React SPA であり、ダウンロードボタンの <a> 要素が
                // 遅延レンダリングされることがある。ターゲットが0件の場合はリトライする。
                const MAX_RETRY_COUNT = 5;
                const RETRY_INTERVAL_MS = 1000;

                const attemptBadgePlacement = (retryIndex, adapterRef, safetensorsCandidatesRef) => {
                    const currentTargets = adapterRef.getBadgeTargets?.(document) || [];
                    debugLog(`[AI Meta Viewer] Badge placement attempt ${retryIndex + 1}/${MAX_RETRY_COUNT + 1}: Found ${currentTargets.length} targets`);
                    currentTargets.forEach((t, i) => {
                        debugLog(`[AI Meta Viewer] Target ${i}: ${t.href}`);
                    });

                    if (currentTargets.length === 0) {
                        if (retryIndex < MAX_RETRY_COUNT) {
                            debugLog(`[AI Meta Viewer] No targets found yet, retrying in ${RETRY_INTERVAL_MS}ms...`);
                            setTimeout(() => attemptBadgePlacement(retryIndex + 1, adapterRef, safetensorsCandidatesRef), RETRY_INTERVAL_MS);
                            return;
                        }
                        debugLog('[AI Meta Viewer] ⚠ No download button targets found after all retries');
                        return;
                    }

                    // ターゲットが見つかったので、各候補にバッジを付与する
                    processCandidatesWithTargets(safetensorsCandidatesRef, currentTargets, fetchMetadataCallback);
                };

                attemptBadgePlacement(0, adapter, safetensorsCandidates);
            } catch (e) {
                console.error('[AI Meta Viewer] executeDeepScanAndAddBadges error:', e);
            }
        }
    }
}

// --- Civitai の動的サイト用リトライロジック ---
// content.js から移設。adapters.js は対象ホストでのみ読み込まれる。
let civitaiRetryCount = 0;
const MAX_CIVITAI_RETRIES = 7;
const CIVITAI_RETRY_INTERVAL_MS = 2000;
let civitaiMetadataFetchSucceeded = false;

const fetchMetadataCallback = (apiUrl) => {
    return sendMessageToBrave({
        action: 'fetchImageMetadata',
        imageUrl: apiUrl
    }).then(response => {
        // メタデータだけでなく応答全体を返す（Level 2 の取得かどうかも
        // バッジ側の判定に要る）。
        if (response && typeof response === 'object' &&
            response.success === true && response.metadata && typeof response.metadata === 'object' &&
            Object.keys(response.metadata).length > 0) {
            debugLog('[AI Meta Viewer] Metadata fetched successfully:', Object.keys(response.metadata).join(', '));
            return response;
        }
        debugLog('[AI Meta Viewer] Metadata fetch returned empty or failed for:', apiUrl);
        return null;
    });
};

function executeSafetensorsCheck() {
    debugLog('[AI Meta Viewer] Executing safetensors check');
    if (typeof executeDeepScanAndAddBadges === 'function') {
        executeDeepScanAndAddBadges(fetchMetadataCallback);
    }
}

function resetCivitaiRetryCheck() {
    civitaiRetryCount = 0;
    civitaiMetadataFetchSucceeded = false;
}

function runCivitaiRetryCheck() {
    civitaiRetryCount++;
    debugLog('[AI Meta Viewer] Safetensors retry check', civitaiRetryCount, '/', MAX_CIVITAI_RETRIES);

    if (typeof SiteAdapters !== 'undefined') {
        for (const adapter of SiteAdapters) {
            if (adapter.match() && typeof adapter.deepScan === 'function') {
                const candidates = adapter.deepScan(document);
                if (candidates && Array.isArray(candidates)) {
                    const safetensorsCandidates = candidates.filter(c => c.type === 'archive' && c.isCivitaiModel);
                    const civitaiApiCandidates = safetensorsCandidates.filter(c => c.modelVersionId);

                    if (civitaiApiCandidates.length > 0) {
                        debugLog('[AI Meta Viewer] Found Civitai API candidates:', civitaiApiCandidates.length);
                        civitaiMetadataFetchSucceeded = true;
                        break;
                    }
                }
            }
        }
    }

    if (civitaiMetadataFetchSucceeded || civitaiRetryCount >= MAX_CIVITAI_RETRIES) {
        if (civitaiMetadataFetchSucceeded) {
            debugLog('[AI Meta Viewer] Civitai API URL found, executing safetensors check');
            executeSafetensorsCheck();
        } else if (civitaiRetryCount >= MAX_CIVITAI_RETRIES) {
            debugLog('[AI Meta Viewer] WARNING: Max retries reached for safetensors check');
        }
        return;
    }

    debugLog('[AI Meta Viewer] Scheduling next safetensors check in', CIVITAI_RETRY_INTERVAL_MS, 'ms');
    setTimeout(runCivitaiRetryCheck, CIVITAI_RETRY_INTERVAL_MS);
}
