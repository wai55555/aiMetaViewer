// badge_controller.js - UI Management for AI Meta Viewer

// 処理済み画像とバッジデータの対応マップ
// HTMLImageElement -> { badge: HTMLElement, updatePosition: Function, cleanup: Function }
window.processedImages = new Map();
const processedImages = window.processedImages;

/**
 * 全てのバッジに対して強制的に位置更新と遮蔽チェックを行う
 * (モーダルが開いた時などに使用)
 */
window.forceUpdateAllBadges = function () {
    for (const [img, data] of processedImages.entries()) {
        if (data && data.updatePosition) {
            data.updatePosition(true); // true = force occlusion check
        }
    }
};

// ResizeObserver for tracking image size/position changes
const resizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
        const img = entry.target;
        const data = processedImages.get(img);
        if (data && data.updatePosition) {
            // Use requestAnimationFrame to avoid "ResizeObserver loop limit exceeded"
            requestAnimationFrame(() => data.updatePosition());
        }
    }
});

/**
 * Remove badge and cleanup observers for an element (Image or other)
 * @param {HTMLElement} el 
 */
function removeBadge(el) {
    const data = processedImages.get(el);
    if (data) {
        if (data.badge) data.badge.remove();
        if (data.cleanup) data.cleanup();
        resizeObserver.unobserve(el);
        processedImages.delete(el);
    }
}

/**
 * 解析中バッジを追加
 * @param {HTMLImageElement} img 
 * @returns {Object} バッジ要素とクリーンアップ関数を含むオブジェクト
 */
function addAnalyzingBadge(img) {
    if (!document.body) return null; // bodyが存在しない場合は何もしない

    const badge = document.createElement('div');
    badge.className = 'ai-meta-badge ai-meta-badge-analyzing';
    badge.textContent = 'Analyzing';

    // Webサイト表示の場合 (fixed配置でスクロールに追従)
    badge.style.position = 'fixed';
    document.body.appendChild(badge);

    let ticking = false;

    // 位置更新関数
    const updatePosition = () => {
        // 画像がDOMから削除されていたらバッジも削除
        if (!img.isConnected) {
            badge.remove();
            window.removeEventListener('scroll', onScroll, { capture: true });
            window.removeEventListener('resize', onResize);
            return;
        }

        // 画像のビューポート相対位置を取得
        const rect = img.getBoundingClientRect();

        // バッジの高さ分、上にずらす
        const badgeHeight = 20;
        const top = rect.top - badgeHeight;
        const left = rect.left;

        badge.style.left = `${left}px`;
        badge.style.top = `${top}px`;

        // 画像が非表示、または画面外の場合はバッジも隠す
        if (rect.width === 0 || rect.height === 0 ||
            window.getComputedStyle(img).display === 'none' ||
            rect.bottom < 0 || rect.top > window.innerHeight) {
            badge.style.display = 'none';
        } else {
            badge.style.display = 'block';
        }

        ticking = false;
    };

    // スクロールイベントハンドラ
    const onScroll = () => {
        if (!ticking) {
            window.requestAnimationFrame(updatePosition);
            ticking = true;
        }
    };

    const onResize = () => {
        if (!ticking) {
            window.requestAnimationFrame(updatePosition);
            ticking = true;
        }
    };

    // 初期位置設定
    if (img.complete) {
        updatePosition();
    } else {
        img.addEventListener('load', updatePosition, { once: true });
    }

    // イベントリスナー登録
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    window.addEventListener('resize', onResize, { passive: true });

    // クリーンアップ用オブジェクトを返す
    return {
        element: badge,
        cleanup: () => {
            badge.remove();
            window.removeEventListener('scroll', onScroll, { capture: true });
            window.removeEventListener('resize', onResize);
        }
    };
}

/**
 * 解析中バッジを削除
 * @param {Object} badgeObj addAnalyzingBadgeが返したオブジェクト
 */
function removeAnalyzingBadge(badgeObj) {
    if (badgeObj && typeof badgeObj.cleanup === 'function') {
        badgeObj.cleanup();
    } else if (badgeObj instanceof HTMLElement) {
        // 古い形式（念のため）
        badgeObj.remove();
    }
}

/**
 * 常駐側で生成する最小バッジ。ui.js はクリック/ホバー時に遅延注入する。
 * @returns {HTMLElement}
 */
function createResidentBadge() {
    const badge = document.createElement('div');
    badge.className = 'ai-meta-badge';
    badge.textContent = 'View Metadata';
    badge.title = 'Click to view image metadata';
    return badge;
}

/**
 * Level 2（強制フル取得）で得た結果のバッジに印を付ける。
 * 通常の検知（範囲取得・キャッシュ）と見分けられるよう、背景色を変える。
 * 印が外れたら（通常解析で作り直されたら）属性も外す。
 * @param {HTMLElement} badge
 */
function applyFullFetchBadgeMark(badge) {
    if (!badge || typeof badge !== 'object') return;
    const fullFetch = badge._fullFetch === true;
    if (badge.dataset && typeof badge.dataset === 'object') {
        if (fullFetch) badge.dataset.fullFetch = 'true';
        else delete badge.dataset.fullFetch;
        return;
    }
    if (typeof badge.removeAttribute === 'function' && !fullFetch) {
        badge.removeAttribute('data-full-fetch');
    }
}

/**
 * 通常の表示ゲートでも出るメタデータか（生成／workflow シグナルがあるか）。
 * @param {Object} metadata
 * @returns {boolean}
 */
function hasNormalDisplaySignal(metadata) {
    if (!metadata || typeof metadata !== 'object') return false;
    // デバッグ時だけ付く検出の生ログは「通常の表示根拠」ではない。これを
    // 数えると分類器が常に真を返し、抑止される結果まで通常表示になる。
    const probe = { ...metadata };
    delete probe.__debugDetection;
    const classifier = typeof MetadataClassifier !== 'undefined'
        ? MetadataClassifier
        : window.MetadataClassifier;
    if (classifier && typeof classifier.hasDisplaySignal === 'function') {
        try {
            return classifier.hasDisplaySignal(probe) === true;
        } catch (error) {
            return false;
        }
    }
    return Object.keys(probe).length > 0;
}

/**
 * デバッグモードのバッジ表示。
 *
 * Level 2（強制フル取得）では取得方法が変わるだけで、表示の可否は通常と同じ
 * 判定にしたいので、通常のゲートでも出る結果は「View Metadata」のままにする
 * （強制取得したことは背景色で分かる）。通常なら抑止される結果だけ DEBUG に
 * する。Level 1（全検知）は従来どおりすべて DEBUG。
 *
 * 復帰の可否は、設定（Level 2 のみ）と結果そのもの（通常の表示シグナルの有無）
 * だけで決める。取得経路がどうフラグを立てたかには依存しない。
 * @param {HTMLElement} badge
 */
function applyDebugBadgeLabel(badge) {
    const debugAllDetections = window.settings?.debugAllDetections === true;
    const fullFetchMode = window.settings?.debugForceFullFetch === true;
    if (!debugAllDetections && !fullFetchMode) return;
    if (fullFetchMode && !debugAllDetections && hasNormalDisplaySignal(badge && badge._metadata)) {
        badge.textContent = 'View Metadata';
        badge.title = 'Click to view image metadata';
        if (badge.dataset && typeof badge.dataset === 'object') delete badge.dataset.debug;
        else if (typeof badge.removeAttribute === 'function') badge.removeAttribute('data-debug');
        return;
    }
    badge.textContent = 'DEBUG';
    badge.title = 'Debug: all detections';
    badge.dataset.debug = 'true';
}

function applyRichBadgePresentation(badge) {
    if (window.__aiMetaViewerUiModuleReady !== true || typeof window.updateBadge !== 'function') return;
    try {
        window.updateBadge(badge, badge._metadata);
        applyDebugBadgeLabel(badge);
    } catch (_) {
        // UI の装飾失敗はバッジ表示そのものを壊さない。
    }
}

function requestUiForBadge(badge) {
    if (typeof ensureLazyUiModule !== 'function') return;
    ensureLazyUiModule().then(() => applyRichBadgePresentation(badge)).catch(() => {});
}

/**
 * 投稿ページへのリンクや投稿要素から数字の投稿IDを抜き出す。
 * 一覧・検索ページでは URL に投稿IDが無いため、サムネイルの祖先要素から拾う。
 *
 * 対象: 祖先の <a href="/posts/123">、Gelbooru 系の
 * <a id="p123" href="index.php?page=post&s=view&id=123">、
 * <article id="post_123" data-id="123"> など。
 * @param {Element} element - バッジ対象の img/video
 * @returns {string} - 見つかった投稿ID（数字のみ）。無ければ空文字
 */
const POST_ID_LINK_PATTERN = new RegExp(
    '(?:/(?:posts?|images?|artworks?|post/show)/|[?&]page=post\\b[^#]*?[?&]id=)(\\d+)(?:[/?#&]|$)',
    'i'
);

function postIdFromElement(element) {
    if (!element || typeof element.closest !== 'function') return '';
    const holders = element.closest('[data-post-id], [data-id]');
    if (holders) {
        const value = String(
            holders.getAttribute('data-post-id') || holders.getAttribute('data-id') || ''
        ).trim();
        if (/^\d+$/.test(value)) return value;
    }
    const postNode = element.closest('[id^="post_"]');
    if (postNode) {
        const value = String(postNode.id || '').replace(/^post_/, '');
        if (/^\d+$/.test(value)) return value;
    }
    // Gelbooru 系の一覧は <a id="p123" href="...&id=123"> でサムネイルを包む。
    const anchor = element.closest('a[id]');
    if (anchor) {
        const value = String(anchor.id || '').match(/^p(\d+)$/);
        if (value) return value[1];
    }
    let node = element;
    for (let depth = 0; node && depth < 6; depth++) {
        if (node.tagName === 'A' && node.href) {
            const match = String(node.href).match(POST_ID_LINK_PATTERN);
            if (match) return match[1];
        }
        node = node.parentElement;
    }
    return '';
}

/**
 * サイト側の状態（レート制限で待機中など）を右上に控えめに表示する。
 * 待ち時間が見えないまま「バッジが出ない」状態になるのを避けるための表示で、
 * 操作は受け付けない（pointer-events: none）。
 */
let siteStatusElement = null;
let siteStatusTimer = null;
let siteStatusMaxTimer = null;
let siteStatusShownAt = 0;
let siteStatusActiveWaitKey = null;
let siteStatusBusyActive = false;
let siteStatusBusySuppressed = false;
const siteStatusShownWaitKeys = new Set();
const SITE_STATUS_MAX_DISPLAY_MS = 10000;

function ensureSiteStatusElement() {
    if (siteStatusElement && siteStatusElement.isConnected) return siteStatusElement;
    if (!document.body) return null;
    const element = document.createElement('div');
    element.id = 'ai-meta-site-status';
    element.className = 'ai-meta-site-status';
    element.setAttribute('aria-live', 'polite');
    document.body.appendChild(element);
    siteStatusElement = element;
    siteStatusShownAt = Date.now();
    return element;
}

function clearSiteStatusTimer() {
    if (siteStatusTimer !== null) {
        clearInterval(siteStatusTimer);
        siteStatusTimer = null;
    }
}

function scheduleSiteStatusMaxHide() {
    if (siteStatusMaxTimer !== null) return;
    const elapsed = siteStatusShownAt > 0 ? Math.max(0, Date.now() - siteStatusShownAt) : 0;
    const remaining = Math.max(0, SITE_STATUS_MAX_DISPLAY_MS - elapsed);
    siteStatusMaxTimer = setTimeout(() => {
        siteStatusMaxTimer = null;
        if (siteStatusActiveWaitKey) siteStatusShownWaitKeys.add(siteStatusActiveWaitKey);
        if (siteStatusBusyActive) siteStatusBusySuppressed = true;
        hideSiteStatus();
    }, remaining);
}

/**
 * サイト状態の本文と閉じるボタンを描画する。
 * 本文更新でボタンが入れ替わっても、現在の対象を閉じられるようにする。
 */
function renderSiteStatusText(element, message, onDismiss) {
    element._aiMetaViewerSiteStatusDismiss = onDismiss;
    element.textContent = message;
    if (typeof element.appendChild !== 'function') return;
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'ai-meta-site-status-close';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', 'Dismiss');
    closeButton.style.cssText = 'pointer-events:auto;margin-left:6px;padding:0 3px;border:none;background:transparent;color:#e8e8e8;font-size:12px;line-height:1;cursor:pointer;';
    if (typeof closeButton.addEventListener === 'function') {
        closeButton.addEventListener('click', event => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            if (typeof element._aiMetaViewerSiteStatusDismiss === 'function') {
                element._aiMetaViewerSiteStatusDismiss();
            }
        });
    }
    element.appendChild(closeButton);
}

/**
 * 「待機中」を表示する。終了時刻を過ぎたら自動で消える。
 * 同一ページ内で同じ待機表示は一度だけ出し、表示は最大10秒・閉じるボタンで即時消去する。
 * @param {number} untilMs - 待機が明ける時刻（Date.now() 基準）
 * @param {string} label - 短い理由（例: 'post pages'）
 */
function showSiteStatusWait(untilMs, label = '') {
    const key = String(label || '');
    if (!(Number(untilMs) - Date.now() > 0)) {
        // 既に期限切れの待機はラベルを消費せず、自分が表示中のときだけ閉じる。
        if (siteStatusElement && siteStatusActiveWaitKey === key) hideSiteStatus();
        return;
    }
    if (siteStatusShownWaitKeys.has(key)) return;
    const element = ensureSiteStatusElement();
    if (!element) return;
    siteStatusShownWaitKeys.add(key);
    siteStatusActiveWaitKey = key;
    siteStatusBusyActive = false;
    const render = () => {
        if (siteStatusElement !== element) return;
        const remaining = Math.max(0, Number(untilMs) - Date.now());
        if (remaining <= 0) {
            hideSiteStatus();
            return;
        }
        const minutes = Math.floor(remaining / 60000);
        const seconds = Math.floor((remaining % 60000) / 1000);
        const clock = minutes > 0 ? `${minutes}:${String(seconds).padStart(2, '0')}` : `${seconds}s`;
        renderSiteStatusText(
            element,
            `AI Meta Viewer · analysis paused${label ? ` (${label})` : ''} · retrying in ${clock}`,
            () => {
                siteStatusShownWaitKeys.add(key);
                hideSiteStatus();
            },
        );
        element.style.opacity = '0.75';
    };
    clearSiteStatusTimer();
    render();
    if (siteStatusElement === element && siteStatusActiveWaitKey === key) {
        siteStatusTimer = setInterval(render, 1000);
        scheduleSiteStatusMaxHide();
    }
}

function hideSiteStatus() {
    clearSiteStatusTimer();
    if (siteStatusMaxTimer !== null) {
        clearTimeout(siteStatusMaxTimer);
        siteStatusMaxTimer = null;
    }
    if (siteStatusElement) {
        siteStatusElement.remove();
        siteStatusElement = null;
    }
    siteStatusShownAt = 0;
    siteStatusActiveWaitKey = null;
    siteStatusBusyActive = false;
}

/**
 * 待機以外の短い状態（解決中など）を出す。カウントダウンはしない。
 * 429 の待機表示が出ている間は上書きしない。
 */
function showSiteStatusBusy(message) {
    if (!message) {
        hideSiteStatus();
        return;
    }
    // 429 の待機カウントダウン表示中は上書きしない（待機が消えて見える）。
    if (siteStatusTimer != null) return;
    if (siteStatusBusySuppressed) return;
    const element = ensureSiteStatusElement();
    if (!element) return;
    siteStatusActiveWaitKey = null;
    siteStatusBusyActive = true;
    renderSiteStatusText(element, message, () => {
        siteStatusBusySuppressed = true;
        hideSiteStatus();
    });
    scheduleSiteStatusMaxHide();
    element.style.opacity = '0.6';
}

window.__aiMetaViewerSiteStatus = {
    waiting: showSiteStatusWait,
    busy: showSiteStatusBusy,
    clear: hideSiteStatus,
};

/**
 * バッジ要素を生成してメタデータ・URLを設定する
 * @param {Object} metadata
 * @param {string} originalUrl
 * @param {string} mediaType
 * @param {string} postId - 保存名に使う投稿ID（不明なら空）
 * @returns {HTMLElement}
 */
function createBadgeElement(metadata, originalUrl, mediaType = 'image', postId = '', fullFetch = false) {
    const badge = createResidentBadge();
    badge.style.zIndex = '2147483640';
    badge._metadata = metadata;
    badge._originalUrl = originalUrl;
    badge._postId = /^\d+$/.test(String(postId || '')) ? String(postId) : '';
    badge._mediaType = mediaType === 'video' ? 'video' : 'image';
    badge._fullFetch = fullFetch === true;
    if (badge._mediaType === 'video') badge.setAttribute('aria-label', 'Click to view video metadata');
    applyRichBadgePresentation(badge);
    applyDebugBadgeLabel(badge);
    applyFullFetchBadgeMark(badge);
    badge.addEventListener('mouseenter', () => requestUiForBadge(badge), { once: true });
    return badge;
}

/**
 * 同じバッジ要素の中身だけを差し替える。
 * 要素を作り直すと、クリックの最中に DOM から消えて操作が落ちるため、
 * メタデータが更新されたときはこの関数で使い回す。
 * @param {HTMLElement} badge
 * @param {Object} metadata
 * @param {string} originalUrl
 * @param {string} mediaType
 * @param {string} postId
 */
function updateBadgeInPlace(badge, metadata, originalUrl, mediaType, postId, fullFetch = false) {
    if (!badge || typeof badge !== 'object') return false;
    badge._metadata = metadata;
    badge._originalUrl = originalUrl;
    badge._postId = /^\d+$/.test(String(postId || '')) ? String(postId) : '';
    badge._mediaType = mediaType === 'video' ? 'video' : 'image';
    badge._fullFetch = fullFetch === true;
    if (badge._mediaType === 'video') {
        badge.setAttribute('aria-label', 'Click to view video metadata');
    } else if (typeof badge.removeAttribute === 'function') {
        badge.removeAttribute('aria-label');
    }
    applyRichBadgePresentation(badge);
    applyDebugBadgeLabel(badge);
    applyFullFetchBadgeMark(badge);
    return true;
}

/**
 * 常駐側だけで出せる最小限の通知。ui.js が未ロードでも失敗を画面に出す。
 * フォーカスは奪わず、数秒で自動的に消える。
 * @param {string} message
 */
// 表示中の常駐通知（同じ文面が短時間に重なっても 1 枚に収める）。
// 追加の失敗でタイマーを延ばし続けず、初回から最大10秒で消す。
let residentNotice = null;
let residentNoticeTimer = null;
let residentNoticeShownAt = 0;
let residentNoticeResetMessage = null;
const residentNoticeShownMessages = new Set();
const RESIDENT_NOTICE_MAX_MS = 10000;

function forgetResidentNotificationMessage(message) {
    if (typeof message !== 'string' || !message) return;
    residentNoticeShownMessages.delete(message);
    // 次のユーザー起点の再表示では要素寿命もリセットする。
    residentNoticeResetMessage = message;
}

function showResidentNotification(message, durationMs) {
    if (!document.body || typeof document.createElement !== 'function') return null;
    const text = typeof message === 'string' && message ? message : 'Something went wrong.';
    const explicitRepeat = residentNoticeResetMessage === text;
    if (residentNoticeResetMessage !== null) residentNoticeResetMessage = null;
    if (residentNoticeShownMessages.has(text)) {
        return residentNotice && residentNotice.isConnected !== false ? residentNotice : null;
    }
    residentNoticeShownMessages.add(text);
    while (residentNoticeShownMessages.size > 50) {
        residentNoticeShownMessages.delete(residentNoticeShownMessages.values().next().value);
    }
    const lifetime = Math.min(Number(durationMs) > 0 ? Number(durationMs) : 4000, RESIDENT_NOTICE_MAX_MS);
    try {
        const existing = residentNotice && residentNotice.isConnected !== false;
        let notice;
        if (existing) {
            notice = residentNotice;
            notice.textContent = text;
            if (explicitRepeat) residentNoticeShownAt = Date.now();
        } else {
            notice = document.createElement('div');
            notice.className = 'ai-meta-resident-notice';
            notice.setAttribute('role', 'status');
            notice.textContent = text;
            document.body.appendChild(notice);
            residentNotice = notice;
            residentNoticeShownAt = Date.now();
        }
        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.className = 'ai-meta-resident-notice-close';
        closeButton.textContent = '×';
        closeButton.setAttribute('aria-label', 'Dismiss');
        closeButton.style.cssText = 'pointer-events:auto;margin-left:8px;padding:0 4px;border:none;background:transparent;color:#fff;font-size:14px;line-height:1;cursor:pointer;';
        if (typeof closeButton.addEventListener === 'function') {
            closeButton.addEventListener('click', event => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
                hideResidentNotification();
            });
        }
        if (typeof notice.appendChild === 'function') notice.appendChild(closeButton);
        let remaining = lifetime;
        if (existing && !explicitRepeat) {
            const elapsed = residentNoticeShownAt > 0 ? Math.max(0, Date.now() - residentNoticeShownAt) : 0;
            remaining = Math.max(0, Math.min(lifetime, RESIDENT_NOTICE_MAX_MS - elapsed));
        }
        if (residentNoticeTimer !== null) clearTimeout(residentNoticeTimer);
        residentNoticeTimer = setTimeout(hideResidentNotification, remaining);
        return notice;
    } catch (error) {
        return null;
    }
}

/**
 * モーダルを開けなかったときの短い理由コードと案内文面。
 * コンテキスト無効化（拡張の更新・再読み込み）は再読み込みでしか回復しない。
 * @param {*} error
 * @returns {{code: string, message: string}}
 */
const RETRYABLE_INJECTION_REASONS = Object.freeze([
    'navigation-mismatch',
    'style-injection-failed',
    'not-usable',
    'invalid-sender',
    'unknown-module',
]);

function describeModalOpenFailure(error) {
    const code = error && typeof error.code === 'string' ? error.code : '';
    const message = error && typeof error.message === 'string' ? error.message.toLowerCase() : '';
    const transientKind = error && typeof error.transientKind === 'string' ? error.transientKind : '';
    // Service Worker 側の一過性エラー（受信側が起動中など）は再クリックで回復しうる。
    // 正規化で文面が消えても、保持した種別で切り分けられる。
    if (transientKind === 'service-worker') {
        return {
            code: 'E-RETRY',
            message: 'Could not open the metadata window. Try again in a moment. (E-RETRY)',
        };
    }
    // 孤立（拡張の更新・再読み込み）は再読み込みでしか回復しない。
    if (transientKind === 'invalidated' ||
        message.includes('extension context invalidated') || message.includes('extension context is invalid')) {
        return {
            code: 'E-CONTEXT',
            message: 'Could not open the metadata window. Reload the page to reconnect the extension. (E-CONTEXT)',
            durationMs: 10000,
        };
    }
    if (message.includes('receiving end does not exist') ||
        message.includes('could not establish connection') ||
        message.includes('message port closed') ||
        message.includes('message channel closed')) {
        return {
            code: 'E-RETRY',
            message: 'Could not open the metadata window. Try again in a moment. (E-RETRY)',
        };
    }
    if (code === 'lazy-module-injection-timeout') {
        return {
            code: 'E-TIMEOUT',
            message: 'Could not open the metadata window. Try again in a moment. (E-TIMEOUT)',
        };
    }
    // background が返した失敗理由のうち、再クリックで回復しうるもの。
    const reason = error && typeof error.reason === 'string' ? error.reason : '';
    if (reason && RETRYABLE_INJECTION_REASONS.includes(reason)) {
        return {
            code: 'E-RETRY',
            message: 'Could not open the metadata window. Try again in a moment. (E-RETRY)',
            reason,
        };
    }
    if (code === 'transient-extension-context') {
        // 文面からは種別が分からない場合は、孤立として再読み込みを案内する。
        return {
            code: 'E-CONTEXT',
            message: 'Could not open the metadata window. Reload the page to reconnect the extension. (E-CONTEXT)',
            durationMs: 10000,
        };
    }
    const failure = { code: 'E-UI', message: 'Could not open the metadata window. (E-UI)' };
    if (reason) failure.reason = reason;
    return failure;
}

function hideResidentNotification() {
    if (residentNoticeTimer !== null) {
        clearTimeout(residentNoticeTimer);
        residentNoticeTimer = null;
    }
    residentNoticeShownAt = 0;
    const notice = residentNotice;
    residentNotice = null;
    if (!notice) return;
    try { notice.remove(); } catch (error) { /* ignore */ }
}

/**
 * クリック直後の処理中表示。解析中バッジとは別の見た目にする。
 * @param {HTMLElement} badge
 * @returns {() => void} 元に戻す関数
 */
let badgeBusyTokenSeq = 0;

function markBadgeBusy(badge) {
    if (!badge || typeof badge !== 'object') return () => {};
    const token = String(++badgeBusyTokenSeq);
    const previousText = badge.textContent;
    const previousBusy = badge.dataset ? badge.dataset.busy : undefined;
    try {
        badge.textContent = 'Opening…';
        if (badge.dataset) {
            badge.dataset.busy = 'true';
            badge.dataset.busyToken = token;
        }
        if (typeof badge.setAttribute === 'function') badge.setAttribute('aria-busy', 'true');
    } catch (error) {
        // 表示の変更に失敗しても処理は続ける。
    }
    return () => {
        try {
            // 自分が付けた表示だけを戻す。後から別のクリックが付けた表示や、
            // 既に復元済みの表示を「Opening…」へ巻き戻さない。
            if (badge.dataset && badge.dataset.busyToken !== token) return;
            badge.textContent = previousText;
            if (badge.dataset) {
                if (previousBusy === undefined) delete badge.dataset.busy;
                else badge.dataset.busy = previousBusy;
                delete badge.dataset.busyToken;
            }
            if (typeof badge.removeAttribute === 'function') badge.removeAttribute('aria-busy');
        } catch (error) {
            // ignore
        }
    };
}

/**
 * バッジにクリックイベント（モーダル表示）を登録する
 * @param {HTMLElement} badge
 */
let badgeClickTokenSeq = 0;

function attachBadgeClickHandler(badge) {
    badge.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (badge._modalCreationInFlight) return;

        // モーダルに渡す4点は await の前にまとめて読む。待機中に
        // updateBadgeInPlace() が走っても、metadata と URL／種別の組が
        // 食い違わない。
        const currentMetadata = badge._metadata;
        const originalUrl = badge._originalUrl;
        const mediaType = badge._mediaType;
        const postId = badge._postId;
        if (!currentMetadata || !document.body) return;

        badge._modalCreationInFlight = true;
        const clickToken = String(++badgeClickTokenSeq);
        badge._modalCreationToken = clickToken;
        const restoreBadge = markBadgeBusy(badge);
        // 生成が返ってこない（拡張のコンテキスト無効化など）場合でも、
        // 次のクリックを永久に塞がないよう必ず解除する。ユーザー起点の注入は
        // タイムアウト時に 1 回再試行するため、その 2 回分＋余裕を待つ。
        const requestTimeoutMs = Number(window.LAZY_MODULE_RETRY_DEFAULTS && window.LAZY_MODULE_RETRY_DEFAULTS.requestTimeoutMs) > 0
            ? Number(window.LAZY_MODULE_RETRY_DEFAULTS.requestTimeoutMs)
            : 8000;
        const defaultWatchdogMs = requestTimeoutMs * 2 + 4000;
        const watchdogMs = Number(window.__aiMetaViewerModalWatchdogMs) > 0
            ? Number(window.__aiMetaViewerModalWatchdogMs)
            : defaultWatchdogMs;
        const creationWatchdog = setTimeout(() => {
            // 生成が返らないまま次のクリックを受け付けるので、表示もここで戻す
            // （「Opening…」が残らないようにする）。後から始まったクリックの
            // ガードは消さない。
            if (badge._modalCreationToken !== clickToken) return;
            delete badge._modalCreationToken;
            badge._modalCreationInFlight = false;
            restoreBadge();
        }, watchdogMs);
        try {
            // ユーザーの明示操作は、自動呼び出しの失敗回数やクールダウンで
            // 抑制されない（必ず送信を試みる）。
            // 放置中に拡張が更新・再読み込みされ、この常駐スクリプトが孤立して
            // いる場合（Brave は runtime.id が undefined のまま有効なことがある
            // ため isExtensionContextOrphaned() で判定する）:
            //  - 実体（createModal）が既にあれば送信は要らないので、そのまま開く。
            //  - 実体が無ければ送信しても回復しないため、再読み込みを案内する。
            const orphaned = typeof isExtensionContextOrphaned === 'function' && isExtensionContextOrphaned();
            if (orphaned) {
                if (typeof createModal !== 'function') {
                    const orphanedError = new Error('Extension context invalidated');
                    orphanedError.code = 'transient-extension-context';
                    orphanedError.transientKind = 'invalidated';
                    throw orphanedError;
                }
            } else {
                // 非孤立なら、実体があってもキャッシュ経由で即座に返る（注入だけ
                // 失敗して実体が残っている状態を修復できる）。
                await ensureLazyUiModule({ userInitiated: true });
            }
            applyRichBadgePresentation(badge);
            const modal = await createModal(currentMetadata, originalUrl, {
                mediaType,
                postId,
            }); // ui.js
            if (document.body) document.body.appendChild(modal);
        } catch (error) {
            // 何も起きないと原因が分からないので、詳細を残して短く知らせる。
            if (typeof debugLog === 'function') {
                debugLog('[AI Meta Viewer] Failed to create metadata modal.', {
                    name: typeof error?.name === 'string' ? error.name : 'Error',
                    message: typeof error?.message === 'string' ? error.message.slice(0, 200) : '',
                });
            }
            // ui.js が読めていない場合は通知関数も無い。常駐側の通知で必ず知らせる
            // （ロード済みなら既存の通知だけを出し、二重に出さない）。
            const failure = describeModalOpenFailure(error);
            if (typeof debugLog === 'function') {
                const cause = error && typeof error.reason === 'string' ? error.reason : '';
                debugLog('[AI Meta Viewer] Modal open failed.', cause
                    ? { reason: failure.code, cause }
                    : { reason: failure.code });
            }
            if (typeof window.showErrorNotification === 'function') {
                try {
                    window.showErrorNotification(failure.message, failure.durationMs, { allowRepeat: true });
                } catch (_) { /* ignore */ }
            } else {
                // ユーザーが再クリックして同じ失敗をしたときは、同じ文面でも再表示する。
                forgetResidentNotificationMessage(failure.message);
                showResidentNotification(failure.message, failure.durationMs);
            }
        } finally {
            clearTimeout(creationWatchdog);
            if (badge._modalCreationToken === clickToken) {
                delete badge._modalCreationToken;
                restoreBadge();
                badge._modalCreationInFlight = false;
            }
        }
    });
}

/**
 * 位置更新関数を生成する（fixed配置バッジ用）
 * @param {HTMLElement} el - 追跡対象の要素
 * @param {HTMLElement} badge
 * @param {Object} options - { isDiscord, isPixiv }
 * @returns {{ updatePosition: Function, onScroll: Function }}
 */
// ツールチップの想定幅・高さ（CSS の max-width / 行数と揃える）。
const TOOLTIP_ESTIMATED_WIDTH = 320;
const TOOLTIP_ESTIMATED_HEIGHT = 44;

/**
 * ツールチップを画面内に収めるための水平位置。
 *
 * バッジは画像の左上に置かれるため、画像がページ左端にあると中央寄せの
 * ツールチップが画面外へはみ出して見切れる。余白の少ない側へ寄せる。
 * @param {number} left - バッジの左端（ビューポート座標）
 * @param {number} width - バッジの幅
 * @param {number} viewportWidth
 * @returns {'left'|'center'|'right'}
 */
function tooltipAlignment(left, width, viewportWidth) {
    const margin = 8;
    const half = TOOLTIP_ESTIMATED_WIDTH / 2;
    const spaceLeft = Number.isFinite(left) ? left : 0;
    const spaceRight = Number.isFinite(viewportWidth)
        ? viewportWidth - ((Number.isFinite(left) ? left : 0) + (Number.isFinite(width) ? width : 0))
        : Number.POSITIVE_INFINITY;
    if (spaceLeft < half + margin && spaceRight >= half + margin) return 'left';
    if (spaceRight < half + margin && spaceLeft >= half + margin) return 'right';
    return 'center';
}

/**
 * ツールチップをバッジの上に出すか下に出すか（画面上端では上が見切れる）。
 * @param {number} top - バッジの上端（ビューポート座標）
 * @returns {'above'|'below'}
 */
function tooltipPlacement(top) {
    if (!Number.isFinite(top)) return 'above';
    return top < (TOOLTIP_ESTIMATED_HEIGHT + 12) ? 'below' : 'above';
}

function createPositionUpdater(el, badge, { isDiscord = false, isPixiv = false } = {}) {
    let ticking = false;
    let occlusionCheckCounter = 0;
    badge._isOccluded = false;

    const updatePosition = (forceOcclusionCheck = false) => {
        try {
            if (!el.isConnected) {
                removeBadge(el);
                return;
            }

            const rect = el.getBoundingClientRect();

            if (rect.width === 0 || rect.height === 0 ||
                window.getComputedStyle(el).display === 'none' ||
                rect.bottom < 0 || rect.top > window.innerHeight ||
                rect.right < 0 || rect.left > window.innerWidth) {
                badge.style.display = 'none';
                return;
            }

            const badgeHeight = 20;
            badge.style.left = `${rect.left}px`;
            badge.style.top = `${rect.top - badgeHeight}px`;
            // ツールチップが画面外へはみ出さないよう、寄せ方と上下を決める。
            if (badge.dataset && typeof badge.dataset === 'object') {
                badge.dataset.tooltipAlign = tooltipAlignment(rect.left, rect.width, window.innerWidth);
                badge.dataset.tooltipPlacement = tooltipPlacement(rect.top - badgeHeight);
            }

            // 遮蔽検知 (Discord, Pixiv では無効化)
            if (!isDiscord && !isPixiv) {
                occlusionCheckCounter++;
                if (forceOcclusionCheck || occlusionCheckCounter > 10) {
                    occlusionCheckCounter = 0;

                    const cx = rect.left + rect.width / 2;
                    const cy = rect.top + rect.height / 2;
                    let currentlyOccluded = false;

                    if (cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight) {
                        const originalVisibility = badge.style.visibility;
                        try {
                            badge.style.visibility = 'hidden';
                            const topElement = document.elementFromPoint(cx, cy);

                            if (topElement) {
                                const isSelf = topElement === el || el.contains(topElement);
                                const isParent = topElement.contains(el);

                                if (!isSelf && !isParent) {
                                    let parent = el.parentElement;
                                    let distance = 1;
                                    let isCloseRelative = false;
                                    while (parent && distance <= 3) {
                                        if (parent.contains(topElement)) {
                                            isCloseRelative = true;
                                            break;
                                        }
                                        parent = parent.parentElement;
                                        distance++;
                                    }
                                    if (!isCloseRelative) currentlyOccluded = true;
                                }
                            }
                        } finally {
                            badge.style.visibility = originalVisibility;
                        }
                    }
                    badge._isOccluded = currentlyOccluded;
                }
            }

            badge.style.display = badge._isOccluded ? 'none' : 'block';
        } finally {
            ticking = false;
        }
    };

    const onScroll = () => {
        if (!ticking) {
            window.requestAnimationFrame(updatePosition);
            ticking = true;
        }
    };

    return { updatePosition, onScroll };
}

/**
 * 画像バッジのホバー表示遅延。
 * モーダルを閉じた直後はポインタが画像の上に戻るため、この遅延がそのまま
 * 「バッジが戻るまでの待ち時間」になる。体感で遅いので短くする。
 */
const IMAGE_BADGE_SHOW_DELAY_MS = 50;

/**
 * ホバー制御（表示/非表示の遅延）を設定する
 * @param {HTMLElement} el
 * @param {HTMLElement} badge
 * @param {Object} options - { isDiscord, isPixiv, updatePosition, showDelay }
 * @returns {{ showBadge: Function, hideBadge: Function }}
 */
function createHoverController(el, badge, { isDiscord = false, isPixiv = false, updatePosition, showDelay = 300 } = {}) {
    let hoverTimer = null;

    const showBadge = () => {
        if (hoverTimer) clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => {
            badge.classList.add('visible');
            updatePosition();
        }, showDelay);
    };

    const hideBadge = () => {
        if (hoverTimer) clearTimeout(hoverTimer);
        if (!isDiscord && !isPixiv) {
            hoverTimer = setTimeout(() => {
                badge.classList.remove('visible');
            }, 100);
        }
    };

    // Discord / Pixiv は常時表示
    if (isDiscord || isPixiv) {
        badge.classList.add('visible');
    }

    el.addEventListener('mouseenter', showBadge);
    el.addEventListener('mouseleave', hideBadge);
    badge.addEventListener('mouseenter', showBadge);
    badge.addEventListener('mouseleave', hideBadge);

    return { showBadge, hideBadge };
}

/**
 * 直接表示モード（isDirectImage）でバッジを配置する
 * @param {HTMLImageElement} img
 * @param {HTMLElement} badge
 */
function attachBadgeToDirectImage(img, badge) {
    const parent = img.parentElement;
    if (!parent) return;

    // バッジはビューポート固定（下の position: fixed）なので、親の position を
    // 書き換える必要はない。書き換えるとページ側のレイアウトに副作用が残る（R14）。

    // 直接表示では画像が画面より大きいことがあり、画像基準の座標だと
    // バッジが画面外（負の top）に出てしまう。ビューポート固定の左上に置く。
    const updateBadgeOnDirectImage = () => {
        badge.style.left = '12px';
        badge.style.top = '12px';
    };

    badge.style.position = 'fixed';
    badge.classList.add('visible');
    updateBadgeOnDirectImage();
    document.body.appendChild(badge);

    if (!img.complete) {
        img.addEventListener('load', updateBadgeOnDirectImage);
    }
    window.addEventListener('resize', updateBadgeOnDirectImage);

    processedImages.set(img, {
        badge,
        updatePosition: updateBadgeOnDirectImage,
        cleanup: () => {
            img.removeEventListener('load', updateBadgeOnDirectImage);
            window.removeEventListener('resize', updateBadgeOnDirectImage);
        }
    });
}

/**
 * Webサイト表示モードでバッジを配置する（fixed配置）
 * @param {HTMLImageElement} img
 * @param {HTMLElement} badge
 */
function attachBadgeToWebPage(img, badge) {
    if (!document.body) return;

    const isDiscord = window.location.hostname.includes('discord.com');
    const isPixiv = window.location.hostname.includes('pixiv.net');

    badge.style.position = 'fixed';
    document.body.appendChild(badge);

    const { updatePosition, onScroll } = createPositionUpdater(img, badge, { isDiscord, isPixiv });

    if (img.complete) {
        updatePosition();
    } else {
        img.addEventListener('load', updatePosition, { once: true });
    }

    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    resizeObserver.observe(img);

    const showDelay = (isDiscord || isPixiv) ? 0 : IMAGE_BADGE_SHOW_DELAY_MS;
    const { showBadge, hideBadge } = createHoverController(img, badge, { isDiscord, isPixiv, updatePosition, showDelay });

    processedImages.set(img, {
        badge,
        updatePosition,
        cleanup: () => {
            img.removeEventListener('load', updatePosition);
            img.removeEventListener('mouseenter', showBadge);
            img.removeEventListener('mouseleave', hideBadge);
            window.removeEventListener('scroll', onScroll, { capture: true });
            resizeObserver.unobserve(img);
        }
    });

    debugLog('[AI Meta Viewer] Badge registered for image, total badges:', processedImages.size);
}

/**
 * 解析応答を分類する。取得経路（画像・動画・リンク・アダプター）に依らず
 * 同じ規則で判定する。
 * @param {Object} response - background の解析応答
 * @returns {'resolved'|'confirmed-empty'|'unresolved'|'failure'}
 */
function classifyMetadataResponse(response) {
    const explicitState = response?.analysisState;
    if (['resolved', 'confirmed-empty', 'unresolved', 'failure'].includes(explicitState)) {
        if (explicitState === 'resolved') {
            const hasMetadata = response?.success === true && response.metadata &&
                typeof response.metadata === 'object' && Object.keys(response.metadata).length > 0;
            if (response?.metadataPartial === true || response?.metadata?.metadataPartial === true) {
                return 'unresolved';
            }
            // 画素 LSB の署名だけを確認できた PNG は、通常メタデータが無くても
            // バッジを出す（全文抽出はモーダルでオンデマンド）。
            if (response?.stealthCandidate === true) return 'resolved';
            return hasMetadata ? 'resolved' : 'failure';
        }
        if (explicitState === 'confirmed-empty') {
            const hasUnexpectedMetadata = response?.metadata &&
                typeof response.metadata === 'object' && Object.keys(response.metadata).length > 0;
            return response?.success === true && !hasUnexpectedMetadata
                ? 'confirmed-empty'
                : 'failure';
        }
        return response?.success === false ? explicitState : 'failure';
    }
    // analysisState をまだ返さない既存 HTTP 応答との後方互換分類。
    if (response?.success === true && response.metadata && typeof response.metadata === 'object') {
        if (response.metadataPartial === true || response.metadata.metadataPartial === true) return 'unresolved';
        if (response.stealthCandidate === true) return 'resolved';
        return Object.keys(response.metadata).length > 0 ? 'resolved' : 'confirmed-empty';
    }
    return 'failure';
}

/**
 * 解析応答をバッジへ反映する（4 経路の共通入口）。
 *
 * 分類・バッジの付与/除去・Level 2 の印はここだけで決める。呼び出し側は
 * 取得エンジンと、その結果を渡すことだけを担う。
 * @param {Element} el - バッジ対象（img / video / a）
 * @param {Object} response - background の解析応答
 * @param {{originalUrl?: string, mediaType?: string, kind?: 'element'|'image'}} [options]
 * @returns {{state: string, added: boolean, fullFetch: boolean}}
 */
function applyMetadataResultToBadge(el, response, options = {}) {
    const state = classifyMetadataResponse(response);
    const fullFetch = response?.fullFetch === true;
    const mediaType = options?.mediaType === 'video' ? 'video' : 'image';
    const originalUrl = options?.originalUrl ||
        (el && (el.currentSrc || el.src || el.href)) || '';
    if (state === 'resolved') {
        const metadata = response && response.metadata;
        if (options?.kind === 'image') {
            addBadgeToImage(el, metadata, originalUrl, { fullFetch });
            if (typeof clearImageAnalyzingBadge === 'function') clearImageAnalyzingBadge(el);
            return { state, added: true, fullFetch };
        }
        const added = addBadgeToElement(el, metadata, originalUrl, { mediaType, fullFetch }) === true;
        // 結果のバッジを出したら、同じ位置に残っている解析中バッジは片付ける
        // （残すとクリックを奪い、押しても何も起きないように見える）。
        if (typeof clearImageAnalyzingBadge === 'function') clearImageAnalyzingBadge(el);
        return { state, added, fullFetch };
    }
    if (state === 'confirmed-empty') {
        removeBadge(el);
        return { state, added: false, fullFetch };
    }
    return { state, added: false, fullFetch };
}

/**
 * バッジを画像に追加
 * @param {HTMLImageElement} img 
 * @param {Object} metadata 
 * @param {string} originalUrl
 * @param {{fullFetch?: boolean}} [options] - Level 2（強制フル取得）の結果か
 */
function addBadgeToImage(img, metadata, originalUrl, options = {}) {
    const fullFetch = options?.fullFetch === true;
    // 既にバッジがある場合はチェック
    if (processedImages.has(img)) {
        const existing = processedImages.get(img);
        if (existing && existing.badge) {
            if (existing.badge._originalUrl === originalUrl && existing.badge._mediaType !== 'video') return;
            debugLog('[AI Meta Viewer] URL changed for the same element. Refreshing badge in place.', {
                old: existing.badge._originalUrl,
                new: originalUrl
            });
            // 要素は使い回す（作り直すとクリックを取り落とす）。
            updateBadgeInPlace(existing.badge, metadata, originalUrl, 'image', postIdFromElement(img), fullFetch);
            return;
        }
    }

    const badge = createBadgeElement(metadata, originalUrl, 'image', postIdFromElement(img), fullFetch);

    const imgRect = img.getBoundingClientRect();
    debugLog('[AI Meta Viewer] Badge created for image:', {
        src: (img.currentSrc || img.src).substring(0, 80),
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        displayWidth: img.width,
        displayHeight: img.height,
        rectTop: imgRect.top,
        rectLeft: imgRect.left,
        rectWidth: imgRect.width,
        rectHeight: imgRect.height,
        isDiscord: window.location.hostname.includes('discord.com'),
        isDirectImage: isDirectImageView()
    });

    attachBadgeClickHandler(badge);

    if (isDirectImageView()) {
        attachBadgeToDirectImage(img, badge);
    } else {
        attachBadgeToWebPage(img, badge);
    }
}

/**
 * 汎用的な要素にバッジを追加
 * @param {HTMLElement} el
 * @param {Object} metadata
 * @param {string} originalUrl
 * @returns {boolean} バッジを作成または再利用できたかどうか。
 */
function addBadgeToElement(el, metadata, originalUrl, options = {}) {
    const mediaType = options?.mediaType === 'video' ? 'video' : 'image';
    const fullFetch = options?.fullFetch === true;
    if (processedImages.has(el)) {
        const existing = processedImages.get(el);
        if (existing && existing.badge) {
            if (existing.badge._originalUrl === originalUrl && existing.badge._mediaType === mediaType) return true;
            // 動画バッジも同じ要素を使い回す。
            return updateBadgeInPlace(existing.badge, metadata, originalUrl, mediaType, postIdFromElement(el), fullFetch);
        }
    }

    if (!document.body) return false;

    const badge = createBadgeElement(metadata, originalUrl, mediaType, postIdFromElement(el), fullFetch);
    attachBadgeClickHandler(badge);

    badge.style.position = 'fixed';
    document.body.appendChild(badge);

    const { updatePosition, onScroll } = createPositionUpdater(el, badge);

    updatePosition();
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    resizeObserver.observe(el);

    const { showBadge, hideBadge } = createHoverController(el, badge, { updatePosition, showDelay: 100 });

    processedImages.set(el, {
        badge,
        updatePosition,
        cleanup: () => {
            el.removeEventListener('mouseenter', showBadge);
            el.removeEventListener('mouseleave', hideBadge);
            window.removeEventListener('scroll', onScroll, { capture: true });
            resizeObserver.unobserve(el);
        }
    });
    return true;
}
/**
 * Background Scriptからのメッセージを処理
 */
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'clearMemoryCaches') {
        // badge_controller.js のメモリキャッシュをクリア
        const processedImagesSize = processedImages.size;

        // 各バッジを適切にクリーンアップしてから削除
        for (const [element, data] of processedImages.entries()) {
            if (data) {
                if (data.badge) data.badge.remove();
                if (data.cleanup) data.cleanup();
                resizeObserver.unobserve(element);
            }
        }

        processedImages.clear();

        debugLog(`[AI Meta Viewer] Badge controller caches cleared: processedImages=${processedImagesSize}`);
        sendResponse({
            success: true,
            clearedItems: {
                processedImages: processedImagesSize
            }
        });
        return true;
    }
});
