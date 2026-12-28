// content.js - Universal Content Script (Chrome & Firefox)

// ブラウザAPI統一
const browserAPI = (() => {
    if (typeof browser !== 'undefined') {
        return browser; // Firefox
    } else if (typeof chrome !== 'undefined') {
        // Chrome - 必要に応じてPromise化
        return {
            ...chrome,
            runtime: {
                ...chrome.runtime,
                sendMessage: (message) => new Promise((resolve, reject) => {
                    chrome.runtime.sendMessage(message, (response) => {
                        if (chrome.runtime.lastError) {
                            reject(new Error(chrome.runtime.lastError.message));
                        } else {
                            resolve(response);
                        }
                    });
                })
            }
        };
    }
    throw new Error('No browser API available');
})();

// 環境検出
const isFirefox = typeof browser !== 'undefined';
const isChrome = typeof chrome !== 'undefined' && !isFirefox;

debugLog(`[AI Meta Viewer] Content script loaded (${isFirefox ? 'Firefox' : 'Chrome'}):`, window.location.href);

// file:// URL では console.log が表示されないことがあるため、DOM に表示するデバッグ機能を追加
let debugLogContainer = null;
const MAX_DEBUG_LOGS = 20; // 最大保持ログ数
let contentSettingsReady = false;

// 遅延 A（ui.js + ui.css）は Service Worker に注入を要求する。
// 応答が success になるまで loaded にしないため、失敗時は次の操作で再試行できる。
const lazyUiModule = createLazyModuleClient({
    moduleName: 'ui',
    sendMessage: (message) => sendMessageToBrave(message),
    isReady: () => window.__aiMetaViewerUiModuleReady === true,
    // フラグだけ立って実体が無い（初期化が途中で止まった）状態を検出する。
    isModuleUsable: () => typeof window.createModal === 'function',
    markNotReady: () => {
        window.__aiMetaViewerUiModuleReady = false;
    },
});

/**
 * 遅延 UI モジュールの注入を確実にする。
 * @param {{userInitiated?: boolean}} [options] - ユーザー操作起点なら true
 *   （失敗回数・クールダウンで抑制せず、必ず送信を試みる）
 * @returns {Promise<Object>}
 */
function ensureLazyUiModule(options = {}) {
    return lazyUiModule.ensure(options).catch((error) => {
        debugLog({
            category: 'message',
            phase: 'content',
            errorType: 'import',
            retryable: true,
        });
        throw error;
    });
}

const CONTENT_SAFE_ENUMS = Object.freeze({
    category: Object.freeze([
        'acquisition', 'file-access', 'representation-mismatch', 'resource-limit',
        'scanner-failure', 'cancelled', 'parser', 'scanner', 'message', 'cache',
        'storage', 'settings', 'fatal-initialization',
    ]),
    phase: Object.freeze(['background', 'content', 'settings', 'initialization', 'download', 'acquisition', 'scanner']),
    errorType: Object.freeze(['timeout', 'abort', 'network', 'invalid-response', 'storage', 'import', 'unknown']),
    scannerStatus: Object.freeze([
        'detected', 'empty', 'failed', 'skipped', 'complete', 'not-found',
        'invalid-png', 'resource-limit', 'scanner-failure', 'cancelled', 'unknown',
    ]),
    event: Object.freeze([
        'check-skipped', 'analysis-skip', 'analysis-start', 'stale-result', 'cache-hit', 'cache-miss', 'request-start',
        'response', 'analysis-complete', 'badge-show', 'cancel', 'queue-skip',
        'queue-enqueue', 'queue-cancel-pending', 'queue-finish', 'dom-remove', 'src-mutation',
        'source-selection-change',
    ]),
    cacheState: Object.freeze(['hit-positive', 'hit-empty', 'hit-legacy-empty', 'miss']),
    analysisOutcome: Object.freeze(['resolved', 'confirmed-empty', 'unresolved', 'failure', 'cancelled', 'source-changed']),
    reason: Object.freeze([
        'processed-marker', 'viewport-exit', 'dom-removed', 'src-change', 'source-selection',
        'request-active', 'request-inactive', 'already-running', 'already-pending', 'queue-overflow',
        'context-invalid', 'no-src', 'site-excluded', 'too-small',
        'retry-suppressed', 'persisted-empty', 'host-cooldown', 'permanent-failure',
    ]),
    scheme: Object.freeze(['file', 'http', 'https'])
});

const sharedDiagnostics = window.SafeDiagnostics;

const TRANSIENT_EXTENSION_CONTEXT_ERROR_CODE = 'transient-extension-context';
const TRANSIENT_EXTENSION_CONTEXT_ERROR_PATTERNS = Object.freeze([
    'extension context invalidated',
    'extension context is invalid',
    'receiving end does not exist',
    'could not establish connection',
    'the message port closed before a response was received',
    'the message channel closed before a response was received',
]);

function getExtensionMessageErrorText(error) {
    if (typeof error === 'string') return error;
    try {
        return error && typeof error.message === 'string' ? error.message : '';
    } catch (_) {
        return '';
    }
}

// 無効化（再読み込みでしか回復しない）と、Service Worker 側の一過性エラー
// （再クリックで回復しうる）を区別するためのパターン。
const INVALIDATED_CONTEXT_ERROR_PATTERNS = Object.freeze([
    'extension context invalidated',
    'extension context is invalid',
]);

function isTransientExtensionContextError(error) {
    if (error && error.code === TRANSIENT_EXTENSION_CONTEXT_ERROR_CODE) return true;
    const message = getExtensionMessageErrorText(error).toLowerCase();
    return message.length > 0 && TRANSIENT_EXTENSION_CONTEXT_ERROR_PATTERNS.some(pattern => message.includes(pattern));
}

/**
 * 一過性エラーの元の種別を返す。文面が失われても案内を切り分けられるよう、
 * 正規化したエラーにこの種別を載せる。
 * @returns {'invalidated'|'service-worker'|''}
 */
function classifyTransientExtensionContextError(error) {
    const message = getExtensionMessageErrorText(error).toLowerCase();
    if (!message) return '';
    if (INVALIDATED_CONTEXT_ERROR_PATTERNS.some(pattern => message.includes(pattern))) return 'invalidated';
    if (TRANSIENT_EXTENSION_CONTEXT_ERROR_PATTERNS.some(pattern => message.includes(pattern))) return 'service-worker';
    return '';
}

function createTransientExtensionContextError(kind) {
    const error = new Error('Extension context invalidated');
    error.name = 'TransientExtensionContextError';
    error.code = TRANSIENT_EXTENSION_CONTEXT_ERROR_CODE;
    // 既存呼び出し元は code だけを見る。種別は追加フィールドで保持する。
    error.transientKind = kind || 'invalidated';
    return error;
}

function setSafeContentField(diagnostic, key, value) {
    if (Object.prototype.hasOwnProperty.call(CONTENT_SAFE_ENUMS, key) && CONTENT_SAFE_ENUMS[key].includes(value)) {
        diagnostic[key] = value;
    } else if (key === 'status' && Number.isInteger(value) && value >= 100 && value <= 599) {
        diagnostic.status = value;
    } else if (key === 'urlId' && typeof value === 'string' && /^[a-f0-9]{16}$/.test(value)) {
        diagnostic.urlId = value;
    } else if (['imageId', 'runId', 'candidateIndex', 'imageIndex', 'width', 'height'].includes(key) &&
        Number.isSafeInteger(value) && value >= 0) {
        diagnostic[key] = value;
    } else if (['bodyPresent', 'retryable', 'processed', 'activeRequest', 'sameSrc', 'running', 'cancelled'].includes(key) &&
        typeof value === 'boolean') {
        diagnostic[key] = value;
    }
}

function toSafeContentDiagnostic(args) {
    const diagnostic = { redacted: false };
    for (const value of args) {
        if (typeof value === 'string') {
            sharedDiagnostics.classifyString(value, diagnostic);
        } else if (typeof value === 'number') {
            setSafeContentField(diagnostic, 'status', value);
        } else if (value && (typeof value === 'object' || typeof value === 'function')) {
            let errorLike = false;
            try {
                errorLike = value instanceof Error ||
                    (typeof value.name === 'string' && (typeof value.message === 'string' || typeof value.stack === 'string'));
            } catch (_) {
                diagnostic.redacted = true;
            }
            if (errorLike) {
                const errorName = sharedDiagnostics.readOwnProperty(value, 'name');
                const normalizedName = typeof errorName === 'string' ? errorName.toLowerCase() : '';
                diagnostic.errorType = normalizedName.includes('abort') ? 'abort' :
                    normalizedName.includes('timeout') ? 'timeout' :
                        normalizedName.includes('network') ? 'network' : 'unknown';
            } else if (typeof URL !== 'undefined' && value instanceof URL) {
                const protocol = value.protocol.toLowerCase();
                if (protocol === 'file:') diagnostic.scheme = 'file';
                else if (protocol === 'http:') diagnostic.scheme = 'http';
                else if (protocol === 'https:') diagnostic.scheme = 'https';
            } else {
                for (const key of [
                    'category', 'phase', 'errorType', 'status', 'bodyPresent', 'scannerStatus', 'retryable', 'scheme',
                    'event', 'cacheState', 'analysisOutcome', 'reason', 'urlId', 'imageId', 'runId',
                    'candidateIndex', 'imageIndex', 'width', 'height', 'processed', 'activeRequest', 'sameSrc', 'running', 'cancelled',
                ]) {
                    setSafeContentField(diagnostic, key, sharedDiagnostics.readOwnProperty(value, key));
                }
            }
            diagnostic.redacted = true;
        } else if (value !== null && value !== undefined) {
            diagnostic.redacted = true;
        }
    }
    if (!diagnostic.errorType) diagnostic.errorType = 'unknown';
    return diagnostic;
}

function formatSafeContentDiagnostic(diagnostic) {
    return sharedDiagnostics.formatSafeDiagnostic(diagnostic, {
        orderedKeys: [
            'category', 'phase', 'event', 'imageId', 'runId', 'imageIndex', 'candidateIndex', 'urlId',
            'cacheState', 'analysisOutcome', 'reason', 'activeRequest', 'processed', 'running', 'sameSrc',
            'width', 'height', 'cancelled', 'errorType', 'status', 'bodyPresent', 'scannerStatus', 'retryable', 'scheme',
        ],
        trusted: true,
        maxLength: 240,
    });
}

// settings_loader.js で定義された window.debugLog を拡張
window.debugLog = function (...args) {
    const safeDiagnostic = toSafeContentDiagnostic(args);
    const safeText = formatSafeContentDiagnostic(safeDiagnostic);

    // 設定読込完了後かつ debugMode が厳密に true のときだけ、
    // content 用の許可リストで整形した診断を1回だけ出力する。
    if (contentSettingsReady && window.settings && window.settings.debugMode === true) {
        console.log(safeText);
    }

    // debugMode が厳密な true で、設定読込完了後かつ file:// URL の場合のみ DOM に表示
    if (!contentSettingsReady || !window.settings || window.settings.debugMode !== true || window.location.protocol !== 'file:') {
        return;
    }

    // コンテナがまだない場合は作成
    if (!debugLogContainer && document.body) {
        debugLogContainer = document.createElement('div');
        debugLogContainer.id = 'ai-meta-viewer-debug-log';
        debugLogContainer.style.cssText = 'position:fixed;bottom:0;left:0;right:0;max-height:200px;overflow-y:auto;background:rgba(0,0,0,0.9);color:#0f0;padding:5px;z-index:999999;font-size:11px;font-family:monospace;border-top:2px solid #0f0;';
        document.body.appendChild(debugLogContainer);
    }

    if (debugLogContainer) {
        const logEntry = document.createElement('div');
        logEntry.style.cssText = 'padding:2px 0;border-bottom:1px solid rgba(0,255,0,0.2);';
        const timestamp = new Date().toLocaleTimeString('ja-JP', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 });
        logEntry.textContent = `[${timestamp}] ${safeText}`;
        debugLogContainer.appendChild(logEntry);

        // 最大数を超えたら古いログを削除
        while (debugLogContainer.children.length > MAX_DEBUG_LOGS) {
            debugLogContainer.removeChild(debugLogContainer.firstChild);
        }

        // 最新ログまでスクロール
        debugLogContainer.scrollTop = debugLogContainer.scrollHeight;
    }
};

// 設定、除外判定、初期化ロジックは settings_loader.js に移動しました。

// Braveブラウザ対応：拡張機能の状態監視
let extensionHealthCheck = null;
let healthCheckFailureCount = 0;

function startExtensionHealthCheck() {
    // 既にヘルスチェックが動作している場合はスキップ
    if (extensionHealthCheck) return;

    extensionHealthCheck = setInterval(() => {
        // 拡張機能のコンテキストが有効かチェック（軽量版）
        if (!chrome || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
            healthCheckFailureCount++;

            // 3回連続で失敗した場合のみ警告を出す
            if (healthCheckFailureCount >= 3) {
                debugLog({ category: 'message', phase: 'content', errorType: 'unknown', retryable: true });

                // 必要に応じて再初期化を試行
                clearInterval(extensionHealthCheck);
                extensionHealthCheck = null;
                extensionInitialized = false;
                healthCheckFailureCount = 0;

                // 少し待ってから再初期化を試行
                setTimeout(() => {
                    if (chrome && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
                        debugLog('[AI Meta Viewer] Extension context recovered, reinitializing...');
                        init();
                        startExtensionHealthCheck();
                    }
                }, 2000);
            }
        } else {
            // 正常な場合はカウンターをリセット
            healthCheckFailureCount = 0;
        }
    }, 60000); // 60秒ごとにチェック（頻度を下げる）
}

/**
 * 診断情報を Service Worker 側のコンソールへ送る（デバッグログ有効時のみ）。
 * ページ側のコンソールではなく、background.js の行として表示される。
 * @param {Object} payload
 */
function sendAdapterDiagnostics(payload) {
    try {
        if (!window.settings || window.settings.debugMode !== true) return;
        if (!chrome?.runtime?.sendMessage) return;
        chrome.runtime.sendMessage({ action: 'adapterDiagnostics', payload }, () => {
            void chrome.runtime.lastError;
        });
    } catch (error) {
        // 診断の送信失敗は本処理に影響させない。
    }
}
window.__aiMetaViewerAdapterDiagnostics = sendAdapterDiagnostics;

/**
 * アダプターの注入状況を 1 行だけ記録する（デバッグログ有効時のみ）。
 * debugLog は既知フィールド以外を落とすため、ここはコンソールへ直接出す。
 */
function logAdapterDiagnostics() {
    try {
        if (!window.settings || window.settings.debugMode !== true) return;
        const adapters = Array.isArray(window.SiteAdapters) ? window.SiteAdapters : [];
        let matchedIndex = -1;
        let matchedIntervalMs = null;
        if (adapters.length > 0) {
            matchedIndex = adapters.findIndex(adapter => {
                try { return Boolean(adapter) && adapter.match() === true; } catch (error) { return false; }
            });
            if (matchedIndex >= 0 && Number.isFinite(adapters[matchedIndex].requestIntervalMs)) {
                matchedIntervalMs = adapters[matchedIndex].requestIntervalMs;
            }
        }
        const host = String(window.location.hostname || '');
        const suffix = host.split('.').slice(-3).join('.');
        let patterns = [];
        try {
            const declared = chrome?.runtime?.getManifest?.().content_scripts?.[0]?.matches || [];
            patterns = declared.filter(pattern => String(pattern).includes(suffix) || String(pattern).includes(host));
        } catch (error) {
            patterns = [];
        }
        sendAdapterDiagnostics({
            label: 'adapter diagnostics',
            host,
            adapterCount: adapters.length,
            matchedAdapterIndex: matchedIndex,
            matchedIntervalMs,
            adapterPatternsForHost: patterns,
        });
    } catch (error) {
        // 診断の失敗は初期化を妨げない。
    }
}

// 初期化時に設定を読み込む (settings_loader.js で定義された loadSettings を使用)
loadSettings().then(() => {
    contentSettingsReady = true;
    logAdapterDiagnostics();
    debugLog('[AI Meta Viewer] Settings loaded:', settings);

    // 除外サイトチェック
    if (isExcludedUrl()) {
        debugLog('[AI Meta Viewer] Site excluded by settings:', window.location.href);
        return;
    }

    debugLog('[AI Meta Viewer] Initializing extension on:', window.location.href);

    // 初期化実行
    if (document.readyState === 'loading') {
        debugLog('[AI Meta Viewer] Document still loading, waiting for DOMContentLoaded');
        document.addEventListener('DOMContentLoaded', () => {
            init();
            startExtensionHealthCheck();
        });
    } else {
        debugLog('[AI Meta Viewer] Document ready, calling init()');
        init();
        startExtensionHealthCheck();
    }
});

// 拡張機能の再初期化フラグ
let extensionInitialized = false;

function init() {
    debugLog('[AI Meta Viewer] init() called');

    // 既に初期化済みの場合はスキップ
    if (extensionInitialized) {
        debugLog('[AI Meta Viewer] Already initialized, skipping');
        return;
    }

    if (isDirectImageView()) {
        debugLog('[AI Meta Viewer] Direct image view detected');
        ensureLazyUiModule().then(() => {
            if (typeof handleDirectImageView === 'function') handleDirectImageView();
            else {
                const img = document.querySelector('img');
                if (img) checkImageMetadata(img);
            }
        }).catch(() => {
            const img = document.querySelector('img');
            if (img) checkImageMetadata(img);
        });
    } else {
        debugLog('[AI Meta Viewer] Normal page view, starting image observation');
        observeImages();
        observeSiteSpecificElements();
    }
    startLazyVideoObservation();
    startSpaUrlTracking();
    startQueueLifecycleWatch();

    extensionInitialized = true;
}

// 処理済み画像とバッジデータの管理、ResizeObserverなどは badge_controller.js に移動しました


// 画像URLごとのメタデータキャッシュ（content script内のメモリキャッシュ）
// 注意: scanner/core.js に同名の localMetadataCache が存在するため、
// content.js 側は contentMetadataCache として区別する
const contentMetadataCache = new Map();
const imageSourceRechecks = new WeakSet();
const imageAnalyzingBadgeStates = new WeakMap();
// 処理済みマーカーがどの画像（srcset 候補集合を含む同一性）に対するものか記録する。
const imageAnalyzedSources = new WeakMap();
// 失敗・未解決で終わった解析の再試行抑制状態（要素ごと）。
let imageAnalysisRetryStates = new WeakMap();
const IMAGE_ANALYSIS_RETRY_LIMIT = 3;
const IMAGE_ANALYSIS_RETRY_BASE_DELAY_MS = 30 * 1000;
const IMAGE_ANALYSIS_RETRY_TRANSIENT_BASE_DELAY_MS = 5 * 1000;
const IMAGE_ANALYSIS_RETRY_TRANSIENT_LIMIT = 3;
const IMAGE_ANALYSIS_RETRY_TRANSIENT_RETENTION_MS = 2 * 60 * 1000;
const IMAGE_ANALYSIS_RETRY_RETENTION_MS = 10 * 60 * 1000;
const IMAGE_ANALYSIS_RETRY_PERMANENT_RETENTION_MS = 6 * 60 * 60 * 1000;
const IMAGE_ANALYSIS_HOST_COOLDOWN_RETRY_AFTER_MAX_MS = 30 * 60 * 1000;
const IMAGE_ANALYSIS_HOST_COOLDOWN_TTL_MS = 60 * 60 * 1000;
const HOST_COOLDOWN_MAX_ENTRIES = 100;
// 解除通知を取りこぼしても旧失敗要素が永久抑制にならないよう、冷却期限から
// この猶予を過ぎたら自然契機の再評価へ戻す（画像単位タイマーは使わない）。
const IMAGE_ANALYSIS_HOST_COOLDOWN_STALE_GRACE_MS = 10 * 60 * 1000;
const HOST_COOLDOWN_META_STORAGE_KEY = 'aiMetaViewerHostCooldownMetaV1';
const HOST_COOLDOWN_STORAGE_KEY = 'aiMetaViewerHostCooldownV1';
let hostCooldownSyncEpoch = 0;
let hostCooldownGenerations = new Map();
let hostCooldownCache = new Map();
let hostCooldownClearSeq = 0;
// 解除通知を受けたホストと世代。hydrate が古い保存値を復活させないために使う。
let hostCooldownClearedHosts = new Map();
const hostCooldownStartedHosts = new Map();
const hostCooldownClearedAt = new Map();
let imageCandidatePermanentFailures = new WeakMap();
// 同じタブのリロード・戻るで content script が入れ替わっても、解析済み・
// 失敗抑制の状態を引き継ぐための軽量な永続化。ページから参照できない
// 拡張機能専用の storage.local に、URL はハッシュ化して保存する。
const IMAGE_ANALYSIS_STATE_STORAGE_KEY = 'aiMetaViewerContentAnalysisStateV2';
const IMAGE_ANALYSIS_STATE_MAX_ENTRIES = 500;
const IMAGE_ANALYSIS_STATE_ENTRY_MAX_BYTES = 512;
const IMAGE_ANALYSIS_STATE_TOTAL_MAX_BYTES = 48 * 1024;
const IMAGE_ANALYSIS_STATE_TTL_MS = 6 * 60 * 60 * 1000;
const IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS = 60 * 1000;
let imageAnalysisPersistentSaveTimer = null;
let imageAnalysisPersistentFailureCount = 0;
let imageAnalysisPersistentStates = new Map();
// 等価検索用の索引。identity から候補ハッシュ／picture の一致キーを引き、
// 全エントリの走査を避ける。本体（imageAnalysisPersistentStates）と常に同期する。
let imageAnalysisPersistentIdentityIndex = new Map();
let imageAnalysisPersistentParsedIdentities = new Map();
let imageAnalysisPersistentLoadPromise = null;

function getImageAnalysisStorageArea() {
    try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
            return chrome.storage.local;
        }
        if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
            return browser.storage.local;
        }
    } catch (_) { /* storage access can throw on restricted frames */ }
    return null;
}

function storageGetAsync(area, key) {
    return new Promise(resolve => {
        try {
            let settled = false;
            const done = value => {
                if (settled) return;
                settled = true;
                resolve(value && typeof value === 'object' ? value : {});
            };
            const result = area.get(key, done);
            if (result && typeof result.then === 'function') {
                result.then(done).catch(() => done({}));
            }
        } catch (_) {
            resolve({});
        }
    });
}

function storageSetAsync(area, items) {
    return new Promise(resolve => {
        try {
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                resolve();
            };
            const result = area.set(items, done);
            if (result && typeof result.then === 'function') {
                result.then(done).catch(() => done());
            }
        } catch (_) {
            resolve();
        }
    });
}

function estimatePersistedImageAnalysisEntryBytes(identity, value) {
    try {
        return JSON.stringify([identity, value]).length;
    } catch (_) {
        return Number.POSITIVE_INFINITY;
    }
}

function isPersistedImageAnalysisEntryFresh(value, now) {
    if (!value || typeof value !== 'object') return false;
    const updatedAt = Number(value.updatedAt);
    if (!Number.isFinite(updatedAt)) return false;
    if (updatedAt > now + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS) return false;
    return now - updatedAt < IMAGE_ANALYSIS_STATE_TTL_MS;
}

function parseLoadedImageAnalysisState(raw, now = Date.now()) {
    const states = new Map();
    let failureCount = 0;
    try {
        if (typeof raw !== 'string' || !raw) return states;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return states;
        for (const entry of parsed) {
            if (!Array.isArray(entry) || entry.length !== 2) continue;
            const [identity, value] = entry;
            if (typeof identity !== 'string' || !identity) continue;
            if (!value || typeof value !== 'object') continue;
            if (!['resolved', 'confirmed-empty', 'failed'].includes(value.state)) continue;
            const updatedAt = Number(value.updatedAt);
            if (!isPersistedImageAnalysisEntryFresh({ updatedAt }, now)) continue;
            const targetKey = typeof value.targetKey === 'string' && value.targetKey.length <= 128
                ? value.targetKey : '';
            const normalized = { state: value.state, updatedAt, targetKey };
            if (value.state === 'failed') {
                normalized.failures = Number.isFinite(value.failures)
                    ? Math.min(Math.max(0, Math.floor(value.failures)), IMAGE_ANALYSIS_RETRY_LIMIT)
                    : 0;
                normalized.lastFailureAt = Number.isFinite(value.lastFailureAt)
                    && value.lastFailureAt <= now + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS
                    ? value.lastFailureAt : updatedAt;
                normalized.normalNextRetryAt = Number.isFinite(value.normalNextRetryAt)
                    && value.normalNextRetryAt <= now + IMAGE_ANALYSIS_RETRY_RETENTION_MS + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS
                    ? value.normalNextRetryAt : updatedAt;
                normalized.transientFailures = Number.isFinite(value.transientFailures)
                    ? Math.min(Math.max(0, Math.floor(value.transientFailures)), IMAGE_ANALYSIS_RETRY_TRANSIENT_LIMIT)
                    : 0;
                normalized.lastTransientFailureAt = Number.isFinite(value.lastTransientFailureAt)
                    && value.lastTransientFailureAt <= now + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS
                    ? value.lastTransientFailureAt : updatedAt;
                normalized.transientNextRetryAt = Number.isFinite(value.transientNextRetryAt)
                    && value.transientNextRetryAt <= now + IMAGE_ANALYSIS_RETRY_TRANSIENT_RETENTION_MS + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS
                    ? value.transientNextRetryAt : updatedAt;
                normalized.nextRetryAt = Number.isFinite(value.nextRetryAt)
                    && value.nextRetryAt <= now + IMAGE_ANALYSIS_RETRY_RETENTION_MS + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS
                    ? value.nextRetryAt : updatedAt;
                normalized.transient = value.transient === true;
                normalized.permanent = value.permanent === true;
                normalized.permanentUntil = Number.isFinite(value.permanentUntil)
                    && value.permanentUntil <= now + IMAGE_ANALYSIS_RETRY_PERMANENT_RETENTION_MS + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS
                    ? value.permanentUntil
                    : (normalized.permanent ? updatedAt + IMAGE_ANALYSIS_RETRY_PERMANENT_RETENTION_MS : 0);
                normalized.hostCooldownUntil = Number.isFinite(value.hostCooldownUntil)
                    && value.hostCooldownUntil <= now + IMAGE_ANALYSIS_HOST_COOLDOWN_RETRY_AFTER_MAX_MS + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS
                    ? value.hostCooldownUntil : 0;
                normalized.hostCooldownOrigin = typeof value.hostCooldownOrigin === 'string' && value.hostCooldownOrigin.length <= 128
                    ? value.hostCooldownOrigin : '';
                normalized.hostCooldownGeneration = Number.isFinite(value.hostCooldownGeneration)
                    ? Math.max(0, Math.floor(value.hostCooldownGeneration)) : 0;
                normalized.hostCooldownEpoch = Number.isFinite(value.hostCooldownEpoch)
                    ? Math.max(0, Math.floor(value.hostCooldownEpoch)) : 0;
            }
            if (estimatePersistedImageAnalysisEntryBytes(identity, value) > IMAGE_ANALYSIS_STATE_ENTRY_MAX_BYTES) {
                continue;
            }
            states.set(identity, normalized);
            if (normalized.state === 'failed') failureCount += 1;
        }
    } catch (_) { /* malformed state is ignored */ }
    // 読み込み時点でも件数・総バイト・TTL の上限へ収める。
    let totalBytes = 0;
    for (const [identity, value] of states) {
        totalBytes += estimatePersistedImageAnalysisEntryBytes(identity, value);
        if (totalBytes > IMAGE_ANALYSIS_STATE_TOTAL_MAX_BYTES) {
            if (value.state === 'failed') failureCount = Math.max(0, failureCount - 1);
            states.delete(identity);
        }
    }
    while (states.size > IMAGE_ANALYSIS_STATE_MAX_ENTRIES) {
        const oldest = states.keys().next().value;
        if (oldest === undefined) break;
        const value = states.get(oldest);
        if (value && value.state === 'failed') failureCount = Math.max(0, failureCount - 1);
        states.delete(oldest);
    }
    states.__failureCount = failureCount;
    return states;
}

function parseHostCooldownMeta(raw) {
    const result = { epoch: 0, generations: new Map() };
    try {
        if (typeof raw !== 'string' || !raw) return result;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return result;
        if (Number.isFinite(parsed.epoch) && parsed.epoch >= 0) {
            result.epoch = Math.floor(parsed.epoch);
        }
        if (Array.isArray(parsed.generations)) {
            for (const entry of parsed.generations) {
                if (!Array.isArray(entry) || entry.length !== 2) continue;
                const [host, gen] = entry;
                if (typeof host !== 'string' || !host || !Number.isFinite(gen) || gen < 0) continue;
                result.generations.set(host, Math.floor(gen));
            }
        }
    } catch (_) { /* malformed meta is ignored */ }
    return result;
}

/**
 * background が保存した有効なホスト冷却を読み出す。
 * 期限内のものだけを返し、範囲外の値は採用しない。
 * @param {string} raw
 * @param {number} [now]
 * @returns {Array<[string, number]>}
 */
function parseLoadedHostCooldownStates(raw, now = Date.now()) {
    const result = [];
    try {
        if (typeof raw !== 'string' || !raw) return result;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return result;
        for (const entry of parsed) {
            if (!Array.isArray(entry) || entry.length !== 2) continue;
            const [rawHost, value] = entry;
            if (typeof rawHost !== 'string' || !rawHost || !value || typeof value !== 'object') continue;
            let host = '';
            try {
                const parsedHost = new URL(rawHost);
                if (!['http:', 'https:'].includes(parsedHost.protocol)) continue;
                host = parsedHost.origin.toLowerCase();
            } catch (_) {
                continue;
            }
            const cooldownUntil = Number(value.cooldownUntil);
            const updatedAt = Number(value.updatedAt);
            if (!Number.isFinite(cooldownUntil) || cooldownUntil <= now) continue;
            if (cooldownUntil > now + IMAGE_ANALYSIS_HOST_COOLDOWN_RETRY_AFTER_MAX_MS + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS) continue;
            if (!Number.isFinite(updatedAt) || updatedAt > now + IMAGE_ANALYSIS_STATE_FUTURE_SKEW_MS) continue;
            if (now - updatedAt >= IMAGE_ANALYSIS_HOST_COOLDOWN_TTL_MS) continue;
            result.push([host, cooldownUntil]);
            if (result.length >= HOST_COOLDOWN_MAX_ENTRIES) break;
        }
    } catch (_) { /* malformed host cooldown state is ignored */ }
    return result;
}

async function hydrateImageAnalysisPersistentStates() {
    const area = getImageAnalysisStorageArea();
    if (!area) return imageAnalysisPersistentStates;
    const loadClearSeq = hostCooldownClearSeq;
    const items = await storageGetAsync(area, IMAGE_ANALYSIS_STATE_STORAGE_KEY);
    const metaItems = await storageGetAsync(area, HOST_COOLDOWN_META_STORAGE_KEY);
    if (loadClearSeq !== hostCooldownClearSeq) return imageAnalysisPersistentStates;
    const meta = parseHostCooldownMeta(metaItems ? metaItems[HOST_COOLDOWN_META_STORAGE_KEY] : undefined);
    const storedHostGenerations = new Map(meta.generations);
    hostCooldownSyncEpoch = Math.max(hostCooldownSyncEpoch, meta.epoch);
    for (const [host, generation] of meta.generations) {
        hostCooldownGenerations.set(host, Math.max(hostCooldownGenerations.get(host) || 0, generation));
    }
    const hostItems = await storageGetAsync(area, HOST_COOLDOWN_STORAGE_KEY);
    const hostStates = parseLoadedHostCooldownStates(
        hostItems ? hostItems[HOST_COOLDOWN_STORAGE_KEY] : undefined,
    );
    if (loadClearSeq === hostCooldownClearSeq) {
        for (const [host, cooldownUntil] of hostStates) {
            const currentGeneration = hostCooldownGenerations.get(host) || 0;
            const storedGeneration = storedHostGenerations.get(host) || 0;
            // 解除通知で世代が進んだ後に、保存遅延中の古い冷却を復活させない。
            if (storedGeneration < currentGeneration) continue;
            const clearedGeneration = hostCooldownClearedHosts.get(host);
            if (Number.isFinite(clearedGeneration) && storedGeneration <= clearedGeneration) continue;
            const existing = hostCooldownCache.get(host);
            hostCooldownCache.set(host, {
                retryAt: existing && existing.epoch === hostCooldownSyncEpoch && existing.generation === currentGeneration
                    ? Math.max(existing.retryAt, cooldownUntil)
                    : cooldownUntil,
                generation: currentGeneration,
                epoch: hostCooldownSyncEpoch,
                updatedAt: Date.now(),
            });
        }
    }
    const raw = items ? items[IMAGE_ANALYSIS_STATE_STORAGE_KEY] : undefined;
    const loaded = parseLoadedImageAnalysisState(raw);
    const failureCount = loaded.__failureCount || 0;
    delete loaded.__failureCount;
    for (const value of loaded.values()) {
        if (!value || value.state !== 'failed' || !value.hostCooldownUntil) continue;
        const origin = value.hostCooldownOrigin || '';
        const currentGeneration = origin ? (hostCooldownGenerations.get(origin) || 0) : 0;
        if (value.hostCooldownEpoch !== hostCooldownSyncEpoch ||
            (Number.isFinite(value.hostCooldownGeneration) && value.hostCooldownGeneration < currentGeneration)) {
            value.hostCooldownUntil = 0;
            value.hostCooldownEpoch = hostCooldownSyncEpoch;
            value.hostCooldownGeneration = currentGeneration;
        }
    }
    if (loaded.size > 0) {
        imageAnalysisPersistentStates = loaded;
        imageAnalysisPersistentFailureCount = failureCount;
        rebuildImageAnalysisPersistentIdentityIndex();
    }
    return imageAnalysisPersistentStates;
}

async function waitForImageAnalysisPersistentStates() {
    if (imageAnalysisPersistentLoadPromise) {
        try { await imageAnalysisPersistentLoadPromise; } catch (_) { /* ignore */ }
    }
}

function pruneImageAnalysisPersistentStates(now = Date.now()) {
    for (const [identity, value] of Array.from(imageAnalysisPersistentStates.entries())) {
        const oversized = estimatePersistedImageAnalysisEntryBytes(identity, value) > IMAGE_ANALYSIS_STATE_ENTRY_MAX_BYTES;
        if (!value || oversized || !isPersistedImageAnalysisEntryFresh(value, now)) {
            removePersistedEntry(identity);
        }
    }
    while (imageAnalysisPersistentStates.size > IMAGE_ANALYSIS_STATE_MAX_ENTRIES) {
        const oldest = imageAnalysisPersistentStates.keys().next().value;
        if (oldest === undefined) break;
        removePersistedEntry(oldest);
    }
    let totalBytes = 0;
    for (const [identity, value] of imageAnalysisPersistentStates) {
        totalBytes += estimatePersistedImageAnalysisEntryBytes(identity, value);
    }
    while (totalBytes > IMAGE_ANALYSIS_STATE_TOTAL_MAX_BYTES && imageAnalysisPersistentStates.size > 0) {
        const oldest = imageAnalysisPersistentStates.keys().next().value;
        if (oldest === undefined) break;
        const value = imageAnalysisPersistentStates.get(oldest);
        totalBytes -= estimatePersistedImageAnalysisEntryBytes(oldest, value);
        removePersistedEntry(oldest);
    }
}

async function flushImageAnalysisPersistentStates() {
    if (imageAnalysisPersistentSaveTimer !== null) {
        if (typeof clearTimeout === 'function') clearTimeout(imageAnalysisPersistentSaveTimer);
        imageAnalysisPersistentSaveTimer = null;
    }
    try {
        const area = getImageAnalysisStorageArea();
        if (!area) return;
        pruneImageAnalysisPersistentStates();
        const payload = JSON.stringify(Array.from(imageAnalysisPersistentStates.entries()));
        if (typeof payload !== 'string' || payload.length > IMAGE_ANALYSIS_STATE_TOTAL_MAX_BYTES + 1024) return;
        await storageSetAsync(area, { [IMAGE_ANALYSIS_STATE_STORAGE_KEY]: payload });
    } catch (_) {
        // 保存できない・容量超過は解析を止めない。
    }
}

function schedulePersistImageAnalysisStates() {
    try {
        const area = getImageAnalysisStorageArea();
        if (!area) return;
        if (imageAnalysisPersistentSaveTimer !== null) return;
        imageAnalysisPersistentSaveTimer = setTimeout(() => {
            imageAnalysisPersistentSaveTimer = null;
            Promise.resolve(flushImageAnalysisPersistentStates()).catch(() => {});
        }, 250);
    } catch (_) { /* storage access failure does not affect analysis */ }
}

function getPersistedParsedIdentity(identity) {
    if (!identity) return null;
    if (imageAnalysisPersistentParsedIdentities.has(identity)) {
        return imageAnalysisPersistentParsedIdentities.get(identity);
    }
    const parsed = parseImageIdentity(identity);
    // 保存対象の identity だけをキャッシュする。検索だけの一時的な
    // 変種がページ存続中に無界に増えないようにする。
    if (imageAnalysisPersistentStates.has(identity)) {
        imageAnalysisPersistentParsedIdentities.set(identity, parsed);
    }
    return parsed;
}

function getPersistedIdentityIndexKeys(parsed) {
    if (!parsed) return [];
    if (parsed[0] === 'img') {
        const candidates = Array.isArray(parsed[1]) ? parsed[1] : [];
        return candidates.length > 0 ? candidates.map(hash => `img:${hash}`) : ['img:empty'];
    }
    if (parsed[0] !== 'picture') return [];
    const sources = JSON.stringify(parsed[1] || []);
    const fallback = Array.isArray(parsed[2]) ? parsed[2] : [];
    const current = typeof parsed[3] === 'string' ? parsed[3] : '';
    const active = Number.isInteger(parsed[4]) ? parsed[4] : null;
    const keys = [`pic:${sources}`];
    if (current) keys.push(`pic:${sources}:cur:${current}`);
    else keys.push(`pic:${sources}:empty`);
    if (active !== null) keys.push(`pic:${sources}:active:${active}`);
    if (active === -1) {
        for (const hash of fallback) keys.push(`pic:${sources}:fallback:${hash}`);
    }
    return keys;
}

function getPersistedIdentityLookupKeys(parsed) {
    if (!parsed) return [];
    if (parsed[0] === 'img') {
        const candidates = Array.isArray(parsed[1]) ? parsed[1] : [];
        return candidates.length > 0 ? candidates.map(hash => `img:${hash}`) : ['img:empty'];
    }
    if (parsed[0] !== 'picture') return [];
    const sources = JSON.stringify(parsed[1] || []);
    const fallback = Array.isArray(parsed[2]) ? parsed[2] : [];
    const current = typeof parsed[3] === 'string' ? parsed[3] : '';
    const active = Number.isInteger(parsed[4]) ? parsed[4] : null;
    // 現在の候補が空なら同じ source 記述子の任意の状態と一致し得る。
    if (!current) return [`pic:${sources}`];
    const keys = [`pic:${sources}:cur:${current}`, `pic:${sources}:empty`];
    if (active !== null) keys.push(`pic:${sources}:active:${active}`);
    if (active === -1) {
        for (const hash of fallback) keys.push(`pic:${sources}:fallback:${hash}`);
    }
    return keys;
}

function addPersistedIdentityIndex(identity) {
    const parsed = getPersistedParsedIdentity(identity);
    for (const key of getPersistedIdentityIndexKeys(parsed)) {
        let bucket = imageAnalysisPersistentIdentityIndex.get(key);
        if (!bucket) {
            bucket = new Set();
            imageAnalysisPersistentIdentityIndex.set(key, bucket);
        }
        bucket.add(identity);
    }
}

function removePersistedIdentityIndex(identity) {
    const parsed = getPersistedParsedIdentity(identity);
    for (const key of getPersistedIdentityIndexKeys(parsed)) {
        const bucket = imageAnalysisPersistentIdentityIndex.get(key);
        if (!bucket) continue;
        bucket.delete(identity);
        if (bucket.size === 0) imageAnalysisPersistentIdentityIndex.delete(key);
    }
    imageAnalysisPersistentParsedIdentities.delete(identity);
}

function rebuildImageAnalysisPersistentIdentityIndex() {
    imageAnalysisPersistentIdentityIndex.clear();
    imageAnalysisPersistentParsedIdentities.clear();
    for (const identity of imageAnalysisPersistentStates.keys()) {
        addPersistedIdentityIndex(identity);
    }
}

function collectEquivalentPersistedIdentities(identity) {
    const parsed = getPersistedParsedIdentity(identity);
    const found = new Set();
    for (const key of getPersistedIdentityLookupKeys(parsed)) {
        const bucket = imageAnalysisPersistentIdentityIndex.get(key);
        if (!bucket) continue;
        for (const candidate of bucket) found.add(candidate);
    }
    return found;
}

function removePersistedEntry(identity) {
    const previous = imageAnalysisPersistentStates.get(identity);
    if (!previous) {
        removePersistedIdentityIndex(identity);
        return false;
    }
    if (previous.state === 'failed') {
        imageAnalysisPersistentFailureCount = Math.max(0, imageAnalysisPersistentFailureCount - 1);
    }
    removePersistedIdentityIndex(identity);
    return imageAnalysisPersistentStates.delete(identity);
}

function findPersistedImageAnalysisEntry(identity, targetKey, now = Date.now()) {
    if (!identity) return null;
    const exact = imageAnalysisPersistentStates.get(identity);
    if (exact) {
        if (!isPersistedImageAnalysisEntryFresh(exact, now)) {
            removePersistedEntry(identity);
            schedulePersistImageAnalysisStates();
        } else if (targetKey === undefined || (exact.targetKey || '') === targetKey) {
            return { key: identity, value: exact };
        }
    }
    const parsedCurrent = getPersistedParsedIdentity(identity);
    if (!parsedCurrent) return null;
    const candidates = collectEquivalentPersistedIdentities(identity);
    for (const key of candidates) {
        if (key === identity) continue;
        const value = imageAnalysisPersistentStates.get(key);
        if (!value) continue;
        if (!isPersistedImageAnalysisEntryFresh(value, now)) {
            removePersistedEntry(key);
            schedulePersistImageAnalysisStates();
            continue;
        }
        if (targetKey !== undefined && (value.targetKey || '') !== targetKey) continue;
        const parsedCandidate = getPersistedParsedIdentity(key);
        if (isSameParsedImageIdentity(parsedCandidate, parsedCurrent)) return { key, value };
    }
    return null;
}

function getPersistedImageAnalysisState(identity, now = Date.now(), targetKey) {
    const found = findPersistedImageAnalysisEntry(identity, targetKey, now);
    return found ? found.value : null;
}

function deleteEquivalentPersistedEntry(identity, targetKey, includeAllStates = true) {
    if (!identity) return false;
    let changed = false;
    const parsedCurrent = getPersistedParsedIdentity(identity);
    const candidates = new Set([identity]);
    for (const candidate of collectEquivalentPersistedIdentities(identity)) candidates.add(candidate);
    for (const key of candidates) {
        const value = imageAnalysisPersistentStates.get(key);
        if (!value) continue;
        if (targetKey !== undefined && (value.targetKey || '') !== targetKey) continue;
        if (!includeAllStates && value.state !== 'failed') continue;
        if (key !== identity && !isSameParsedImageIdentity(getPersistedParsedIdentity(key), parsedCurrent)) continue;
        if (removePersistedEntry(key)) changed = true;
    }
    if (changed) schedulePersistImageAnalysisStates();
    return changed;
}

function deletePersistedImageAnalysisState(identity, targetKey) {
    return deleteEquivalentPersistedEntry(identity, targetKey, false);
}

function setPersistedImageAnalysisState(identity, state, extra) {
    if (!identity) return;
    const options = extra || {};
    const updatedAt = Number.isFinite(options.updatedAt) ? options.updatedAt : Date.now();
    const value = {
        state,
        updatedAt,
        targetKey: typeof options.targetKey === 'string' ? options.targetKey : '',
    };
    if (state === 'failed') {
        value.failures = options.failures;
        value.lastFailureAt = options.lastFailureAt;
        value.normalNextRetryAt = options.normalNextRetryAt;
        value.transientFailures = options.transientFailures;
        value.lastTransientFailureAt = options.lastTransientFailureAt;
        value.transientNextRetryAt = options.transientNextRetryAt;
        value.nextRetryAt = options.nextRetryAt;
        value.transient = options.transient === true;
        value.permanent = options.permanent === true;
        value.permanentUntil = Number.isFinite(options.permanentUntil) ? options.permanentUntil : 0;
        const hostCooldownUntil = Number.isFinite(options.hostCooldownUntil) ? options.hostCooldownUntil : 0;
        if (hostCooldownUntil > 0) {
            value.hostCooldownUntil = hostCooldownUntil;
            value.hostCooldownOrigin = typeof options.hostCooldownOrigin === 'string' ? options.hostCooldownOrigin : '';
            value.hostCooldownGeneration = Number.isFinite(options.hostCooldownGeneration)
                ? Math.max(0, Math.floor(options.hostCooldownGeneration)) : 0;
            value.hostCooldownEpoch = Number.isFinite(options.hostCooldownEpoch)
                ? Math.max(0, Math.floor(options.hostCooldownEpoch)) : 0;
        }
    }
    const targetKey = value.targetKey;
    // 同じ画像・同じ解析対象の旧エントリ（別キーを含む）は残さない。
    deleteEquivalentPersistedEntry(identity, targetKey, true);
    if (estimatePersistedImageAnalysisEntryBytes(identity, value) > IMAGE_ANALYSIS_STATE_ENTRY_MAX_BYTES) {
        return;
    }
    const previous = imageAnalysisPersistentStates.get(identity);
    if (previous && previous.state === 'failed' && state !== 'failed') {
        imageAnalysisPersistentFailureCount = Math.max(0, imageAnalysisPersistentFailureCount - 1);
    } else if ((!previous || previous.state !== 'failed') && state === 'failed') {
        imageAnalysisPersistentFailureCount += 1;
    }
    removePersistedIdentityIndex(identity);
    imageAnalysisPersistentStates.delete(identity);
    imageAnalysisPersistentStates.set(identity, value);
    addPersistedIdentityIndex(identity);
    schedulePersistImageAnalysisStates();
}
imageAnalysisPersistentLoadPromise = hydrateImageAnalysisPersistentStates();
const videoAnalyzedSources = new Map();
const videoSelectedSources = new Map();
const activeVideoAnalysisStates = new WeakMap();
const observedVideoElements = new WeakSet();
const pendingVideoAnalyses = new Map();
const runningVideoAnalyses = new Set();
const VIDEO_ANALYSIS_MAX_CONCURRENT = 4;
let videoMetadataIntersectionObserver = null;
let videoMetadataMutationObserver = null;
let videoMediaEventsRegistered = false;
let sourceSelectionListenersRegistered = false;
const ANALYZING_BADGE_DELAY_MS = 200;
const imageDiagnosticIds = new WeakMap();
const imageAnalysisRunIds = new WeakMap();
let nextImageDiagnosticId = 0;
let nextImageAnalysisRunId = 0;

function clearImageAnalyzingBadge(img, expectedRunId = null) {
    const state = imageAnalyzingBadgeStates.get(img);
    if (!state || (expectedRunId !== null && state.runId !== expectedRunId)) return;
    if (state.timer !== null) clearTimeout(state.timer);
    // 保留表示の見張りも一緒に止める（片付け後に再表示しない）。
    // バッジの除去はこの関数が行うので、見張り側では消さない。
    if (state.keeper && typeof state.keeper.stop === 'function') state.keeper.stop({ hide: false });
    if (state.badge) removeAnalyzingBadge(state.badge);
    imageAnalyzingBadgeStates.delete(img);
}

/** 保留中の見張り間隔。この間隔で「まだ解決待ちか」を確かめる。 */
const PENDING_BADGE_RECHECK_MS = 20000;
/** 保留表示を出し続ける上限（1 要素あたり）。 */
const PENDING_BADGE_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * 保留中の解析中バッジを保つ。一定間隔で「まだ原本の解決待ちか」を確かめ、
 * 待っている間は出したままにする（要素ごとの上限つき）。
 * @param {Object} options
 * @param {HTMLImageElement} options.img
 * @param {() => boolean} options.isStillPending - まだ解決待ちか
 * @param {() => boolean} options.show - バッジを出す（失敗したら false）
 * @param {() => void} options.hide - バッジを片付ける
 * @param {number} options.intervalMs
 * @param {number} options.maxAgeMs
 * @param {Function} [options.now]
 * @param {Function} [options.setTimer]
 * @param {Function} [options.clearTimer]
 * @returns {{stop: () => void, isRunning: () => boolean}}
 */
function createPendingAnalyzingBadgeKeeper(options) {
    const img = options.img;
    const now = options.now || (() => Date.now());
    const setTimer = options.setTimer || ((callback, ms) => setTimeout(callback, ms));
    const clearTimer = options.clearTimer || (id => clearTimeout(id));
    const startedAt = now();
    let timer = null;
    let stopped = false;

    const stop = (stopOptions = {}) => {
        if (stopped) return;
        stopped = true;
        if (timer !== null) {
            clearTimer(timer);
            timer = null;
        }
        if (stopOptions.hide !== false) options.hide();
    };

    const arm = () => {
        timer = setTimer(() => {
            timer = null;
            if (stopped) return;
            const expired = now() - startedAt >= options.maxAgeMs;
            if (!img || img.isConnected !== true || expired || options.isStillPending() !== true) {
                stop();
                return;
            }
            arm();
        }, options.intervalMs);
    };

    if (options.show() !== true) {
        stopped = true;
        return { stop: () => {}, isRunning: () => false };
    }
    arm();
    return { stop, isRunning: () => !stopped };
}

/**
 * 解析中バッジを引き取る（直後の解析に同じバッジを引き継ぐ）。
 * @param {HTMLImageElement} img
 * @returns {Object|null} 引き継ぐバッジ
 */
function takePendingAnalyzingBadge(img) {
    const state = imageAnalyzingBadgeStates.get(img);
    if (!state || state.pending !== true) return null;
    if (state.keeper && typeof state.keeper.stop === 'function') {
        // 見張りだけ止める（バッジは解析へ引き継ぐ）。
        state.keeper.stop({ hide: false });
        state.keeper = null;
    }
    if (state.badge === null) {
        imageAnalyzingBadgeStates.delete(img);
        return null;
    }
    imageAnalyzingBadgeStates.delete(img);
    return state.badge;
}

/**
 * 解析へ引き継ぐ「解析中」バッジの状態を作る。
 *
 * 引き継いだバッジは、この解析の状態として登録しないと完了時の片付け
 * （clearImageAnalyzingBadge）が見つけられず、画面に残ってしまう。
 * @param {HTMLImageElement} img
 * @param {number} runId
 * @param {Object|null} adoptedBadge - 保留表示から引き継いだバッジ
 * @param {(img: HTMLImageElement, state: Object) => void} register
 * @returns {Object} 解析中の状態
 */
function createAnalyzingBadgeStateForRun(img, runId, adoptedBadge, register) {
    const state = { runId, badge: adoptedBadge || null, timer: null };
    if (state.badge && typeof register === 'function') register(img, state);
    return state;
}

/**
 * アダプターが「原本の解決待ち」と言っているか。
 * 壊れたアダプターは飛ばし、後続のアダプターの判定を止めない。
 * @param {Element} img
 * @returns {boolean}
 */
function adapterAnalysisPending(img) {
    if (!Array.isArray(window.SiteAdapters)) return false;
    for (const adapter of window.SiteAdapters) {
        if (!adapter || typeof adapter.match !== 'function' || typeof adapter.isAnalysisPending !== 'function') continue;
        let matched = false;
        try {
            matched = adapter.match() === true;
        } catch (error) {
            // 壊れたアダプターは飛ばす（後続の判定を止めない）。
            continue;
        }
        if (!matched) continue;
        try {
            if (adapter.isAnalysisPending(img) === true) return true;
        } catch (error) {
            continue;
        }
    }
    return false;
}

/**
 * 保留中の解析中バッジを出す（既に出ていればそのまま）。
 * @param {HTMLImageElement} img
 * @returns {Object|null}
 */
function ensurePendingAnalyzingBadge(img) {
    const existing = imageAnalyzingBadgeStates.get(img);
    if (existing && existing.pending === true) return existing;
    if (settings.showAnalyzingBadge === false) return null;
    const state = { runId: null, badge: null, timer: null, pending: true, keeper: null };
    state.keeper = createPendingAnalyzingBadgeKeeper({
        img,
        intervalMs: PENDING_BADGE_RECHECK_MS,
        maxAgeMs: PENDING_BADGE_MAX_AGE_MS,
        isStillPending: () => adapterAnalysisPending(img),
        show: () => {
            const badge = addAnalyzingBadge(img);
            if (!badge) return false;
            state.badge = badge;
            return true;
        },
        hide: () => clearImageAnalyzingBadge(img, null),
    });
    if (state.badge) imageAnalyzingBadgeStates.set(img, state);
    else state.keeper.stop();
    return state.badge ? state : null;
}

function getCurrentImageSource(img) {
    return img.currentSrc || img.src;
}

/**
 * サムネイル URL なのに原本候補が得られなかった要素を画像解析から外すか。
 * @param {Object} adapter
 * @param {string} src
 * @param {*} resolvedUrl
 * @returns {boolean}
 */
function shouldSkipUnresolvedAdapterThumbnail(adapter, src, resolvedUrl) {
    if (resolvedUrl) return false;
    if (!adapter || typeof adapter.isThumbnailUrl !== 'function') return false;
    try {
        return adapter.isThumbnailUrl(src) === true;
    } catch (_) {
        return false;
    }
}

/**
 * 画像の解析対象 URL を決める。アダプター解決、親リンクの汎用フォールバック、
 * 未解決サムネイルの除外を 1 か所にまとめ、判定順序を固定する。
 * @param {HTMLImageElement} img
 * @param {string} src
 * @param {boolean} debugAllDetections
 * @returns {{targetUrl:string|string[], isLinkedImage:boolean, adapterIgnoresSizeLimits:boolean,
 *   adapterSkipsAnimatedWebp:boolean, adapterStopsOnConfirmedEmpty:boolean,
 *   adapterRequestIntervalMs:number, skip:boolean, skipReason:string}}
 */
function resolveImageAnalysisTarget(img, src, debugAllDetections, options) {
    const silent = options && options.silent === true;
    const result = {
        targetUrl: src,
        isLinkedImage: false,
        adapterIgnoresSizeLimits: false,
        adapterSkipsAnimatedWebp: false,
        adapterStopsOnConfirmedEmpty: false,
        adapterRequestIntervalMs: 0,
        skip: false,
        skipReason: '',
    };
    const log = silent ? () => {} : (message, payload) => debugLog(message, payload);
    let thumbnailUnresolved = false;
    let unresolvedPacingIntervalMs = 0;
    const matchedAdapters = [];
    if (typeof window !== 'undefined' && Array.isArray(window.SiteAdapters)) {
        for (const adapter of window.SiteAdapters) {
            if (typeof adapter?.match !== 'function' || adapter.match() !== true) continue;
            matchedAdapters.push(adapter);
            if (adapter.isAnalysisPending?.(img) === true) {
                if (!silent) ensurePendingAnalyzingBadge(img);
                return { ...result, skip: true, skipReason: 'adapter-pending' };
            }
            if (adapter.isAnalysisExcluded?.(img)) {
                return { ...result, skip: true, skipReason: 'site-excluded' };
            }
            if (adapter.ignoreSizeLimits === true) result.adapterIgnoresSizeLimits = true;
            if (adapter.skipAnimatedWebp === true) result.adapterSkipsAnimatedWebp = true;
            if (adapter.continueOnConfirmedEmpty === false) result.adapterStopsOnConfirmedEmpty = true;
            const requestIntervalMs = Number(adapter.requestIntervalMs);
            const resolvedUrl = adapter.resolve(img);
            if (resolvedUrl) {
                result.targetUrl = resolvedUrl;
                result.isLinkedImage = true;
                if (Number.isFinite(requestIntervalMs) && requestIntervalMs > 0) {
                    result.adapterRequestIntervalMs = requestIntervalMs;
                }
                rememberAdapterPacingUrls(resolvedUrl);
                if (typeof adapter.isThumbnailUrl === 'function') {
                    try {
                        if (adapter.isThumbnailUrl(src) === true) rememberAdapterPacingOrigin(src);
                    } catch (_) { /* 判定不能なサムネイルは無視する */ }
                }
                log('[AI Meta Viewer] Adapter resolved URL:', {
                    originalSrc: src.substring(0, 80),
                    resolvedUrl: Array.isArray(resolvedUrl)
                        ? resolvedUrl.map(u => u.substring(0, 80))
                        : resolvedUrl.substring(0, 80),
                });
                break;
            }
            if (!resolvedUrl && Number.isFinite(requestIntervalMs) && requestIntervalMs > 0) {
                // 最終的な取得先が決まるまで保留する。親リンク fallback が
                // 外部 URL に変わった場合は、この間隔を適用しない。
                unresolvedPacingIntervalMs = requestIntervalMs;
            }
            if (!debugAllDetections && shouldSkipUnresolvedAdapterThumbnail(adapter, src, resolvedUrl)) {
                thumbnailUnresolved = true;
            }
        }
    }

    // 汎用フォールバックはアダプターより後。親リンクから原本が取れる要素は
    // 未解決サムネイルに見えても解析を続ける。ただし親リンク先自体が
    // サムネイル／縮小版（自己リンクを含む）なら原本ではないので採用しない。
    if (!result.isLinkedImage) {
        const parentLink = typeof img.closest === 'function' ? img.closest('a') : null;
        const href = parentLink?.href;
        if (isImageLinkHref(href) &&
            !(thumbnailUnresolved && isThumbnailHrefForAdapters(href, matchedAdapters))) {
            result.targetUrl = href;
            result.isLinkedImage = true;
        }
    }

    if (unresolvedPacingIntervalMs > 0 && result.adapterRequestIntervalMs === 0 &&
        isLikelyAdapterMediaOrigin(result.targetUrl)) {
        // 既に原本を表示しているページでも、最終的な取得先が同じサイトの
        // 配信先なら宣言された間隔を維持する（外部埋め込みは対象外）。
        result.adapterRequestIntervalMs = unresolvedPacingIntervalMs;
        rememberAdapterPacingUrls(result.targetUrl);
    }

    if (!result.isLinkedImage && thumbnailUnresolved && !debugAllDetections) {
        return { ...result, skip: true, skipReason: 'thumbnail-unresolved' };
    }
    return result;
}

/**
 * 親リンクの href が解析対象にできる画像直リンクか。
 * スキームと pathname の拡張子で判定する（クエリ・フラグメントの有無に依らない）。
 * @param {string} href
 * @returns {boolean}
 */
function isImageLinkHref(href) {
    if (typeof href !== 'string' || !href) return false;
    let url;
    try {
        url = new URL(href, typeof document !== 'undefined' && document.baseURI ? document.baseURI : undefined);
    } catch (_) {
        return false;
    }
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) return false;
    return /\.(png|jpg|jpeg|webp|avif|gif)$/i.test(url.pathname);
}

/**
 * リンク先 URL がアダプターのサムネイル判定に一致するか。
 * @param {string} href
 * @param {Object[]} adapters
 * @returns {boolean}
 */
function isThumbnailHrefForAdapters(href, adapters) {
    if (!Array.isArray(adapters) || adapters.length === 0) return false;
    for (const adapter of adapters) {
        if (!adapter || typeof adapter.isThumbnailUrl !== 'function') continue;
        try {
            if (adapter.isThumbnailUrl(href) === true) return true;
        } catch (_) {
            // 判定できないアダプターは無視する。
        }
    }
    return false;
}

/**
 * 解析を始める前に、取得へ進まないと分かっている要素か（ペーシング枠を消費させない）。
 * @param {HTMLImageElement} img
 * @returns {boolean}
 */
function willSkipImageAnalysisBeforeFetch(img) {
    const src = typeof getCurrentImageSource === 'function'
        ? getCurrentImageSource(img)
        : (img?.currentSrc || img?.src || '');
    if (!src) return true;
    const debugAllDetections = settings.debugAllDetections === true || settings.debugForceFullFetch === true;
    if (debugAllDetections) return false;
    const resolution = resolveImageAnalysisTarget(img, src, debugAllDetections, { silent: true });
    return resolution.skip === true;
}

/**
 * srcset 属性を解析して候補 URL の配列を返す。
 * カンマを含む URL を候補境界と誤認しないよう、URL トークンと記述子を
 * 順に読み進める。
 * @param {string|null} srcset
 * @returns {string[]}
 */
function parseSrcsetCandidates(srcset) {
    if (!srcset || typeof srcset !== 'string') return [];
    const candidates = [];
    let index = 0;
    const length = srcset.length;
    while (index < length) {
        while (index < length && /[\s,]/.test(srcset[index])) index += 1;
        if (index >= length) break;
        let url = '';
        while (index < length && !/\s/.test(srcset[index])) {
            url += srcset[index];
            index += 1;
        }
        let hadTrailingComma = false;
        while (url.endsWith(',')) {
            url = url.slice(0, -1);
            hadTrailingComma = true;
        }
        if (url) candidates.push(url);
        if (hadTrailingComma) continue;
        while (index < length && srcset[index] !== ',') index += 1;
        if (index < length) index += 1;
    }
    return candidates;
}

/**
 * srcset 属性から候補 URL だけを取り出す（後方互換用の文字列キー）。
 * @param {string|null} srcset
 * @returns {string}
 */
function getSrcsetCandidateKey(srcset) {
    return parseSrcsetCandidates(srcset).join(',');
}

function getPictureElement(img) {
    if (!img) return null;
    try {
        if (typeof img.closest === 'function') {
            const closest = img.closest('picture');
            if (closest) return closest;
        }
    } catch (_) { /* ignore */ }
    const parent = img.parentElement;
    return parent && parent.tagName === 'PICTURE' ? parent : null;
}

function normalizeIdentityUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const trimmed = url.trim();
    if (!trimmed) return '';
    try {
        const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : undefined;
        return base ? new URL(trimmed, base).href : new URL(trimmed).href;
    } catch (_) {
        return trimmed;
    }
}

function hashIdentityUrl(url) {
    const normalized = normalizeIdentityUrl(url);
    if (!normalized) return '';
    return getSafeUrlId('a:' + normalized) + getSafeUrlId('b:' + normalized);
}

function getCandidateHashesFromSrcset(srcset) {
    const hashes = parseSrcsetCandidates(srcset)
        .map(hashIdentityUrl)
        .filter(Boolean);
    return Array.from(new Set(hashes)).sort();
}

function normalizePictureAttribute(value) {
    return String(value == null ? '' : value).trim().replace(/\s+/g, ' ');
}

/**
 * <picture> の <source> 群を正規化した記述子にする。picture でなければ null。
 * URL は相対/絶対を解決してハッシュ化し、候補順・記述子・空白の差を吸収する。
 * @param {HTMLImageElement} img
 * @returns {Array|null}
 */
function getPictureSourceDescriptor(img) {
    const picture = getPictureElement(img);
    if (!picture || typeof picture.querySelectorAll !== 'function') return null;
    let sources;
    try {
        sources = Array.from(picture.querySelectorAll('source'));
    } catch (_) {
        return null;
    }
    if (sources.length === 0) return null;
    return sources.map(source => {
        const attr = name => {
            try {
                const value = source.getAttribute ? source.getAttribute(name) : null;
                return value == null ? '' : String(value);
            } catch (_) {
                return '';
            }
        };
        const candidates = getCandidateHashesFromSrcset(attr('srcset'));
        return [
            normalizePictureAttribute(attr('media')),
            normalizePictureAttribute(attr('type')).toLowerCase(),
            normalizePictureAttribute(attr('sizes')),
            candidates,
        ];
    });
}

function isCandidateSetSubset(first, second) {
    if (!Array.isArray(first) || !Array.isArray(second)) return false;
    if (first.length > second.length) return false;
    return first.every(item => second.includes(item));
}

function isCandidateSetEquivalent(first, second) {
    if (!Array.isArray(first) || !Array.isArray(second)) return false;
    if (first.length === 0 || second.length === 0) return false;
    return isCandidateSetSubset(first, second) || isCandidateSetSubset(second, first);
}

/**
 * 画像要素が指す「同じ画像」を表す識別子。
 * URL は正規化してハッシュ化し、data URI 等で識別子が肥大化しないようにする。
 * - 通常の img は srcset 候補集合（無ければ src/currentSrc）
 * - picture は source 記述子・フォールバック候補・現在の候補・一致中の source 位置
 * @param {HTMLImageElement} img
 * @returns {string}
 */
function getImageSourceIdentity(img) {
    if (!img) return '';
    const getAttr = typeof img.getAttribute === 'function' ? name => img.getAttribute(name) : null;
    const srcAttr = getAttr ? getAttr('src') : null;
    const srcsetAttr = getAttr ? getAttr('srcset') : null;
    const pictureSources = getPictureSourceDescriptor(img);
    if (pictureSources !== null) {
        const pictureCurrent = typeof img.currentSrc === 'string' ? img.currentSrc : '';
        const currentHash = pictureCurrent ? hashIdentityUrl(pictureCurrent) : '';
        let fallbackCandidates = getCandidateHashesFromSrcset(srcsetAttr);
        if (fallbackCandidates.length === 0) {
            const fallbackHash = hashIdentityUrl(srcAttr || getCurrentImageSource(img) || '');
            fallbackCandidates = fallbackHash ? [fallbackHash] : [];
        }
        let activeSourceIndex = null;
        if (currentHash) {
            activeSourceIndex = -1;
            for (let index = 0; index < pictureSources.length; index += 1) {
                if (pictureSources[index][3].includes(currentHash)) {
                    activeSourceIndex = index;
                    break;
                }
            }
        }
        return JSON.stringify(['picture', pictureSources, fallbackCandidates, currentHash, activeSourceIndex]);
    }
    const current = getCurrentImageSource(img) || '';
    const candidates = getCandidateHashesFromSrcset(srcsetAttr);
    if (candidates.length === 0) {
        const fallbackHash = hashIdentityUrl(srcAttr || current);
        return JSON.stringify(['img', fallbackHash ? [fallbackHash] : []]);
    }
    return JSON.stringify(['img', candidates]);
}

function parseImageIdentity(value) {
    if (typeof value !== 'string') return null;
    try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed) && (parsed[0] === 'img' || parsed[0] === 'picture')) return parsed;
    } catch (_) { /* legacy raw string */ }
    return null;
}

/**
 * 記録済みの同一性と現在の同一性が同じ画像を指すか。
 * 通常の img は候補集合が片方の部分集合なら保持し、部分重複の差し替えは別画像。
 * picture は source 記述子が同じで、同じ source 内の候補切替だけを保持する。
 * @param {string|undefined} recorded
 * @param {string|undefined} current
 * @returns {boolean}
 */
function isSameParsedImageIdentity(a, b) {
    if (!a || !b) return false;
    if (a[0] !== b[0]) return false;
    if (a[0] === 'img') return isCandidateSetEquivalent(a[1], b[1]);
    if (a[0] === 'picture') {
        if (JSON.stringify(a[1]) !== JSON.stringify(b[1])) return false;
        const currentA = a[3] || '';
        const currentB = b[3] || '';
        if (!currentA || !currentB) return true;
        if (currentA === currentB) return true;
        const activeA = a.length > 4 ? a[4] : null;
        const activeB = b.length > 4 ? b[4] : null;
        if (activeA !== null && activeB !== null && activeA === activeB) {
            if (activeA === -1) return isCandidateSetEquivalent(a[2], b[2]);
            return true;
        }
        return false;
    }
    return false;
}

function isSameImageIdentity(recorded, current) {
    if (recorded === current) return true;
    return isSameParsedImageIdentity(parseImageIdentity(recorded), parseImageIdentity(current));
}

/**
 * 再試行抑制の対象を区別するための解析対象キー（親リンク href のハッシュ）。
 * @param {HTMLImageElement} img
 * @returns {string}
 */
function getCandidateOriginKey(url) {
    try {
        const parsed = new URL(url, document.baseURI);
        if (!['http:', 'https:'].includes(parsed.protocol)) return '';
        return parsed.origin.toLowerCase();
    } catch (_) {
        return '';
    }
}

function isCooledCandidateUrl(url, cooledOrigins) {
    const origin = getCandidateOriginKey(url);
    return Boolean(origin && cooledOrigins && cooledOrigins.has(origin));
}

function getImageAnalysisTargetKey(img) {
    if (!img || typeof img.closest !== 'function') return '';
    try {
        const anchor = img.closest('a[href]');
        if (!anchor || typeof anchor.href !== 'string' || !anchor.href) return '';
        return getSafeUrlId('t:' + anchor.href) + getSafeUrlId('u:' + anchor.href);
    } catch (_) {
        return '';
    }
}

function updateHostCooldownCache(options, now = Date.now()) {
    if (!options || !Number.isFinite(options.hostCooldownUntil) || options.hostCooldownUntil <= now) return;
    const rawOrigin = typeof options.hostCooldownOrigin === 'string' ? options.hostCooldownOrigin : '';
    if (!rawOrigin) return;
    let origin = '';
    try {
        const parsed = new URL(rawOrigin);
        if (!['http:', 'https:'].includes(parsed.protocol)) return;
        origin = parsed.origin.toLowerCase();
    } catch (_) {
        return;
    }
    const generation = Number.isFinite(options.hostCooldownGeneration)
        ? Math.max(0, Math.floor(options.hostCooldownGeneration)) : 0;
    const epoch = Number.isFinite(options.hostCooldownEpoch)
        ? Math.max(0, Math.floor(options.hostCooldownEpoch)) : hostCooldownSyncEpoch;
    const existing = hostCooldownCache.get(origin);
    const sameGeneration = existing && existing.epoch === epoch && existing.generation === generation;
    hostCooldownCache.set(origin, {
        retryAt: sameGeneration ? Math.max(existing.retryAt, options.hostCooldownUntil) : options.hostCooldownUntil,
        generation,
        epoch,
        updatedAt: now,
    });
}

/**
 * 候補 URL 1 本の現在のホスト冷却状態を返す。
 * @param {string} url
 * @param {number} [now]
 * @returns {{origin: string, retryAfterMs: number, generation: number, epoch: number}|null}
 */
function getHostCooldownStateForUrl(url, now = Date.now()) {
    const origin = getCandidateOriginKey(url);
    if (!origin) return null;
    const entry = hostCooldownCache.get(origin);
    if (!entry) return null;
    const currentGeneration = hostCooldownGenerations.get(origin) || 0;
    if (entry.epoch !== hostCooldownSyncEpoch || entry.generation < currentGeneration) {
        hostCooldownCache.delete(origin);
        return null;
    }
    if (now >= entry.retryAt) {
        hostCooldownCache.delete(origin);
        return null;
    }
    return {
        origin,
        retryAt: entry.retryAt,
        retryAfterMs: entry.retryAt - now,
        generation: entry.generation,
        epoch: entry.epoch,
    };
}

function getHostCooldownRemaining(targetUrl, now = Date.now()) {
    const urls = Array.isArray(targetUrl) ? targetUrl : [targetUrl];
    let remaining = 0;
    for (const url of urls) {
        const state = getHostCooldownStateForUrl(url, now);
        if (state) remaining = Math.max(remaining, state.retryAfterMs);
    }
    return remaining;
}

/**
 * 解析を開始してよい候補が残っているか。冷却中のホストでも、キャッシュ済みの
 * 候補は表示できるため候補として数える。
 * @param {string|string[]} targetUrl
 * @param {boolean} debugAllDetections
 * @param {number} [now]
 * @returns {boolean}
 */
/**
 * 候補ループ後、冷却で試せなかった候補が残っているか。
 * 残っている場合は confirmed-empty で確定・永続化しない。
 * @param {Array<Object|null>} failureResponses
 * @returns {boolean}
 */
function hasCooledCandidateFailure(failureResponses) {
    if (!Array.isArray(failureResponses)) return false;
    return failureResponses.some(failure => failure &&
        (failure.hostCooldown === true || failure.deferred === true));
}

/**
 * 候補ループ後の最終結果を決める。冷却で未試行の候補が残る場合は、
 * 別候補が空確定していても空確定にしない。
 * @param {Object} input
 * @returns {{outcome: string, failureResponse: Object|null}}
 */
function resolveImageAnalysisOutcome(input) {
    const state = input || {};
    const failures = Array.isArray(state.candidateFailureResponses) ? state.candidateFailureResponses : [];
    let outcome = state.analysisOutcome;
    let failureResponse = state.failureResponse || null;
    if (outcome !== 'resolved' && failureResponse && state.sawConfirmedEmpty !== true) {
        return { outcome: 'failure', failureResponse };
    }
    if (outcome !== 'resolved' && state.sawConfirmedEmpty === true && hasCooledCandidateFailure(failures)) {
        const cooledFailure = failures.find(failure => failure &&
            (failure.hostCooldown === true || failure.deferred === true));
        return { outcome: 'failure', failureResponse: cooledFailure || failureResponse };
    }
    if (outcome !== 'resolved' && outcome !== 'confirmed-empty') outcome = 'confirmed-empty';
    return { outcome, failureResponse };
}

/**
 * キャッシュ済みの空結果を候補打ち切りの根拠にできるか。
 * 打ち切りを宣言したアダプターでは、表示ゲートで降格した空結果も
 * ファイル存在の確認済みとして扱う（未対応形式だけは次候補を試す）。
 * @param {Object|null} cachedMetadata
 * @param {boolean} adapterStopsOnConfirmedEmpty
 * @returns {boolean}
 */
function shouldStopCachedCandidateSearch(cachedMetadata, adapterStopsOnConfirmedEmpty) {
    if (adapterStopsOnConfirmedEmpty !== true) return false;
    if (!cachedMetadata || typeof cachedMetadata !== 'object') return false;
    // 新形式は保存時の判定を使う。旧形式の空キャッシュは、候補打ち切りを
    // 宣言したアダプターでは従来どおり存在確認済みの空として扱う。
    if (cachedMetadata.stopCandidateSearch === true) return true;
    if (cachedMetadata.stopCandidateSearch === false) return false;
    return true;
}

function shouldStopCandidateSearchAfterResponse(responseState, response, adapterStopsOnConfirmedEmpty) {
    if (adapterStopsOnConfirmedEmpty !== true || responseState !== 'confirmed-empty') return false;
    if (!response || typeof response !== 'object') return true;
    // 表示ゲートで降格した空結果も「ファイルは存在し、表示できるメタデータが無い」
    // 確定結果。アダプターが候補打ち切りを宣言しているなら、同じ画像の別拡張子を
    // 取り直さない（未対応形式だけは別候補を試す）。
    if (response.parserState === 'unsupported-format') return false;
    return true;
}

function hasUsableHostCooldownCandidate(targetUrl, debugAllDetections = false, now = Date.now()) {
    if (debugAllDetections) return true; // debug の強制取得は入口ゲートを迂回する
    const urls = Array.isArray(targetUrl) ? targetUrl : [targetUrl];
    return urls.some(url => typeof url === 'string' &&
        (contentMetadataCache.has(url) || !getHostCooldownStateForUrl(url, now)));
}

/**
 * 候補 1 本が冷却中なら、スキップ理由と記録用の失敗応答を返す。
 * 冷却判定は候補単位で、健全な別候補は試行できる。
 * @param {string} url
 * @param {Set<string>} cooledOrigins
 * @param {number} [now]
 * @returns {{skip: boolean, origin: string, failure: Object|null}}
 */
function getCooledCandidateDecision(url, cooledOrigins, now = Date.now()) {
    const origin = getCandidateOriginKey(url);
    if (isCooledCandidateUrl(url, cooledOrigins)) {
        return { skip: true, origin, failure: null };
    }
    const state = getHostCooldownStateForUrl(url, now);
    if (!state) return { skip: false, origin, failure: null };
    if (origin && cooledOrigins) cooledOrigins.add(origin);
    return {
        skip: true,
        origin,
        failure: {
            success: false,
            analysisState: 'unresolved',
            hostCooldown: true,
            retryAfterMs: state.retryAfterMs,
            hostCooldownUntil: state.retryAt,
            hostCooldownOrigin: state.origin || origin,
            hostCooldownGeneration: state.generation,
            hostCooldownEpoch: state.epoch,
            diagnostics: { category: 'acquisition', phase: 'content', errorType: 'network', retryable: true },
        },
    };
}

/**
 * 候補単位で受けた冷却応答を content の冷却キャッシュへ反映する。
 * 他候補が確定した場合でも、冷却 origin は保持して新規画像の送信を止める。
 * @param {Object} options - getImageAnalysisFailureOptions の戻り値
 * @param {Set<string>} cooledOrigins
 * @param {string} [originFallback]
 * @param {number} [now]
 */
function noteCandidateHostCooldown(options, cooledOrigins, originFallback = '', now = Date.now()) {
    if (!options || options.skipRecording === true) return;
    const origin = options.hostCooldownOrigin || originFallback || '';
    if (!getCandidateOriginKey(origin)) return;
    if (origin && cooledOrigins) cooledOrigins.add(origin);
    if (!(options.hostCooldownUntil > now)) return;
    updateHostCooldownCache({ ...options, hostCooldownOrigin: origin }, now);
}

function getRetryStateKey(sourceIdentity, targetKey) {
    return `${targetKey || ''}\u0000${sourceIdentity || ''}`;
}

function getElementRetryState(img, key) {
    const map = imageAnalysisRetryStates.get(img);
    return map && typeof map.get === 'function' ? map.get(key) : undefined;
}

function setElementRetryState(img, key, state) {
    let map = imageAnalysisRetryStates.get(img);
    if (!map) {
        map = new Map();
        imageAnalysisRetryStates.set(img, map);
    }
    map.set(key, state);
}

function deleteElementRetryState(img, key) {
    const map = imageAnalysisRetryStates.get(img);
    if (!map) return;
    if (key === undefined) map.clear();
    else map.delete(key);
    if (map.size === 0) imageAnalysisRetryStates.delete(img);
}

function buildFailureStateForPersistence(state) {
    return {
        updatedAt: state.updatedAt || state.lastFailureAt || Date.now(),
        failures: state.failures,
        lastFailureAt: state.lastFailureAt,
        normalNextRetryAt: state.normalNextRetryAt,
        transientFailures: state.transientFailures,
        lastTransientFailureAt: state.lastTransientFailureAt,
        transientNextRetryAt: state.transientNextRetryAt,
        nextRetryAt: state.nextRetryAt,
        targetKey: state.targetKey || '',
        transient: state.transient === true,
        permanent: state.permanent === true,
        permanentUntil: Number.isFinite(state.permanentUntil) ? state.permanentUntil : 0,
        hostCooldownUntil: Number.isFinite(state.hostCooldownUntil) ? state.hostCooldownUntil : 0,
        ...(Number.isFinite(state.hostCooldownUntil) && state.hostCooldownUntil > 0 ? {
            hostCooldownOrigin: typeof state.hostCooldownOrigin === 'string' ? state.hostCooldownOrigin : '',
            hostCooldownGeneration: Number.isFinite(state.hostCooldownGeneration) ? state.hostCooldownGeneration : 0,
            hostCooldownEpoch: Number.isFinite(state.hostCooldownEpoch) ? state.hostCooldownEpoch : 0,
        } : {}),
    };
}

function persistRetryState(sourceIdentity, state) {
    setPersistedImageAnalysisState(sourceIdentity, 'failed', buildFailureStateForPersistence(state));
}

function evaluateRetryState(state, now) {
    let failures = Number.isFinite(state.failures) ? state.failures : 0;
    let transientFailures = Number.isFinite(state.transientFailures) ? state.transientFailures : 0;
    let lastFailureAt = state.lastFailureAt || 0;
    let normalNextRetryAt = state.normalNextRetryAt || state.nextRetryAt || 0;
    let lastTransientFailureAt = state.lastTransientFailureAt || 0;
    let transientNextRetryAt = state.transientNextRetryAt || 0;
    let permanent = state.permanent === true;
    let permanentUntil = Number.isFinite(state.permanentUntil) ? state.permanentUntil : 0;
    let hostCooldownUntil = Number.isFinite(state.hostCooldownUntil) ? state.hostCooldownUntil : 0;
    let hostCooldownOrigin = typeof state.hostCooldownOrigin === 'string' ? state.hostCooldownOrigin : '';
    let hostCooldownGeneration = Number.isFinite(state.hostCooldownGeneration) ? state.hostCooldownGeneration : 0;
    let hostCooldownEpoch = Number.isFinite(state.hostCooldownEpoch) ? state.hostCooldownEpoch : 0;
    let suppressed = false;
    let retryAfterMs = 0;
    let changed = false;
    if (permanent) {
        if (!permanentUntil || now >= permanentUntil) {
            permanent = false;
            permanentUntil = 0;
            changed = true;
        } else {
            suppressed = true;
            retryAfterMs = Math.max(retryAfterMs, permanentUntil - now);
        }
    }
    const originGeneration = hostCooldownOrigin
        ? (hostCooldownGenerations.get(hostCooldownOrigin) || 0)
        : 0;
    if (hostCooldownEpoch !== hostCooldownSyncEpoch || hostCooldownGeneration < originGeneration) {
        if (hostCooldownUntil > 0) {
            hostCooldownUntil = 0;
            hostCooldownOrigin = '';
            hostCooldownGeneration = originGeneration;
            hostCooldownEpoch = hostCooldownSyncEpoch;
            changed = true;
        }
    }
    if (hostCooldownUntil > 0) {
        if (hostCooldownOrigin) {
            // background 由来のホスト冷却は、解除通知（世代/epoch の更新）まで
            // 同じ要素を自動再試行しない。通知を取りこぼした場合に備え、
            // 期限＋猶予を過ぎたら自然契機の再評価へ戻す。
            const releaseAt = hostCooldownUntil + IMAGE_ANALYSIS_HOST_COOLDOWN_STALE_GRACE_MS;
            if (now >= releaseAt) {
                hostCooldownUntil = 0;
                hostCooldownOrigin = '';
                hostCooldownGeneration = originGeneration;
                hostCooldownEpoch = hostCooldownSyncEpoch;
                changed = true;
            } else {
                suppressed = true;
                retryAfterMs = Math.max(retryAfterMs, releaseAt - now);
            }
        } else if (now >= hostCooldownUntil) {
            hostCooldownUntil = 0;
            changed = true;
        } else {
            suppressed = true;
            retryAfterMs = Math.max(retryAfterMs, hostCooldownUntil - now);
        }
    }
    if (failures > 0) {
        if (!lastFailureAt || now - lastFailureAt >= IMAGE_ANALYSIS_RETRY_RETENTION_MS) {
            failures = 0;
            normalNextRetryAt = 0;
            changed = true;
        } else {
            const limited = failures >= IMAGE_ANALYSIS_RETRY_LIMIT;
            const retryAt = limited ? lastFailureAt + IMAGE_ANALYSIS_RETRY_RETENTION_MS : normalNextRetryAt;
            if (limited || now < retryAt) {
                suppressed = true;
                retryAfterMs = Math.max(retryAfterMs, retryAt - now);
            }
        }
    }
    if (transientFailures > 0) {
        if (!lastTransientFailureAt || now - lastTransientFailureAt >= IMAGE_ANALYSIS_RETRY_TRANSIENT_RETENTION_MS) {
            transientFailures = 0;
            transientNextRetryAt = 0;
            changed = true;
        } else {
            const limited = transientFailures >= IMAGE_ANALYSIS_RETRY_TRANSIENT_LIMIT;
            const retryAt = limited
                ? lastTransientFailureAt + IMAGE_ANALYSIS_RETRY_TRANSIENT_RETENTION_MS
                : transientNextRetryAt;
            if (limited || now < retryAt) {
                suppressed = true;
                retryAfterMs = Math.max(retryAfterMs, retryAt - now);
            }
        }
    }
    return {
        suppressed,
        failures,
        transientFailures,
        lastFailureAt,
        normalNextRetryAt,
        lastTransientFailureAt,
        transientNextRetryAt,
        permanent,
        permanentUntil,
        hostCooldownUntil,
        hostCooldownOrigin,
        hostCooldownGeneration,
        hostCooldownEpoch,
        retryAfterMs: Math.max(0, retryAfterMs),
        changed,
    };
}

/**
 * 失敗・未解決だった画像を今再試行してよいか判定する。
 * 通常失敗と一過性失敗は別々の回数・保持期間で管理し、混在時は両方の
 * 制約が解けるまで抑制する。
 * @param {HTMLImageElement} img
 * @param {string} sourceIdentity
 * @param {number} [now]
 * @param {string} [targetKey]
 * @returns {{suppressed: boolean, failures: number, transientFailures: number, retryAfterMs: number}}
 */
function getImageAnalysisRetryDecision(img, sourceIdentity, now = Date.now(), targetKey = '') {
    const stateKey = getRetryStateKey(sourceIdentity, targetKey);
    let state = getElementRetryState(img, stateKey);
    if (!state) {
        const persisted = getPersistedImageAnalysisState(sourceIdentity, now, targetKey);
        state = persisted && persisted.state === 'failed'
            ? { ...persisted, sourceIdentity }
            : null;
    }
    if (!state) {
        return { suppressed: false, failures: 0, transientFailures: 0, retryAfterMs: 0, permanent: false, hostCooldown: false };
    }
    const evaluated = evaluateRetryState(state, now);
    if (evaluated.changed) {
        const updated = {
            ...state,
            failures: evaluated.failures,
            lastFailureAt: evaluated.lastFailureAt,
            normalNextRetryAt: evaluated.normalNextRetryAt,
            transientFailures: evaluated.transientFailures,
            lastTransientFailureAt: evaluated.lastTransientFailureAt,
            transientNextRetryAt: evaluated.transientNextRetryAt,
            permanent: evaluated.permanent,
            permanentUntil: evaluated.permanentUntil,
            hostCooldownUntil: evaluated.hostCooldownUntil,
            hostCooldownOrigin: evaluated.hostCooldownOrigin,
            hostCooldownGeneration: evaluated.hostCooldownGeneration,
            hostCooldownEpoch: evaluated.hostCooldownEpoch,
            updatedAt: now,
        };
        if (evaluated.failures === 0 && evaluated.transientFailures === 0 &&
            !evaluated.permanent && evaluated.hostCooldownUntil === 0) {
            deleteElementRetryState(img, stateKey);
            deletePersistedImageAnalysisState(sourceIdentity, targetKey);
            return { suppressed: false, failures: 0, transientFailures: 0, retryAfterMs: 0, permanent: false, hostCooldown: false };
        }
        setElementRetryState(img, stateKey, updated);
        persistRetryState(sourceIdentity, updated);
        state = updated;
    }
    return {
        suppressed: evaluated.suppressed,
        failures: evaluated.failures,
        transientFailures: evaluated.transientFailures,
        retryAfterMs: evaluated.retryAfterMs,
        permanent: evaluated.permanent,
        hostCooldown: evaluated.hostCooldownUntil > 0,
    };
}

/**
 * 失敗・未解決の解析結果を記録し、次回の再試行許可時刻を決める。
 * 一過性失敗は通常失敗と別カウントで、上限3回/2分の短い保持期間を使う。
 * @param {HTMLImageElement} img
 * @param {string} sourceIdentity
 * @param {number} [now]
 * @param {{targetKey?: string, transient?: boolean}} [options]
 * @returns {Object|null}
 */
function recordImageAnalysisFailure(img, sourceIdentity, now = Date.now(), options) {
    if (!img || !sourceIdentity) return null;
    const opts = options || {};
    const targetKey = typeof opts.targetKey === 'string' ? opts.targetKey : '';
    const transient = opts.transient === true;
    const permanent = opts.permanent === true;
    const hostCooldownUntil = Number.isFinite(opts.hostCooldownUntil) && opts.hostCooldownUntil > now
        ? opts.hostCooldownUntil : 0;
    const stateKey = getRetryStateKey(sourceIdentity, targetKey);
    let previous = getElementRetryState(img, stateKey);
    if (!previous) {
        const persisted = getPersistedImageAnalysisState(sourceIdentity, now, targetKey);
        previous = persisted && persisted.state === 'failed' ? { ...persisted, sourceIdentity } : null;
    }
    let failures = previous && Number.isFinite(previous.failures) ? previous.failures : 0;
    let lastFailureAt = previous && Number.isFinite(previous.lastFailureAt) ? previous.lastFailureAt : 0;
    let normalNextRetryAt = previous && Number.isFinite(previous.normalNextRetryAt)
        ? previous.normalNextRetryAt : 0;
    let transientFailures = previous && Number.isFinite(previous.transientFailures)
        ? previous.transientFailures : 0;
    let lastTransientFailureAt = previous && Number.isFinite(previous.lastTransientFailureAt)
        ? previous.lastTransientFailureAt : 0;
    let transientNextRetryAt = previous && Number.isFinite(previous.transientNextRetryAt)
        ? previous.transientNextRetryAt : 0;
    if (lastFailureAt && now - lastFailureAt >= IMAGE_ANALYSIS_RETRY_RETENTION_MS) {
        failures = 0;
        normalNextRetryAt = 0;
    }
    if (lastTransientFailureAt && now - lastTransientFailureAt >= IMAGE_ANALYSIS_RETRY_TRANSIENT_RETENTION_MS) {
        transientFailures = 0;
        transientNextRetryAt = 0;
    }
    let nextRetryAt;
    if (hostCooldownUntil > 0) {
        // ホスト冷却は background が管理する。画像単位の失敗回数は増やさない。
        nextRetryAt = hostCooldownUntil;
    } else if (permanent) {
        nextRetryAt = now + IMAGE_ANALYSIS_STATE_TTL_MS;
    } else if (transient) {
        transientFailures = Math.min(transientFailures + 1, IMAGE_ANALYSIS_RETRY_TRANSIENT_LIMIT);
        lastTransientFailureAt = now;
        const delay = IMAGE_ANALYSIS_RETRY_TRANSIENT_BASE_DELAY_MS * Math.pow(2, transientFailures - 1);
        transientNextRetryAt = transientFailures >= IMAGE_ANALYSIS_RETRY_TRANSIENT_LIMIT
            ? now + IMAGE_ANALYSIS_RETRY_TRANSIENT_RETENTION_MS
            : now + delay;
        nextRetryAt = transientNextRetryAt;
    } else {
        failures = Math.min(failures + 1, IMAGE_ANALYSIS_RETRY_LIMIT);
        lastFailureAt = now;
        const delay = IMAGE_ANALYSIS_RETRY_BASE_DELAY_MS * Math.pow(2, failures - 1);
        normalNextRetryAt = failures >= IMAGE_ANALYSIS_RETRY_LIMIT
            ? now + IMAGE_ANALYSIS_RETRY_RETENTION_MS
            : now + delay;
        nextRetryAt = normalNextRetryAt;
    }
    const previousPermanentUntil = previous && Number.isFinite(previous.permanentUntil)
        ? previous.permanentUntil : 0;
    const permanentUntil = hostCooldownUntil > 0
        ? 0
        : (permanent
            ? ((previous && previous.permanent === true && previousPermanentUntil > now)
                ? previousPermanentUntil
                : now + IMAGE_ANALYSIS_RETRY_PERMANENT_RETENTION_MS)
            : 0);
    const hostOrigin = hostCooldownUntil > 0 && typeof opts.hostCooldownOrigin === 'string'
        ? opts.hostCooldownOrigin : '';
    const hostGeneration = hostCooldownUntil > 0 && Number.isFinite(opts.hostCooldownGeneration)
        ? Math.max(0, Math.floor(opts.hostCooldownGeneration)) : 0;
    let hostEpoch = hostCooldownUntil > 0 && Number.isFinite(opts.hostCooldownEpoch)
        ? Math.max(0, Math.floor(opts.hostCooldownEpoch)) : hostCooldownSyncEpoch;
    if (hostCooldownUntil > 0) {
        if (hostEpoch > hostCooldownSyncEpoch) hostCooldownSyncEpoch = hostEpoch;
        if (hostOrigin && hostGeneration > (hostCooldownGenerations.get(hostOrigin) || 0)) {
            hostCooldownGenerations.set(hostOrigin, hostGeneration);
        }
    }
    const state = {
        sourceIdentity,
        targetKey,
        failures,
        lastFailureAt,
        normalNextRetryAt,
        transientFailures,
        lastTransientFailureAt,
        transientNextRetryAt,
        nextRetryAt,
        transient: hostCooldownUntil > 0 ? false : transient,
        permanent: hostCooldownUntil > 0 ? false : permanent,
        permanentUntil,
        hostCooldownUntil,
        hostCooldownOrigin: hostOrigin,
        hostCooldownGeneration: hostGeneration,
        hostCooldownEpoch: hostEpoch,
        updatedAt: now,
    };
    setElementRetryState(img, stateKey, state);
    updateHostCooldownCache(state, now);
    persistRetryState(sourceIdentity, state);
    return state;
}

function clearImageAnalysisFailure(img, sourceIdentity = getImageSourceIdentity(img), targetKey) {
    if (img) {
        const map = imageAnalysisRetryStates.get(img);
        if (map && typeof map.keys === 'function') {
            for (const [key, state] of Array.from(map.entries())) {
                if (!state || state.sourceIdentity !== sourceIdentity) continue;
                if (targetKey !== undefined && (state.targetKey || '') !== targetKey) continue;
                map.delete(key);
            }
            if (map.size === 0) imageAnalysisRetryStates.delete(img);
        }
    }
    if (!sourceIdentity) return;
    deletePersistedImageAnalysisState(sourceIdentity, targetKey);
}

function clearImageAnalysisStateForElement(element) {
    if (!element) return;
    const identity = getImageSourceIdentity(element);
    const targetKey = getImageAnalysisTargetKey(element);
    imageAnalysisRetryStates.delete(element);
    clearImageCandidateFailures(element);
    deleteEquivalentPersistedEntry(identity, targetKey, true);
}

function clearImageCandidateFailures(element) {
    if (element) imageCandidatePermanentFailures.delete(element);
}

function getCandidateFailureKey(url) {
    return hashIdentityUrl(url);
}

function isImageCandidatePermanentlyFailed(element, candidateKey) {
    const map = imageCandidatePermanentFailures.get(element);
    if (!map) return false;
    const expiresAt = map.get(candidateKey);
    if (!expiresAt) return false;
    if (Date.now() >= expiresAt) {
        map.delete(candidateKey);
        return false;
    }
    return true;
}

function markImageCandidatePermanentlyFailed(element, candidateKey, now = Date.now()) {
    let map = imageCandidatePermanentFailures.get(element);
    if (!map) {
        map = new Map();
        imageCandidatePermanentFailures.set(element, map);
    }
    map.set(candidateKey, now + IMAGE_ANALYSIS_RETRY_PERMANENT_RETENTION_MS);
}

/**
 * 失敗状態が無い大多数の画像では同一性を生成せず早期に false を返す。
 * @param {HTMLImageElement} img
 * @param {string} [sourceIdentity]
 * @param {number} [now]
 * @param {string} [targetKey]
 * @returns {boolean}
 */
function isImageAnalysisRetrySuppressed(img, sourceIdentity, now = Date.now(), targetKey) {
    if (!img) return false;
    if (!imageAnalysisRetryStates.has(img) &&
        (typeof imageAnalysisPersistentFailureCount === 'undefined' || imageAnalysisPersistentFailureCount === 0)) {
        return false;
    }
    const identity = sourceIdentity === undefined ? getImageSourceIdentity(img) : sourceIdentity;
    const key = targetKey === undefined ? getImageAnalysisTargetKey(img) : targetKey;
    return getImageAnalysisRetryDecision(img, identity, now, key).suppressed;
}

/**
 * 解析開始前のゲート判定。抑制中なら送信前にスキップし、満了時の再試行を予約する。
 * @param {HTMLImageElement} img
 * @param {string} sourceIdentity
 * @param {boolean} debugAllDetections
 * @returns {{skip: boolean, reason: string, wasResolvedBefore: boolean}}
 */
function getImageAnalysisPrecheck(img, sourceIdentity, debugAllDetections, knownTargetKey) {
    const targetKey = knownTargetKey !== undefined
        ? knownTargetKey
        : getImageAnalysisTargetKey(img);
    const now = Date.now();
    const retryDecision = getImageAnalysisRetryDecision(img, sourceIdentity, now, targetKey);
    if (retryDecision.suppressed) {
        const reason = retryDecision.permanent === true
            ? 'permanent-failure'
            : (retryDecision.hostCooldown === true ? 'host-cooldown' : 'retry-suppressed');
        return { skip: true, reason, wasResolvedBefore: false };
    }
    const persisted = !debugAllDetections
        ? getPersistedImageAnalysisState(sourceIdentity, now, targetKey)
        : null;
    if (persisted && persisted.state === 'confirmed-empty') {
        return { skip: true, reason: 'persisted-empty', wasResolvedBefore: false };
    }
    return {
        skip: false,
        reason: '',
        wasResolvedBefore: Boolean(persisted && persisted.state === 'resolved'),
    };
}

/**
 * background の失敗応答から、再試行の扱いを決める。
 * - hostCooldown / deferred: ホスト冷却中なので画像単位の回数は増やさず待つ
 * - retryable / 408・403・429・5xx: 一過性として短い backoff（タイマーなし）
 * - それ以外: 恒久失敗として自動再試行しない
 * @param {Object|null} failureResponse
 * @param {number} [now]
 * @returns {{transient: boolean, permanent: boolean, hostCooldownUntil: number}}
 */
function getImageAnalysisFailureOptions(failureResponse, now = Date.now()) {
    const options = { transient: false, permanent: false, hostCooldownUntil: 0 };
    if (!failureResponse || typeof failureResponse !== 'object') return options;
    const rawDiagnostics = Array.isArray(failureResponse.diagnostics)
        ? failureResponse.diagnostics[0]
        : failureResponse.diagnostics;
    const diagnostics = rawDiagnostics && typeof rawDiagnostics === 'object' ? rawDiagnostics : {};
    const retryAfterMs = Number.isFinite(failureResponse.retryAfterMs)
        ? failureResponse.retryAfterMs
        : (Number.isFinite(diagnostics.retryAfterMs) ? diagnostics.retryAfterMs : 0);
    if (failureResponse.hostCooldown === true || failureResponse.deferred === true) {
        const origin = typeof failureResponse.hostCooldownOrigin === 'string'
            ? failureResponse.hostCooldownOrigin
            : '';
        const generation = Number.isFinite(failureResponse.hostCooldownGeneration)
            ? Math.max(0, Math.floor(failureResponse.hostCooldownGeneration))
            : 0;
        const epoch = Number.isFinite(failureResponse.hostCooldownEpoch)
            ? Math.max(0, Math.floor(failureResponse.hostCooldownEpoch))
            : hostCooldownSyncEpoch;
        const currentGeneration = origin ? (hostCooldownGenerations.get(origin) || 0) : 0;
        if (epoch < hostCooldownSyncEpoch ||
            (origin && generation < currentGeneration)) {
            // 解除通知より前に作られた古い deferred 応答。新しい世代で再記録しない。
            options.skipRecording = true;
            return options;
        }
        const wait = Math.min(
            Math.max(1000, retryAfterMs || 30000),
            IMAGE_ANALYSIS_HOST_COOLDOWN_RETRY_AFTER_MAX_MS,
        );
        const absoluteUntil = Number.isFinite(failureResponse.hostCooldownUntil)
            ? Math.min(failureResponse.hostCooldownUntil, now + IMAGE_ANALYSIS_HOST_COOLDOWN_RETRY_AFTER_MAX_MS)
            : 0;
        options.hostCooldownUntil = absoluteUntil > now ? absoluteUntil : now + wait;
        options.hostCooldownOrigin = origin;
        options.hostCooldownGeneration = generation;
        options.hostCooldownEpoch = epoch;
        return options;
    }
    const status = Number.isInteger(failureResponse.status)
        ? failureResponse.status
        : (Number.isInteger(diagnostics.status) ? diagnostics.status : undefined);
    const errorType = typeof diagnostics.errorType === 'string' ? diagnostics.errorType : '';
    const category = typeof diagnostics.category === 'string' ? diagnostics.category : '';
    if (failureResponse.transient === true || diagnostics.category === 'cancelled' || errorType === 'abort') {
        options.transient = true;
        options.permanent = false;
        return options;
    }
    const explicitNonRetryable = failureResponse.retryable === false || diagnostics.retryable === false;
    const retryable = failureResponse.retryable === true ||
        diagnostics.retryable === true ||
        status === 408 || status === 403 || status === 429 ||
        (Number.isInteger(status) && status >= 500 && status <= 599) ||
        errorType === 'timeout' || errorType === 'network';
    if (retryable) {
        options.transient = true;
        return options;
    }
    const permanentCategory = ['parser', 'resource-limit', 'scanner-failure', 'representation-mismatch'].includes(category);
    const permanentStatus = Number.isInteger(status) && status >= 400 && status < 500 &&
        ![401, 403, 408, 425, 429].includes(status);
    if (explicitNonRetryable && (permanentCategory || permanentStatus)) {
        // 根拠のある恒久失敗だけを permanent にする。
        options.permanent = true;
        return options;
    }
    // 未知・分類不能な失敗は通常失敗（上限3回・保持10分）として扱う。
    return options;
}

/**
 * 候補ごとの失敗応答を集約する。候補間で失敗種別を上書きせず、
 * ホスト冷却 > 一過性 > 全候補が恒久失敗の順で採用する。
 * @param {Array<Object|null>} failures
 * @param {number} [now]
 * @returns {{transient: boolean, permanent: boolean, hostCooldownUntil: number}}
 */
function aggregateImageCandidateFailureOptions(failures, now = Date.now()) {
    const result = { transient: false, permanent: false, hostCooldownUntil: 0 };
    let count = 0;
    let permanentCount = 0;
    let transient = false;
    let hostOptions = null;
    for (const failure of failures || []) {
        if (!failure) continue;
        const options = getImageAnalysisFailureOptions(failure, now);
        if (options.skipRecording) continue;
        count += 1;
        if (options.hostCooldownUntil > 0 &&
            (!hostOptions || options.hostCooldownUntil > hostOptions.hostCooldownUntil)) {
            hostOptions = { ...options };
        }
        if (options.permanent) permanentCount += 1;
        if (options.transient) transient = true;
    }
    if (hostOptions) {
        return { ...result, ...hostOptions, transient: false, permanent: false };
    }
    if (transient) return { ...result, transient: true };
    if (count > 0 && permanentCount === count) return { ...result, permanent: true };
    return result;
}

/**
 * precheck を実行するか。キャッシュ結果の表示と debug の強制取得は
 * 失敗抑制より優先して解析へ進める。
 * @param {boolean} hasCachedCandidate
 * @param {boolean} debugAllDetections
 * @returns {boolean}
 */
function shouldRunImageAnalysisPrecheck(hasCachedCandidate, debugAllDetections = false) {
    return !hasCachedCandidate && !debugAllDetections;
}

function hasCachedImageTargetResult(targetUrl, debugAllDetections = false) {
    if (debugAllDetections) return false;
    const urls = Array.isArray(targetUrl) ? targetUrl : [targetUrl];
    return urls.some(url => typeof url === 'string' && contentMetadataCache.has(url));
}

/**
 * src/srcset 属性の変更が同じ画像の記述子変更か、別画像への差し替えかを判定する。
 * @param {HTMLImageElement} target
 * @param {boolean} sameSrc
 * @param {string|undefined} recordedIdentity
 * @returns {boolean}
 */
function isSameImageAfterSourceAttributeMutation(target, sameSrc, recordedIdentity) {
    if (sameSrc) return true;
    if (recordedIdentity === undefined) return false;
    return isSameImageIdentity(recordedIdentity, getImageSourceIdentity(target));
}

/**
 * <picture> の <source> 属性変更を解析済みの img に反映する。
 * @param {Element} target
 * @param {string} attributeName
 * @returns {boolean} 無効化が起きた場合 true
 */
function processSourceElementAttributeMutation(target, attributeName) {
    if (!target || target.tagName !== 'SOURCE') return false;
    if (!['srcset', 'media', 'sizes', 'type'].includes(attributeName)) return false;
    let picture = target.parentElement && target.parentElement.tagName === 'PICTURE'
        ? target.parentElement : null;
    if (!picture && typeof target.closest === 'function') picture = target.closest('picture');
    if (!picture || typeof picture.querySelector !== 'function') return false;
    const img = picture.querySelector('img');
    if (!img) return false;
    return invalidateChangedImageSource(img);
}

function recordImageAnalysisSuccess(identity, state, targetKey) {
    if (!identity) return;
    setPersistedImageAnalysisState(identity, state === 'resolved' ? 'resolved' : 'confirmed-empty', {
        targetKey: typeof targetKey === 'string' ? targetKey : '',
        updatedAt: Date.now(),
    });
}

/**
 * 手動スキャン・キャッシュクリア時に再試行抑制と保存済みスキップを解除する。
 */
function handleHostCooldownStartedNotification(request) {
    if (!request || typeof request !== 'object') return false;
    const host = typeof request.host === 'string' ? getCandidateOriginKey(request.host) : '';
    if (!host) return false;
    // 解除済みの古い開始通知を、現在の世代で書き戻さない。
    const requestEpoch = Number.isFinite(request.epoch) ? Math.floor(request.epoch) : hostCooldownSyncEpoch;
    const requestGeneration = Number.isFinite(request.generation) ? Math.floor(request.generation) : 0;
    if (requestEpoch < hostCooldownSyncEpoch) return false;
    if (requestGeneration < (hostCooldownGenerations.get(host) || 0)) return false;
    const hostClearedAt = hostCooldownClearedAt.get(host) || 0;
    const globalClearedAt = hostCooldownClearedAt.get('') || 0;
    const clearedAt = Math.max(hostClearedAt, globalClearedAt);
    if (Number.isFinite(request.startedAt) && clearedAt > 0 && request.startedAt < clearedAt) return false;
    hostCooldownStartedHosts.set(host, {
        cooldownUntil: Number.isFinite(request.cooldownUntil) ? request.cooldownUntil : 0,
        retryAfterMs: Number.isFinite(request.retryAfterMs) ? request.retryAfterMs : 0,
        status: Number.isInteger(request.status) ? request.status : undefined,
    });
    if (Number.isFinite(request.epoch)) {
        hostCooldownSyncEpoch = Math.max(hostCooldownSyncEpoch, Math.floor(request.epoch));
    }
    if (Number.isFinite(request.generation)) {
        hostCooldownGenerations.set(
            host,
            Math.max(hostCooldownGenerations.get(host) || 0, Math.floor(request.generation)),
        );
    }
    const until = Number.isFinite(request.cooldownUntil)
        ? request.cooldownUntil
        : (Number.isFinite(request.retryAfterMs) ? Date.now() + request.retryAfterMs : 0);
    if (!(until > Date.now())) return false;
    updateHostCooldownCache({
        hostCooldownUntil: until,
        hostCooldownOrigin: host,
        hostCooldownGeneration: hostCooldownGenerations.get(host) || 0,
        hostCooldownEpoch: hostCooldownSyncEpoch,
    }, Date.now());
    // 画面上に残り時間を出す（ui.js は必要になった時点で遅延注入する）。
    showHostCooldownNotice(host, Math.max(0, until - Date.now()));
    return true;
}

/**
 * ホスト冷却の残り時間をページ上に表示する。
 * @param {string} host
 * @param {number} retryAfterMs
 */
function hideHostCooldownNotice(host) {
    // UI がまだ読み込まれていないなら通知も無い。ここで遅延注入はしない。
    const safeHost = typeof host === 'string' ? host.replace(/^https?:\/\//i, '') : '';
    const origin = typeof host === 'string' && /^https?:\/\//i.test(host) ? host.toLowerCase() : '';
    try {
        if (typeof window !== 'undefined' && typeof window.hideHostCooldownNotice === 'function') {
            window.hideHostCooldownNotice(safeHost, origin ? { origin } : undefined);
        }
    } catch (_) { /* ignore */ }
}

function hideAllHostCooldownNotices() {
    try {
        if (typeof window !== 'undefined' && typeof window.hideHostCooldownNotice === 'function') {
            window.hideHostCooldownNotice();
        }
    } catch (_) { /* ignore */ }
}

function showHostCooldownNotice(host, retryAfterMs) {
    if (!host || !(retryAfterMs > 0)) return;
    const safeHost = String(host).replace(/^https?:\/\//i, '');
    const render = () => {
        try {
            // 遅延注入の間に冷却が解除・更新されている可能性があるため、
            // 表示直前に現在の残量を確認する。
            if (typeof hostCooldownStartedHosts === 'undefined' ||
                typeof hostCooldownStartedHosts.get !== 'function') return;
            const started = hostCooldownStartedHosts.get(host);
            const remaining = started && Number.isFinite(started.cooldownUntil)
                ? started.cooldownUntil - Date.now()
                : 0;
            if (!(remaining > 0)) return;
            if (typeof window.showHostCooldownNotice === 'function') {
                const origin = typeof host === 'string' && /^https?:\/\//i.test(host) ? host.toLowerCase() : '';
                window.showHostCooldownNotice(safeHost, remaining, origin ? { origin } : undefined);
            }
        } catch (_) { /* 表示できなくても解析は止めない */ }
    };
    try {
        if (typeof ensureLazyUiModule === 'function') {
            ensureLazyUiModule().then(render).catch(() => {});
            return;
        }
    } catch (_) { /* ignore */ }
    render();
}

function handleHostCooldownClearedNotification(request) {
    if (!request || typeof request !== 'object') return false;
    hostCooldownClearSeq += 1;
    const notifiedAt = Number.isFinite(request.notifiedAt) ? request.notifiedAt : 0;
    const isFreshEnough = updatedAt => !notifiedAt || !Number.isFinite(updatedAt) || updatedAt <= notifiedAt;
    if (Number.isFinite(request.epoch)) {
        hostCooldownSyncEpoch = Math.max(hostCooldownSyncEpoch, Math.floor(request.epoch));
    }
    const host = typeof request.host === 'string' && request.host
        ? getCandidateOriginKey(request.host)
        : '';
    const clearedAll = request.clearedAll === true || (!host && !Array.isArray(request.hosts));
    const hosts = new Set();
    if (host) hosts.add(host);
    if (Array.isArray(request.hosts)) {
        for (const item of request.hosts) {
            const origin = typeof item === 'string' ? getCandidateOriginKey(item) : '';
            if (origin) hosts.add(origin);
        }
    }
    const generations = new Map();
    if (host && Number.isFinite(request.generation)) {
        generations.set(host, Math.floor(request.generation));
    }
    if (Array.isArray(request.generations)) {
        for (const entry of request.generations) {
            if (!Array.isArray(entry) || entry.length !== 2) continue;
            const origin = typeof entry[0] === 'string' ? getCandidateOriginKey(entry[0]) : '';
            if (!origin || !Number.isFinite(entry[1])) continue;
            generations.set(origin, Math.max(generations.get(origin) || 0, Math.floor(entry[1])));
        }
    }
    for (const [origin, generation] of generations) {
        hostCooldownGenerations.set(
            origin,
            Math.max(hostCooldownGenerations.get(origin) || 0, generation),
        );
    }
    const clearTime = Number.isFinite(request.notifiedAt) ? request.notifiedAt : Date.now();
    for (const origin of hosts) hostCooldownClearedAt.set(origin, clearTime);
    while (hostCooldownClearedAt.size > 200) {
        const oldest = hostCooldownClearedAt.keys().next().value;
        if (oldest === undefined) break;
        hostCooldownClearedAt.delete(oldest);
    }
    if (clearedAll) {
        hostCooldownStartedHosts.clear();
        hostCooldownClearedAt.set('', clearTime);
        for (const [origin, entry] of Array.from(hostCooldownCache.entries())) {
            if (!entry || isFreshEnough(entry.updatedAt)) hostCooldownCache.delete(origin);
        }
        for (const [origin, generation] of generations) {
            hostCooldownClearedHosts.set(origin, generation);
        }
    } else {
        for (const origin of hosts) {
            hostCooldownStartedHosts.delete(origin);
            hostCooldownClearedAt.set(origin, clearTime);
            const entry = hostCooldownCache.get(origin);
            if (entry && !isFreshEnough(entry.updatedAt)) continue;
            hostCooldownCache.delete(origin);
            hostCooldownClearedHosts.set(origin, generations.get(origin) || (hostCooldownGenerations.get(origin) || 0));
        }
    }
    let changed = false;
    for (const value of imageAnalysisPersistentStates.values()) {
        if (!value || value.state !== 'failed' || !value.hostCooldownUntil) continue;
        const origin = value.hostCooldownOrigin || '';
        const currentGeneration = origin ? (hostCooldownGenerations.get(origin) || 0) : 0;
        const staleByEpoch = value.hostCooldownEpoch !== hostCooldownSyncEpoch;
        const staleByGeneration = Number.isFinite(value.hostCooldownGeneration) &&
            value.hostCooldownGeneration < currentGeneration;
        const matchesHost = clearedAll || hosts.has(origin);
        if ((matchesHost || staleByEpoch || staleByGeneration) &&
            (staleByEpoch || staleByGeneration || isFreshEnough(value.updatedAt))) {
            value.hostCooldownUntil = 0;
            value.hostCooldownOrigin = '';
            value.hostCooldownGeneration = currentGeneration;
            value.hostCooldownEpoch = hostCooldownSyncEpoch;
            changed = true;
        }
    }
    if (changed) schedulePersistImageAnalysisStates();
    // 解除されたホストの未解析要素を、可視範囲の自然契機へ戻す。
    if (clearedAll || hosts.size > 0) {
        try {
            reobserveCooledElementsAfterClear(hosts, clearedAll);
            if (clearedAll) hideAllHostCooldownNotices();
            else for (const origin of hosts) hideHostCooldownNotice(origin);
        } catch (_) { /* 再投入できなくても他へ影響させない */ }
    }
    return changed;
}

/**
 * 要素が冷却対象の origin に属するか。失敗記録の origin と候補 origin の両方を見る。
 * @param {Element} element
 * @param {Set<string>} hosts
 * @returns {boolean}
 */
function elementMatchesClearedHosts(element, hosts) {
    const retryStates = imageAnalysisRetryStates.get(element);
    if (retryStates && typeof retryStates.values === 'function') {
        for (const state of retryStates.values()) {
            if (state?.hostCooldownOrigin && hosts.has(state.hostCooldownOrigin)) return true;
        }
    }
    const origins = collectElementCandidateOrigins(element);
    for (const origin of origins) {
        if (hosts.has(origin)) return true;
    }
    return false;
}

/**
 * 要素が取り得る候補 origin（表示中 source・アダプター解決結果・動画候補）。
 * @param {Element} element
 * @returns {Set<string>}
 */
function collectElementCandidateOrigins(element) {
    const origins = new Set();
    const add = value => {
        if (typeof value !== 'string' || !value) return;
        const origin = getCandidateOriginKey(value);
        if (origin) origins.add(origin);
    };
    add(element?.currentSrc || element?.src || '');
    // 解決済みキャッシュだけを見る。ここでアダプターを呼ぶと、無関係な要素まで
    // API 照会などの副作用を起こすため、未解決要素は自然契機に任せる。
    add(videoSelectedSources.get(element) || '');
    return origins;
}

/**
 * 冷却解除後、未解析要素を可視範囲の observer へ戻す。
 * 直接 enqueue すると画面外要素が待機列を埋めるため、必ず observer の再登録を使う。
 * @param {Set<string>} hosts
 * @param {boolean} clearedAll
 */
function reobserveCooledElementsAfterClear(hosts, clearedAll) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return 0;
    let count = 0;
    const list = document.querySelectorAll('img, video');
    for (const element of list) {
        if (!element || element.isConnected === false) continue;
        if (processedImages.has(element)) continue;
        if (viewportAnalysisQueue.running?.has?.(element) || viewportAnalysisQueue.pending?.has?.(element)) continue;
        if (runningVideoAnalyses.has(element) || pendingVideoAnalyses.has(element)) continue;
        if (!clearedAll && !elementMatchesClearedHosts(element, hosts)) continue;
        // 解決済みキャッシュを優先し、未選択のポスターだけアダプター判定を使う。
        // ここへ来る要素は既に解除対象と一致したものに限られる。
        const isVideo = element.tagName === 'VIDEO' ||
            videoSelectedSources.has(element) ||
            (element.tagName === 'IMG' && typeof isVideoLinkedThumbnail === 'function' && isVideoLinkedThumbnail(element));
        const observer = isVideo ? videoMetadataIntersectionObserver : viewportAnalysisQueue.observer;
        if (!observer || typeof observer.unobserve !== 'function' || typeof observer.observe !== 'function') continue;
        try {
            observer.unobserve(element);
            observer.observe(element);
            count += 1;
        } catch (_) { /* 個別要素の失敗は他へ広げない */ }
    }
    return count;
}

function clearAllImageAnalysisFailures() {
    hostCooldownSyncEpoch += 1;
    hostCooldownClearSeq += 1;
    hostCooldownClearedHosts.clear();
    imageAnalysisRetryStates = new WeakMap();
    imageCandidatePermanentFailures = new WeakMap();
    hostCooldownCache.clear();
    imageAnalysisPersistentStates.clear();
    imageAnalysisPersistentIdentityIndex.clear();
    imageAnalysisPersistentParsedIdentities.clear();
    imageAnalysisPersistentFailureCount = 0;
    try {
        if (typeof chrome !== 'undefined' && chrome?.runtime?.sendMessage) {
            chrome.runtime.sendMessage({ action: 'clearHostCooldown' }, () => { void chrome.runtime.lastError; });
        }
    } catch (_) { /* 背景への通知失敗は解析を止めない */ }
    if (typeof processedImages !== 'undefined') {
        for (const [element, value] of Array.from(processedImages.entries())) {
            if (value !== null) continue;
            if (typeof viewportAnalysisQueue !== 'undefined' && viewportAnalysisQueue?.running?.has?.(element)) continue;
            processedImages.delete(element);
            if (typeof imageAnalyzedSources !== 'undefined') imageAnalyzedSources.delete(element);
        }
    }
    schedulePersistImageAnalysisStates();
}

function getImageDiagnosticId(img) {
    if (!imageDiagnosticIds.has(img)) {
        nextImageDiagnosticId += 1;
        imageDiagnosticIds.set(img, nextImageDiagnosticId);
    }
    return imageDiagnosticIds.get(img);
}

/**
 * この解析が画像の現在の解析か。
 * 見切られた旧解析の遅れた応答が、再開した解析の共有マーカー
 * （実行中リクエスト・対象 URL の登録）を消さないための判定。
 * @param {HTMLImageElement} img
 * @param {number} runId
 * @returns {boolean}
 */
function isCurrentImageAnalysisRun(img, runId) {
    return imageAnalysisRunIds.get(img) === runId;
}

function beginImageAnalysisRun(img) {
    nextImageAnalysisRunId += 1;
    imageAnalysisRunIds.set(img, nextImageAnalysisRunId);
    return nextImageAnalysisRunId;
}

function getSafeUrlId(url) {
    if (typeof url !== 'string' || url.length === 0) return undefined;
    let hashA = 2166136261;
    let hashB = 0x9e3779b9;
    for (let i = 0; i < url.length; i += 1) {
        const code = url.charCodeAt(i);
        hashA = Math.imul(hashA ^ code, 16777619);
        hashB = Math.imul(hashB ^ code, 2246822519);
    }
    return `${(hashA >>> 0).toString(16).padStart(8, '0')}${(hashB >>> 0).toString(16).padStart(8, '0')}`;
}

function logImageDiagnostic(event, img, details = {}) {
    if (window.settings?.debugMode !== true || !img) return;
    const imageIndex = Array.prototype.indexOf.call(document.images, img);
    const diagnostic = {
        category: 'scanner',
        phase: 'content',
        event,
        imageId: getImageDiagnosticId(img),
        ...(imageAnalysisRunIds.has(img) ? { runId: imageAnalysisRunIds.get(img) } : {}),
        ...(imageIndex >= 0 ? { imageIndex } : {}),
        urlId: getSafeUrlId(img.currentSrc || img.src),
        ...(Number.isSafeInteger(img.naturalWidth) ? { width: img.naturalWidth } : {}),
        ...(Number.isSafeInteger(img.naturalHeight) ? { height: img.naturalHeight } : {}),
        ...details,
    };
    debugLog(diagnostic);

    // Service Worker の DevTools から content script の画像処理も追えるようにする。
    // background 側でも allowlist による再検査を行い、URLや任意文字列は転送しない。
    try {
        const pendingMessage = browserAPI.runtime.sendMessage({
            action: 'contentDiagnostic',
            diagnostic,
        });
        if (pendingMessage && typeof pendingMessage.catch === 'function') {
            pendingMessage.catch(() => {});
        }
    } catch (_) {
        // 診断ログの転送失敗は画像解析に影響させない。
    }
}

// --- サイト別アダプター (互換性のためグローバルな SiteAdapters を使用) ---
// adapters.js に分離されました。

/**
 * 解析中URLの登録簿。取り消し時に background へ通知するために使う。
 * @type {WeakMap<HTMLImageElement, string>}
 */
const activeAnalysisUrls = new WeakMap();
const activeImageRequests = new WeakSet();

/**
 * 取り消し済み画像。URL候補の順次試行を打ち切るために使う。
 * @type {WeakSet<HTMLImageElement>}
 */
const cancelledAnalyses = new WeakSet();

/**
 * cancel通知を同一解析につき一度だけ送るための状態。
 * @type {WeakSet<HTMLImageElement>}
 */
const cancelNotificationsSent = new WeakSet();

/**
 * 実行中の解析を background へ取り消し通知する
 * @param {HTMLImageElement} img - 対象画像
 */
function cancelActiveAnalysis(img, reason = 'viewport-exit') {
    const url = activeAnalysisUrls.get(img);
    const activeRequest = activeImageRequests.has(img);
    logImageDiagnostic('cancel', img, {
        reason,
        activeRequest,
        processed: processedImages.has(img),
        ...(url ? { urlId: getSafeUrlId(url) } : {}),
    });
    // viewport退出時に応答待ちでない処理まで無効化すると、完了結果を捨てて再解析を招く。
    // 実リクエストがない場合は状態を変えず、DOM削除時の後始末は呼び出し元に任せる。
    if (!activeRequest || !url) return;
    cancelledAnalyses.add(img);
    // 取り消し直後から再度viewport判定を受けられるようmarkerを除去する。
    processedImages.delete(img);
    imageAnalyzedSources.delete(img);
    if (!url || cancelNotificationsSent.has(img)) return;
    cancelNotificationsSent.add(img);
    debugLog('[AI Meta Viewer] Cancelling in-flight analysis:', url.substring(0, 80));
    sendMessageToBrave({ action: 'cancelImageMetadata', imageUrl: url }).catch(() => {
        // 取り消し通知の失敗は解析結果に影響しない
    });
}

/**
 * 解析の取り消し状態を解除する
 * @param {HTMLImageElement} img - 対象画像
 */
function clearActiveAnalysis(img) {
    activeAnalysisUrls.delete(img);
    cancelledAnalyses.delete(img);
    cancelNotificationsSent.delete(img);
}

/**
 * 解析中のバッジを出すか。
 *
 * 既定は Pixiv とローカルファイルだけ。加えて、サイトアダプターが原本を解決した
 * 画像（＝この拡張が解析対象として扱っている画像）も同じように知らせる。原本の
 * 解決結果がキャッシュに残っているかどうかで表示が変わると、同じページを開き
 * 直しただけで反応が無いように見えてしまうため。
 * @param {{isPixiv: boolean, isLocalFile: boolean, isLinkedImage: boolean}} flags
 * @param {Object} settings
 * @returns {boolean}
 */
function shouldShowAnalyzingBadge(flags, settings) {
    if (settings && settings.analyzeEverywhere === true) return true;
    if (!flags) return false;
    return flags.isPixiv === true || flags.isLocalFile === true || flags.isLinkedImage === true;
}

/**
 * 画像のメタデータを確認する
 * @param {HTMLImageElement} img - 対象画像要素
 * @param {Object} [requestOptions] - 解析要求のオプション
 * @param {string} [requestOptions.action] - background へ送る action。優先度を表す
 */
async function checkImageMetadata(img, requestOptions = {}) {
    const fetchAction = requestOptions.action || 'fetchImageMetadata';
    const getImageSource = () => getCurrentImageSource(img);
    debugLog('[AI Meta Viewer] checkImageMetadata() called for:', getImageSource());

    // 拡張機能のコンテキストが無効化されている場合は処理を停止
    if (!isExtensionContextValid()) {
        logImageDiagnostic('analysis-skip', img, { reason: 'context-invalid' });
        debugLog({ category: 'message', phase: 'content', errorType: 'unknown', retryable: false });
        return;
    }
    if (typeof waitForImageAnalysisPersistentStates === 'function') {
        await waitForImageAnalysisPersistentStates();
    }

    if (isVideoLinkedThumbnail(img)) {
        // 動画リンクのサムネイルは動画URL側を解析し、画像bytesとの二重表示を避ける。
        videoCandidateSeam.request(img);
        if (processedImages.get(img)?.badge?._mediaType === 'image') removeBadge(img);
        processedImages.delete(img);
        return;
    }

    // 新しい解析要求では、過去のcancel markerを再利用しない。
    cancelledAnalyses.delete(img);

    // 重複チェック
    if (processedImages.has(img)) {
        logImageDiagnostic('check-skipped', img, { reason: 'processed-marker', processed: true });
        debugLog(`[AI Meta Viewer] Image already processed, skipping: ${getImageSource().substring(0, 60)}...`);
        return;
    }

    debugLog(`[AI Meta Viewer] checkImageMetadata called for: ${getImageSource().substring(0, 60)}...`);

    const src = getImageSource();
    const debugAllDetections = settings.debugAllDetections === true || settings.debugForceFullFetch === true;
    if (!src) {
        logImageDiagnostic('analysis-skip', img, { reason: 'no-src' });
        debugLog('[AI Meta Viewer] No src, skipping');
        return;
    }
    const sourceIdentity = getImageSourceIdentity(img);
    const analysisTargetKey = getImageAnalysisTargetKey(img);
    const hasSourceChanged = () =>
        !isSameImageIdentity(sourceIdentity, getImageSourceIdentity(img)) ||
        getImageAnalysisTargetKey(img) !== analysisTargetKey;

    // ターゲットURLの解決（アダプター → 汎用の親リンク → 未解決サムネイル除外）
    const resolution = resolveImageAnalysisTarget(img, src, debugAllDetections);
    if (resolution.skip) {
        logImageDiagnostic('analysis-skip', img, { reason: resolution.skipReason || 'site-excluded' });
        if (resolution.skipReason === 'adapter-pending') {
            debugLog('[AI Meta Viewer] Adapter result is still pending:', src.substring(0, 80));
        } else if (resolution.skipReason === 'thumbnail-unresolved') {
            debugLog('[AI Meta Viewer] Unresolved thumbnail skipped instead of analyzing preview bytes:', {
                src: src.substring(0, 80)
            });
        } else {
            debugLog('[AI Meta Viewer] Image is excluded by site adapter:', src.substring(0, 80));
        }
        return;
    }
    const targetUrl = resolution.targetUrl;
    const isLinkedImage = resolution.isLinkedImage;
    const adapterIgnoresSizeLimits = resolution.adapterIgnoresSizeLimits;
    const adapterSkipsAnimatedWebp = resolution.adapterSkipsAnimatedWebp;
    const adapterStopsOnConfirmedEmpty = resolution.adapterStopsOnConfirmedEmpty;
    const adapterRequestIntervalMs = resolution.adapterRequestIntervalMs;

    if (!isLinkedImage) {
        debugLog('[AI Meta Viewer] No adapter resolved URL for:', src.substring(0, 80));
    }

    // サイズチェック
    const actualWidth = img.naturalWidth || img.width;
    const actualHeight = img.naturalHeight || img.height;
    const pixelCount = actualWidth * actualHeight;

    // Pixiv判定
    const isPixiv = window.location.hostname.includes('pixiv.net');
    const isDiscord = window.location.hostname.includes('discord.com');

    // サイズによる除外判定
    let isTooSmall = false;

    // リンク画像でない場合（直接表示など）は、設定された最小画素数でチェック
    if (!debugAllDetections && !adapterIgnoresSizeLimits && !isLinkedImage && pixelCount < settings.minPixelCount) {
        isTooSmall = true;
    }

    // リンク画像の場合でも、設定された最小サイズ未満は除外（デフォルト200x200）。
    // ただしアダプターが「サムネイルが入口」と宣言しているサイトは下限を外す。
    if (!debugAllDetections && !adapterIgnoresSizeLimits && isLinkedImage &&
        (actualWidth < settings.minImageSize || actualHeight < settings.minImageSize)) {
        isTooSmall = true;
    }

    // PixivやDiscordの場合は、サムネイルが小さくてもオリジナル画像にメタデータがある可能性が高いため、
    // アダプターで解決できた（isLinkedImage === true）場合のみサイズ制限を無視する
    if (isLinkedImage && (isPixiv || isDiscord)) {
        isTooSmall = false;
    }

    // [Discord専用: ユーザーアイコン対策]
    // リンク解決の有無に関わらず、表示サイズが極端に小さいものやAvatar画像は除外する
    if (!debugAllDetections && isDiscord) {
        const displayWidth = img.width || img.clientWidth || actualWidth;
        const displayHeight = img.height || img.clientHeight || actualHeight;

        // 表示サイズが80x80以下のもの、またはURLがアバターのものは強制的に除外
        if ((displayWidth <= 80 && displayHeight <= 80) || (src && src.includes('/avatars/'))) {
            isTooSmall = true;
        }
    }

    if (!debugAllDetections && isTooSmall) {
        logImageDiagnostic('analysis-skip', img, { reason: 'too-small' });
        debugLog('[AI Meta Viewer] Image too small, skipping:', {
            src: src.substring(0, 80),
            actualWidth,
            actualHeight,
            pixelCount,
            isLinkedImage
        });
        // 処理済みフラグを削除（画像読み込み後にサイズが確定してから再試行させるため）
        processedImages.delete(img);
        imageAnalyzedSources.delete(img);
        return;
    }

    // 候補キャッシュがあれば、失敗抑制中でもキャッシュ結果を表示するため precheck を迂回する。
    const hasCachedCandidate = hasCachedImageTargetResult(targetUrl, debugAllDetections);
    const precheck = shouldRunImageAnalysisPrecheck(hasCachedCandidate, debugAllDetections)
        ? getImageAnalysisPrecheck(img, sourceIdentity, debugAllDetections, analysisTargetKey)
        : { skip: false, reason: '', wasResolvedBefore: false };
    if (precheck.skip) {
        if (precheck.reason === 'persisted-empty') {
            // 同じタブで content script が入れ替わっても、確定済みの結果は再解析しない。
            processedImages.set(img, null);
            imageAnalyzedSources.set(img, sourceIdentity);
            logImageDiagnostic('analysis-skip', img, { reason: 'persisted-empty' });
            debugLog('[AI Meta Viewer] Skipping re-analysis for persisted empty image:', { reason: 'persisted-empty' });
        } else {
            const reason = precheck.reason || 'retry-suppressed';
            logImageDiagnostic('analysis-skip', img, { reason });
            debugLog('[AI Meta Viewer] Retry suppressed for failed image:', { reason });
        }
        return;
    }
    const wasResolvedBefore = precheck.wasResolvedBefore;
    // debug の強制取得はサイズ・キャッシュと同じく入口ゲートも迂回する（background の冷却は維持）。
    if (!hasUsableHostCooldownCandidate(targetUrl, debugAllDetections, Date.now())) {
        logImageDiagnostic('analysis-skip', img, { reason: 'host-cooldown' });
        debugLog('[AI Meta Viewer] Host cooldown still active; skipping analysis:', { reason: 'host-cooldown' });
        return;
    }

    // 処理済みフラグを立てる（重複チェック防止）
    // 注意: 処理中であることを示すマーカーを設定
    // 実際のバッジデータは addBadgeToImage() で設定される。
    // 解析中の等価な srcset 属性変更でも同一性を保てるよう記録は残す。
    imageAnalyzedSources.set(img, sourceIdentity);
    processedImages.set(img, null);
    const runId = beginImageAnalysisRun(img);
    logImageDiagnostic('analysis-start', img, { runId, processed: true });

    const isLocalFile = targetUrl && (Array.isArray(targetUrl) ? targetUrl[0] : targetUrl).startsWith('file://');
    const shouldShowBadge = shouldShowAnalyzingBadge({ isPixiv, isLocalFile, isLinkedImage }, settings);

    // 保留表示が出ていれば、そのバッジを解析中の表示として引き継ぐ
    // （消えてから出し直すまでの無表示を作らない）。引き継いだバッジは
    // この解析の状態として登録し、完了時に片付けられるようにする。
    const analyzingBadgeState = createAnalyzingBadgeStateForRun(
        img,
        runId,
        takePendingAnalyzingBadge(img),
        (target, state) => imageAnalyzingBadgeStates.set(target, state),
    );
    const scheduleAnalyzingBadge = () => {
        // 以前に解析済みの画像は、背景キャッシュからの復元中に Analyzing を出さない。
        if (analyzingBadgeState.badge || analyzingBadgeState.timer !== null || !shouldShowBadge || !settings.showAnalyzingBadge || wasResolvedBefore) return;
        imageAnalyzingBadgeStates.set(img, analyzingBadgeState);
        analyzingBadgeState.timer = setTimeout(() => {
            analyzingBadgeState.timer = null;
            if (cancelledAnalyses.has(img) || imageAnalysisRunIds.get(img) !== runId || hasSourceChanged()) return;
            logImageDiagnostic('badge-show', img);
            analyzingBadgeState.badge = addAnalyzingBadge(img);
        }, ANALYZING_BADGE_DELAY_MS);
    };

    let analysisOutcome = null;
    let metadata = null;
    let successUrl = null;
    let failureResponse = null;
    let failureTransient = false;
    let sawConfirmedEmpty = false;
    const candidateFailureResponses = [];
    // Level 2（強制フル取得）の応答か。バッジの色分けに使う。
    let fullFetchResult = false;
    // バッジ化は応答そのものを共通ヘルパーへ渡す。
    let resolvedResponse = null;
    // 応答の分類はバッジ側の共通規則を使う（経路ごとに複製しない）。
    const classifyResponse = classifyMetadataResponse;

    try {
        // targetUrl が配列の場合（Pixivのサムネイルなど）、順次試行
        const urlsToTry = Array.isArray(targetUrl) ? targetUrl : [targetUrl];
        const cooledCandidateOrigins = new Set();

        for (const [candidateIndex, url] of urlsToTry.entries()) {
            // 画面外へ出て取り消された場合は残りの候補を試行しない
            if (cancelledAnalyses.has(img)) {
                debugLog('[AI Meta Viewer] Analysis cancelled, stopping candidate loop:', url.substring(0, 80));
                analysisOutcome = 'cancelled';
                failureResponse = { success: false, diagnostics: { category: 'cancelled', phase: 'content' } };
                break;
            }
            const candidateOrigin = getCandidateOriginKey(url);

            // キャッシュチェック（冷却中・恒久失敗履歴より優先して表示する）
            if (!debugAllDetections && contentMetadataCache.has(url)) {
                const cachedMetadata = contentMetadataCache.get(url);
                logImageDiagnostic('cache-hit', img, {
                    candidateIndex,
                    urlId: getSafeUrlId(url),
                    cacheState: cachedMetadata && Object.keys(cachedMetadata).length > 0
                        ? 'hit-positive'
                        : 'hit-empty',
                });
                // 署名プローブの候補は中身が空でも「表示あり」として扱う。
                if (cachedMetadata && (Object.keys(cachedMetadata).length > 0 ||
                    cachedMetadata.stealthCandidate === true)) {
                    metadata = cachedMetadata;
                    successUrl = url;
                    analysisOutcome = 'resolved';
                    break;
                }
                if (!debugAllDetections && shouldStopCachedCandidateSearch(cachedMetadata, adapterStopsOnConfirmedEmpty)) {
                    analysisOutcome = 'confirmed-empty';
                    sawConfirmedEmpty = true;
                    break;
                }
                continue;
            }
            const candidateKey = getCandidateFailureKey(url);
            if (isImageCandidatePermanentlyFailed(img, candidateKey)) continue;
            if (isCooledCandidateUrl(url, cooledCandidateOrigins)) continue;
            const cooledDecision = debugAllDetections
                ? { skip: false, origin: candidateOrigin, failure: null }
                : getCooledCandidateDecision(url, cooledCandidateOrigins, Date.now());
            if (cooledDecision.skip) {
                if (cooledDecision.failure) {
                    failureResponse = cooledDecision.failure;
                    candidateFailureResponses.push(cooledDecision.failure);
                    logImageDiagnostic('analysis-skip', img, {
                        reason: 'host-cooldown',
                        candidateIndex,
                        urlId: getSafeUrlId(url),
                    });
                }
                continue;
            }
            logImageDiagnostic('cache-miss', img, {
                candidateIndex,
                urlId: getSafeUrlId(url),
                cacheState: 'miss',
            });

            // メッセージペイロードの準備
            // 優先度は action で表現し、fetchImageMetadata の契約へ項目を追加しない
            const message = {
                action: fetchAction,
                imageUrl: url,
                ...(adapterSkipsAnimatedWebp ? { skipAnimatedWebp: true } : {}),
                ...(adapterRequestIntervalMs > 0 ? { requestIntervalMs: adapterRequestIntervalMs } : {}),
            };

            // ローカルファイル (file://) の場合
            // content.js からの fetch/XHR はセキュリティ制限で失敗するため、
            // background.js に直接任せる (Chromeの設定で許可されている場合のみ成功する)
            if (url.startsWith('file://')) {
                debugLog('[AI Meta Viewer] Local file detected, delegating fetch to background script:', url);
            }

            // Background Service Workerにメタデータ取得をリクエスト
            try {
                // 取り消し通知で対象URLを特定できるよう登録しておく
                activeAnalysisUrls.set(img, url);
                activeImageRequests.add(img);
                // background の永続キャッシュヒットで短時間に返る場合は、Analyzingを表示しない。
                scheduleAnalyzingBadge();
                logImageDiagnostic('request-start', img, {
                    candidateIndex,
                    urlId: getSafeUrlId(url),
                    activeRequest: true,
                });
                const response = await sendMessageToBrave(message);
                // 再開した解析が同じ画像を登録している場合は消さない。
                if (isCurrentImageAnalysisRun(img, runId)) activeImageRequests.delete(img);

                const responseState = classifyResponse(response);
                logImageDiagnostic('response', img, {
                    candidateIndex,
                    urlId: getSafeUrlId(url),
                    analysisOutcome: responseState,
                    activeRequest: false,
                });
                // 見切られた解析の遅延応答は、表示を巻き戻さない（バッジ・
                // キャッシュには触れず、未確定のまま次回へ回す）。
                if (requestOptions.guard && requestOptions.guard.abandoned === true) {
                    analysisOutcome = 'cancelled';
                    logImageDiagnostic('analysis-cancelled', img, { reason: 'abandoned' });
                    break;
                }
                if (responseState === 'resolved') {
                    metadata = response.metadata;
                    resolvedResponse = response;
                    fullFetchResult = response.fullFetch === true;
                    if (debugAllDetections && response.debug && metadata && typeof metadata === 'object' &&
                        metadata.__debugDetection === undefined) {
                        metadata.__debugDetection = response.debug;
                    }
                    if (!debugAllDetections) {
                        // 候補（画素 LSB の署名のみ）は空のメタデータでも
                        // ページ内キャッシュで「あり」として覚える（PR前 1b）。
                        if (response?.stealthCandidate === true && metadata && typeof metadata === 'object') {
                            Object.defineProperty(metadata, 'stealthCandidate', {
                                value: true,
                                enumerable: false,
                                configurable: true,
                            });
                            // 署名の種別と、前回の復号結果（partial / undecodable）も
                            // モーダルへ渡す（再訪時も状態を出せるようにする）。
                            for (const [field, value] of [
                                ['stealthSignature', response.stealthSignature],
                                ['stealthMode', response.stealthMode],
                                ['stealthState', response.stealthState],
                            ]) {
                                if (typeof value === 'string' && value) {
                                    Object.defineProperty(metadata, field, {
                                        value,
                                        enumerable: false,
                                        configurable: true,
                                    });
                                }
                            }
                        }
                        contentMetadataCache.set(url, metadata);
                    }
                    successUrl = url;
                    analysisOutcome = 'resolved';
                    break; // 成功したらループを抜ける
                }
                if (responseState === 'confirmed-empty') {
                    // 完了確認済みの空結果だけを候補の empty として扱う。
                    const stopCandidateSearch = shouldStopCandidateSearchAfterResponse(
                        responseState, response, adapterStopsOnConfirmedEmpty);
                    if (!debugAllDetections) {
                        const emptyEntry = {};
                        Object.defineProperty(emptyEntry, 'stopCandidateSearch', {
                            value: stopCandidateSearch,
                            enumerable: false,
                            configurable: false,
                        });
                        contentMetadataCache.set(url, emptyEntry);
                    }
                    analysisOutcome = 'confirmed-empty';
                    sawConfirmedEmpty = true;
                    if (stopCandidateSearch) break;
                    continue;
                }

                // unresolved/failure は empty へ降格させず、候補が残る場合だけ次を試行する。
                failureTransient = response?.transient === true;
                const candidateFailure = response && typeof response === 'object'
                    ? { ...response, success: false, analysisState: responseState }
                    : {
                        success: false,
                        analysisState: responseState,
                        diagnostics: { category: 'response-contract', phase: 'content' }
                    };
                failureResponse = candidateFailure;
                candidateFailureResponses.push(candidateFailure);
                const candidateOptions = getImageAnalysisFailureOptions(candidateFailure, Date.now());
                if (candidateOptions.permanent === true && !candidateOptions.skipRecording) {
                    markImageCandidatePermanentlyFailed(img, candidateKey);
                }
                // 冷却中ホストの候補は飛ばすが、別ホストの候補は試す。
                if (response && (response.hostCooldown === true || response.deferred === true)) {
                    // 他候補が確定しても冷却を記憶する（同ホストの新規画像を入口で止める）。
                    noteCandidateHostCooldown(candidateOptions, cooledCandidateOrigins, candidateOrigin, Date.now());
                }
            } catch (e) {
                if (isCurrentImageAnalysisRun(img, runId)) activeImageRequests.delete(img);
                const isTransientMessageFailure = isTransientExtensionContextError(e);
                failureTransient = isTransientMessageFailure;
                const candidateFailure = {
                    success: false,
                    transient: isTransientMessageFailure,
                    diagnostics: {
                        category: 'message',
                        phase: 'content',
                        errorType: 'unknown',
                        ...(isTransientMessageFailure ? { retryable: true } : {})
                    }
                };
                failureResponse = candidateFailure;
                candidateFailureResponses.push(candidateFailure);
                // 拡張機能切断時は候補URLを続けて試行せず、失敗として終了する。
                if (isTransientMessageFailure) break;
            }
        }

        if (cancelledAnalyses.has(img)) {
            analysisOutcome = 'cancelled';
            return;
        }

        // Aの取得結果はURLキャッシュへ残し、再利用要素のBには表示しない。
        // キュー完了後にIntersectionObserverを張り直して、現在のsourceを解析する。
        if (hasSourceChanged()) {
            analysisOutcome = 'source-changed';
            const isCurrentRun = imageAnalysisRunIds.get(img) === runId;
            if (isCurrentRun) {
                processedImages.delete(img);
                clearImageAnalyzingBadge(img, runId);
                removeBadge(img);
                if (viewportAnalysisQueue.running.has(img)) imageSourceRechecks.add(img);
            }
            logImageDiagnostic('stale-result', img, {
                runId,
                reason: 'src-change',
                sameSrc: false,
                processed: processedImages.has(img),
                activeRequest: activeImageRequests.has(img),
            });
            return;
        }

        const resolvedOutcome = resolveImageAnalysisOutcome({
            analysisOutcome,
            failureResponse,
            sawConfirmedEmpty,
            candidateFailureResponses,
        });
        analysisOutcome = resolvedOutcome.outcome;
        failureResponse = resolvedOutcome.failureResponse;
        if (analysisOutcome === 'failure') {
            if (failureResponse && failureResponse.transient !== true) {
                logContentAnalysisFailure(failureResponse);
            }
            return;
        }

        // 取り消し後に到着した応答を結果として確定させない。
        // cancelActiveAnalysis() がmarkerを削除しているため、再表示時に再解析できる。
        if (cancelledAnalyses.has(img)) {
            analysisOutcome = 'cancelled';
            return;
        }

        // --- メタデータフィルタリング (除外判定) ---

        if (analysisOutcome === 'resolved') {
            if (!debugAllDetections) {
                // 1. キーによる除外 (Ignored Metadata Keys)
                if (settings.ignoredMetadataKeys && Array.isArray(settings.ignoredMetadataKeys) && settings.ignoredMetadataKeys.length > 0) {
                    const hasIgnoredKey = Object.keys(metadata).some(key =>
                        settings.ignoredMetadataKeys.includes(key)
                    );

                    if (hasIgnoredKey) {
                        if (settings.debugMode) {
                            debugLog('[AI Meta Viewer] Ignored image due to ignored metadata key');
                        }
                        removeBadge(img); // バッジがあれば削除
                        return;
                    }
                }

                // 2. ソフトウェア名による除外 (Ignored Software)
                if (metadata['Software'] && settings.ignoredSoftware && Array.isArray(settings.ignoredSoftware) && settings.ignoredSoftware.length > 0) {
                    const software = metadata['Software'];
                    const isIgnoredSoftware = settings.ignoredSoftware.some(s => software.includes(s));

                    if (isIgnoredSoftware) {
                        if (settings.debugMode) {
                            debugLog('[AI Meta Viewer] Ignored software:', software);
                        }
                        removeBadge(img); // バッジがあれば削除
                        return;
                    }
                }
            }

            // バッジを追加（Level 2 のフル取得はバッジの色を変えて区別する）。
            if (resolvedResponse) {
                applyMetadataResultToBadge(img, { ...resolvedResponse, metadata }, {
                    kind: 'image',
                    originalUrl: successUrl || src,
                });
            } else {
                // 応答を控えていない経路（再解析の再利用）は従来どおり直接付ける。
                addBadgeToImage(img, metadata, successUrl || src, { fullFetch: fullFetchResult });
            }
        } else {
            // confirmed-emptyだけを通常のメタデータなし経路へ渡す。
            debugLog('[AI Meta Viewer] No metadata found, removing badge if exists:', {
                src: src.substring(0, 80),
                targetUrl: Array.isArray(targetUrl) ? targetUrl.map(u => u.substring(0, 80)) : targetUrl.substring(0, 80),
                urlsToTry: urlsToTry.length
            });
            removeBadge(img);
        }

    } catch (error) {
        analysisOutcome = 'failure';
        logContentAnalysisFailure({
            success: false,
            diagnostics: {
                category: 'content',
                phase: 'content',
                errorType: 'unknown'
            }
        });

        // エラー通知が有効な場合
        if (settings.errorNotification) {
            // 簡易的な通知（実際にはUIに表示する方が良いが、ここではコンソールのみ）
            // 必要に応じてトースト通知などを実装
        }
    } finally {
        clearImageAnalyzingBadge(img, runId);
        if (imageAnalysisRunIds.get(img) === runId) {
            if (analysisOutcome !== 'resolved' && analysisOutcome !== 'confirmed-empty') {
                // failure/unresolved/cancel は成功 marker を残さず再試行可能にする。
                // failure は再試行抑制の状態を記録し、画面の出入りだけで
                // 無制限に再試行されないようにする。
                processedImages.delete(img);
                imageAnalyzedSources.delete(img);
                if (analysisOutcome === 'failure') {
                    const failureOptions = aggregateImageCandidateFailureOptions(
                        candidateFailureResponses.length > 0 ? candidateFailureResponses : [failureResponse],
                        Date.now(),
                    );
                    if (failureTransient) {
                        failureOptions.transient = true;
                        failureOptions.permanent = false;
                        failureOptions.hostCooldownUntil = 0;
                    }
                    failureOptions.targetKey = analysisTargetKey;
                    if (failureOptions.skipRecording !== true) {
                        recordImageAnalysisFailure(img, sourceIdentity, Date.now(), failureOptions);
                    }
                }
            } else {
                const finalIdentity = getImageSourceIdentity(img);
                clearImageAnalysisFailure(img, finalIdentity, analysisTargetKey);
                clearImageCandidateFailures(img);
                recordImageAnalysisSuccess(finalIdentity, analysisOutcome, analysisTargetKey);
                if (processedImages.has(img)) {
                    imageAnalyzedSources.set(img, finalIdentity);
                }
            }
            clearActiveAnalysis(img);
        }
        logImageDiagnostic('analysis-complete', img, {
            analysisOutcome: analysisOutcome || 'failure',
            processed: processedImages.has(img),
            activeRequest: activeImageRequests.has(img),
        });
    }
}

/**
 * failure応答から許可された診断項目だけをdebugログへ出力する。
 * 内部error、payload、bytes、署名、ローカルpathは記録しない。
 */
function logContentAnalysisFailure(response) {
    if (typeof window !== 'undefined' && window.settings?.debugMode !== true) return;
    if (response?.transient === true) return;

    const diagnostics = Array.isArray(response?.diagnostics)
        ? response.diagnostics[0]
        : response?.diagnostics;
    const source = diagnostics && typeof diagnostics === 'object' ? diagnostics : response || {};
    const safeDiagnostics = {};
    const allowedKeys = ['category', 'phase', 'status', 'bodyPresent', 'errorType', 'scannerStatus', 'retryable'];
    for (const key of allowedKeys) {
        const value = source[key] ?? response?.[key];
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            safeDiagnostics[key] = value;
        }
    }
    debugLog('[AI Meta Viewer] Metadata analysis failed:', safeDiagnostics);
}


/**
 * サイト別のアダプターからターゲットを取得してメタデータをチェック
 */
function observeSiteSpecificElements() {
    // Civitai の deepScan は adapters.js 側に移した。Civitai 以外では実行しない。
    const isCivitai = /(^|\.)civitai\.(?:com|red)$/i.test(window.location.hostname) || document.title.includes('Civitai');
    if (isCivitai && typeof runCivitaiRetryCheck === 'function' && typeof executeDeepScanAndAddBadges === 'function') {
        const startRetry = () => {
            if (typeof resetCivitaiRetryCheck === 'function') resetCivitaiRetryCheck();
            runCivitaiRetryCheck();
        };
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => setTimeout(startRetry, 1000));
        } else {
            setTimeout(startRetry, 1000);
        }
    }

    // アダプターが提供するバッジ対象（Civitai のダウンロードボタン等）は
    // リンク取得に ui.js の checkMetadataForElement を使うため、UI を遅延注入する。
    if (Array.isArray(window.SiteAdapters)) {
        for (const adapter of SiteAdapters) {
            if (adapter.match() && typeof adapter.getBadgeTargets === 'function') {
                const targets = adapter.getBadgeTargets(document);
                if (targets && targets.length > 0) {
                    ensureLazyUiModule().then(() => {
                        if (typeof checkMetadataForElement !== 'function') return;
                        targets.forEach(el => checkMetadataForElement(el));
                    }).catch(() => {});
                }
            }
        }
    }

    startSafetensorsLinkDetection();
}

/**
 * SPA の URL 変化を popstate / hashchange / MutationObserver と
 * 800ms の安全弁で検出する。200ms 周期のポーリングは行わない。
 */
let spaUrlTracker = null;

/**
 * URL 変化後も要素の解析状態を残してよいか判定する。
 * 記録済みの画像 URL があれば現在の画像 URL と比べる。記録が無い要素
 * （解析中・動画・リンク）は、要素種別ごとの現在の URL（動画 source／href）を
 * 記録側の情報と突き合わせ、同一性を確認できない要素は残さない。
 * @param {Element} element
 * @param {Object|null|undefined} data - processedImages の値
 * @param {string|undefined} recordedSource - imageAnalyzedSources の値
 * @returns {boolean}
 */
function isProcessedElementConsistentAfterUrlChange(element, data, recordedSource, knownCurrentSource) {
    if (!element || element.isConnected !== true) return false;
    if (element.tagName === 'IMG') {
        const currentSource = knownCurrentSource !== undefined
            ? knownCurrentSource
            : getImageSourceIdentity(element);
        if (recordedSource) return isSameImageIdentity(recordedSource, currentSource);
        const selectedVideoSource = typeof videoSelectedSources !== 'undefined'
            ? videoSelectedSources.get(element)
            : undefined;
        if (selectedVideoSource !== undefined) {
            return getVideoMetadataSource(element) === selectedVideoSource;
        }
        return false;
    }
    if (element.tagName === 'VIDEO') {
        const selectedVideoSource = typeof videoSelectedSources !== 'undefined'
            ? videoSelectedSources.get(element)
            : undefined;
        if (selectedVideoSource === undefined) return false;
        return getVideoMetadataSource(element) === selectedVideoSource;
    }
    if (element.tagName === 'A') {
        const originalUrl = data && data.badge ? data.badge._originalUrl : undefined;
        return typeof originalUrl === 'string' && originalUrl !== '' && originalUrl === element.href;
    }
    return false;
}

/**
 * URL 変化時に、DOM に残っている解析済み要素の状態を精査する。
 *
 * 一覧の継ぎ足し（autopagerize 等）は URL だけを書き換えて DOM 上の画像を
 * 残す。DOM に残っていて解析時の画像 URL のままの要素は「解析済み」として
 * 保持し、消すのは DOM から外れた要素と、解析時から画像が差し替わった
 * 不整合な要素だけにする。
 * @returns {{kept: number, dropped: number}}
 */
function pruneProcessedImagesAfterUrlChange() {
    let kept = 0;
    let dropped = 0;
    if (typeof processedImages === 'undefined') return { kept, dropped };
    for (const element of Array.from(processedImages.keys())) {
        const data = processedImages.get(element);
        const recordedSource = imageAnalyzedSources.get(element);
        const currentSource = element && element.tagName === 'IMG' ? getImageSourceIdentity(element) : undefined;
        const consistent = isProcessedElementConsistentAfterUrlChange(element, data, recordedSource, currentSource);
        if (consistent) {
            kept += 1;
            continue;
        }
        // 解析中の要素も落とす。removeBadge は解析中マーカー（値が null）には
        // 何もしないため、解析中バッジ・キュー・実行中の解析を個別に片付ける。
        const wasRunning = viewportAnalysisQueue.running.has(element);
        viewportAnalysisQueue.cancel(element, 'spa-url-change');
        if (!wasRunning) cancelActiveAnalysis(element, 'spa-url-change');
        clearImageAnalyzingBadge(element);
        removeBadge(element);
        processedImages.delete(element);
        imageAnalyzedSources.delete(element);
        clearImageCandidateFailures(element);
        logImageDiagnostic('stale-result', element, {
            reason: 'url-change',
            processed: false,
            sameSrc: Boolean(recordedSource) && isSameImageIdentity(recordedSource, currentSource),
        });
        dropped += 1;
    }
    return { kept, dropped };
}

function handleSpaUrlChange(currentUrl, previousUrl) {
    debugLog('[AI Meta Viewer] SPA URL change detected');
    debugLog('  Old URL:', previousUrl);
    debugLog('  New URL:', currentUrl);

    const beforeMapSize = typeof processedImages !== 'undefined' ? processedImages.size : 0;
    const beforeVideoCount = typeof videoSelectedSources !== 'undefined' ? videoSelectedSources.size : 0;
    const preserved = pruneProcessedImagesAfterUrlChange();
    let keptVideos = 0;
    let droppedVideos = 0;
    for (const [element, selectedSource] of Array.from(videoSelectedSources.entries())) {
        // 解析済み画像の有無に依存させず、DOM に残っていて source が同じ
        // 動画だけを保持する。外れた動画・source が変わった動画は後始末する。
        const connected = element.isConnected === true;
        const currentSource = connected ? getVideoMetadataSource(element) : null;
        if (connected && currentSource === selectedSource) {
            keptVideos += 1;
            continue;
        }
        cleanupVideoElement(element);
        droppedVideos += 1;
        if (element.isConnected) {
            videoMetadataIntersectionObserver?.observe(element);
        }
    }
    let removedBadges = 0;
    // 残せる解析済み要素が無い＝要素が入れ替わる遷移。従来どおり全部を
    // 後始末する（残せる要素がある継ぎ足しでは、キューも含めて保持する）。
    if (preserved.kept === 0 && keptVideos === 0) {
        const existingBadges = document.querySelectorAll('.ai-meta-badge, .ai-meta-badge-analyzing');
        removedBadges = existingBadges.length;
        existingBadges.forEach(b => {
            try { b.remove(); } catch (e) { debugLog('Error removing badge:', e); }
        });

        // キュー側の状態（running／pending／ペーシング）も同じ契機で畳む。
        // processedImages だけ消して枠が埋まったまま残ると、新しいページで
        // 解析が始まらない。
        viewportAnalysisQueue.resetForNavigation('spa-url-change');
        if (typeof processedImages !== 'undefined') processedImages.clear();
    }
    if (typeof processedImages !== 'undefined') {
        document.querySelectorAll('img').forEach((img) => {
            // 解析済みのまま残した要素は監視へ戻さない（再解析の機会を作らない）。
            if (processedImages.has(img)) return;
            if (typeof isImageAnalysisRetrySuppressed === 'function' && isImageAnalysisRetrySuppressed(img)) return;
            viewportAnalysisQueue.observer?.observe(img);
        });
    }

    debugLog(`[AI Meta Viewer] Cleanup complete. Badges removed: ${removedBadges} (Current in DOM: ${document.querySelectorAll('.ai-meta-badge').length}), Processed entries kept: ${preserved.kept}, dropped: ${preserved.dropped} (before: ${beforeMapSize}), Videos kept: ${keptVideos}, dropped: ${droppedVideos} (before: ${beforeVideoCount})`);

    setTimeout(() => {
        const isCivitai = /(^|\.)civitai\.(?:com|red)$/i.test(window.location.hostname) || document.title.includes('Civitai');
        if (isCivitai && typeof runCivitaiRetryCheck === 'function') {
            if (typeof resetCivitaiRetryCheck === 'function') resetCivitaiRetryCheck();
            runCivitaiRetryCheck();
        }
    }, 800);
}

function startSpaUrlTracking() {
    if (spaUrlTracker) return;
    spaUrlTracker = createSpaUrlTracker({
        getUrl: () => window.location.href,
        onChange: handleSpaUrlChange,
    });
    window.addEventListener('popstate', () => spaUrlTracker.schedule());
    window.addEventListener('hashchange', () => spaUrlTracker.schedule());
    spaUrlTracker.start();
}

/**
 * ページのライフサイクル（bfcache 復活を含む）でキューの健全性を確かめる。
 * bfcache から戻ると content script は同じインスタンスのまま復活するため、
 * 詰まった running／pending やペーシングタイマーも一緒に戻ってくる。
 */
let queueLifecycleRegistered = false;
/**
 * ページのライフサイクル契機で、解析キューと遅延 UI モジュールの状態を棚卸しする。
 * （bfcache 復活・可視化のどちらでも同じ考え方で回復させる）
 * @param {string} reason
 */
function runLifecycleHealthCheck(reason) {
    // 片方が例外を投げても、もう片方の棚卸しは同じ契機で必ず走らせる。
    try {
        viewportAnalysisQueue.healthCheck(reason);
    } catch (error) {
        debugLog({ category: 'message', phase: 'content', errorType: 'unknown', retryable: true });
    }
    try {
        lazyUiModule.healthCheck(reason);
    } catch (error) {
        debugLog({ category: 'message', phase: 'content', errorType: 'unknown', retryable: true });
    }
}

function startQueueLifecycleWatch() {
    if (queueLifecycleRegistered || typeof window.addEventListener !== 'function') return;
    queueLifecycleRegistered = true;
    window.addEventListener('pageshow', () => {
        runLifecycleHealthCheck('pageshow');
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        runLifecycleHealthCheck('visible');
    });
    window.addEventListener('pagehide', () => {
        flushImageAnalysisPersistentStates();
    });
}

/**
 * safetensors リンクの存在だけを常駐側で監視し、実際のリンク解析
 * （checkMetadataForElement / observeGenericSafetensorsLinks）は ui.js に任せる。
 */
let safetensorsLinkDetectionStarted = false;
let safetensorsLinkDetectionActivated = false;
let safetensorsLinkObserver = null;
let safetensorsRetryTimer = null;
let safetensorsRetryAttempts = 0;
const SAFETENSORS_RETRY_LIMIT = 3;
const SAFETENSORS_RETRY_DELAY_MS = 1000;

function scheduleSafetensorsRetry() {
    if (safetensorsRetryTimer !== null || safetensorsRetryAttempts >= SAFETENSORS_RETRY_LIMIT) return;
    safetensorsRetryTimer = setTimeout(() => {
        safetensorsRetryTimer = null;
        safetensorsRetryAttempts += 1;
        activateSafetensorsLinkDetection();
    }, SAFETENSORS_RETRY_DELAY_MS);
}

function activateSafetensorsLinkDetection() {
    if (safetensorsLinkDetectionActivated) return false;
    if (!document.querySelector || !document.querySelector('a[href*=".safetensors"]')) return false;
    safetensorsLinkDetectionActivated = true;
    ensureLazyUiModule().then(() => {
        if (typeof observeGenericSafetensorsLinks !== 'function') {
            safetensorsLinkDetectionActivated = false;
            scheduleSafetensorsRetry();
            return;
        }
        observeGenericSafetensorsLinks();
        safetensorsRetryAttempts = 0;
        if (safetensorsLinkObserver) {
            safetensorsLinkObserver.disconnect();
            safetensorsLinkObserver = null;
        }
    }).catch(() => {
        safetensorsLinkDetectionActivated = false;
        scheduleSafetensorsRetry();
    });
    return true;
}

function startSafetensorsLinkDetection() {
    if (safetensorsLinkDetectionStarted) return;
    safetensorsLinkDetectionStarted = true;
    const observer = new MutationObserver(() => {
        activateSafetensorsLinkDetection();
    });
    safetensorsLinkObserver = observer;
    const root = document.documentElement || document;
    if (root) {
        observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['href'],
        });
    }
    activateSafetensorsLinkDetection();
}

/**
 * 拡張機能のコンテキストが有効かどうかをチェック
 * Brave ブラウザ対応版 - より寛容な判定
 */
const ORPHANED_CONTEXT_ERROR_PATTERNS = Object.freeze([
    'extension context invalidated',
    'extension context is invalid',
]);

function isExtensionContextOrphaned() {
    try {
        if (typeof chrome === 'undefined' || !chrome || !chrome.runtime) return true;
        if (typeof chrome.runtime.sendMessage !== 'function') return true;
        // Chrome では拡張が更新・再読み込みされると runtime.id が消える。
        // null・空文字も「id が取れない」だけなので、ここでプローブせず非孤立とする。
        if (chrome.runtime.id !== undefined) return false;
        // Brave は有効な間でも runtime.id が undefined になる。安価な同期 API を
        // 呼んでみて、無効化の例外が出たときだけ孤立と判定する（id の有無だけで
        // 孤立と決めない）。
        if (typeof chrome.runtime.getManifest === 'function') {
            try {
                chrome.runtime.getManifest();
                return false;
            } catch (error) {
                const message = getExtensionMessageErrorText(error).toLowerCase();
                return ORPHANED_CONTEXT_ERROR_PATTERNS.some(pattern => message.includes(pattern));
            }
        }
        return false;
    } catch (error) {
        const message = getExtensionMessageErrorText(error).toLowerCase();
        return ORPHANED_CONTEXT_ERROR_PATTERNS.some(pattern => message.includes(pattern));
    }
}

function isExtensionContextValid() {
    try {
        // 基本的なchrome APIの存在確認
        if (!chrome || !chrome.runtime) {
            return false;
        }

        // sendMessage 関数の存在確認（これが最も重要）
        if (typeof chrome.runtime.sendMessage !== 'function') {
            return false;
        }

        // Braveブラウザでは chrome.runtime.id が undefined になることがあるが、
        // sendMessageが利用可能なら拡張機能は動作していると判定
        // ログ出力は頻繁すぎるので削除
        return !isExtensionContextOrphaned();
    } catch (e) {
        // エラーが発生した場合のみログ出力
        debugLog({ category: 'message', phase: 'content', errorType: 'unknown' });
        return false;
    }
}

/**
 * Brave ブラウザ対応のメッセージ送信関数
 * エラーハンドリングを改善
 */
async function sendMessageToBrave(message) {
    // 軽量なコンテキストチェック（ログ出力なし）
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
        throw createTransientExtensionContextError();
    }

    return new Promise((resolve, reject) => {
        try {
            chrome.runtime.sendMessage(message, (response) => {
                if (chrome.runtime.lastError) {
                    const lastError = chrome.runtime.lastError;
                    if (isTransientExtensionContextError(lastError)) {
                        reject(createTransientExtensionContextError(classifyTransientExtensionContextError(lastError)));
                    } else {
                        reject(new Error(getExtensionMessageErrorText(lastError) || 'Extension message failed'));
                    }
                } else {
                    resolve(response);
                }
            });
        } catch (e) {
            if (!isTransientExtensionContextError(e)) {
                debugLog({ category: 'message', phase: 'content', errorType: 'unknown', retryable: true });
            }
            reject(isTransientExtensionContextError(e)
                ? createTransientExtensionContextError(classifyTransientExtensionContextError(e))
                : e);
        }
    });
}

// バッジ生成機能(addAnalyzingBadge, addBadgeToImage)などは badge_controller.js に移動しました

// --- viewport 解析キュー ---
// IntersectionObserver からの要求はすぐに待機列へ入れ、空き枠があれば即時に解析する。
// 同時実行数と待機列の上限で負荷を抑え、画面外へ出た待機項目だけを取り除く。
// 開始済みの要求はキャッシュへ結果を保存できるよう完了させる。
// 同時実行の最終的な上限は background 側の集約ゲートが保証する。
// ここでの上限は pending message を無制限に積まないためのものである。

/** 待機列の最大長。これを超えたら viewport から最も遠いものを捨てる */
const MAX_PENDING_ANALYSIS_QUEUE = 32;

/** content script から同時に送る解析要求の上限 */
const MAX_INFLIGHT_VIEWPORT_ANALYSES = 4;

/**
 * 実行中の解析を「見切る」上限。応答が返らない要求が枠を握り続けると、
 * 以降の画像が待機列に入っても開始できない（Analyzing すら出ない）ため、
 * 枠を強制的に解放する。背景の打ち切り（3 分）より後にして、通常は
 * background 側の失敗応答で settle させる。
 *
 * 根拠: 1 回の Range 取得は 10 秒（background の RANGE_REQUEST_TIMEOUT_MS）、
 * PNG の stream 停滞は 15 秒（PNG_STREAM_STALL_TIMEOUT_MS）で打ち切られる。
 * 1 枚の解析は数回の取得と解析で終わるため、正当な最長処理でも 1 分程度。
 * 4 分は通常の遅延では発火しない値。
 */
const RUNNING_ANALYSIS_TIMEOUT_MS = 4 * 60 * 1000;

/**
 * 待機列からあふれて捨てた画像を、少し後に交差判定へ戻すまでの待ち時間。
 * 画面内に留まったままの要素は IntersectionObserver が再発火しないため、
 * 何もしないと「解析が一度も走らない」ままになる。
 */
const QUEUE_REQUEUE_DELAY_MS = 1500;
/** 同じ要素を戻す試行の上限（列が埋まり続けても無限に往復しない）。 */
const QUEUE_REQUEUE_MAX_ATTEMPTS = 5;
/** 要素ごとの再入列の試行回数。 */
const queueRequeueAttempts = new WeakMap();

// アダプターが requestIntervalMs を宣言しているサイトでは、解析の開始間隔を空ける。
// 一覧サムネイルをスクロールしただけで原本へ連続アクセスするのを避けるためで、
// ユーザー操作（hover）はこの間隔を通さない。
let siteRequestIntervalMsCache = null;

// アダプター解決が成立した取得先 origin。ページ上の任意の origin を
// ペーシング対象にしないため、解決済み URL、アダプターがサムネイルと
// 認識した URL、ページと同一サイトの配信先だけを登録する。
let adapterPacingOrigins = null;
const ADAPTER_PACING_ORIGIN_TTL_MS = 10 * 60 * 1000;
const ADAPTER_PACING_ORIGIN_MAX_ENTRIES = 200;

function getAdapterPacingOriginSet() {
    if (!adapterPacingOrigins) adapterPacingOrigins = new Map();
    return adapterPacingOrigins;
}

function pruneAdapterPacingOrigins(now = Date.now()) {
    const origins = getAdapterPacingOriginSet();
    for (const [origin, updatedAt] of Array.from(origins.entries())) {
        if (now - (Number(updatedAt) || 0) >= ADAPTER_PACING_ORIGIN_TTL_MS) origins.delete(origin);
    }
    while (origins.size > ADAPTER_PACING_ORIGIN_MAX_ENTRIES) {
        const oldest = origins.keys().next().value;
        if (oldest === undefined) break;
        origins.delete(oldest);
    }
}

function rememberAdapterPacingOrigin(url, now = Date.now()) {
    if (typeof url !== 'string' || !url) return;
    const origin = getCandidateOriginKey(url);
    if (!origin) return;
    const origins = getAdapterPacingOriginSet();
    // 再記録した origin は末尾へ移し、TTL 失効や eviction の対象にならないようにする。
    origins.delete(origin);
    origins.set(origin, now);
    pruneAdapterPacingOrigins(now);
}

function rememberAdapterPacingUrls(urls) {
    if (Array.isArray(urls)) {
        for (const url of urls) rememberAdapterPacingOrigin(url);
    } else {
        rememberAdapterPacingOrigin(urls);
    }
}

/**
 * ページ本体と同じ登録可能ドメイン配下の配信先か。アダプターが既に原本を
 * 表示しているページ（解決結果が null）でも、同一サイトの CDN だけを
 * ペーシング対象にするための保守的な判定。外部埋め込みは対象外。
 * @param {string} url
 * @returns {boolean}
 */
const COMMON_MULTI_LABEL_SUFFIXES = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
    'com.au', 'net.au', 'org.au',
    'co.jp', 'ne.jp', 'or.jp',
    'co.kr', 'com.br', 'com.cn', 'com.tw', 'co.in', 'co.nz', 'co.za', 'com.mx', 'com.tr',
]);

function getSiteKey(host) {
    const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
    if (parts.length < 2) return parts.join('.');
    const lastTwo = parts.slice(-2).join('.');
    if (parts.length >= 3 && COMMON_MULTI_LABEL_SUFFIXES.has(lastTwo)) {
        return parts.slice(-3).join('.');
    }
    return lastTwo;
}

function isLikelyAdapterMediaOrigin(url) {
    try {
        const parsed = new URL(String(url || ''), document.baseURI);
        if (!['http:', 'https:'].includes(parsed.protocol)) return false;
        const pageHost = String(window?.location?.hostname || '').toLowerCase();
        const host = parsed.hostname.toLowerCase();
        if (!pageHost || !host) return false;
        if (host === pageHost || host.endsWith('.' + pageHost) || pageHost.endsWith('.' + host)) return true;
        return getSiteKey(host) === getSiteKey(pageHost);
    } catch (_) {
        return false;
    }
}

/**
 * URL がアダプター解決済みの取得先か、アダプターがサムネイルと認識した
 * 取得先、またはページと同じサイトの配信先である場合だけ、宣言された
 * 間隔を返す。ページ上の外部埋め込みや親リンク fallback の origin を
 * 対象にしないための境界。
 * @param {string} url
 * @returns {number}
 */
function getAdapterPacingHintForUrl(url, now = Date.now()) {
    const interval = Number(siteRequestIntervalMs());
    if (!(interval > 0) || typeof url !== 'string' || !url) return 0;
    const origin = getCandidateOriginKey(url);
    if (!origin) return 0;
    const origins = getAdapterPacingOriginSet();
    const updatedAt = origins.get(origin);
    if (updatedAt !== undefined) {
        if (now - (Number(updatedAt) || 0) < ADAPTER_PACING_ORIGIN_TTL_MS) return interval;
        origins.delete(origin);
    }
    if (typeof window === 'undefined' || !Array.isArray(window.SiteAdapters)) return 0;
    for (const adapter of window.SiteAdapters) {
        if (!adapter || typeof adapter.match !== 'function' || adapter.match() !== true) continue;
        if (typeof adapter.isThumbnailUrl !== 'function') continue;
        try {
            if (adapter.isThumbnailUrl(url) === true) {
                rememberAdapterPacingOrigin(url, now);
                return interval;
            }
        } catch (_) { /* 判定不能なアダプターは無視する */ }
    }
    if (isLikelyAdapterMediaOrigin(url)) {
        rememberAdapterPacingOrigin(url, now);
        return interval;
    }
    return 0;
}

/**
 * 動画候補のうちアダプターが返した URL の origin を、対象 origin として
 * 記録する。DOM の外部動画 URL まで対象にしないための確認に使う。
 * @param {Element} element
 */
function rememberAdapterVideoPacingOrigins(element) {
    if (!(Number(siteRequestIntervalMs()) > 0) || typeof window === 'undefined' ||
        !Array.isArray(window.SiteAdapters)) return;
    for (const adapter of window.SiteAdapters) {
        if (!adapter || typeof adapter.match !== 'function' || adapter.match() !== true) continue;
        if (typeof adapter.videoCandidates !== 'function') continue;
        try {
            rememberAdapterPacingUrls(adapter.videoCandidates(element));
        } catch (_) { /* 解決できない動画候補は無視する */ }
    }
}
function siteRequestIntervalMs() {
    if (siteRequestIntervalMsCache !== null) return siteRequestIntervalMsCache;
    siteRequestIntervalMsCache = 0;
    // adapters.js がまだ読まれていない場合は判定しない（次回に持ち越す）。
    if (!Array.isArray(window.SiteAdapters)) {
        siteRequestIntervalMsCache = null;
        return 0;
    }
    for (const adapter of window.SiteAdapters) {
        if (!adapter || typeof adapter.match !== 'function') continue;
        const interval = Number(adapter.requestIntervalMs);
        if (!(interval > 0)) continue;
        try {
            if (adapter.match() === true) {
                siteRequestIntervalMsCache = interval;
                break;
            }
        } catch (error) {
            // 判定できないアダプターは無視する。
        }
    }
    return siteRequestIntervalMsCache;
}

const viewportAnalysisQueue = {
    /** @type {Map<HTMLImageElement, {sequence: number}>} */
    pending: new Map(),
    /** @type {Map<HTMLImageElement, {startedAt: number, timer: any, guard: {abandoned: boolean}}>} */
    running: new Map(),
    sequence: 0,
    observer: null,
    drainScheduled: false,
    /** 解析中の要素に届いた「終わったらもう一度」要求 */
    afterRunCallbacks: new Map(),
    lastStartAt: 0,
    pacingTimer: null,

    /**
     * viewport へ入った画像を待機列へ入れ、実行枠があればすぐに解析する。
     * @param {HTMLImageElement} img - 対象画像
     */
    enqueue(img) {
        if (this.running.has(img)) {
            logImageDiagnostic('queue-skip', img, {
                reason: 'already-running',
                running: true,
                processed: processedImages.has(img),
                activeRequest: activeImageRequests.has(img),
            });
            return;
        }
        if (this.pending.has(img)) {
            logImageDiagnostic('queue-skip', img, {
                reason: 'already-pending',
                running: false,
                processed: processedImages.has(img),
            });
            return;
        }
        this.sequence += 1;
        this.pending.set(img, { sequence: this.sequence, hover: false });
        logImageDiagnostic('queue-enqueue', img, {
            processed: processedImages.has(img),
            running: false,
        });
        this.enforceQueueLimit();
        this.scheduleDrain();
    },

    /** 同一observer callbackのenqueueをまとめ、LIFO選択後すぐに解析を開始する */
    scheduleDrain() {
        if (this.drainScheduled) return;
        this.drainScheduled = true;
        Promise.resolve().then(() => {
            this.drainScheduled = false;
            this.drain();
        });
    },

    /**
     * hover された画像を待機列の先頭へ昇格させ、停留待ちを飛ばして即座に開始する。
     * 待機列が長くても、ユーザーが見ている画像を待たせない。
     * @param {HTMLImageElement} img - 対象画像
     */
    promote(img) {
        const entry = this.pending.get(img);
        if (!entry) return;
        this.sequence += 1;
        const promotedEntry = { sequence: this.sequence, hover: true };
        // hover対象だけをpendingから取り出して開始する。全体drainは行わない。
        if (this.running.size < MAX_INFLIGHT_VIEWPORT_ANALYSES) {
            this.pending.delete(img);
            this.start(img, promotedEntry);
        } else {
            this.pending.set(img, promotedEntry);
        }
    },

    /**
     * 待機列が上限を超えたら viewport から最も遠いものを捨てる
     */
    enforceQueueLimit() {
        while (this.pending.size > MAX_PENDING_ANALYSIS_QUEUE) {
            let farthest = null;
            let farthestDistance = -1;
            for (const img of this.pending.keys()) {
                const distance = distanceFromViewportCenter(img);
                if (distance > farthestDistance) {
                    farthestDistance = distance;
                    farthest = img;
                }
            }
            if (!farthest) return;
            this.pending.delete(farthest);
            logImageDiagnostic('queue-skip', farthest, {
                reason: 'queue-overflow',
                processed: processedImages.has(farthest),
                running: false,
            });
            debugLog('[AI Meta Viewer] Analysis queue overflow, dropped farthest image:', {
                src: (farthest.src || '').substring(0, 80),
                distance: farthestDistance
            });
            this.requeueDropped(farthest);
        }
    },

    /**
     * 待機列から捨てた画像を、少し後に交差判定へ戻す。
     * 画面内に留まったままの要素は observer が再発火しないため、明示的に
     * observe し直して解析の機会を作る（回数に上限あり）。
     * @param {HTMLImageElement} img
     */
    requeueDropped(img) {
        const attempts = (queueRequeueAttempts.get(img) || 0) + 1;
        queueRequeueAttempts.set(img, attempts);
        if (attempts > QUEUE_REQUEUE_MAX_ATTEMPTS) return;
        const observer = this.observer;
        if (!observer) return;
        setTimeout(() => {
            if (!img.isConnected || this.pending.has(img) || this.running.has(img)) return;
            if (processedImages.has(img)) return;
            try {
                observer.unobserve(img);
                observer.observe(img);
                logImageDiagnostic('queue-enqueue', img, { requeued: true });
            } catch (error) {
                // 再入列の失敗は解析機会を失うだけで、他へ影響させない。
            }
        }, QUEUE_REQUEUE_DELAY_MS * attempts);
    },

    /**
     * 画面外へ出た画像の解析を取り消す。
     * 待機中はキューから外し、開始済みの要求は結果をキャッシュするため完了させる。
     * @param {HTMLImageElement} img - 対象画像
     */
    cancel(img, reason = 'viewport-exit') {
        if (this.pending.delete(img)) {
            logImageDiagnostic('queue-cancel-pending', img, {
                reason,
                processed: processedImages.has(img),
                running: false,
            });
            debugLog('[AI Meta Viewer] Analysis cancelled before start:', (img.currentSrc || img.src || '').substring(0, 80));
            return;
        }
        if (!this.running.has(img)) return;
        if (reason === 'viewport-exit') {
            logImageDiagnostic('queue-skip', img, {
                reason: activeImageRequests.has(img) ? 'request-active' : 'request-inactive',
                processed: processedImages.has(img),
                activeRequest: activeImageRequests.has(img),
                running: true,
            });
            return;
        }
        cancelActiveAnalysis(img, reason);
    },

    /** 実行枠が空いている間、待機列から新しいものを取り出して開始する */
    drain() {
        if (this.pacingTimer !== null) return;
        const interval = siteRequestIntervalMs();
        while (this.running.size < MAX_INFLIGHT_VIEWPORT_ANALYSES && this.pending.size > 0) {
            const candidate = this.selectNext();
            if (!candidate) return;
            // 取得へ進まないと分かっている要素は開始間隔を消費させない。
            const willSkip = interval > 0 && typeof willSkipImageAnalysisBeforeFetch === 'function'
                && willSkipImageAnalysisBeforeFetch(candidate.img);
            if (interval > 0 && !willSkip) {
                const wait = this.lastStartAt + interval - Date.now();
                if (wait > 0) {
                    this.pacingTimer = setTimeout(() => {
                        this.pacingTimer = null;
                        this.drain();
                    }, wait);
                    return;
                }
                this.lastStartAt = Date.now();
            }
            const taken = this.takeNext();
            if (!taken) return;
            this.start(taken.img, taken.entry);
        }
    },

    /**
     * 次に開始する待機エントリを取り出す。
     * hover 昇格を最優先し、同条件では LIFO で新しいものを選ぶ。
     * @returns {{img: HTMLImageElement, entry: Object}|null}
     */
    takeNext() {
        const best = this.selectNext();
        if (!best) return null;
        this.pending.delete(best.img);
        return best;
    },

    /**
     * 次に開始する待機エントリを、待機列から取り出さずに選ぶ。
     * @returns {{img: HTMLImageElement, entry: Object}|null}
     */
    selectNext() {
        let bestImg = null;
        let bestEntry = null;
        for (const [img, entry] of this.pending.entries()) {
            if (bestEntry === null) {
                bestImg = img;
                bestEntry = entry;
                continue;
            }
            if (entry.hover !== bestEntry.hover) {
                if (entry.hover) {
                    bestImg = img;
                    bestEntry = entry;
                }
                continue;
            }
            if (entry.sequence > bestEntry.sequence) {
                bestImg = img;
                bestEntry = entry;
            }
        }
        if (!bestImg) return null;
        return { img: bestImg, entry: bestEntry };
    },

    /**
     * 実行中の解析を「見切る」。枠を解放し、要素は未確定のまま再監視へ戻す。
     *
     * - processed にはしない（次回また解析できる）。
     * - Analyzing バッジは外す。
     * - 遅延して届いた応答が表示を巻き戻さないよう、解析側の guard を立てる。
     * @param {HTMLImageElement} img
     * @param {string} reason
     * @returns {boolean} 見切った場合 true
     */
    abandon(img, reason = 'stalled') {
        const entry = this.running.get(img);
        if (!entry) return false;
        if (entry.timer != null) clearTimeout(entry.timer);
        entry.guard.abandoned = true;
        this.running.delete(img);
        logImageDiagnostic('queue-skip', img, {
            reason: `abandoned:${reason}`,
            processed: processedImages.has(img),
            running: false,
        });
        debugLog('[AI Meta Viewer] Analysis abandoned:', {
            src: (img.currentSrc || img.src || '').substring(0, 80),
            reason,
        });
        const identityForFailure = imageAnalyzedSources.get(img) ||
            (typeof getImageSourceIdentity === 'function' ? getImageSourceIdentity(img) : '');
        processedImages.delete(img);
        imageAnalyzedSources.delete(img);
        clearImageAnalyzingBadge(img);
        if (reason !== 'dom-removed' && typeof recordImageAnalysisFailure === 'function') {
            recordImageAnalysisFailure(img, identityForFailure, Date.now(), {
                targetKey: typeof getImageAnalysisTargetKey === 'function' ? getImageAnalysisTargetKey(img) : '',
            });
        }
        // 背景側の取得も打ち切る（枠と回線を解放する）。
        cancelActiveAnalysis(img, reason === 'stalled' ? 'stalled' : reason);
        // 解析中に届いた「終わったらもう一度」要求は、ここで実行する
        // （見切ったまま取りこぼすと、その要求が永久に失われる）。
        const afterRun = this.afterRunCallbacks.get(img);
        if (afterRun) {
            this.afterRunCallbacks.delete(img);
            for (const callback of afterRun) {
                try { callback(); } catch (error) { /* ignore */ }
            }
        }
        // 画面内に残っている要素は、明示的に交差判定へ戻して再開の機会を作る。
        if (this.observer && img.isConnected) {
            try {
                this.observer.unobserve(img);
                this.observer.observe(img);
            } catch (error) {
                // 再監視の失敗は機会を失うだけで、他へ影響させない。
            }
        }
        this.drain();
        return true;
    },

    /**
     * キューの健全性チェック（bfcache 復活・SPA 遷移・可視化の契機で呼ぶ）。
     *
     * - ペーシングタイマーを解除して、詰まった待ちを解く
     * - running／pending を棚卸し（DOM から外れた要素の解放、古すぎる running の見切り）
     * - 解析対象の画像を再監視して、交差判定の機会を作り直す
     * @param {string} reason
     */
    healthCheck(reason = 'lifecycle') {
        if (this.pacingTimer !== null) {
            clearTimeout(this.pacingTimer);
            this.pacingTimer = null;
        }
        this.lastStartAt = 0;
        for (const [img, entry] of Array.from(this.running.entries())) {
            if (!img.isConnected) {
                this.abandon(img, 'dom-removed');
                continue;
            }
            if (Date.now() - entry.startedAt >= RUNNING_ANALYSIS_TIMEOUT_MS) {
                this.abandon(img, `stale:${reason}`);
            }
        }
        for (const img of Array.from(this.pending.keys())) {
            if (!img.isConnected) this.pending.delete(img);
        }
        // 画面内の画像をもう一度交差判定へ戻す（observer は遷移を再通知しない）。
        if (this.observer && document.querySelectorAll) {
            document.querySelectorAll('img').forEach(img => {
                if (processedImages.has(img) || this.running.has(img) || this.pending.has(img)) return;
                if (typeof isImageAnalysisRetrySuppressed === 'function' && isImageAnalysisRetrySuppressed(img)) return;
                try {
                    this.observer.unobserve(img);
                    this.observer.observe(img);
                } catch (error) {
                    // 個々の失敗は無視する。
                }
            });
        }
        this.drain();
        debugLog('[AI Meta Viewer] Queue health check:', {
            reason,
            running: this.running.size,
            pending: this.pending.size,
            processed: processedImages.size,
        });
        return true;
    },

    /**
     * ナビゲーション（SPA の URL 変化）でキューを畳む。
     * processedImages を消す側と状態を揃え、running／pending／待ちコールバックを
     * 残さない（残すと新しいページで枠が埋まったままになる）。
     * @param {string} reason
     */
    resetForNavigation(reason = 'spa-navigation') {
        if (this.pacingTimer !== null) {
            clearTimeout(this.pacingTimer);
            this.pacingTimer = null;
        }
        this.lastStartAt = 0;
        for (const img of Array.from(this.running.keys())) {
            const entry = this.running.get(img);
            if (entry && entry.timer != null) clearTimeout(entry.timer);
            if (entry) entry.guard.abandoned = true;
            this.running.delete(img);
            clearImageAnalyzingBadge(img);
            cancelActiveAnalysis(img, reason);
        }
        this.pending.clear();
        this.afterRunCallbacks.clear();
        this.sequence = 0;
        return true;
    },

    /**
     * 解析を開始する。完了して確定したときだけ監視を解除する。
     * @param {HTMLImageElement} img - 対象画像
     * @param {Object} entry - 待機エントリ
     */
    start(img, entry) {
        const guard = { abandoned: false };
        const runningEntry = { startedAt: Date.now(), timer: null, guard };
        runningEntry.timer = setTimeout(() => this.abandon(img, 'stalled'), RUNNING_ANALYSIS_TIMEOUT_MS);
        this.running.set(img, runningEntry);
        const action = entry && entry.hover
            ? 'fetchImageMetadataForHover'
            : 'fetchImageMetadataForViewport';
        checkImageMetadata(img, { action, guard })
            .catch((error) => {
                debugLog('[AI Meta Viewer] Viewport analysis failed:', error?.message);
            })
            .finally(() => {
                // 見切られた旧解析の遅れた応答が、再開した解析の記録を消さないよう、
                // 実行中の記録が自分自身のときだけ後始末する。
                if (this.running.get(img) !== runningEntry) {
                    this.drain();
                    return;
                }
                if (runningEntry.timer != null) clearTimeout(runningEntry.timer);
                this.running.delete(img);
                const sourceChangedDuringAnalysis = imageSourceRechecks.has(img);
                imageSourceRechecks.delete(img);
                logImageDiagnostic('queue-finish', img, {
                    processed: processedImages.has(img),
                    activeRequest: activeImageRequests.has(img),
                    running: false,
                });
                clearActiveAnalysis(img);
                const afterRun = this.afterRunCallbacks.get(img);
                if (afterRun) {
                    this.afterRunCallbacks.delete(img);
                    for (const callback of afterRun) {
                        try { callback(); } catch (error) { /* ignore */ }
                    }
                }
                // 解析が確定した画像だけ監視を解除する。
                // 未確定(サイズ未定などで processedImages から外れた)ものは
                // 再度 viewport 判定を受けられるように監視を維持する。
                if (this.observer && img.isConnected) {
                    if (sourceChangedDuringAnalysis) {
                        this.observer.unobserve(img);
                        this.observer.observe(img);
                    } else if (processedImages.has(img)) {
                        this.observer.unobserve(img);
                    }
                }
                this.drain();
            });
    },
};

/**
 * viewport 中心からの距離を返す。待機列の間引き判断に使う。
 * @param {HTMLElement} element - 対象要素
 * @returns {number} - 距離 (取得できない場合は Infinity)
 */
function distanceFromViewportCenter(element) {
    try {
        const rect = element.getBoundingClientRect();
        const centerY = window.innerHeight / 2;
        const elementCenterY = rect.top + rect.height / 2;
        return Math.abs(elementCenterY - centerY);
    } catch (e) {
        return Number.POSITIVE_INFINITY;
    }
}

/**
 * DOMから削除された画像の解析状態と監視状態を解放する。
 * @param {HTMLImageElement} img - 対象画像
 */
function cleanupRemovedImage(img) {
    // DOM の中で親が付け替わっただけの要素は、まだ文書に残っている。
    // 解析済みの状態とバッジを保ち、外れた要素だけを後始末する。
    // 付け替え後は位置が変わるため、固定配置バッジの座標は更新する。
    if (img && img.isConnected === true) {
        const data = typeof processedImages !== 'undefined' ? processedImages.get(img) : null;
        if (data && typeof data.updatePosition === 'function') data.updatePosition();
        return;
    }
    viewportAnalysisQueue.observer?.unobserve(img);
    const wasRunning = viewportAnalysisQueue.running.has(img);
    logImageDiagnostic('dom-remove', img, {
        reason: 'dom-removed',
        processed: processedImages.has(img),
        activeRequest: activeImageRequests.has(img),
        running: wasRunning,
    });
    viewportAnalysisQueue.cancel(img, 'dom-removed');
    if (!wasRunning) cancelActiveAnalysis(img, 'dom-removed');
    removeBadge(img);
    processedImages.delete(img);
    imageAnalyzedSources.delete(img);
    clearImageCandidateFailures(img);
    cleanupVideoElement(img);
}

/**
 * アダプターが非同期で原本を解決したあと、その要素をもう一度解析させる。
 * （署名付き URL を API で取る系列では、1 回目の解析時点では原本が未確定）
 * @param {Element} element
 */
function reanalyzeElement(element) {
    if (!element || !element.isConnected) return;
    // 解決の結果その要素が動画候補になったなら、ui.js が未読込でも監視へ載せる。
    videoCandidateSeam.request(element);
    if (element.tagName !== 'IMG') return;
    const run = () => {
        try {
            clearImageAnalyzingBadge(element);
            if (typeof clearImageAnalysisStateForElement === 'function') {
                clearImageAnalysisStateForElement(element);
            } else if (typeof clearImageAnalysisFailure === 'function') {
                clearImageAnalysisFailure(element, getImageSourceIdentity(element));
            }
            processedImages.delete(element);
            imageAnalyzedSources.delete(element);
            viewportAnalysisQueue.enqueue(element);
        } catch (error) {
            // 再解析の失敗は表示済みの結果を壊さない。
        }
    };
    // 解析中に原本が確定した場合、いま enqueue しても already-running で捨てられる。
    // その場合は現在の解析が終わってから 1 回だけ回す。
    if (viewportAnalysisQueue.running.has(element)) {
        viewportAnalysisQueue.afterRunCallbacks.set(element, [run]);
        return;
    }
    run();
}
window.__aiMetaViewerReanalyze = reanalyzeElement;
// 原本の解決が「失敗」で終わったときにも Analyzing を片付けるための通知口。
window.__aiMetaViewerAnalysisSettled = element => {
    if (!element) return;
    try { clearImageAnalyzingBadge(element); } catch (error) { /* ignore */ }
};

function isVideoMetadataUrl(value) {
    if (typeof value !== 'string' || !value) return false;
    try {
        const url = new URL(value, document.baseURI);
        if (!['http:', 'https:', 'file:'].includes(url.protocol)) return false;
        return /\.(?:mp4|m4v|mov|webm|mkv)$/i.test(url.pathname);
    } catch (_) {
        return false;
    }
}

function getVideoLinkedAnchor(img) {
    if (!img || img.tagName !== 'IMG') return null;
    const anchor = img.closest('a[href]');
    const mediaType = String(anchor?.type || '').toLowerCase();
    let supportedScheme = false;
    try {
        supportedScheme = ['http:', 'https:', 'file:'].includes(new URL(anchor?.href || '', document.baseURI).protocol);
    } catch (_) { }
    return anchor && supportedScheme && (
        isVideoMetadataUrl(anchor.href) || /^video\/(?:mp4|webm|quicktime|x-matroska)$/.test(mediaType)
    )
        ? anchor
        : null;
}

/**
 * アダプターが「この要素の原本は動画」と申告している場合の候補 URL 列。
 * booru の一覧サムネイルは <a href> が投稿ページを指すため、リンク判定では拾えない。
 * 拡張子が URL から分からないサイトがあるので、候補を順に試せるよう配列で返す。
 * @param {Element} element
 * @returns {string[]}
 */
function getAdapterVideoCandidates(element) {
    if (!element || typeof window === 'undefined' || !Array.isArray(window.SiteAdapters)) return [];
    for (const adapter of window.SiteAdapters) {
        if (!adapter || typeof adapter.match !== 'function') continue;
        try {
            if (adapter.match() !== true) continue;
            if (typeof adapter.videoCandidates === 'function') {
                const list = adapter.videoCandidates(element);
                if (Array.isArray(list)) {
                    const urls = list.filter(value => typeof value === 'string' && value);
                    if (urls.length > 0) return urls;
                }
            }
            if (typeof adapter.videoOriginal === 'function') {
                const value = adapter.videoOriginal(element);
                if (typeof value === 'string' && value) return [value];
            }
        } catch (error) {
            // アダプターの失敗は動画判定そのものを壊さない。
        }
    }
    return [];
}

/**
 * アダプターが申告する第一候補（無ければ null）。
 * @param {Element} element
 * @returns {string|null}
 */
function getAdapterVideoOriginal(element) {
    const candidates = getAdapterVideoCandidates(element);
    return candidates.length > 0 ? candidates[0] : null;
}

function isVideoLinkedThumbnail(img) {
    return Boolean(getVideoLinkedAnchor(img)) || Boolean(getAdapterVideoOriginal(img));
}

function getVideoMetadataSource(element) {
    if (!element || !element.isConnected) return null;
    // アダプターが原本を返すならそれを優先する（<video src> はサンプル版のことがある）。
    const adapterSource = getAdapterVideoOriginal(element);
    if (adapterSource) {
        try {
            const url = new URL(adapterSource, document.baseURI);
            if (['http:', 'https:', 'file:'].includes(url.protocol)) return url.href;
        } catch (error) {
            // 解決できない場合は従来の経路へ落とす。
        }
    }
    let value = '';
    if (element.tagName === 'VIDEO') {
        // <source src> は属性値（相対 URL のことがある）を優先し、無ければ
        // 解決済みの IDL プロパティへ落とす。後段で document.baseURI で解決する。
        const sourceElement = element.querySelector('source[src]');
        const sourceValue = sourceElement
            ? (sourceElement.getAttribute?.('src') || sourceElement.src || '')
            : '';
        value = element.currentSrc || element.src || sourceValue || '';
    } else if (element.tagName === 'IMG') {
        value = getVideoLinkedAnchor(element)?.href || '';
    }
    if (!value) return null;
    try {
        const url = new URL(value, document.baseURI);
        return ['http:', 'https:', 'file:'].includes(url.protocol) ? url.href : null;
    } catch (_) {
        return null;
    }
}

function cancelVideoElement(element) {
    pendingVideoAnalyses.delete(element);
    const state = activeVideoAnalysisStates.get(element);
    if (!state || state.cancelled) return;
    state.cancelled = true;
    sendMessageToBrave({ action: 'cancelVideoMetadata', videoUrl: state.url }).catch(() => {});
}

function cleanupVideoElement(element) {
    if (!element) return;
    videoMetadataIntersectionObserver?.unobserve(element);
    observedVideoElements.delete(element);
    pendingVideoAnalyses.delete(element);
    cancelVideoElement(element);
    videoAnalyzedSources.delete(element);
    videoSelectedSources.delete(element);
    videoCandidateSeam.forget(element);
    removeBadge(element);
    if (element.tagName === 'IMG') imageAnalyzedSources.delete(element);
}


// 動画 observation は ui.js 側に移した。動画候補が現れた時だけ UI を遅延注入する。
let lazyVideoObservationStarted = false;
let lazyVideoObservationActivated = false;
let lazyVideoDiscoveryObserver = null;
let lazyVideoRetryTimer = null;
let lazyVideoRetryAttempts = 0;
const VIDEO_OBSERVATION_RETRY_LIMIT = 3;
const VIDEO_OBSERVATION_RETRY_DELAY_MS = 1000;

function hasVideoCandidate() {
    if (!document.querySelector) return false;
    if (document.querySelector('video')) return true;
    // アンカー外の動画ポスターもアダプターが動画候補を返すなら対象にする。
    return Array.from(document.querySelectorAll('img')).some(img => isVideoLinkedThumbnail(img));
}

/**
 * 動画候補を監視へ載せる継ぎ目。API 照会で原本が後から決まる一覧ページでは
 * 候補の成立が非同期になるため、ui.js の読込順に依存しない受け渡しが要る。
 * 継ぎ目のファイルが読めなかった場合は動画の受け渡しだけを諦め、content.js の
 * 本体（画像解析・バッジ付与）は動かし続ける。
 */
const videoCandidateSeam = (() => {
    const factory = typeof VideoObservationSeam !== 'undefined' && VideoObservationSeam
        ? VideoObservationSeam.createVideoCandidateSeam
        : null;
    if (typeof factory !== 'function') {
        return {
            request: () => false,
            markStarted: () => 0,
            forget: () => {},
            isStarted: () => false,
            pendingCount: () => 0,
        };
    }
    return factory({
        isCandidate: element => element.tagName === 'VIDEO' || isVideoLinkedThumbnail(element),
        isConnected: element => element.isConnected === true,
        observeCandidate: element => {
            const observe = window.observeVideoCandidate;
            if (typeof observe === 'function') observe(element);
        },
        // ui.js の読込と動画監視の開始を起動する（候補が無ければ何もしない）。
        activate: () => activateLazyVideoObservation(),
    });
})();

function scheduleLazyVideoRetry() {
    if (lazyVideoRetryTimer !== null || lazyVideoRetryAttempts >= VIDEO_OBSERVATION_RETRY_LIMIT) return;
    lazyVideoRetryTimer = setTimeout(() => {
        lazyVideoRetryTimer = null;
        lazyVideoRetryAttempts += 1;
        activateLazyVideoObservation();
    }, VIDEO_OBSERVATION_RETRY_DELAY_MS);
}

function activateLazyVideoObservation() {
    if (lazyVideoObservationActivated) return false;
    if (!hasVideoCandidate() && videoCandidateSeam.pendingCount() === 0) return false;
    lazyVideoObservationActivated = true;
    ensureLazyUiModule().then(() => {
        if (typeof observeVideoMetadata !== 'function') {
            lazyVideoObservationActivated = false;
            scheduleLazyVideoRetry();
            return;
        }
        observeVideoMetadata();
        // 読込前に成立した候補を、監視が動き出したここでまとめて引き渡す。
        videoCandidateSeam.markStarted();
        lazyVideoRetryAttempts = 0;
        if (lazyVideoDiscoveryObserver) {
            lazyVideoDiscoveryObserver.disconnect();
            lazyVideoDiscoveryObserver = null;
        }
    }).catch(() => {
        lazyVideoObservationActivated = false;
        scheduleLazyVideoRetry();
    });
    return true;
}

function startLazyVideoObservation() {
    if (lazyVideoObservationStarted) return;
    lazyVideoObservationStarted = true;
    const observer = new MutationObserver(() => {
        activateLazyVideoObservation();
    });
    lazyVideoDiscoveryObserver = observer;
    if (document.documentElement) {
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['href', 'src', 'type'],
        });
    }
    activateLazyVideoObservation();
}

/**
 * currentSrc が別画像へ変わった解析済み画像を後始末する。
 * srcset 候補の切り替わりは同じ画像として扱い、状態を落とさない。
 * @param {HTMLImageElement} img
 * @returns {boolean}
 */
function invalidateChangedImageSource(img) {
    const analyzedSource = imageAnalyzedSources.get(img);
    if (analyzedSource === undefined) return false;
    const currentIdentity = getImageSourceIdentity(img);
    if (isSameImageIdentity(analyzedSource, currentIdentity)) return false;

    imageAnalyzedSources.delete(img);
    clearImageAnalyzingBadge(img);
    clearImageCandidateFailures(img);
    removeBadge(img);
    processedImages.delete(img);

    const running = viewportAnalysisQueue.running.has(img);
    if (running) imageSourceRechecks.add(img);
    const activeObserver = viewportAnalysisQueue.observer;
    activeObserver?.unobserve(img);
    if (!running && img.isConnected) activeObserver?.observe(img);

    logImageDiagnostic('source-selection-change', img, {
        reason: 'source-selection',
        sameSrc: false,
        processed: processedImages.has(img),
        activeRequest: activeImageRequests.has(img),
        running,
    });
    return true;
}

/**
 * 画像監視を開始
 */
function observeImages() {
    // IntersectionObserverで可視範囲の画像のみ処理
    // 一度で unobserve せず、画面外へ出たイベントも受けて取り消しに使う
    const intersectionObserver = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            if (entry.target.tagName !== 'IMG') return;
            if (isVideoLinkedThumbnail(entry.target)) {
                viewportAnalysisQueue.cancel(entry.target, 'video-linked-thumbnail');
                return;
            }
            if (entry.isIntersecting) {
                viewportAnalysisQueue.enqueue(entry.target);
            } else {
                viewportAnalysisQueue.cancel(entry.target);
            }
        });
    }, {
        rootMargin: '50px' // 画面外50pxまで先読み
    });
    viewportAnalysisQueue.observer = intersectionObserver;

    // currentSrc は src/srcset 属性が変わらなくても、viewportやDPRに応じて
    // 別候補へ切り替わる。load/errorとviewport変更で解析済み画像を照合する。
    const handleImageResourceChange = (event) => {
        if (event.target?.tagName !== 'IMG') return;
        const img = event.target;
        const sourceChanged = invalidateChangedImageSource(img);
        if (sourceChanged || event.type !== 'load' || !img.isConnected ||
            processedImages.has(img) || viewportAnalysisQueue.running.has(img) ||
            viewportAnalysisQueue.pending.has(img) || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
            return;
        }
        if (typeof isImageAnalysisRetrySuppressed === 'function' && isImageAnalysisRetrySuppressed(img)) return;
        // A prior viewport check may have skipped an image before its intrinsic
        // dimensions were available. Re-observe it once on load so the now-known
        // dimensions receive a fresh size judgment.
        const activeObserver = viewportAnalysisQueue.observer;
        activeObserver?.unobserve(img);
        activeObserver?.observe(img);
    };
    if (!sourceSelectionListenersRegistered) {
        document.addEventListener('load', handleImageResourceChange, true);
        document.addEventListener('error', handleImageResourceChange, true);

        let sourceSelectionCheckPending = false;
        const scheduleSourceSelectionCheck = () => {
            if (sourceSelectionCheckPending || processedImages.size === 0) return;
            sourceSelectionCheckPending = true;
            window.requestAnimationFrame(() => {
                sourceSelectionCheckPending = false;
                for (const img of processedImages.keys()) {
                    invalidateChangedImageSource(img);
                }
            });
        };
        window.addEventListener('resize', scheduleSourceSelectionCheck, { passive: true });
        window.addEventListener('orientationchange', scheduleSourceSelectionCheck, { passive: true });
        sourceSelectionListenersRegistered = true;
    }

    // hover された画像は待機列の先頭へ昇格させる
    document.addEventListener('mouseover', (event) => {
        const target = event.target;
        if (target && target.tagName === 'IMG') {
            viewportAnalysisQueue.promote(target);
        }
    }, { passive: true, capture: true });

    // 既存の画像を監視対象に追加
    document.querySelectorAll('img').forEach((img) => {
        intersectionObserver.observe(img);
    });

    // MutationObserverでデバウンス処理
    let debounceTimer = null;
    const pendingNodes = new Set();

    const processPendingNodes = () => {
        pendingNodes.forEach((node) => {
            if (node.tagName === 'IMG') {
                intersectionObserver.observe(node);
            } else {
                node.querySelectorAll?.('img').forEach((img) => {
                    intersectionObserver.observe(img);
                });
            }
        });
        pendingNodes.clear();
    };


    // 変更監視のデバウンス処理
    let timeoutId = null;
    let globalUpdateTimeoutId = null;

    const observerCallback = (mutations) => {
        // まず pendingNodes にノードを追加してからデバウンスタイマーを設定する
        // (setTimeout コールバックは非同期だが、意図を明確にするため先に追加)
        mutations.forEach((mutation) => {
            mutation.addedNodes.forEach((node) => {
                if (node.nodeType === 1) { // ELEMENT_NODE
                    pendingNodes.add(node);
                }
            });

            mutation.removedNodes.forEach((node) => {
                if (node.nodeType === 1) {
                    if (node.tagName === 'IMG') {
                        cleanupRemovedImage(node);
                    } else {
                        const imgs = node.querySelectorAll('img');
                        imgs.forEach(img => cleanupRemovedImage(img));
                    }
                }
            });
            if (mutation.type === 'attributes') {
                const target = mutation.target;
                if (target.tagName === 'IMG') {
                    if (['src', 'srcset'].includes(mutation.attributeName)) {
                        const sameSrc = mutation.oldValue === target.getAttribute(mutation.attributeName);
                        const recordedIdentity = imageAnalyzedSources.get(target);
                        const sameImage = isSameImageAfterSourceAttributeMutation(target, sameSrc, recordedIdentity);
                        logImageDiagnostic('src-mutation', target, {
                            reason: 'src-change',
                            sameSrc: sameImage,
                            processed: processedImages.has(target),
                            activeRequest: activeImageRequests.has(target),
                            running: viewportAnalysisQueue.running.has(target),
                        });
                        if (!sameImage) {
                            imageAnalyzedSources.delete(target);
                            clearImageCandidateFailures(target);
                            clearImageAnalyzingBadge(target);
                            const currentBadge = processedImages.get(target)?.badge;
                            const linkedVideoSource = getVideoMetadataSource(target);
                            if (currentBadge?._mediaType === 'video' && currentBadge._originalUrl === linkedVideoSource) {
                                processedImages.get(target)?.updatePosition?.();
                            } else {
                                removeBadge(target);
                                processedImages.delete(target);
                            }
                            if (viewportAnalysisQueue.running.has(target)) {
                                imageSourceRechecks.add(target);
                            }
                            intersectionObserver.unobserve(target);
                            pendingNodes.add(target);
                        }
                    } else if (['style', 'class', 'width', 'height', 'transform'].includes(mutation.attributeName)) {
                        const data = processedImages.get(target);
                        if (data && data.updatePosition) {
                            data.updatePosition();
                        }
                    }
                } else if (target.tagName === 'SOURCE') {
                    if (processSourceElementAttributeMutation(target, mutation.attributeName)) {
                        pendingNodes.add(target);
                    }
                }
            }
            if (mutation.type === 'childList') {
                const target = mutation.target;
                if (target && target.tagName === 'PICTURE' && typeof target.querySelector === 'function') {
                    const img = target.querySelector('img');
                    if (img) {
                        const changed = invalidateChangedImageSource(img);
                        if (changed) pendingNodes.add(img);
                    }
                }
            }
        });

        if (timeoutId) {
            clearTimeout(timeoutId);
        }

        // 頻繁な実行を防ぐため、デバウンスを入れる
        // Pixivなどの高速スクロールに対応するため、100msから30msに短縮
        timeoutId = setTimeout(() => {
            processPendingNodes();
        }, 30);

        // フルスクリーンモーダルなどが開いた際にバッジの遮蔽状態を再計算する
        // DOMの追加・削除があった場合に実行
        // ここもデバウンスする
        if (globalUpdateTimeoutId) {
            clearTimeout(globalUpdateTimeoutId);
        }
        globalUpdateTimeoutId = setTimeout(() => {
            if (typeof window.forceUpdateAllBadges === 'function') {
                window.forceUpdateAllBadges();
            }
        }, 150); // processPendingNodesより少し後に実行

        spaUrlTracker?.schedule();
    };

    const setupObserver = () => {
        if (!document.body) {
            debugLog('[AI Meta Viewer] document.body not found, waiting for DOMContentLoaded');
            window.addEventListener('DOMContentLoaded', setupObserver, { once: true });
            return;
        }

        const observer = new MutationObserver(observerCallback);
        // 親リンクの href 差し替えは監視対象に含めない（ページ全体のリンク属性を
        // 監視するコストに見合わないため）。リンク先の変化は src 変更や
        // 再スキャンの自然契機で拾う。
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeOldValue: true,
            attributeFilter: ['src', 'srcset', 'media', 'sizes', 'type', 'style', 'class', 'width', 'height', 'transform']
        });

        // 初期ロード時の処理
        processPendingNodes();
    };

    setupObserver();
}

/**
 * 画像が直接表示されているかチェック
 * @returns {boolean}
 */
function isDirectImageView() {
    if (!document.body) return false; // bodyが存在しない場合はfalse

    // Content-Typeが画像の場合、または<img>タグが1つだけでbodyの直下にある場合
    const images = document.querySelectorAll('img');
    if (images.length === 1 && images[0].parentElement === document.body) {
        return true;
    }
    // bodyの子要素が<img>のみの場合
    if (document.body.children.length === 1 && document.body.children[0].tagName === 'IMG') {
        return true;
    }
    return false;
}



/**
 * Background Scriptからのメッセージを処理
 */
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    // 拡張機能のコンテキストが無効化されている場合は処理を停止
    if (!isExtensionContextValid()) {
        debugLog({ category: 'message', phase: 'content', errorType: 'unknown', retryable: false });
        return false;
    }

    if (request.action === 'hostCooldownCleared') {
        handleHostCooldownClearedNotification(request);
        return false;
    }

    if (request.action === 'hostCooldownStarted') {
        handleHostCooldownStartedNotification(request);
        return false;
    }

    if (request.action === 'triggerScan') {
        // 拡張機能アイコンクリック時のスキャン実行
        debugLog('[AI Meta Viewer] Trigger scan requested');
        clearAllImageAnalysisFailures();
        observeImages();
        startLazyVideoObservation();
        observeSiteSpecificElements();
        sendResponse({ success: true });
        return true;
    }

    if (request.action === 'debugSafetensorsLinks') {
        // デバッグ用：safetensorsリンクを手動検索
        const links = document.querySelectorAll('a[href*=".safetensors"]');
        debugLog(`[AI Meta Viewer] Found ${links.length} safetensors links:`, Array.from(links).map(l => l.href));
        if (links.length > 0) {
            // scanner.jsが読み込まれているかチェック
            if (typeof triggerSafetensorsScan === 'function') {
                triggerSafetensorsScan(Array.from(links));
            }
        }
        sendResponse({ success: true, count: links.length });
        return true;
    }

    if (request.action === 'clearMemoryCaches') {
        // メモリキャッシュのクリア
        debugLog('[AI Meta Viewer] Clearing memory caches');

        // contentMetadataCache をクリア
        const metadataCacheSize = contentMetadataCache.size;
        contentMetadataCache.clear();
        clearAllImageAnalysisFailures();

        // processedImages をクリア (badge_controller.js で定義されている場合)
        let processedImagesSize = 0;
        if (typeof processedImages !== 'undefined') {
            processedImagesSize = processedImages.size;
            for (const img of processedImages.keys()) imageAnalyzedSources.delete(img);
            processedImages.clear();
        }
        for (const element of videoSelectedSources.keys()) {
            videoAnalyzedSources.delete(element);
            if (element.isConnected) {
                videoMetadataIntersectionObserver?.unobserve(element);
                videoMetadataIntersectionObserver?.observe(element);
            }
        }

        debugLog(`[AI Meta Viewer] Cleared ${metadataCacheSize} metadata cache entries and ${processedImagesSize} processed images`);
        sendResponse({
            success: true,
            clearedItems: {
                metadataCache: metadataCacheSize,
                processedImages: processedImagesSize
            }
        });
        return true;
    }

    if (request.action === 'showNotification') {
        // 通知表示 (ダウンロード失敗時など)
        if (request.message) {
            // 通知内容を診断ログへ渡さず、固定カテゴリだけをdebugLogへ渡す。
            debugLog({ category: 'message', phase: 'content', errorType: 'unknown' });
            // 実際の通知UIは必要に応じて実装
        }
        sendResponse({ success: true });
        return true;
    }
});
