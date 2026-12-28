// scanner/utils.js - ユーティリティ関数

// スキャナは常駐 content script が入っていないページにも注入される（任意のタブで
// 「ページをスキャン」した場合）。常駐側が用意するヘルパーが無い環境でもスキャンを
// 止めないよう、最小限の代替をここで用意する。既にあれば何もしない。
(function installScannerFallbacks(globalObject) {
    'use strict';

    if (typeof globalObject.debugLog !== 'function') {
        globalObject.debugLog = function debugLog() {};
    }

    if (typeof globalObject.sendMessageToBrave !== 'function') {
        globalObject.sendMessageToBrave = function sendMessageToBrave(message) {
            return new Promise((resolve, reject) => {
                try {
                    chrome.runtime.sendMessage(message, (response) => {
                        const lastError = chrome.runtime.lastError;
                        if (lastError) {
                            reject(new Error(lastError.message || 'Extension message failed'));
                        } else {
                            resolve(response);
                        }
                    });
                } catch (error) {
                    reject(error);
                }
            });
        };
    }
})(typeof window !== 'undefined' ? window : globalThis);

/**
 * 画像要素から元のURLを解決
 * SiteAdapters を使用してサイト別の解決ロジックを適用
 * @param {HTMLImageElement} img - 画像要素
 * @param {Object} [options] - { detailed: true } で取得元の種別も返す
 * @returns {string|string[]|null|{urls:string|string[]|null, source:string}}
 *   解決されたURL、複数URL、またはnull。detailed 指定時は取得元の種別付き
 */
function resolveOriginalUrls(img, options) {
    const detailed = Boolean(options && options.detailed === true);
    const withSource = (urls, source) => (detailed ? { urls, source } : urls);
    if (!img || typeof img !== 'object') {
        return withSource(null, 'none');
    }

    // SiteAdapters が定義されているかチェック
    if (typeof SiteAdapters === 'undefined' || !Array.isArray(SiteAdapters)) {
        // adapters.js は対象ホストでのみ読み込まれる。それ以外では
        // 旧汎用アダプターと同じ親リンク解決をここで行う。
        const parentLink = img.closest?.('a');
        const href = parentLink?.href;
        if (href && /\.(png|jpg|jpeg|webp|avif|gif)$/i.test(href.split('?')[0])) {
            return withSource(href, 'link-fallback');
        }
        return withSource(img.src || img.currentSrc || null, 'src-fallback');
    }

    // マッチするアダプターを探す
    for (const adapter of SiteAdapters) {
        if (typeof adapter.match === 'function' && adapter.match()) {
            if (typeof adapter.resolve === 'function') {
                try {
                    const resolved = adapter.resolve(img);
                    if (resolved) {
                        return withSource(resolved, 'adapter');
                    }
                } catch (e) {
                    console.error('[AI Meta Viewer] Adapter resolve error:', e);
                }
            }
            break; // 最初にマッチしたアダプターのみ使用
        }
    }

    // アダプターで解決できない場合はフォールバック
    return withSource(img.src || img.currentSrc || null, 'src-fallback');
}

/**
 * URLからファイル名を推測
 */
function getFilenameFromUrl(urlStr) {
    try {
        const url = new URL(urlStr);
        const pathname = url.pathname;
        const filename = pathname.split('/').pop();
        return filename || 'file';
    } catch (e) {
        return 'file';
    }
}

/**
 * ファイル名からメディアタイプを判定
 * 複合拡張子(tar.gz等)にも対応
 * @param {string} filename 
 * @returns {string} 'image' | 'video' | 'audio' | 'archive' | 'unknown'
 */
function getMediaType(filename) {
    const lower = filename.toLowerCase();

    // 複合拡張子チェック（先に確認）
    if (/\.(tar\.gz|tar\.bz2|tar\.xz|tgz|tbz2)$/i.test(lower)) return 'archive';

    // 単一拡張子チェック
    const mediaTypes = {
        image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'tiff', 'avif'],
        video: ['mp4', 'webm', 'mkv', 'avi', 'flv', 'mov', 'wmv', 'mpg', 'mpeg', 'm4v'],
        audio: ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'wma', 'opus'],
        archive: ['zip', 'rar', '7z', 'lzh', 'tar', 'tar.gz', 'tar.bz2', 'tar.xz', 'tgz', 'tbz2', 'gz', 'bz2', 'xz', 'safetensors', 'ckpt', 'pt']
    };

    for (const [type, exts] of Object.entries(mediaTypes)) {
        if (exts.some(ext => lower.endsWith('.' + ext))) {
            return type;
        }
    }

    return 'unknown';
}

/**
 * バイト数を読みやすい形式に変換
 */
function formatBytes(bytes, decimals = 2) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}
