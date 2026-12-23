// background.js - Universal Background Script (Chrome & Firefox)
const INITIALIZATION_STATES = Object.freeze({
    PENDING: 'pending',
    READY: 'ready',
    FATAL: 'fatal',
});
const SAFE_DIAGNOSTIC_MAX_LENGTH = 240;
const SAFE_CATEGORIES = Object.freeze([
    'acquisition', 'file-access', 'representation-mismatch', 'resource-limit',
    'scanner-failure', 'cancelled', 'cache', 'download', 'fatal-initialization', 'message',
    'parser', 'scanner', 'settings', 'storage', 'unknown',
]);
const SAFE_PHASES = Object.freeze([
    'background', 'content', 'download', 'initialization', 'settings', 'acquisition', 'scanner', 'unknown',
]);
const SAFE_ERROR_TYPES = Object.freeze([
    'abort', 'import', 'invalid-response', 'network', 'storage', 'timeout', 'unknown',
]);
const SAFE_SCHEMES = Object.freeze(['file', 'http', 'https', 'blob']);
const SAFE_SCANNER_STATUSES = Object.freeze([
    'complete', 'empty-confirmed', 'found', 'invalid-png', 'not-found',
    'partial', 'unresolved', 'unsupported-format', 'resource-limit',
    'scanner-failure', 'cancelled', 'unknown',
]);
const SAFE_DEBUG_EVENTS = Object.freeze([
    'request-start', 'cache-lookup', 'parse-result', 'request-failure',
    'check-skipped', 'analysis-skip', 'analysis-start', 'stale-result', 'cache-hit', 'cache-miss', 'response',
    'analysis-complete', 'badge-show', 'cancel', 'queue-skip', 'queue-enqueue',
    'queue-cancel-pending', 'queue-finish', 'dom-remove', 'src-mutation', 'source-selection-change',
]);
const SAFE_CACHE_STATES = Object.freeze([
    'miss', 'hit-positive', 'hit-empty', 'hit-legacy-empty', 'legacy-empty-reparse',
]);
const SAFE_ANALYSIS_OUTCOMES = Object.freeze([
    'resolved', 'confirmed-empty', 'unresolved', 'resource-limit', 'failure', 'cancelled', 'source-changed',
]);
const SAFE_DEBUG_REASONS = Object.freeze([
    'processed-marker', 'viewport-exit', 'dom-removed', 'src-change', 'source-selection',
    'request-active', 'request-inactive', 'already-running', 'already-pending', 'queue-overflow',
    'context-invalid', 'no-src', 'site-excluded', 'too-small',
    'retry-suppressed', 'persisted-empty', 'host-cooldown', 'permanent-failure',
]);

let initializationState = INITIALIZATION_STATES.PENDING;
let fatalInitializationSignalEmitted = false;
let settings = { debugMode: false };
let settingsLoaded = false;

function isDebugDetectionEnabled() {
    return typeof settings !== 'undefined' && settings != null &&
        (settings.debugAllDetections === true || settings.debugForceFullFetch === true);
}
const pendingContentDiagnosticLogs = [];
const MAX_PENDING_CONTENT_DIAGNOSTIC_LOGS = 256;

function getSafeEnum(value, allowedValues) {
    return allowedValues.includes(value) ? value : 'unknown';
}

function inferSafeCategory(value) {
    if (typeof value !== 'string') return 'unknown';
    const lowerValue = value.toLowerCase();
    if (lowerValue.includes('fatal') || lowerValue.includes('import script')) {
        return 'fatal-initialization';
    }
    if (lowerValue.includes('cache')) return 'cache';
    if (lowerValue.includes('storage')) return 'storage';
    if (lowerValue.includes('setting')) return 'settings';
    if (lowerValue.includes('download')) return 'download';
    if (lowerValue.includes('message') || lowerValue.includes('notify')) return 'message';
    if (lowerValue.includes('scan')) return 'scanner';
    if (lowerValue.includes('parse') || lowerValue.includes('metadata')) return 'parser';
    if (lowerValue.includes('fetch') || lowerValue.includes('range') || lowerValue.includes('network')) {
        return 'acquisition';
    }
    return 'unknown';
}

function inferSafeErrorType(value) {
    if (typeof value !== 'string') return 'unknown';
    const lowerValue = value.toLowerCase();
    if (lowerValue.includes('timeout') || lowerValue.includes('stall')) return 'timeout';
    if (lowerValue.includes('abort')) return 'abort';
    if (lowerValue.includes('import')) return 'import';
    if (lowerValue.includes('storage') || lowerValue.includes('quota')) return 'storage';
    if (lowerValue.includes('network') || lowerValue.includes('fetch')) return 'network';
    if (lowerValue.includes('invalid') || lowerValue.includes('response')) return 'invalid-response';
    return 'unknown';
}

function getSafeScheme(value) {
    try {
        const protocol = typeof value === 'string'
            ? new URL(value).protocol
            : value?.protocol;
        const scheme = typeof protocol === 'string' ? protocol.replace(/:$/, '').toLowerCase() : '';
        return SAFE_SCHEMES.includes(scheme) ? scheme : undefined;
    } catch (error) {
        return undefined;
    }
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

function applySafeDiagnosticObject(diagnostic, value) {
    if (value === null || typeof value !== 'object') return;

    try {
        if (value instanceof Error || typeof value.name === 'string') {
            diagnostic.errorType = inferSafeErrorType(value.name);
        }
        const safeKeys = [
            'category', 'phase', 'status', 'bodyPresent', 'scannerStatus', 'retryable',
            'event', 'cacheState', 'analysisOutcome', 'urlId', 'reason', 'imageId',
            'runId', 'imageIndex', 'candidateIndex', 'width', 'height',
            'processed', 'activeRequest', 'sameSrc', 'running', 'cancelled',
        ];
        for (const key of safeKeys) {
            if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
            const entry = value[key];
            if (key === 'category') diagnostic.category = getSafeEnum(entry, SAFE_CATEGORIES);
            if (key === 'phase') diagnostic.phase = getSafeEnum(entry, SAFE_PHASES);
            if (key === 'status' && Number.isInteger(entry) && entry >= 100 && entry <= 599) {
                diagnostic.status = entry;
            }
            if (key === 'bodyPresent' && typeof entry === 'boolean') diagnostic.bodyPresent = entry;
            if (key === 'retryable' && typeof entry === 'boolean') diagnostic.retryable = entry;
            if (key === 'scannerStatus') {
                diagnostic.scannerStatus = getSafeEnum(entry, SAFE_SCANNER_STATUSES);
            }
            if (key === 'event' && SAFE_DEBUG_EVENTS.includes(entry)) diagnostic.event = entry;
            if (key === 'cacheState' && SAFE_CACHE_STATES.includes(entry)) diagnostic.cacheState = entry;
            if (key === 'analysisOutcome' && SAFE_ANALYSIS_OUTCOMES.includes(entry)) diagnostic.analysisOutcome = entry;
            if (key === 'urlId' && typeof entry === 'string' && /^[a-f0-9]{16}$/.test(entry)) {
                diagnostic.urlId = entry;
            }
            if (key === 'reason' && SAFE_DEBUG_REASONS.includes(entry)) diagnostic.reason = entry;
            if (['imageId', 'runId', 'imageIndex', 'candidateIndex', 'width', 'height'].includes(key) &&
                Number.isSafeInteger(entry) && entry >= 0) {
                diagnostic[key] = entry;
            }
            if (['processed', 'activeRequest', 'sameSrc', 'running', 'cancelled'].includes(key) && typeof entry === 'boolean') {
                diagnostic[key] = entry;
            }
        }
        const scheme = getSafeScheme(value.url || value);
        if (scheme) diagnostic.scheme = scheme;
        if (typeof value.errorType === 'string') {
            diagnostic.errorType = getSafeEnum(value.errorType, SAFE_ERROR_TYPES);
        }
        if (typeof value.errorName === 'string') {
            diagnostic.errorType = inferSafeErrorType(value.errorName);
        }
        if (value.error && typeof value.error === 'object') {
            applySafeDiagnosticObject(diagnostic, value.error);
        }
    } catch (error) {
        // 異常なgetterやProxyは展開せず、固定のunknownへ落とす。
        diagnostic.errorType = 'unknown';
    }
}

function toSafeDiagnostic(...args) {
    const diagnostic = {
        category: 'unknown',
        phase: 'background',
        errorType: 'unknown',
        redacted: true,
    };

    for (const value of args) {
        if (typeof value === 'string') {
            const category = inferSafeCategory(value);
            if (category !== 'unknown') diagnostic.category = category;
            const errorType = inferSafeErrorType(value);
            if (errorType !== 'unknown') diagnostic.errorType = errorType;
            const scheme = getSafeScheme(value);
            if (scheme) diagnostic.scheme = scheme;
        } else if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
            diagnostic.status = value;
        } else {
            applySafeDiagnosticObject(diagnostic, value);
        }
    }

    diagnostic.category = getSafeEnum(diagnostic.category, SAFE_CATEGORIES);
    diagnostic.phase = getSafeEnum(diagnostic.phase, SAFE_PHASES);
    diagnostic.errorType = getSafeEnum(diagnostic.errorType, SAFE_ERROR_TYPES);
    return diagnostic;
}

function formatSafeDiagnostic(diagnostic) {
    const booleanValidator = (value) => typeof value === 'boolean';
    const safeIntegerValidator = (value) => Number.isSafeInteger(value);
    return globalThis.SafeDiagnostics.formatSafeDiagnostic(diagnostic, {
        orderedKeys: [
            'category', 'phase', 'errorType', 'status', 'bodyPresent', 'scannerStatus',
            'retryable', 'scheme', 'event', 'urlId', 'cacheState', 'analysisOutcome',
            'imageId', 'runId', 'imageIndex', 'candidateIndex', 'reason',
            'activeRequest', 'processed', 'running', 'sameSrc', 'cancelled', 'width', 'height',
        ],
        enums: {
            category: SAFE_CATEGORIES,
            phase: SAFE_PHASES,
            errorType: SAFE_ERROR_TYPES,
            scannerStatus: SAFE_SCANNER_STATUSES,
            scheme: SAFE_SCHEMES,
            event: SAFE_DEBUG_EVENTS,
            cacheState: SAFE_CACHE_STATES,
            analysisOutcome: SAFE_ANALYSIS_OUTCOMES,
            reason: SAFE_DEBUG_REASONS,
        },
        validators: {
            urlId: (value) => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value),
            imageId: safeIntegerValidator,
            runId: safeIntegerValidator,
            imageIndex: safeIntegerValidator,
            candidateIndex: safeIntegerValidator,
            width: safeIntegerValidator,
            height: safeIntegerValidator,
            activeRequest: booleanValidator,
            processed: booleanValidator,
            running: booleanValidator,
            sameSrc: booleanValidator,
            cancelled: booleanValidator,
        },
        omitUnknown: true,
        maxLength: SAFE_DIAGNOSTIC_MAX_LENGTH,
    });
}

function debugLog(...args) {
    if (settings?.debugMode !== true) return;
    console.log(formatSafeDiagnostic(toSafeDiagnostic(...args)));
}

function emitFatalInitializationFailure() {
    if (fatalInitializationSignalEmitted) return;
    initializationState = INITIALIZATION_STATES.FATAL;
    fatalInitializationSignalEmitted = true;
    const diagnostic = {
        category: 'fatal-initialization',
        phase: 'initialization',
        errorType: 'import',
        retryable: false,
        redacted: true,
    };
    let formatted = 'category=fatal-initialization phase=initialization errorType=import retryable=false redacted=true';
    try {
        formatted = formatSafeDiagnostic(diagnostic);
    } catch (_) {
        // shared_diagnostics.js 自体のロード失敗時も、この固定診断だけは必ず出す。
    }
    console.error(`[AI Meta Viewer] ${formatted}`);
}

function createInitializationUnavailableResult() {
    return {
        success: false,
        error: 'Background initialization unavailable.',
        diagnostics: {
            category: 'fatal-initialization',
            phase: 'initialization',
            errorType: 'import',
            retryable: false,
            redacted: true,
        },
    };
}

try {
    importScripts('shared_diagnostics.js', 'metadata_classifier.js', 'pako.js', 'jszip.min.js', 'parser.js', 'video_parser.js', 'video_range_reader.js', 'png_metadata_scanner.js');
    initializationState = INITIALIZATION_STATES.READY;
} catch (error) {
    emitFatalInitializationFailure();
}

// 分類器が読めなかった場合、表示ゲートは旧述語（キーの有無）へ退避する。
// 静かに劣化させず、診断ログに 1 回だけ残す（R16）。
if (typeof MetadataClassifier === 'undefined') {
    debugLog('[AI Meta Viewer] classifier-missing: metadata_classifier.js was not loaded; the display gate falls back to key presence.');
}

// ブラウザAPI統一（Chrome/Firefox両対応）
const browserAPI = (() => {
    if (typeof browser !== 'undefined') {
        // Firefox
        return browser;
    } else if (typeof chrome !== 'undefined') {
        // Chrome - Promiseラッパーを追加
        const chromeAPI = { ...chrome };

        // Chrome APIをPromise化
        if (chrome.storage && chrome.storage.local) {
            const callbackPromise = (method, args) => new Promise((resolve, reject) => {
                try {
                    method(...args, (result) => {
                        if (chrome.runtime.lastError) {
                            reject(new Error(chrome.runtime.lastError.message));
                        } else {
                            resolve(result);
                        }
                    });
                } catch (error) {
                    reject(error);
                }
            });
            chromeAPI.storage = {
                local: {
                    get: (keys) => callbackPromise(chrome.storage.local.get.bind(chrome.storage.local), [keys]),
                    set: (items) => callbackPromise(chrome.storage.local.set.bind(chrome.storage.local), [items]),
                    remove: (keys) => callbackPromise(chrome.storage.local.remove.bind(chrome.storage.local), [keys]),
                    clear: () => callbackPromise(chrome.storage.local.clear.bind(chrome.storage.local), []),
                    getBytesInUse: (keys) => callbackPromise(chrome.storage.local.getBytesInUse.bind(chrome.storage.local), [keys]),
                    ...(typeof chrome.storage.local.getKeys === 'function'
                        ? {
                            getKeys: () => callbackPromise(chrome.storage.local.getKeys.bind(chrome.storage.local), []),
                        }
                        : {}),
                },
                sync: {
                    get: (keys) => callbackPromise(chrome.storage.sync.get.bind(chrome.storage.sync), [keys]),
                    set: (items) => callbackPromise(chrome.storage.sync.set.bind(chrome.storage.sync), [items])
                }
            };
        }

        if (chrome.tabs) {
            chromeAPI.tabs = {
                query: (queryInfo) => new Promise(resolve => chrome.tabs.query(queryInfo, resolve)),
                sendMessage: (tabId, message) => new Promise((resolve, reject) => {
                    chrome.tabs.sendMessage(tabId, message, (response) => {
                        if (chrome.runtime.lastError) {
                            reject(new Error(chrome.runtime.lastError.message));
                        } else {
                            resolve(response);
                        }
                    });
                })
            };
        }

        return chromeAPI;
    }

    throw new Error('No browser API available');
})();

// 環境検出
const isFirefox = typeof browser !== 'undefined';
const isChrome = typeof chrome !== 'undefined' && !isFirefox;
// --- 配信ホスト単位のクールダウン（429/403 等のブロック・レート制限対策） ---
// 画像単位ではなくホスト（origin）単位で冷却し、複数タブ・複数画像からの
// 同時再試行を抑える。MV3 の Service Worker は停止し得るため、タイマーではなく
// 永続化した時刻で判定する。
const HOST_COOLDOWN_BASE_MS = 30 * 1000;
const HOST_COOLDOWN_MAX_MS = 10 * 60 * 1000;
const HOST_COOLDOWN_TTL_MS = 60 * 60 * 1000;
const HOST_COOLDOWN_MAX_ENTRIES = 100;
const HOST_COOLDOWN_STORAGE_KEY = 'aiMetaViewerHostCooldownV1';
const HOST_COOLDOWN_META_STORAGE_KEY = 'aiMetaViewerHostCooldownMetaV1';
const HOST_COOLDOWN_PROBE_WAIT_MS = 2000;
const HOST_COOLDOWN_PROBE_STALE_MS = 4 * 60 * 1000;
const HOST_COOLDOWN_PROBE_FAILURE_LIMIT = 3;
const HOST_COOLDOWN_RETRY_AFTER_MAX_MS = 30 * 60 * 1000;
const HOST_COOLDOWN_FUTURE_SKEW_MS = 60 * 1000;
const HOST_COOLDOWN_SAVE_RETRY_BASE_MS = 1000;
const HOST_COOLDOWN_SAVE_RETRY_MAX_MS = 30000;
// 世代マップの上限。古いホストから捨てて無制限の蓄積を防ぐ。
const HOST_COOLDOWN_MAX_GENERATIONS = 200;
const HOST_COOLDOWN_ALARM_PREFIX = 'hostCooldown:';
// 同一 origin への実リクエスト送信間隔と同時本数。処理の進行を待たせないため
// 待機はホスト単位のキューで行い、他ホストの要求は待たせない。
// 300ms の間隔・同時 2 本は、アダプターが requestIntervalMs を宣言した
// ホスト（content から要求ごとに通知される）と、429 を受けた origin だけに
// 適用する。それ以外は間隔なし・同時 4 本（content 側の同時実行上限）とする。
const HOST_PACING_DEFAULT_INTERVAL_MS = 300;
const HOST_PACING_MAX_INTERVAL_MS = 5000;
const HOST_PACING_MAX_INFLIGHT = 2;
const HOST_PACING_UNPACED_MAX_INFLIGHT = 4;
const HOST_PACING_MAX_ENTRIES = 100;
const HOST_PACING_STATE_TTL_MS = 10 * 60 * 1000;
const HOST_PACING_PENALTY_DECAY_MS = 60 * 1000;
const HOST_PACING_MAX_PENALTY_LEVEL = 4;
let hostCooldownStates = new Map();
let hostCooldownGenerations = new Map();
// 手動解除の系列。退役（TTL失効）と区別し、解除前の遅延結果だけを捨てる。
let hostCooldownClearCounters = new Map();
let hostCooldownClearSeq = 0;
let hostPacingStates = new Map();
// requestIntervalMs を宣言したアダプターの origin。TTL 付きで保持する。
let hostPacingTargetOrigins = new Map();
let hostCooldownAlarmInFlight = new Set();
let hostCooldownSaveTimer = null;
let hostCooldownSaveRetryTimer = null;
let hostCooldownSaveRetryDelayMs = HOST_COOLDOWN_SAVE_RETRY_BASE_MS;
let hostCooldownNeedsSave = false;
let hostCooldownEpoch = 0;
let hostCooldownProbeSequence = 0;

function parseRetryAfterMs(value) {
    if (value == null) return 0;
    const trimmed = String(value).trim();
    if (!trimmed) return 0;
    if (/^\d+$/.test(trimmed)) {
        return Math.min(Number(trimmed) * 1000, HOST_COOLDOWN_RETRY_AFTER_MAX_MS);
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) return 0;
    const delta = parsed - Date.now();
    if (delta <= 0) return 0;
    return Math.min(delta, HOST_COOLDOWN_RETRY_AFTER_MAX_MS);
}

/**
 * X-RateLimit-Reset を待ち時間へ変換する。epoch 秒・epoch ミリ秒・相対秒・
 * HTTP 日時のいずれも受け付ける。
 * @param {string|null} value
 * @param {number} [now]
 * @returns {number}
 */
function parseRateLimitResetMs(value, now = Date.now()) {
    if (value == null) return 0;
    const trimmed = String(value).trim();
    if (!trimmed) return 0;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const numeric = Number(trimmed);
        if (!Number.isFinite(numeric) || numeric <= 0) return 0;
        if (numeric >= 1e12) {
            const delta = numeric - now;
            return delta > 0 ? Math.min(delta, HOST_COOLDOWN_RETRY_AFTER_MAX_MS) : 0;
        }
        if (numeric >= 1e9) {
            const delta = numeric * 1000 - now;
            return delta > 0 ? Math.min(delta, HOST_COOLDOWN_RETRY_AFTER_MAX_MS) : 0;
        }
        return Math.min(numeric * 1000, HOST_COOLDOWN_RETRY_AFTER_MAX_MS);
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) return 0;
    const delta = parsed - now;
    if (delta <= 0) return 0;
    return Math.min(delta, HOST_COOLDOWN_RETRY_AFTER_MAX_MS);
}

/**
 * 応答ヘッダから待ち時間を取り出す（Retry-After と X-RateLimit-Reset の大きい方）。
 * @param {Response|Object|null} response
 * @returns {number}
 */
function getResponseRateLimitDelayMs(response) {
    const retryAfterMs = parseRetryAfterMs(response?.headers?.get?.('Retry-After'));
    const resetMs = parseRateLimitResetMs(response?.headers?.get?.('X-RateLimit-Reset'));
    return Math.max(retryAfterMs, resetMs);
}

function createPacingWaitAbortError() {
    const error = new Error('Host pacing wait aborted.');
    error.name = 'AbortError';
    error.pacingWait = true;
    return error;
}

function createResponseStatusError(response, message) {
    const error = new Error(message);
    error.name = 'ResponseStatusError';
    if (response && Number.isInteger(response.status)) {
        error.status = response.status;
    }
    if (response && typeof response.url === 'string' && response.url) {
        error.responseUrl = response.url;
    }
    const waitMs = getResponseRateLimitDelayMs(response);
    if (waitMs > 0) error.retryAfterMs = waitMs;
    return error;
}

function getHostnameForCooldown(imageUrl) {
    if (typeof imageUrl !== 'string' || !imageUrl) return '';
    try {
        const url = new URL(imageUrl);
        if (!['http:', 'https:'].includes(url.protocol)) return '';
        // scheme・hostname・port を区別する（origin 単位）。
        return url.origin.toLowerCase();
    } catch (_) {
        return '';
    }
}

function createHostCooldownDeferredResult(hostGate) {
    return {
        success: false,
        analysisState: 'unresolved',
        hostCooldown: true,
        retryAfterMs: hostGate.retryAfterMs,
        hostCooldownOrigin: hostGate.host,
        hostCooldownGeneration: hostCooldownGenerations.get(hostGate.host) || 0,
        hostCooldownEpoch: hostCooldownEpoch,
        diagnostics: {
            category: 'acquisition',
            phase: 'background',
            errorType: 'network',
            retryable: true,
            ...(Number.isInteger(hostGate.status) ? { status: hostGate.status } : {}),
        },
    };
}

async function notifyTabsHostCooldownCleared(host, options) {
    const opts = options || {};
    try {
        if (!browserAPI?.tabs?.query || !browserAPI?.tabs?.sendMessage) return;
        const tabs = await browserAPI.tabs.query({});
        const message = {
            action: 'hostCooldownCleared',
            host: host || '',
            clearedAll: opts.clearedAll === true || !host,
            epoch: Number.isFinite(opts.epoch) ? opts.epoch : hostCooldownEpoch,
            notifiedAt: Number.isFinite(opts.notifiedAt) ? opts.notifiedAt : Date.now(),
            ...(host ? {
                generation: Number.isFinite(opts.generation)
                    ? Math.max(0, Math.floor(opts.generation))
                    : (hostCooldownGenerations.get(host) || 0),
            } : {}),
        };
        for (const tab of tabs || []) {
            if (!tab || tab.id == null) continue;
            try {
                await browserAPI.tabs.sendMessage(tab.id, message);
            } catch (_) { /* content script の無いタブは無視 */ }
        }
    } catch (_) { /* 通知失敗は解析を止めない */ }
}

/**
 * 世代を上限つきで記録する（参照順を更新し、古いホストから捨てる）。
 * @param {string} host
 * @param {number} generation
 * @returns {number}
 */
function rememberHostCooldownGeneration(host, generation) {
    if (!host) return 0;
    const next = Math.max(hostCooldownGenerations.get(host) || 0, Number.isFinite(generation) ? Math.floor(generation) : 0);
    hostCooldownGenerations.delete(host);
    hostCooldownGenerations.set(host, next);
    while (hostCooldownGenerations.size > HOST_COOLDOWN_MAX_GENERATIONS) {
        const oldest = hostCooldownGenerations.keys().next().value;
        if (oldest === undefined) break;
        hostCooldownGenerations.delete(oldest);
    }
    return next;
}

/**
 * 複数ホストの解除をタブへまとめて通知する（対象タブの検索は1回）。
 * @param {Array<[string, number]>} hostGenerations
 * @param {Object} [options]
 */
async function notifyTabsHostsCooldownCleared(hostGenerations, options) {
    const opts = options || {};
    const entries = (hostGenerations || []).filter(entry => Array.isArray(entry) && entry[0]);
    if (entries.length === 0) return;
    try {
        if (!browserAPI?.tabs?.query || !browserAPI?.tabs?.sendMessage) return;
        const tabs = await browserAPI.tabs.query({});
        const message = {
            action: 'hostCooldownCleared',
            host: entries.length === 1 ? entries[0][0] : '',
            hosts: entries.map(entry => entry[0]),
            generations: entries.map(entry => [entry[0], entry[1]]),
            clearedAll: opts.clearedAll === true,
            epoch: Number.isFinite(opts.epoch) ? opts.epoch : hostCooldownEpoch,
            notifiedAt: Number.isFinite(opts.notifiedAt) ? opts.notifiedAt : Date.now(),
        };
        for (const tab of tabs || []) {
            if (!tab || tab.id == null) continue;
            try {
                await browserAPI.tabs.sendMessage(tab.id, message);
            } catch (_) { /* content script の無いタブは無視 */ }
        }
    } catch (_) { /* 通知失敗は解析を止めない */ }
}

function retireHostCooldownHosts(hosts, options) {
    const entries = [];
    for (const host of hosts || []) {
        if (!host) continue;
        const generation = rememberHostCooldownGeneration(host, (hostCooldownGenerations.get(host) || 0) + 1);
        entries.push([host, generation]);
    }
    for (const [host] of entries) clearHostCooldownAlarm(host);
    if (entries.length > 0 && options?.notify !== false) {
        void notifyTabsHostsCooldownCleared(entries, {
            epoch: hostCooldownEpoch,
            notifiedAt: options?.notifiedAt || Date.now(),
        });
    }
    return entries;
}

/**
 * 冷却状態を通知つきで退役させる。世代を進めるので、削除を解除通知と
 * 同じ意味で content へ伝えられる（旧失敗要素が永久抑制にならない）。
 * @param {string} host
 * @param {Object} [options]
 */
function retireHostCooldownHost(host, options) {
    if (!host) return false;
    retireHostCooldownHosts([host], options);
    return true;
}

/**
 * 手動解除カウンタも上限つきで保つ（参照したホストを末尾へ移す）。
 * @param {string} host
 * @returns {number}
 */
function bumpHostCooldownClearCounter(host) {
    if (!host) return 0;
    const next = (hostCooldownClearCounters.get(host) || 0) + 1;
    hostCooldownClearCounters.delete(host);
    hostCooldownClearCounters.set(host, next);
    while (hostCooldownClearCounters.size > HOST_COOLDOWN_MAX_GENERATIONS) {
        const oldest = hostCooldownClearCounters.keys().next().value;
        if (oldest === undefined) break;
        hostCooldownClearCounters.delete(oldest);
    }
    return next;
}

function pruneHostCooldownStates(now = Date.now()) {
    const retired = [];
    for (const [host, state] of Array.from(hostCooldownStates.entries())) {
        if (!state || !Number.isFinite(state.updatedAt) || now - state.updatedAt >= HOST_COOLDOWN_TTL_MS) {
            hostCooldownStates.delete(host);
            retired.push(host);
        }
    }
    if (hostCooldownStates.size > HOST_COOLDOWN_MAX_ENTRIES) {
        // 冷却中・プローブ中のホストは優先して残し、待機中/期限切れの古い順から捨てる。
        for (const [host, state] of Array.from(hostCooldownStates.entries())) {
            if (hostCooldownStates.size <= HOST_COOLDOWN_MAX_ENTRIES) break;
            const active = state && (state.probeInFlight || (Number.isFinite(state.cooldownUntil) && state.cooldownUntil > now));
            if (!active) {
                hostCooldownStates.delete(host);
                retired.push(host);
            }
        }
    }
    if (retired.length > 0) retireHostCooldownHosts(retired);
}

async function flushHostCooldownStates() {
    if (hostCooldownSaveTimer !== null) {
        clearTimeout(hostCooldownSaveTimer);
        hostCooldownSaveTimer = null;
    }
    if (hostCooldownSaveRetryTimer !== null) {
        clearTimeout(hostCooldownSaveRetryTimer);
        hostCooldownSaveRetryTimer = null;
    }
    if (!hostCooldownNeedsSave) return;
    hostCooldownNeedsSave = false;
    try {
        if (!browserAPI?.storage?.local) return;
        pruneHostCooldownStates();
        const meta = JSON.stringify({
            epoch: hostCooldownEpoch,
            generations: Array.from(hostCooldownGenerations.entries()),
        });
        await browserAPI.storage.local.set({
            [HOST_COOLDOWN_STORAGE_KEY]: JSON.stringify(Array.from(hostCooldownStates.entries())),
            [HOST_COOLDOWN_META_STORAGE_KEY]: meta,
        });
        hostCooldownSaveRetryDelayMs = HOST_COOLDOWN_SAVE_RETRY_BASE_MS;
    } catch (_) {
        // 保存失敗分は次の変更・flush、または自動再試行で再保存する。
        hostCooldownNeedsSave = true;
        if (hostCooldownSaveRetryTimer === null) {
            const delay = hostCooldownSaveRetryDelayMs;
            hostCooldownSaveRetryDelayMs = Math.min(delay * 2, HOST_COOLDOWN_SAVE_RETRY_MAX_MS);
            hostCooldownSaveRetryTimer = setTimeout(() => {
                hostCooldownSaveRetryTimer = null;
                Promise.resolve(flushHostCooldownStates()).catch(() => {});
            }, delay);
        }
    }
}

function scheduleHostCooldownSave() {
    hostCooldownNeedsSave = true;
    if (hostCooldownSaveTimer !== null) return;
    hostCooldownSaveTimer = setTimeout(() => {
        hostCooldownSaveTimer = null;
        Promise.resolve(flushHostCooldownStates()).catch(() => {});
    }, 250);
}

async function loadHostCooldownStates() {
    // 手動クリアの有無だけで判定する。メタ復元で epoch が進むこと自体は
    // 読み込み続行の理由であって中断理由ではない。
    const loadClearSeq = hostCooldownClearSeq;
    try {
        if (!browserAPI?.storage?.local) return;
        const stored = await browserAPI.storage.local.get(HOST_COOLDOWN_STORAGE_KEY);
        const metaStored = await browserAPI.storage.local.get(HOST_COOLDOWN_META_STORAGE_KEY);
        // 読み込み中に手動クリアが走った場合は、古い内容で巻き戻さない。
        if (loadClearSeq !== hostCooldownClearSeq) return;
        const metaRaw = metaStored ? metaStored[HOST_COOLDOWN_META_STORAGE_KEY] : undefined;
        if (typeof metaRaw === 'string' && metaRaw) {
            const meta = JSON.parse(metaRaw);
            if (meta && typeof meta === 'object') {
                if (Number.isFinite(meta.epoch) && meta.epoch >= 0) hostCooldownEpoch = Math.max(hostCooldownEpoch, Math.floor(meta.epoch));
                if (Array.isArray(meta.generations)) {
                    for (const entry of meta.generations) {
                        if (!Array.isArray(entry) || entry.length !== 2) continue;
                        const [host, gen] = entry;
                        if (typeof host !== 'string' || !host || !Number.isFinite(gen) || gen < 0) continue;
                        rememberHostCooldownGeneration(host, gen);
                    }
                }
            }
        }
        const raw = stored ? stored[HOST_COOLDOWN_STORAGE_KEY] : undefined;
        if (typeof raw !== 'string' || !raw) return;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return;
        const now = Date.now();
        const states = new Map();
        const retiredHosts = [];
        for (const entry of parsed) {
            if (!Array.isArray(entry) || entry.length !== 2) continue;
            const [host, value] = entry;
            if (typeof host !== 'string' || !host || !value || typeof value !== 'object') continue;
            const updatedAt = Number(value.updatedAt);
            const cooldownUntil = Number(value.cooldownUntil);
            if (!Number.isFinite(updatedAt) || !Number.isFinite(cooldownUntil)) continue;
            if (updatedAt > now + HOST_COOLDOWN_FUTURE_SKEW_MS) continue;
            if (now - updatedAt >= HOST_COOLDOWN_TTL_MS) {
                retiredHosts.push(host);
                continue;
            }
            if (cooldownUntil > now + HOST_COOLDOWN_RETRY_AFTER_MAX_MS + HOST_COOLDOWN_FUTURE_SKEW_MS) continue;
            states.set(host, {
                failures: Number.isFinite(value.failures) ? Math.min(Math.max(0, Math.floor(value.failures)), 8) : 0,
                cooldownUntil,
                updatedAt,
                lastStatus: Number.isInteger(value.lastStatus) ? value.lastStatus : undefined,
                redirectHost: typeof value.redirectHost === 'string' ? value.redirectHost : '',
                probeUrl: typeof value.probeUrl === 'string' && /^https?:\/\//i.test(value.probeUrl) ? value.probeUrl : '',
                probeFailures: Number.isFinite(value.probeFailures) ? Math.min(Math.max(0, Math.floor(value.probeFailures)), HOST_COOLDOWN_PROBE_FAILURE_LIMIT) : 0,
                probeInFlight: 0,
                probeId: 0,
            });
        }
        if (loadClearSeq !== hostCooldownClearSeq) return;
        if (states.size > 0) {
            hostCooldownStates = states;
            for (const [host, state] of hostCooldownStates.entries()) {
                if (Number.isFinite(state.cooldownUntil) && state.cooldownUntil > Date.now()) {
                    scheduleHostCooldownAlarm(host, state.cooldownUntil + 50);
                }
            }
        }
        if (retiredHosts.length > 0) {
            retireHostCooldownHosts(retiredHosts);
            hostCooldownNeedsSave = true;
            scheduleHostCooldownSave();
        }
    } catch (_) { /* 読み出し失敗は冷却なしで動く */ }
}

const hostCooldownInitPromise = loadHostCooldownStates();

async function waitForHostCooldownInit() {
    try { await hostCooldownInitPromise; } catch (_) { /* ignore */ }
}

/**
 * origin 単位の送信ペーシング状態を取得する。
 * @param {string} origin
 * @returns {Object}
 */
function isHostPacingStateActive(state, now = Date.now()) {
    return Boolean(state) && (
        (state.inflight || 0) > 0 ||
        (Number(state.nextAllowedAt) || 0) > now ||
        (Number(state.penaltyLevel) || 0) > 0
    );
}

function pruneHostPacingStates(now = Date.now()) {
    const isActive = state => isHostPacingStateActive(state, now);
    for (const [origin, entry] of Array.from(hostPacingTargetOrigins.entries())) {
        if (!entry || now - (Number(entry.updatedAt) || 0) >= HOST_PACING_STATE_TTL_MS) {
            hostPacingTargetOrigins.delete(origin);
        }
    }
    while (hostPacingTargetOrigins.size > HOST_PACING_MAX_ENTRIES) {
        let oldestOrigin = '';
        let oldestAt = Infinity;
        for (const [origin, entry] of hostPacingTargetOrigins.entries()) {
            // 稼働中の origin を対象から外すと、その取得だけ保護が消える。
            if (isHostPacingStateActive(hostPacingStates.get(origin), now)) continue;
            const at = Number(entry && entry.updatedAt) || 0;
            if (at < oldestAt) {
                oldestAt = at;
                oldestOrigin = origin;
            }
        }
        if (!oldestOrigin) break;
        hostPacingTargetOrigins.delete(oldestOrigin);
    }
    for (const [origin, state] of Array.from(hostPacingStates.entries())) {
        if (!state) {
            hostPacingStates.delete(origin);
            continue;
        }
        if (!isActive(state) && now - (state.updatedAt || 0) >= HOST_PACING_STATE_TTL_MS) {
            hostPacingStates.delete(origin);
        }
    }
    while (hostPacingStates.size > HOST_PACING_MAX_ENTRIES) {
        let oldestOrigin = '';
        let oldestAt = Infinity;
        for (const [origin, state] of hostPacingStates.entries()) {
            if (!state || isActive(state)) continue;
            const at = Number(state.updatedAt) || 0;
            if (at < oldestAt) {
                oldestAt = at;
                oldestOrigin = origin;
            }
        }
        if (!oldestOrigin) break;
        hostPacingStates.delete(oldestOrigin);
    }
}

function getHostPacingState(origin) {
    let state = hostPacingStates.get(origin);
    if (!state) {
        state = { nextAllowedAt: 0, inflight: 0, penaltyLevel: 0, lastPenaltyAt: 0, updatedAt: Date.now() };
        hostPacingStates.set(origin, state);
        pruneHostPacingStates();
    }
    return state;
}

/**
 * 対象ホストの interval を記録する。content がアダプター宣言
 * （requestIntervalMs）付きで要求したときだけ呼ばれる。
 * @param {string} origin
 * @param {number} intervalMs
 * @param {number} [now]
 */
function noteHostPacingTargetOrigin(origin, intervalMs, now = Date.now()) {
    if (!origin) return;
    const value = Number(intervalMs);
    if (!Number.isFinite(value) || value < 0) return;
    const previous = getHostPacingTargetEntry(origin, now);
    const previousInterval = previous ? (Number(previous.intervalMs) || 0) : 0;
    hostPacingTargetOrigins.set(origin, {
        // 同じ origin への小さい宣言で、既存の保護を格下げしない。
        intervalMs: Math.min(Math.max(previousInterval, value), HOST_PACING_MAX_INTERVAL_MS),
        updatedAt: now,
    });
    pruneHostPacingStates(now);
}

/**
 * 対象ホストの interval を返す。期限切れは削除して 0 を返す。
 * @param {string} origin
 * @param {number} [now]
 * @returns {number}
 */
function getHostPacingTargetEntry(origin, now = Date.now()) {
    const entry = hostPacingTargetOrigins.get(origin);
    if (!entry) return null;
    if (now - (Number(entry.updatedAt) || 0) >= HOST_PACING_STATE_TTL_MS) {
        hostPacingTargetOrigins.delete(origin);
        return null;
    }
    return entry;
}

function getHostPacingTargetIntervalMs(origin, now = Date.now()) {
    const entry = getHostPacingTargetEntry(origin, now);
    return entry ? Number(entry.intervalMs) || 0 : 0;
}

function isHostPacingTargetOrigin(origin, state, now = Date.now()) {
    if (getHostPacingTargetEntry(origin, now)) return true;
    return Boolean(state && state.penaltyLevel > 0);
}

function decayHostPacingPenalty(state, now) {
    if (!state || state.penaltyLevel <= 0) return;
    if (!Number.isFinite(state.lastPenaltyAt) || !state.lastPenaltyAt) return;
    const elapsed = now - state.lastPenaltyAt;
    if (elapsed < HOST_PACING_PENALTY_DECAY_MS) return;
    const steps = Math.floor(elapsed / HOST_PACING_PENALTY_DECAY_MS);
    state.penaltyLevel = Math.max(0, state.penaltyLevel - steps);
    state.lastPenaltyAt = now;
}

function getHostPacingBaseIntervalMs(origin) {
    // アダプターが間隔を宣言した origin だけ 300ms を適用する。
    return getHostPacingTargetIntervalMs(origin);
}

function getHostPacingIntervalMs(state, now = Date.now(), origin = '') {
    const level = state && Number.isFinite(state.penaltyLevel) ? state.penaltyLevel : 0;
    const targetInterval = getHostPacingTargetIntervalMs(origin, now);
    // 未知の host でも 429 を踏めば penalty が付き、その間だけ既定の
    // 300ms を基準に倍化する。penalty が減衰すると間隔なしへ戻る。
    if (targetInterval <= 0 && level <= 0) return 0;
    const base = targetInterval > 0 ? targetInterval : HOST_PACING_DEFAULT_INTERVAL_MS;
    return Math.min(base * Math.pow(2, Math.max(0, level)), HOST_PACING_MAX_INTERVAL_MS);
}

function getHostPacingOrigin(url) {
    try {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) return '';
        return parsed.origin.toLowerCase();
    } catch (_) {
        return '';
    }
}

async function sleepWithAbort(ms, signal) {
    if (signal?.aborted) {
        const error = new Error('Analysis aborted');
        error.name = 'AbortError';
        throw error;
    }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            const error = new Error('Analysis aborted');
            error.name = 'AbortError';
            reject(error);
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

async function acquireHostPacingSlot(origin, signal) {
    if (!origin) return () => {};
    const state = getHostPacingState(origin);
    while (true) {
        if (signal?.aborted) throw createPacingWaitAbortError();
        const now = Date.now();
        decayHostPacingPenalty(state, now);
        const interval = getHostPacingIntervalMs(state, now, origin);
        const waitSpacing = Math.max(0, state.nextAllowedAt - now);
        const maxInflight = isHostPacingTargetOrigin(origin, state, now)
            ? HOST_PACING_MAX_INFLIGHT
            : HOST_PACING_UNPACED_MAX_INFLIGHT;
        if (state.inflight < maxInflight && waitSpacing <= 0) {
            state.inflight += 1;
            state.nextAllowedAt = now + interval;
            state.updatedAt = now;
            let released = false;
            return () => {
                if (released) return;
                released = true;
                state.inflight = Math.max(0, state.inflight - 1);
                state.updatedAt = Date.now();
            };
        }
        const waitMs = Math.min(Math.max(waitSpacing, 25), 250);
        try {
            if (typeof sleepWithAbort === 'function') await sleepWithAbort(waitMs, signal);
            else await new Promise(resolve => setTimeout(resolve, waitMs));
        } catch (error) {
            if (error?.name === 'AbortError') error.pacingWait = true;
            throw error;
        }
    }
}

function noteHostPacingResponse(origin, response, now = Date.now()) {
    if (!origin) return;
    const state = getHostPacingState(origin);
    decayHostPacingPenalty(state, now);
    if (response && Number.isInteger(response.status) && response.status === 429) {
        state.penaltyLevel = Math.min((state.penaltyLevel || 0) + 1, HOST_PACING_MAX_PENALTY_LEVEL);
        state.lastPenaltyAt = now;
        const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'));
        const resetMs = parseRateLimitResetMs(response.headers?.get?.('X-RateLimit-Reset'), now);
        const waitMs = Math.max(retryAfterMs, resetMs);
        // Retry-After が無くても、倍化した penalty interval を次の開始まで待つ。
        const interval = getHostPacingIntervalMs(state, now, origin);
        const wait = Math.max(waitMs, interval);
        if (wait > 0) {
            state.nextAllowedAt = Math.max(state.nextAllowedAt || 0, now + Math.min(wait, HOST_COOLDOWN_RETRY_AFTER_MAX_MS));
        }
    } else if (response && response.ok) {
        state.lastSuccessAt = now;
    }
}

/**
 * 同一 origin への実リクエストを設定間隔・同時本数の範囲に収めて送る。
 * 他 origin の要求は待たせない。呼び出し元のコンテキストに本関数が
 * 無いテストスライスでは素の fetch にフォールバックする。
 * @param {string} url
 * @param {Object} [init]
 * @param {AbortSignal|null} [signal]
 * @returns {Promise<Response>}
 */
async function pacedFetchForHost(url, init, signal) {
    const requestInit = init || {};
    const origin = getHostPacingOrigin(url);
    if (!origin) return fetch(url, requestInit);
    const requestContext = typeof getAnalysisContext === 'function' ? getAnalysisContext(url) : null;
    if (requestContext && Number(requestContext.requestIntervalMs) > 0) {
        noteHostPacingTargetOrigin(origin, requestContext.requestIntervalMs);
    }
    const release = await acquireHostPacingSlot(origin, signal || requestInit.signal || null);
    let response;
    try {
        response = await fetch(url, requestInit);
    } finally {
        try {
            noteHostPacingResponse(origin, response);
            const finalOrigin = getHostPacingOrigin(response?.url || '');
            if (finalOrigin && finalOrigin !== origin) {
                const targetInterval = getHostPacingTargetIntervalMs(origin);
                if (targetInterval > 0) noteHostPacingTargetOrigin(finalOrigin, targetInterval);
                noteHostPacingResponse(finalOrigin, response);
            }
        } catch (_) { /* ignore */ }
        release();
    }
    return response;
}

function pacedFetch(url, init, signal) {
    if (typeof pacedFetchForHost !== 'function') return fetch(url, init);
    return pacedFetchForHost(url, init, signal);
}

function getAlarmsApi() {
    try {
        if (typeof chrome !== 'undefined' && chrome.alarms) return chrome.alarms;
        if (typeof browser !== 'undefined' && browser.alarms) return browser.alarms;
    } catch (_) { /* ignore */ }
    return null;
}

function scheduleHostCooldownAlarm(host, when) {
    if (!host || !Number.isFinite(when) || when <= 0) return false;
    const alarms = getAlarmsApi();
    if (!alarms || typeof alarms.create !== 'function') return false;
    try {
        const name = HOST_COOLDOWN_ALARM_PREFIX + host;
        if (typeof alarms.clear === 'function') {
            try { alarms.clear(name, () => { void (typeof chrome !== 'undefined' ? chrome?.runtime?.lastError : null); }); } catch (_) { /* ignore */ }
        }
        const created = alarms.create(name, { when });
        if (created && typeof created.catch === 'function') created.catch(() => {});
        return true;
    } catch (_) {
        return false;
    }
}

function clearHostCooldownAlarm(host) {
    if (!host) return false;
    const alarms = getAlarmsApi();
    if (!alarms || typeof alarms.clear !== 'function') return false;
    try {
        const name = HOST_COOLDOWN_ALARM_PREFIX + host;
        const cleared = alarms.clear(name, () => { void (typeof chrome !== 'undefined' ? chrome?.runtime?.lastError : null); });
        if (cleared && typeof cleared.catch === 'function') cleared.catch(() => {});
        return true;
    } catch (_) {
        return false;
    }
}

async function notifyTabsHostCooldownStarted(host, state, options) {
    if (!host || !state) return;
    const opts = options || {};
    try {
        if (!browserAPI?.tabs?.query || !browserAPI?.tabs?.sendMessage) return;
        const startedAt = Number.isFinite(opts.startedAt) ? opts.startedAt : Date.now();
        const generation = Number.isFinite(opts.generation)
            ? Math.max(0, Math.floor(opts.generation))
            : (hostCooldownGenerations.get(host) || 0);
        const epoch = Number.isFinite(opts.epoch) ? opts.epoch : hostCooldownEpoch;
        const retryAfterMs = Math.max(0, (Number(state.cooldownUntil) || 0) - startedAt);
        const tabs = await browserAPI.tabs.query({});
        const message = {
            action: 'hostCooldownStarted',
            host,
            retryAfterMs,
            cooldownUntil: state.cooldownUntil,
            status: Number.isInteger(state.lastStatus) ? state.lastStatus : undefined,
            generation,
            epoch,
            startedAt,
        };
        for (const tab of tabs || []) {
            if (!tab || tab.id == null) continue;
            try {
                await browserAPI.tabs.sendMessage(tab.id, message);
            } catch (_) { /* content script の無いタブは無視 */ }
        }
    } catch (_) { /* 通知失敗は解析を止めない */ }
}

/**
 * 冷却明けの half-open プローブを 1 本だけ実行する。
 * @param {string} host
 * @returns {Promise<boolean>} プローブを実行した場合 true
 */
async function probeHostCooldownAfterAlarm(host) {
    if (!host) return false;
    await waitForHostCooldownInit();
    const state = hostCooldownStates.get(host);
    if (!state) {
        clearHostCooldownAlarm(host);
        return false;
    }
    const now = Date.now();
    if (Number.isFinite(state.cooldownUntil) && state.cooldownUntil > now) {
        scheduleHostCooldownAlarm(host, state.cooldownUntil + 50);
        return false;
    }
    const probeUrl = typeof state.probeUrl === 'string' && state.probeUrl ? state.probeUrl : `${host}/`;
    const gate = acquireHostCooldownGate(probeUrl);
    if (gate.blocked) {
        if (gate.retryAfterMs > 0) scheduleHostCooldownAlarm(host, now + gate.retryAfterMs + 50);
        return false;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let result;
    try {
        const response = await pacedFetch(probeUrl, {
            method: 'GET',
            headers: { Range: 'bytes=0-0' },
            redirect: 'follow',
            signal: controller.signal,
        }, controller.signal);
        const status = response?.status;
        const ok = status === 200 || status === 206 ||
            (Number.isInteger(status) && status >= 400 && status < 500 &&
                status !== 403 && status !== 408 && status !== 429);
        const retryAfterMs = getResponseRateLimitDelayMs(response);
        try { await response?.body?.cancel?.(); } catch (_) { /* ignore */ }
        const previousProbeFailures = hostCooldownStates.get(host)?.probeFailures || 0;
        result = {
            success: ok,
            status,
            ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
            ...(ok ? { probeFailures: 0 } : (status === 429 ? { probeFailures: 0 } : {
                probeFailures: previousProbeFailures + 1,
            })),
            diagnostics: { status, retryable: !ok, ...(retryAfterMs > 0 ? { retryAfterMs } : {}) },
        };
        if (!ok && status !== 429 && result.probeFailures >= HOST_COOLDOWN_PROBE_FAILURE_LIMIT) {
            // probeUrl 自体が恒久的に拒否されている可能性が高い。冷却を無期限に
            // 更新せず解除して、通常の取得から新しい URL で再評価させる。
            clearHostCooldownHost(host);
            return true;
        }
    } catch (error) {
        if (error?.pacingWait === true || (error?.name === 'AbortError' && controller.signal.aborted && !hostCooldownStates.get(host)?.probeInFlight)) {
            // ペーシング待ちの間に打ち切られた未送信要求。冷却は延長しない。
            releaseHostCooldownProbe(gate);
            const pacingOrigin = getHostPacingOrigin(probeUrl);
            const pacingState = pacingOrigin ? getHostPacingState(pacingOrigin) : null;
            const stateNow = hostCooldownStates.get(host);
            const nextAt = Math.max(
                stateNow?.cooldownUntil || 0,
                pacingState?.nextAllowedAt || 0,
                Date.now() + 1000,
            );
            scheduleHostCooldownAlarm(host, nextAt + 50);
            clearTimeout(timer);
            return false;
        }
        const previousProbeFailures = hostCooldownStates.get(host)?.probeFailures || 0;
        const nextProbeFailures = previousProbeFailures + 1;
        if (nextProbeFailures >= HOST_COOLDOWN_PROBE_FAILURE_LIMIT) {
            clearHostCooldownHost(host);
            return true;
        }
        result = {
            success: false,
            timedOut: error?.name === 'AbortError',
            probeFailures: nextProbeFailures,
            diagnostics: {
                category: 'acquisition',
                errorType: error?.name === 'AbortError' ? 'timeout' : 'network',
                retryable: true,
            },
        };
    } finally {
        clearTimeout(timer);
    }
    const recorded = recordHostCooldownResult(gate, result);
    if (recorded && recorded.hostCooldown === true) {
        const updated = hostCooldownStates.get(host);
        if (updated) scheduleHostCooldownAlarm(host, updated.cooldownUntil + 50);
    } else {
        clearHostCooldownAlarm(host);
    }
    return true;
}

/**
 * 登録済みアラームのハンドラ。ホスト単位で 1 本だけプローブする。
 * @param {Object} alarm
 */
async function handleHostCooldownAlarm(alarm) {
    const name = typeof alarm?.name === 'string' ? alarm.name : '';
    if (!name.startsWith(HOST_COOLDOWN_ALARM_PREFIX)) return false;
    const host = name.slice(HOST_COOLDOWN_ALARM_PREFIX.length);
    if (!host) return false;
    // 複数タブ・複数アラームの同時発火をまとめて 1 本へ寄せる。
    if (hostCooldownAlarmInFlight.has(host)) return false;
    hostCooldownAlarmInFlight.add(host);
    try {
        return await probeHostCooldownAfterAlarm(host);
    } finally {
        hostCooldownAlarmInFlight.delete(host);
    }
}

try {
    const alarmsApi = getAlarmsApi();
    if (alarmsApi && typeof alarmsApi.onAlarm?.addListener === 'function') {
        alarmsApi.onAlarm.addListener((alarm) => {
            void handleHostCooldownAlarm(alarm);
        });
    }
} catch (_) { /* alarms が無い環境では通知なしで動く */ }

function acquireHostCooldownGate(imageUrl, options) {
    const opts = options || {};
    const reserveProbe = opts.reserveProbe !== false;
    const host = getHostnameForCooldown(imageUrl);
    const now = Date.now();
    const gateUrl = typeof imageUrl === 'string' ? imageUrl : '';
    const hostGeneration = host ? (hostCooldownGenerations.get(host) || 0) : 0;
    const clearCounter = host ? (hostCooldownClearCounters.get(host) || 0) : 0;
    if (!host) {
        return {
            host: '', blocked: false, isProbe: false, retryAfterMs: 0,
            startedAt: now, probeUrl: gateUrl, probeId: 0, epoch: hostCooldownEpoch, hostGeneration: 0, clearCounter: 0,
        };
    }
    const state = hostCooldownStates.get(host);
    if (!state) {
        return {
            host, blocked: false, isProbe: false, retryAfterMs: 0,
            startedAt: now, probeUrl: gateUrl, probeId: 0, epoch: hostCooldownEpoch, hostGeneration, clearCounter,
        };
    }
    if (!Number.isFinite(state.updatedAt) || now - state.updatedAt >= HOST_COOLDOWN_TTL_MS) {
        hostCooldownStates.delete(host);
        retireHostCooldownHost(host);
        scheduleHostCooldownSave();
        return {
            host, blocked: false, isProbe: false, retryAfterMs: 0,
            startedAt: now, probeUrl: gateUrl, probeId: 0, epoch: hostCooldownEpoch,
            hostGeneration: hostCooldownGenerations.get(host) || 0,
            clearCounter,
        };
    }
    if (state.cooldownUntil > now) {
        return {
            host,
            blocked: true,
            isProbe: false,
            retryAfterMs: state.cooldownUntil - now,
            status: state.lastStatus,
            startedAt: now, probeUrl: gateUrl,
            probeId: 0,
            epoch: hostCooldownEpoch,
            hostGeneration,
            clearCounter,
        };
    }
    if (state.probeInFlight &&
        now - state.probeInFlight < HOST_COOLDOWN_PROBE_STALE_MS) {
        return {
            host,
            blocked: true,
            isProbe: false,
            retryAfterMs: Math.max(500, HOST_COOLDOWN_PROBE_WAIT_MS),
            status: state.lastStatus,
            startedAt: now, probeUrl: gateUrl,
            probeId: 0,
            epoch: hostCooldownEpoch,
            hostGeneration,
            clearCounter,
        };
    }
    if (!reserveProbe) {
        return {
            host,
            blocked: false,
            isProbe: false,
            retryAfterMs: 0,
            status: state.lastStatus,
            startedAt: now, probeUrl: gateUrl,
            probeId: 0,
            epoch: hostCooldownEpoch,
            hostGeneration,
            clearCounter,
        };
    }
    hostCooldownProbeSequence += 1;
    state.probeInFlight = now;
    state.probeId = hostCooldownProbeSequence;
    return {
        host,
        blocked: false,
        isProbe: true,
        retryAfterMs: 0,
        status: state.lastStatus,
        startedAt: now, probeUrl: gateUrl,
        probeId: state.probeId,
        epoch: hostCooldownEpoch,
        hostGeneration,
        clearCounter,
    };
}

function releaseHostCooldownProbe(hostGate) {
    if (!hostGate || !hostGate.host || !hostGate.isProbe) return;
    const state = hostCooldownStates.get(hostGate.host);
    if (!state) return;
    if (hostGate.probeId && state.probeId === hostGate.probeId) {
        state.probeInFlight = 0;
        state.probeId = 0;
    }
}

function isHostUnhealthyFailure(result) {
    if (!result || typeof result !== 'object') return false;
    const rawDiagnostics = Array.isArray(result.diagnostics) ? result.diagnostics[0] : result.diagnostics;
    const diag = rawDiagnostics && typeof rawDiagnostics === 'object' ? rawDiagnostics : {};
    const status = Number.isInteger(result.status)
        ? result.status
        : (Number.isInteger(diag.status) ? diag.status : undefined);
    if (status === 403 || status === 408 || status === 429) return true;
    if (Number.isInteger(status)) return status >= 500 && status <= 599;
    if (diag.retryable === false || result.retryable === false) return false;
    const category = typeof diag.category === 'string' ? diag.category : '';
    const nonHostCategories = [
        'parser', 'resource-limit', 'scanner-failure', 'representation-mismatch',
        'file-access', 'fatal-initialization', 'storage', 'settings', 'cancelled',
    ];
    if (nonHostCategories.includes(category)) return false;
    if (result.timedOut === true) return true;
    const errorType = typeof diag.errorType === 'string' ? diag.errorType : '';
    if (errorType === 'timeout' || errorType === 'network' || errorType === 'abort') {
        return errorType !== 'abort';
    }
    if (typeof result.error === 'string' && result.error) return true;
    return diag.retryable === true;
}

function clearHostCooldownHost(host, options) {
    const opts = options || {};
    if (!host) return false;
    const previousState = hostCooldownStates.get(host);
    hostCooldownStates.delete(host);
    clearHostCooldownAlarm(host);
    rememberHostCooldownGeneration(host, (hostCooldownGenerations.get(host) || 0) + 1);
    bumpHostCooldownClearCounter(host);
    hostCooldownClearSeq += 1;
    scheduleHostCooldownSave();
    if (opts.notify !== false) {
        void notifyTabsHostCooldownCleared(host, {
            epoch: hostCooldownEpoch,
            generation: hostCooldownGenerations.get(host) || 0,
            notifiedAt: opts.notifiedAt || Date.now(),
        });
    }
    const redirectHost = previousState && typeof previousState.redirectHost === 'string'
        ? previousState.redirectHost : '';
    if (redirectHost && redirectHost !== host && hostCooldownStates.has(redirectHost)) {
        // A -> B のリダイレクトで付けた冷却も、A 側の解除に合わせて消す。
        clearHostCooldownHost(redirectHost, opts);
    }
    return true;
}

function recordHostCooldownResult(hostGate, result) {
    if (!hostGate || !hostGate.host || !result || typeof result !== 'object') return result;
    const now = Date.now();
    // 手動クリア（clear-all epoch / host generation）より前に始まった要求の
    // 遅延結果で冷却を作り直さない。
    if (Number.isFinite(hostGate.epoch) && hostGate.epoch !== hostCooldownEpoch) {
        return result;
    }
    const finalHostForClear = (typeof result.finalHost === 'string' && result.finalHost)
        ? result.finalHost
        : hostGate.host;
    const currentClearCounter = hostCooldownClearCounters.get(hostGate.host) || 0;
    const finalClearCounter = hostCooldownClearCounters.get(finalHostForClear) || 0;
    if (Number.isFinite(hostGate.clearCounter) &&
        (hostGate.clearCounter < currentClearCounter || hostGate.clearCounter < finalClearCounter)) {
        // 手動解除より前に開始した要求の遅延結果だけを捨てる。
        // 退役（TTL失効）で世代が進んだだけなら、並行要求の失敗は記録する。
        return result;
    }
    const finalHost = (typeof result.finalHost === 'string' && result.finalHost)
        ? result.finalHost
        : hostGate.host;
    const host = finalHost;
    const primaryHost = hostGate.host;
    const diagnostics = Array.isArray(result.diagnostics) ? result.diagnostics[0] : result.diagnostics;
    const diag = diagnostics && typeof diagnostics === 'object' ? diagnostics : {};
    const status = Number.isInteger(result.status)
        ? result.status
        : (Number.isInteger(diag.status) ? diag.status : undefined);
    const success = result.success === true ||
        result.analysisState === 'resolved' ||
        result.analysisState === 'confirmed-empty';
    let state = hostCooldownStates.get(host) || null;
    const isOwnProbe = hostGate.isProbe && hostGate.probeId &&
        hostCooldownStates.get(primaryHost) &&
        hostCooldownStates.get(primaryHost).probeId === hostGate.probeId;
    if (hostGate.isProbe && hostCooldownStates.get(primaryHost) &&
        hostCooldownStates.get(primaryHost).probeId &&
        hostGate.probeId &&
        hostCooldownStates.get(primaryHost).probeId !== hostGate.probeId) {
        // 古いプローブの遅延結果は、新しいプローブの印を消さない。
        return result;
    }
    if (success) {
        if (result.cached === true) {
            // キャッシュ由来の成功では冷却状態を解除しない。
            const primaryState = hostCooldownStates.get(primaryHost);
            if (isOwnProbe && primaryState) {
                primaryState.probeInFlight = 0;
                primaryState.probeId = 0;
            }
            return result;
        }
        // 冷却を解除できるのは、所有者が一致するプローブの成功だけ。
        if (isOwnProbe) {
            clearHostCooldownHost(primaryHost);
            if (host !== primaryHost) clearHostCooldownHost(host);
        }
        return result;
    }
    const aborted = result.aborted === true ||
        result.analysisState === 'cancelled' ||
        diag.category === 'cancelled' ||
        diag.errorType === 'abort';
    if (aborted) {
        const primaryState = hostCooldownStates.get(primaryHost);
        if (isOwnProbe && primaryState) {
            primaryState.probeInFlight = 0;
            primaryState.probeId = 0;
        }
        return result;
    }
    const statusBlocking = status === 403 || status === 429;
    if (statusBlocking && !hostGate.isProbe && state && state.updatedAt >= (hostGate.startedAt || 0)) {
        // 冷却開始前に並行していた要求の遅延応答。同一バーストで段階を進めない。
        if (state.cooldownUntil > now) {
            result.hostCooldown = true;
            result.retryAfterMs = state.cooldownUntil - now;
            result.hostCooldownOrigin = host;
            result.hostCooldownGeneration = hostCooldownGenerations.get(host) || 0;
            result.hostCooldownEpoch = hostCooldownEpoch;
        }
        return result;
    }
    const hostUnhealthy = isHostUnhealthyFailure(result);
    if (hostGate.isProbe && !hostUnhealthy) {
        // プローブが 4xx（404等）やホスト無関係な恒久失敗を返したならホストは応答している。
        if (isOwnProbe) {
            clearHostCooldownHost(primaryHost);
            if (host !== primaryHost) clearHostCooldownHost(host);
        }
        return result;
    }
    if (hostGate.isProbe || statusBlocking) {
        const primaryState = hostCooldownStates.get(primaryHost) || null;
        let failures = primaryState && Number.isFinite(primaryState.failures) ? primaryState.failures : 0;
        if (hostGate.isProbe) failures += 1;
        else if (state && state.updatedAt >= (hostGate.startedAt || 0)) {
            // burst guard already returned above
        } else failures += 1;
        failures = Math.min(Math.max(1, failures), 8);
        const supplied = Number.isFinite(result.retryAfterMs)
            ? result.retryAfterMs
            : (Number.isFinite(diag.retryAfterMs) ? diag.retryAfterMs : 0);
        const computed = Math.min(
            HOST_COOLDOWN_BASE_MS * Math.pow(2, failures - 1),
            HOST_COOLDOWN_MAX_MS,
        );
        const delay = supplied > 0
            ? Math.min(Math.max(supplied, 1000), HOST_COOLDOWN_RETRY_AFTER_MAX_MS)
            : computed;
        const cooldownUntil = now + delay;
        const probeUrl = typeof result.requestUrl === 'string' && result.requestUrl
            ? result.requestUrl
            : (typeof hostGate.probeUrl === 'string' && hostGate.probeUrl ? hostGate.probeUrl : `${primaryHost}/`);
        const updatedState = {
            failures,
            cooldownUntil,
            updatedAt: now,
            lastStatus: status,
            redirectHost: host !== primaryHost ? host : (primaryState?.redirectHost || ''),
            probeUrl,
            probeFailures: Number.isFinite(result.probeFailures)
                ? Math.max(0, Math.floor(result.probeFailures))
                : (primaryState?.probeFailures || 0),
            probeInFlight: 0,
            probeId: 0,
        };
        hostCooldownStates.set(primaryHost, updatedState);
        if (host !== primaryHost) {
            hostCooldownStates.set(host, { ...updatedState, redirectHost: '' });
        }
        pruneHostCooldownStates(now);
        scheduleHostCooldownSave();
        scheduleHostCooldownAlarm(primaryHost, cooldownUntil + 50);
        if (host !== primaryHost) scheduleHostCooldownAlarm(host, cooldownUntil + 50);
        const startedAt = now;
        void notifyTabsHostCooldownStarted(primaryHost, updatedState, {
            startedAt,
            generation: hostCooldownGenerations.get(primaryHost) || 0,
            epoch: hostCooldownEpoch,
        });
        if (host !== primaryHost) {
            void notifyTabsHostCooldownStarted(host, updatedState, {
                startedAt,
                generation: hostCooldownGenerations.get(host) || 0,
                epoch: hostCooldownEpoch,
            });
        }
        result.hostCooldown = true;
        result.retryAfterMs = delay;
        result.hostCooldownOrigin = primaryHost;
        result.hostCooldownGeneration = hostCooldownGenerations.get(primaryHost) || 0;
        result.hostCooldownEpoch = hostCooldownEpoch;
        if (!Array.isArray(result.diagnostics)) {
            result.diagnostics = {
                ...(result.diagnostics && typeof result.diagnostics === 'object' ? result.diagnostics : {}),
                category: 'acquisition',
                phase: 'background',
                retryable: true,
                ...(Number.isInteger(status) ? { status } : {}),
            };
        }
        return result;
    }
    const fallbackState = state && state.cooldownUntil > now ? state : null;
    if (fallbackState) {
        result.hostCooldown = true;
        result.retryAfterMs = fallbackState.cooldownUntil - now;
        result.hostCooldownOrigin = host;
        result.hostCooldownGeneration = hostCooldownGenerations.get(host) || 0;
        result.hostCooldownEpoch = hostCooldownEpoch;
    } else if (isOwnProbe) {
        const primaryState = hostCooldownStates.get(primaryHost);
        if (primaryState) {
            primaryState.probeInFlight = 0;
            primaryState.probeId = 0;
        }
    }
    return result;
}

async function clearHostCooldownStates() {
    hostCooldownEpoch += 1;
    hostCooldownClearSeq += 1;
    for (const host of Array.from(hostCooldownClearCounters.keys())) {
        bumpHostCooldownClearCounter(host);
    }
    for (const host of Array.from(hostCooldownStates.keys())) {
        bumpHostCooldownClearCounter(host);
    }
    for (const host of Array.from(hostCooldownStates.keys())) clearHostCooldownAlarm(host);
    hostCooldownStates = new Map();
    hostCooldownNeedsSave = true;
    void notifyTabsHostCooldownCleared('', {
        clearedAll: true,
        epoch: hostCooldownEpoch,
        notifiedAt: Date.now(),
    });
    await flushHostCooldownStates();
}

function createAcquisitionFailureResult(error, options) {
    const opts = options || {};
    const status = Number.isInteger(error?.status) ? error.status : undefined;
    const errorType = status ? 'invalid-response' : inferSafeErrorType(error?.name || error?.message);
    const retryAfterMs = Number.isFinite(error?.retryAfterMs) ? error.retryAfterMs : undefined;
    const existingDiagnostics = Array.isArray(error?.diagnostics)
        ? error.diagnostics[0]
        : (error?.diagnostics && typeof error.diagnostics === 'object' ? error.diagnostics : null);
    const category = existingDiagnostics?.category || 'acquisition';
    const permanentCategory = ['parser', 'resource-limit', 'scanner-failure', 'representation-mismatch'].includes(category) ||
        ['MetadataResourceLimitError', 'MetadataHeadBudgetError', 'MetadataInvalidError'].includes(error?.name);
    const retryable = error?.name === 'AbortError' ? false : (!permanentCategory && (
        status === 408 || status === 403 || status === 429 ||
        (Number.isInteger(status) && status >= 500 && status <= 599) ||
        errorType === 'timeout' || errorType === 'network' ||
        error?.name === 'TimeoutError' || error?.name === 'NetworkError' || error?.name === 'TypeError' ||
        (!Number.isInteger(status) && error?.name !== 'ResponseStatusError')
    ));
    const diagnostics = {
        ...(existingDiagnostics || {}),
        category,
        phase: 'background',
        errorType,
        retryable,
        ...(Number.isInteger(status) ? { status } : {}),
        ...(retryAfterMs ? { retryAfterMs } : {}),
    };
    const result = { success: false, error: error?.message || 'failed', diagnostics };
    if (error?.responseUrl) {
        const finalHost = getHostnameForCooldown(error.responseUrl);
        if (finalHost) result.finalHost = finalHost;
    }
    if (opts.debugForceFullFetch) {
        const limited = level2LimitReason(error);
        if (limited) result.debug = { enabled: true, carriers: [], limited };
    }
    return result;
}

async function readCachedImageMetadataForRequest(imageUrl, entry) {
    if (typeof metadataCache === 'undefined' || !metadataCache || typeof metadataCache.get !== 'function') return null;
    if (!/^https?:/i.test(String(imageUrl || ''))) return null;
    const requestContext = typeof getAnalysisContext === 'function' ? getAnalysisContext(imageUrl) : null;
    const debugForceFullFetch = requestContext
        ? requestContext.debugForceFullFetch === true
        : settings?.debugForceFullFetch === true;
    const debugAllDetections = debugForceFullFetch || (requestContext
        ? requestContext.debugAllDetections === true
        : isDebugDetectionEnabled());
    if (entry.forceStealth === true || entry.debugForceFullFetch === true || entry.debugAllDetections === true ||
        debugForceFullFetch || debugAllDetections || requestContext?.forceStealth === true) {
        return null;
    }
    let cachedMetadata = await metadataCache.get(imageUrl);
    if (cachedMetadata === undefined) return null;
    const skipAnimatedWebp = entry.skipAnimatedWebp === true || requestContext?.skipAnimatedWebp === true;
    const cacheRead = resolveImageCacheRead(cachedMetadata, skipAnimatedWebp);
    if (cacheRead.skipResult) return cacheRead.skipResult;
    cachedMetadata = cacheRead.cachedMetadata;
    if (cachedMetadata === undefined) return null;
    const isSafetensorsUrl = imageUrl.toLowerCase().includes('.safetensors') || imageUrl.toLowerCase().includes('format=safetensor');
    if (cachedMetadata.cacheEntryState === STEALTH_CANDIDATE_STATE) {
        const candidateState = cachedMetadata.cacheEntryStealthState || undefined;
        const candidateSignature = cachedMetadata.cacheEntryStealthSignature || undefined;
        return {
            success: true,
            metadata: cachedMetadata,
            analysisState: 'resolved',
            stealthCandidate: true,
            ...(candidateState ? { stealthState: candidateState } : {}),
            ...(candidateSignature ? { stealthSignature: candidateSignature } : {}),
            cached: true,
        };
    }
    if (cachedMetadata.cacheEntryState === 'empty-confirmed' ||
        cachedMetadata.cacheEntryState === 'unsupported-format') {
        return {
            success: true,
            metadata: {},
            analysisState: 'confirmed-empty',
            cached: true,
            parserState: cachedMetadata.cacheEntryState,
        };
    }
    if (Object.keys(cachedMetadata).length === 0) {
        if (!isSafetensorsUrl) return null;
        return null;
    }
    return { success: true, metadata: cachedMetadata, cached: true };
}

async function readCachedVideoMetadataForRequest(cacheUrl) {
    if (typeof metadataCache === 'undefined' || !metadataCache || typeof metadataCache.get !== 'function') return null;
    const cached = await metadataCache.get(cacheUrl);
    if (!cached || typeof cached !== 'object') return null;
    const state = cached.cacheEntryState;
    if (state === 'empty-confirmed' || state === 'unsupported-format') {
        return { success: true, analysisState: 'confirmed-empty', metadata: {}, cached: true, parserState: state };
    }
    if (Object.keys(cached).length > 0) {
        return { success: true, analysisState: 'resolved', metadata: cached, cached: true };
    }
    return null;
}

const PNG_SCANNER_CACHE_VERSION = 'png-scanner-v6';
// 画素 LSB の署名だけを確認できた状態（通常メタデータは無い）。
// 負キャッシュ（empty-confirmed）とは区別し、返却時も候補として扱う。
const STEALTH_CANDIDATE_STATE = 'stealth-candidate';
const CACHE_ENTRY_MARKER = 'aiMetaViewerCacheEntry';

// 永続化LRUキャッシュクラス (browserAPI.storage.local使用)
class PersistentLRUCache {
    constructor(limit = 2000) {
        this.limit = limit;
        this.byteLimit = 4 * 1024 * 1024; // 4MB ソフトリミット (Quotaは5MB)
        this.storage = browserAPI.storage.local;
        this.cacheKeyPrefix = 'meta_cache_';
        this.metaKey = 'meta_cache_index';
        this.totalBytes = 0; // 推定合計バイト数

        // メモリ内インデックス: Map<Url, { t: timestamp, s: size }>
        this.index = new Map();

        // initを待機可能にするためPromiseを保持
        this.initPromise = this.init();
        // set/clear を直列化し、clear のキー列挙中に set が割り込まないようにする。
        this.operationChain = Promise.resolve();
        this.cacheGeneration = 0;
    }

    _runExclusive(operation) {
        const next = this.operationChain.then(operation, operation);
        this.operationChain = next.catch(() => {});
        return next;
    }

    async init() {
        try {
            const result = await this.storage.get(this.metaKey);
            if (result[this.metaKey]) {
                // 配列からMapへ復元
                this.index = new Map(result[this.metaKey]);

                // 合計サイズの再計算
                this.totalBytes = 0;
                for (const value of this.index.values()) {
                    // 旧バージョン互換性: 数値(timestamp)だった場合はサイズ0とする
                    this.totalBytes += (typeof value === 'object' ? (value.s || 0) : 0);
                }
            }
        } catch (e) {
            debugLog('Cache init error', e);
        }
    }

    async saveIndex() {
        if (this.saveTimer) clearTimeout(this.saveTimer);
        const generation = this.cacheGeneration;
        const snapshot = Array.from(this.index.entries());

        this.saveTimer = setTimeout(async () => {
            if (generation !== this.cacheGeneration) return;
            try {
                await this.storage.set({ [this.metaKey]: snapshot });
            } catch (e) {
                debugLog('Cache index save error', e);
            }
        }, 500); // R1-c: デバウンス短縮（2000ms→500ms）でonSuspend前に保存される確率を向上
    }

    async get(url) {
        await this.initPromise;
        if (typeof settings !== 'undefined' && settings != null &&
            (settings.debugAllDetections === true || settings.debugForceFullFetch === true)) return undefined;
        const entry = this.index.get(url);
        if (!entry) return undefined;

        // アクセス日時更新 (LRU)
        const size = typeof entry === 'object' ? entry.s : 0;
        this.index.delete(url);
        this.index.set(url, { t: Date.now(), s: size });

        const key = this.cacheKeyPrefix + url;
        try {
            const result = await this.storage.get(key);
            const cachedValue = result[key];
            if (cachedValue && typeof cachedValue === 'object' && cachedValue[CACHE_ENTRY_MARKER] === true) {
                if (cachedValue.scannerVersion && cachedValue.scannerVersion !== PNG_SCANNER_CACHE_VERSION) return undefined;
                if (cachedValue.parserVersion && cachedValue.parserVersion !== PARSER_CACHE_VERSION) return undefined;
                // 動画エントリは版数が一致しない限り使わない（判定を変えたときに
                // 古い resolved を返してバッジが残るのを防ぐ）。
                if (cachedValue.videoParserVersion && cachedValue.videoParserVersion !== VIDEO_PARSER_CACHE_VERSION) return undefined;
                const metadata = cachedValue.metadata;
                if (metadata && typeof metadata === 'object' && cachedValue.parserState) {
                    Object.defineProperty(metadata, 'cacheEntryState', {
                        value: cachedValue.parserState,
                        enumerable: false,
                        configurable: true,
                    });
                }
                if (metadata && typeof metadata === 'object') {
                    if (typeof cachedValue.animatedWebp === 'boolean') {
                        Object.defineProperty(metadata, 'cacheEntryAnimatedWebp', {
                            value: cachedValue.animatedWebp,
                            enumerable: false,
                            configurable: true,
                        });
                    }
                    if (cachedValue.parserReason) {
                        Object.defineProperty(metadata, 'cacheEntryReason', {
                            value: cachedValue.parserReason,
                            enumerable: false,
                            configurable: true,
                        });
                    }
                    if (cachedValue.stealthState) {
                        Object.defineProperty(metadata, 'cacheEntryStealthState', {
                            value: cachedValue.stealthState,
                            enumerable: false,
                            configurable: true,
                        });
                    }
                    if (cachedValue.stealthSignature) {
                        Object.defineProperty(metadata, 'cacheEntryStealthSignature', {
                            value: cachedValue.stealthSignature,
                            enumerable: false,
                            configurable: true,
                        });
                    }
                }
                return metadata;
            }
            if (cachedValue && typeof cachedValue === 'object' &&
                !Array.isArray(cachedValue) && Object.keys(cachedValue).length === 0) {
                return undefined;
            }
            return cachedValue;
        } catch (e) {
            debugLog('Cache get error', e);
            return undefined;
        }
    }

    async set(url, metadata, options = {}) {
        await this.initPromise;
        return this._runExclusive(() => this._writeCache(url, metadata, options));
    }

    async _writeCache(url, metadata, options = {}) {
        if (typeof settings !== 'undefined' && settings != null &&
            (settings.debugAllDetections === true || settings.debugForceFullFetch === true)) return { stored: false, reason: 'debug' };
        const key = this.cacheKeyPrefix + url;

        // JSON文字列をUTF-8へ変換した実byte数をキャッシュ容量として扱う。
        const serialized = JSON.stringify(metadata);
        const size = new TextEncoder().encode(serialized).byteLength;

        // 【修正】単体で制限サイズを超える巨大なメタデータはキャッシュしない
        if (size > this.byteLimit) {
            debugLog(`[Cache] Metadata size (${size}) exceeds byteLimit (${this.byteLimit}). Skipping cache.`);
            return { stored: false, reason: 'size-limit', limit: this.byteLimit, observed: size };
        }

        // 既存エントリがあればサイズを差し引く
        const oldEntry = this.index.get(url);
        if (oldEntry) {
            this.totalBytes -= (typeof oldEntry === 'object' ? oldEntry.s : 0);
            this.index.delete(url);
        }

        try {
            // ストレージ容量チェック & 掃除
            await this.ensureCapacity(size);

            this.index.set(url, { t: Date.now(), s: size });
            this.totalBytes += size;
            const cacheValue = options.scannerVersion || options.parserVersion || options.videoParserVersion ||
                options.parserState || typeof options.animatedWebp === 'boolean' || options.parserReason ||
                options.stealthState || options.stealthSignature
                ? {
                    [CACHE_ENTRY_MARKER]: true,
                    ...(options.scannerVersion ? { scannerVersion: options.scannerVersion } : {}),
                    ...(options.parserVersion ? { parserVersion: options.parserVersion } : {}),
                    ...(options.videoParserVersion ? { videoParserVersion: options.videoParserVersion } : {}),
                    ...(options.parserState ? { parserState: options.parserState } : {}),
                    ...(typeof options.animatedWebp === 'boolean' ? { animatedWebp: options.animatedWebp } : {}),
                    ...(options.parserReason ? { parserReason: options.parserReason } : {}),
                    ...(options.stealthState ? { stealthState: options.stealthState } : {}),
                    ...(options.stealthSignature ? { stealthSignature: options.stealthSignature } : {}),
                    metadata,
                }
                : metadata;
            await this.storage.set({ [key]: cacheValue });
            await this.saveIndex();
            return { stored: true };
        } catch (e) {
            debugLog('Cache set error', e);
            return { stored: false, reason: 'storage-error' };
        }
    }

    async has(url) {
        await this.initPromise;
        return this.index.has(url);
    }

    async clear() {
        await this.initPromise;
        return this._runExclusive(() => this._clearInternal());
    }

    async _clearInternal() {
        this.cacheGeneration += 1;
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        let keys = null;
        let enumerationSucceeded = false;
        try {
            if (typeof this.storage.getKeys === 'function') {
                keys = await this.storage.getKeys();
            } else {
                const all = await this.storage.get(null);
                keys = Object.keys(all || {});
            }
            enumerationSucceeded = Array.isArray(keys);
        } catch (error) {
            debugLog('Cache clear key enumeration error', error);
            try {
                const all = await this.storage.get(null);
                keys = Object.keys(all || {});
                enumerationSucceeded = true;
            } catch (fallbackError) {
                debugLog('Cache clear fallback enumeration error', fallbackError);
            }
        }
        if (Array.isArray(keys)) {
            keys = keys.filter(key => key === this.metaKey || key.startsWith(this.cacheKeyPrefix));
        } else {
            // 列挙APIが使えない場合も、全体 clear() は使わず既知のキーだけを消す。
            keys = [
                ...new Set([
                    ...Array.from(this.index.keys(), url => this.cacheKeyPrefix + url),
                    this.metaKey,
                ]),
            ];
        }
        if (keys.length > 0) await this.storage.remove(keys);
        this.index.clear();
        this.totalBytes = 0;
        return { success: true, full: enumerationSucceeded, removed: keys.length };
    }

    async ensureCapacity(newSize = 0) {
        // 項目数制限 または バイト数制限に抵触する場合
        if (this.index.size >= this.limit || (this.totalBytes + newSize) > this.byteLimit) {
            debugLog(`[Cache] Capacity check: count=${this.index.size}, totalBytes=${this.totalBytes}, adding=${newSize}`);

            const keysToRemove = [];
            const targetBytes = this.byteLimit * 0.7; // 70%まで空ける
            const targetCount = this.limit * 0.9;     // 90%まで空ける

            // Map の挿入順（最も古いエントリが先頭）をそのまま使う。
            // アクセス時は get() が delete/set するため、現行の FIFO/LRU 相当の
            // 追い出し順を維持する。
            for (const [url, value] of this.index) {
                // 削除条件を満たさなくなるまでループ
                if (this.index.size < targetCount && this.totalBytes < targetBytes) break;

                const size = typeof value === 'object' ? (value.s || 0) : 0;
                keysToRemove.push(this.cacheKeyPrefix + url);

                this.totalBytes -= size;
                this.index.delete(url);

                if (keysToRemove.length >= 100) break; // 一度に消しすぎないガード
            }

            if (keysToRemove.length > 0) {
                debugLog(`[Cache] Evicting ${keysToRemove.length} items to free space. Remaining totalBytes=${this.totalBytes}`);
                await this.storage.remove(keysToRemove);
            }
        }
    }
}

// 動画メタデータのキャッシュ版数。動画パーサの判定を変えたらこの値を上げる。
// 旧版で保存されたエントリは読み出し時に捨てられ、次回表示で再解析される。
const VIDEO_PARSER_CACHE_VERSION = 'video-parser-v3';

// 永続キャッシュインスタンス
const metadataCache = new PersistentLRUCache(2000);

// Range Request 失敗ドメインリスト (メモリ保持)
const rangeRequestBlockList = new Set();

/**
 * データ管理クラス
 * 全データクリア機能とデータ統計取得を管理
 */
class DataManager {
    /**
     * 全データをクリアする
     * @returns {Promise<Object>} クリア結果
     */
    static async clearAllData() {
        const result = {
            success: true,
            clearedItems: {
                persistentCache: 0,
                rangeBlockList: 0,
                contentScriptCaches: 0
            },
            error: null
        };

        try {
            // 1. PersistentLRUCache のクリア
            const cacheStats = await this.getDataStatistics();
            const cacheItemCount = cacheStats.persistentCache.itemCount;

            await metadataCache.clear();
            result.clearedItems.persistentCache = cacheItemCount;
            debugLog(`[AI Meta Viewer] Cleared ${cacheItemCount} items from PersistentLRUCache`);

            // 2. rangeRequestBlockList のクリア
            const blockListCount = rangeRequestBlockList.size;
            debugLog('[AI Meta Viewer] Clearing rangeRequestBlockList:', {
                count: blockListCount
            });
            rangeRequestBlockList.clear();
            result.clearedItems.rangeBlockList = blockListCount;
            debugLog('[AI Meta Viewer] Cleared rangeRequestBlockList:', {
                count: blockListCount
            });

            // 3. Content Scripts への通知
            const notifiedTabs = await this.notifyContentScripts('clearMemoryCaches');
            result.clearedItems.contentScriptCaches = notifiedTabs;
            debugLog(`[AI Meta Viewer] Notified ${notifiedTabs} content scripts to clear memory caches`);

        } catch (error) {
            result.success = false;
            result.error = error.message;
            debugLog(`[AI Meta Viewer] Data clear error: ${error.message}`);
        }

        return result;
    }

    /**
     * データ統計を取得する
     * @returns {Promise<Object>} データ統計
     */
    static async getDataStatistics() {
        try {
            // PersistentLRUCache の統計
            await metadataCache.initPromise; // 初期化完了を待つ
            const cacheItemCount = metadataCache.index.size;
            const totalBytes = metadataCache.totalBytes;

            // ストレージ使用量を取得
            let storageUsage = 0;
            try {
                const bytesInUse = await browserAPI.storage.local.getBytesInUse();
                storageUsage = bytesInUse;
            } catch (e) {
                storageUsage = totalBytes; // フォールバック
            }

            // rangeRequestBlockList の統計
            const blockListDomains = Array.from(rangeRequestBlockList);

            return {
                persistentCache: {
                    itemCount: cacheItemCount,
                    totalBytes: totalBytes,
                    byteLimit: metadataCache.byteLimit,
                    storageUsage: storageUsage
                },
                rangeBlockList: {
                    domainCount: blockListDomains.length,
                    domains: blockListDomains
                },
                contentScriptCaches: {
                    metadataCache: 0, // Content Script から取得する必要があるが、今回は簡略化
                    noMetadataCache: 0,
                    localMetadataCache: 0,
                    processedImages: 0
                }
            };
        } catch (error) {
            throw new Error(`Failed to get data statistics: ${error.message}`);
        }
    }

    /**
     * Content Scripts に通知を送信する
     * @param {string} action - 実行するアクション
     * @returns {Promise<number>} 通知されたタブ数
     */
    static async notifyContentScripts(action) {
        try {
            const tabs = await browserAPI.tabs.query({});
            let notifiedCount = 0;

            for (const tab of tabs) {
                try {
                    await browserAPI.tabs.sendMessage(tab.id, { action: action });
                    notifiedCount++;
                } catch (e) {
                    // Content Script が読み込まれていないタブは無視
                    debugLog(`[AI Meta Viewer] Could not notify tab ${tab.id}: ${e.message}`);
                }
            }

            return notifiedCount;
        } catch (error) {
            debugLog(`[AI Meta Viewer] Error notifying content scripts: ${error.message}`);
            return 0;
        }
    }
}

/**
 * HuggingFace.co ドメイン管理クラス
 * HuggingFace.coドメインの特別処理を管理
 */
class HuggingFaceDomainManager {
    /**
     * URLがHuggingFace.coドメインかどうかを判定
     * @param {string} url - 判定するURL
     * @returns {boolean} HuggingFace.coドメインの場合true
     */
    static isHuggingFaceDomain(url) {
        try {
            const hostname = new URL(url).hostname.toLowerCase();
            return hostname === 'huggingface.co' || hostname.endsWith('.huggingface.co');
        } catch (e) {
            return false;
        }
    }

    /**
     * ドメインがブロック除外対象かどうかを判定
     * @param {string} domain - 判定するドメイン
     * @returns {boolean} 除外対象の場合true
     */
    static shouldExemptFromBlocking(domain) {
        if (!domain) return false;
        const lowerDomain = domain.toLowerCase();
        return lowerDomain === 'huggingface.co' || lowerDomain.endsWith('.huggingface.co');
    }

    /**
     * 起動時にrangeRequestBlockListからHuggingFace.coを削除
     */
    static removeHuggingFaceFromBlockList() {
        const huggingfaceDomains = Array.from(rangeRequestBlockList).filter(domain =>
            this.shouldExemptFromBlocking(domain)
        );

        if (huggingfaceDomains.length > 0) {
            huggingfaceDomains.forEach(domain => {
                rangeRequestBlockList.delete(domain);
                debugLog(`[AI Meta Viewer] Removed ${domain} from rangeRequestBlockList during startup cleanup`);
            });
            debugLog(`[AI Meta Viewer] Startup cleanup: Removed ${huggingfaceDomains.length} HuggingFace domains from block list`);
        }
    }
}
class CivitaiDomainManager {
    /**
     * URLがCivitai.comドメインかどうかを判定
     * @param {string} url - 判定するURL
     * @returns {boolean} Civitai.comドメインの場合true
     */
    static isCivitaiDomain(url) {
        try {
            const hostname = new URL(url).hostname.toLowerCase();
            return CivitaiDomainManager.isCivitaiHostname(hostname);
        } catch (e) {
            return false;
        }
    }

    /**
     * ホスト名が Civitai（本家とミラー civitai.red）かどうか
     * @param {string} hostname
     * @returns {boolean}
     */
    static isCivitaiHostname(hostname) {
        const lower = String(hostname || '').toLowerCase();
        if (!lower) return false;
        return lower === 'civitai.com' || lower.endsWith('.civitai.com') ||
            lower === 'civitai.red' || lower.endsWith('.civitai.red');
    }

    /**
     * ドメインがブロック除外対象かどうかを判定
     * @param {string} domain - 判定するドメイン
     * @returns {boolean} 除外対象の場合true
     */
    static shouldExemptFromBlocking(domain) {
        if (!domain) return false;
        return CivitaiDomainManager.isCivitaiHostname(domain);
    }

    /**
     * 起動時にrangeRequestBlockListからCivitai.comを削除
     */
    static removeCivitaiFromBlockList() {
        const civitaiDomains = Array.from(rangeRequestBlockList).filter(domain =>
            this.shouldExemptFromBlocking(domain)
        );

        if (civitaiDomains.length > 0) {
            civitaiDomains.forEach(domain => {
                rangeRequestBlockList.delete(domain);
                debugLog('[AI Meta Viewer] Civitai block-list exemption applied during startup cleanup:', {
                    domain,
                    reason: 'civitai.com / civitai.red domains must never be blocked for Range Request failures'
                });
            });
            debugLog('[AI Meta Viewer] Startup cleanup removed Civitai domains from rangeRequestBlockList:', civitaiDomains);
        }
    }
}


// ダウンロード先パスを一時的に保持するマップ（URL -> ファイルパスのキュー）
const downloadPathQueue = new Map();

// ファイル名の決定を上書きするリスナー
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const queue = downloadPathQueue.get(item.url);
    if (queue && queue.length > 0) {
        const targetFilename = queue.shift();
        if (queue.length === 0) downloadPathQueue.delete(item.url);

        debugLog('[AI Meta Viewer] Forcing filename via Event:', targetFilename);
        suggest({
            filename: targetFilename,
            conflictAction: 'uniquify'
        });
    }
});

const DOWNLOAD_NOTIFICATION_FILENAME_MAX_LENGTH = 80;

function getSafeDownloadNotificationFilename(value) {
    if (typeof value !== 'string' || /^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
        return 'file';
    }

    const basename = value.split(/[\\/]/).pop() || '';
    const safeBasename = basename
        .split(/[?#]/, 1)[0]
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .trim()
        .slice(0, DOWNLOAD_NOTIFICATION_FILENAME_MAX_LENGTH);

    return safeBasename || 'file';
}

// ダウンロード状態の監視 (失敗通知用)
chrome.downloads.onChanged.addListener((delta) => {
    if (delta.state && delta.state.current === 'interrupted') {
        chrome.downloads.search({ id: delta.id }, (items) => {
            if (items && items[0]) {
                const item = items[0];
                const filename = getSafeDownloadNotificationFilename(item.filename);
                const diagnostic = {
                    category: 'download',
                    phase: 'download',
                    errorType: inferSafeErrorType(item.error)
                };

                // アクティブなタブに通知を送る。診断ログとは独立して実行する。
                chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                    if (tabs[0]) {
                        chrome.tabs.sendMessage(tabs[0].id, {
                            action: 'showNotification',
                            message: `Download failed: ${filename}`,
                            type: 'error'
                        }).catch(() => { });
                    }
                });

                // 通知には診断情報やraw errorを渡さない。
                debugLog('[AI Meta Viewer] Download failed', diagnostic);
            }
        });
    }
});

// 未知形式またはstreamを持たない環境に対するarrayBufferの安全上限 (2MiB)。
// JPEG、AVIF、WebP、Safetensorsは形式別head budgetを優先し、
// PNGはこの上限を適用せずscannerの集約gateで同時性を制御する。
const FULL_FETCH_SIZE_LIMIT = 2 * 1024 * 1024; // 2MiB
// Level 2（強制フル取得）専用の非 PNG 全取得上限。通常経路の 2MiB とは別に、
// 「通常の上限で見えていないだけ」を切り分けられる大きさにする。バッファを
// 一括保持する経路なので、上限自体は残す。
const FULL_FETCH_LEVEL2_SIZE_LIMIT = 64 * 1024 * 1024; // 64MiB
// bodyなしResponseはarrayBuffer全量取得しかできないため、既知長のfallbackだけ許可する。
const BODYLESS_PNG_FALLBACK_LIMIT = 16 * 1024 * 1024; // 16MiB
const FILE_BODYLESS_FALLBACK_LIMIT = 16 * 1024 * 1024; // 16MiB
const RANGE_REQUEST_TIMEOUT_MS = 10000; // Range取得の本文読み込みを含むタイムアウト
const FULL_FETCH_HEADERS_TIMEOUT_MS = 10000; // 全取得のレスポンスヘッダー待ち上限
const HTTP_OK_STATUS = 200;
const HTTP_PARTIAL_CONTENT_STATUS = 206;

// --- 解析の集約予算 ---
// アニメーション WebP のマーカーを持たない旧エントリを引き継がないよう、
// キャッシュ形式を変えた時点で版を上げる。
const PARSER_CACHE_VERSION = 'parser-v4';
// PNGの単一ファイルサイズ上限は撤廃したままにする。制御対象は同時性である。
// content script は複数frame・複数tabから要求を送るため、Service Worker が
// 唯一の集約点となる。以下の上限は必ずここで適用する。

// metadata head (初期Range 64KB) の同時取得数。
// 64KiB × 4 = 256KiB。全body stream 2本と合わせて同一ホストへ同時6要求となり、
// HTTP/1.1 における Chrome の同一ホスト接続上限と一致する。
const MAX_CONCURRENT_METADATA_HEAD_FETCHES = 4;

// 全body stream (byte 0 からのPNG再取得) の同時本数。
// guard上限に張り付いた最悪ケースは1本あたり約28MiB (Stealth圧縮8MiB +
// 展開8MiB + text chunk 8MiB + row 2MiB + packed buffer 約1.9MiB) であり、
// 2本で約56MiB に収まる。4096²の典型ケースでは1本約650KiB。
const MAX_CONCURRENT_PNG_FULL_STREAMS = 2;

// 全body stream の in-flight 転送量予算。
// 4K PNG の典型 10〜40MB なら2本、100MB級は自動的に1本へ縮退させる逓減装置。
const PNG_FULL_STREAM_INFLIGHT_BUDGET_BYTES = 64 * 1024 * 1024;

// Content-Range の total が不明なときに仮計上するサイズ。
const PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES = 32 * 1024 * 1024;

// Level 2 の非 PNG 全取得は本体を丸ごと保持するため、PNG の stream gate と
// 同じ考え方で同時保持量を予算内に収める（1 本ぶんを上限として直列化する）。
const MAX_CONCURRENT_FULL_FETCH_BODIES = 1;
const FULL_FETCH_BODY_INFLIGHT_BUDGET_BYTES = 64 * 1024 * 1024;

// 全body stream の停滞タイムアウト。
// 経過時間ではなく read pending 時間に適用する。40MB を 5MB/s で引くと
// 8秒かかるため、総時間タイムアウトでは正常な大容量取得を殺してしまう。
const PNG_STREAM_STALL_TIMEOUT_MS = 15000;

// 解析要求の優先度。hover は待たせない。
const ANALYSIS_PRIORITY_BATCH = 0;
const ANALYSIS_PRIORITY_VIEWPORT = 1;
const ANALYSIS_PRIORITY_HOVER = 2;

// 待機列の取り出し順。viewport 由来は LIFO、明示スキャンは FIFO。
const ANALYSIS_ORDER_LIFO = 'lifo';
const ANALYSIS_ORDER_FIFO = 'fifo';

/**
 * Content-Range ヘッダを解析する。
 * RFC 7233 は complete-length 不明時の `*` を許容するため、`total` は null を取り得る。
 * `total === null` は「表現全体かどうか判定不能」を意味し、partial として扱う。
 * @param {string|null} value - Content-Range ヘッダ値
 * @returns {{start: number, end: number, total: number|null, length: number}|null}
 */
function parseContentRangeHeader(value) {
    if (typeof value !== 'string') return null;
    const match = value.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/);
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (![start, end].every(Number.isSafeInteger) || start < 0 || end < start) {
        return null;
    }
    if (match[3] === '*') {
        return { start, end, total: null, length: end - start + 1 };
    }
    const total = Number(match[3]);
    if (!Number.isSafeInteger(total) || total <= end) {
        return null;
    }
    return { start, end, total, length: end - start + 1 };
}

/**
 * 同時実行を有界化するゲート。
 * 本数上限と in-flight byte 予算の両方を見る。予算を超えた要求は拒否せず
 * 順番待ちにする。単独で予算を超える要求は、他に走っているものが無いときに
 * 限り単独実行する。これによりPNGの単一ファイル上限撤廃を維持する。
 */
class ConcurrencyGate {
    /**
     * @param {Object} config
     * @param {string} config.name - 診断用の名前
     * @param {number} config.maxConcurrent - 同時実行数の上限
     * @param {number} [config.budgetBytes] - in-flight byte 予算
     */
    constructor({ name, maxConcurrent, budgetBytes = Number.POSITIVE_INFINITY }) {
        this.name = name;
        this.maxConcurrent = maxConcurrent;
        this.budgetBytes = budgetBytes;
        this.active = 0;
        this.inflightBytes = 0;
        this.waiters = [];
        this.sequence = 0;
        // tab 単位の round-robin 用。1つのtabの大量要求が他tabを枯渇させない。
        this.tabLastServed = new Map();
    }

    /**
     * 待機中の要求を受け入れられるか判定する
     * @param {Object} waiter - 待機エントリ
     * @returns {boolean}
     */
    canAdmit(waiter) {
        if (this.active >= this.maxConcurrent) return false;
        if (this.active === 0) return true; // 単独実行なら予算超過でも許可する
        return this.inflightBytes + waiter.charge <= this.budgetBytes;
    }

    /**
     * 次に実行する待機エントリの位置を選ぶ。
     * priority 降順 → tab round-robin → order (LIFO/FIFO) の順で比較する。
     * @returns {number} - 見つからない場合 -1
     */
    pickWaiterIndex() {
        let bestIndex = -1;
        let bestKey = null;
        for (let index = 0; index < this.waiters.length; index += 1) {
            const waiter = this.waiters[index];
            if (!this.canAdmit(waiter)) continue;
            const tabKey = waiter.tabId === null ? 'none' : waiter.tabId;
            const key = [
                -waiter.getPriority(),
                this.tabLastServed.get(tabKey) || 0,
                waiter.order === ANALYSIS_ORDER_LIFO ? -waiter.sequence : waiter.sequence,
            ];
            if (bestKey === null || ConcurrencyGate.compareKeys(key, bestKey) < 0) {
                bestIndex = index;
                bestKey = key;
            }
        }
        return bestIndex;
    }

    /**
     * 比較キーの辞書順比較
     * @param {number[]} left
     * @param {number[]} right
     * @returns {number}
     */
    static compareKeys(left, right) {
        for (let index = 0; index < left.length; index += 1) {
            if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
        }
        return 0;
    }

    /** 待機列から実行可能なものを可能な限り起動する */
    drain() {
        while (this.waiters.length > 0) {
            const index = this.pickWaiterIndex();
            if (index < 0) return;
            const [waiter] = this.waiters.splice(index, 1);
            this.start(waiter);
        }
    }

    /**
     * 実行枠を確保した状態にする
     * @param {Object} waiter - 待機エントリ
     */
    start(waiter) {
        this.active += 1;
        this.inflightBytes += waiter.charge;
        // 実行枠へ入った待機者はabort listenerの所有を終える。
        if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener('abort', waiter.onAbort);
            waiter.onAbort = null;
        }
        const tabKey = waiter.tabId === null ? 'none' : waiter.tabId;
        this.sequence += 1;
        this.tabLastServed.set(tabKey, this.sequence);
        waiter.resolve(() => this.release(waiter));
    }

    /**
     * 実行枠を返却する。多重呼び出しは無視する。
     * @param {Object} waiter - 待機エントリ
     */
    release(waiter) {
        if (waiter.released) return;
        waiter.released = true;
        this.active -= 1;
        this.inflightBytes -= waiter.charge;
        if (this.inflightBytes < 0) this.inflightBytes = 0;
        this.drain();
    }

    /**
     * 実行枠を取得する。取得できるまで待機する。
     * @param {Object} [options]
     * @param {number} [options.charge] - in-flight byte として計上する量
     * @param {number} [options.priority] - 優先度
     * @param {number|null} [options.tabId] - 要求元 tab
     * @param {string} [options.order] - LIFO / FIFO
     * @param {AbortSignal|null} [options.signal] - 待機中の取り消し用
     * @returns {Promise<Function>} - 実行枠を返却する関数
     */
    acquire({ charge = 0, priority = ANALYSIS_PRIORITY_BATCH, tabId = null,
        order = ANALYSIS_ORDER_FIFO, signal = null } = {}) {
        this.sequence += 1;
        const waiter = {
            charge,
            priority: typeof priority === 'function' ? priority() : priority,
            getPriority: typeof priority === 'function' ? priority : () => priority,
            tabId, order, signal,
            sequence: this.sequence,
            released: false,
            resolve: null,
            reject: null,
        };
        return new Promise((resolve, reject) => {
            waiter.resolve = resolve;
            waiter.reject = reject;

            if (signal) {
                if (signal.aborted) {
                    reject(createAnalysisAbortError());
                    return;
                }
                // 待機中に取り消されたら枠を消費せずに離脱する
                waiter.onAbort = () => {
                    const index = this.waiters.indexOf(waiter);
                    if (index >= 0) {
                        this.waiters.splice(index, 1);
                        reject(createAnalysisAbortError());
                    }
                };
                signal.addEventListener('abort', waiter.onAbort, { once: true });
            }

            if (this.canAdmit(waiter) && this.waiters.length === 0) {
                this.start(waiter);
                return;
            }
            this.waiters.push(waiter);
            this.drain();
        });
    }
}

/**
 * abort 由来の失敗を識別できる error を生成する。
 * abort 結果を success や not-found へ変換しないために名前を固定する。
 * @param {string} [message]
 * @returns {Error}
 */
function createAnalysisAbortError(message = 'Image metadata analysis was aborted.') {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

/**
 * 全body stream を停滞タイムアウト付きに包む。
 * 経過時間ではなく read pending 時間に適用するため、低速回線でも
 * 正常な大容量取得を打ち切らない。
 * @param {Object} body - getReader() を持つ stream
 * @param {Function} onStall - 停滞時のコールバック
 * @returns {Object} - stream 互換オブジェクト
 */
function withStallTimeout(body, onStall, signal = null) {
    let activeReader = null;
    let readerCancelled = false;
    let readerCancellationPromise = null;
    let readerReleased = false;
    let abortListener = null;
    let terminationError = null;
    const rememberTermination = (reason) => {
        if (reason && !terminationError) terminationError = reason;
    };
    const cancelReader = async (reason) => {
        rememberTermination(reason);
        if (readerCancellationPromise) {
            await readerCancellationPromise;
            return;
        }
        readerCancelled = true;
        const cancel = activeReader?.cancel
            ? () => activeReader.cancel(reason)
            : body?.cancel
                ? () => body.cancel(reason)
                : null;
        if (!cancel) return;
        readerCancellationPromise = Promise.resolve()
            .then(cancel)
            .catch(() => { });
        await readerCancellationPromise;
    };
    const releaseReader = () => {
        if (readerReleased) return;
        readerReleased = true;
        activeReader?.releaseLock?.();
    };
    const onAbort = () => {
        const abortError = createAnalysisAbortError();
        rememberTermination(abortError);
        void cancelReader(abortError);
    };
    if (signal) {
        abortListener = onAbort;
        signal.addEventListener('abort', abortListener, { once: true });
        if (signal.aborted) onAbort();
    }
    const cleanupAbortListener = () => {
        if (signal && abortListener) {
            signal.removeEventListener('abort', abortListener);
            abortListener = null;
        }
    };
    return {
        cancel: cancelReader,
        // scannerがreaderを取得できない場合も、取得層からbodyを回収できる。
        cleanup: async (reason) => {
            cleanupAbortListener();
            try { await cancelReader(reason); } catch (error) { }
            try { releaseReader(); } catch (error) { }
        },
        getReader() {
            const reader = body.getReader();
            activeReader = reader;
            if (signal?.aborted) void cancelReader(createAnalysisAbortError());
            let timer = null;
            const clear = () => {
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
            };
            return {
                async read() {
                    clear();
                    if (signal?.aborted) {
                        const abortError = createAnalysisAbortError();
                        rememberTermination(abortError);
                        await cancelReader(abortError);
                        throw abortError;
                    }
                    timer = setTimeout(() => {
                        const timeoutError = new Error('PNG stream read stalled.');
                        timeoutError.name = 'TimeoutError';
                        rememberTermination(timeoutError);
                        void cancelReader(timeoutError);
                        onStall();
                    }, PNG_STREAM_STALL_TIMEOUT_MS);
                    try {
                        const record = await reader.read();
                        if (terminationError) throw terminationError;
                        if (signal?.aborted) throw createAnalysisAbortError();
                        return record;
                    } finally {
                        clear();
                    }
                },
                cancel(reason) {
                    clear();
                    return cancelReader(reason);
                },
                releaseLock() {
                    clear();
                    releaseReader();
                },
            };
        },
    };
}

/**
 * 既に読み進めた prefix chunk を先に再生し、その後は同じ reader から続きを読む
 * stream 互換オブジェクトを作る。
 * PNG判定のために消費した先頭bytesをscannerへ渡し直すために使う。
 * @param {Uint8Array[]} bufferedChunks - すでに読み終えたchunk
 * @param {Object} reader - body から取得済みの reader
 * @returns {Object} - stream 互換オブジェクト
 */
function createReplayStream(bufferedChunks, reader) {
    let readerCancelled = false;
    let readerCancellationPromise = null;
    let readerReleased = false;
    const cancelReader = async (reason) => {
        if (readerCancellationPromise) {
            await readerCancellationPromise;
            return;
        }
        readerCancelled = true;
        readerCancellationPromise = Promise.resolve()
            .then(() => reader.cancel(reason))
            .catch(() => { });
        await readerCancellationPromise;
    };
    const releaseReader = () => {
        if (readerReleased) return;
        readerReleased = true;
        reader.releaseLock();
    };
    return {
        cancel: cancelReader,
        cleanup: async (reason) => {
            try { await cancelReader(reason); } catch (error) { }
            try { releaseReader(); } catch (error) { }
        },
        getReader() {
            let index = 0;
            return {
                async read() {
                    if (index < bufferedChunks.length) {
                        return { done: false, value: bufferedChunks[index++] };
                    }
                    return reader.read();
                },
                cancel: cancelReader,
                releaseLock: releaseReader,
            };
        },
    };
}

// stealth 署名プローブ用に控える先頭バイトの上限（stream 経路）。
const PNG_STREAM_PROBE_TAP_BYTES = 1024 * 1024;

/**
 * stream の先頭 bytes を上限付きで控えるラッパー。
 * 署名プローブ（追補5 A'）は、既に流れている先頭 bytes だけで判定する。
 * 追加の取得は行わず、上限を超えた分は捨てる。
 * @param {Object} stream
 * @param {number} limit
 * @returns {Object} - stream 互換オブジェクト（headBytes 付き）
 */
function createHeadTapStream(stream, limit) {
    const collected = [];
    let total = 0;
    const tap = chunk => {
        if (total >= limit || !chunk || typeof chunk.length !== 'number') return;
        const take = Math.min(chunk.length, limit - total);
        if (take > 0) collected.push(chunk.subarray(0, take));
        total += take;
    };
    return {
        cancel: reason => (typeof stream.cancel === 'function' ? stream.cancel(reason) : Promise.resolve()),
        cleanup: reason => (typeof stream.cleanup === 'function' ? stream.cleanup(reason) : Promise.resolve()),
        getReader() {
            const reader = stream.getReader();
            return {
                async read() {
                    const record = await reader.read();
                    if (record && record.done !== true && record.value) {
                        const chunk = record.value instanceof Uint8Array
                            ? record.value
                            : new Uint8Array(record.value.buffer || record.value);
                        tap(chunk);
                    }
                    return record;
                },
                cancel: reason => (typeof reader.cancel === 'function' ? reader.cancel(reason) : Promise.resolve()),
                releaseLock: () => reader.releaseLock?.(),
            };
        },
        /** 控えた先頭バイト（コピーを返す）。 */
        headBytes() {
            if (total === 0) return null;
            const out = new Uint8Array(total);
            let offset = 0;
            for (const part of collected) {
                out.set(part, offset);
                offset += part.length;
            }
            return out;
        },
    };
}

/**
 * 全body stream の PNG 解析を集約ゲート配下で実行する。
 * ゲート枠を取得してから stream を開くため、枠待ちの間に転送を始めない。
 * @param {Object} params
 * @param {number} params.charge - in-flight byte として計上する量
 * @param {Object|null} params.context - 解析context (優先度・tab・signal)
 * @param {Function} params.openStream - async (signal) => stream|null
 * @returns {Promise<Object|null>} - scanner結果。streamを開けない場合はnull
 */
async function runGatedPngStreamScan({ charge, context, openStream }) {
    const release = await pngFullStreamGate.acquire({
        charge,
        priority: () => context?.priority ?? ANALYSIS_PRIORITY_BATCH,
        tabId: context?.tabId ?? null,
        order: context?.order ?? ANALYSIS_ORDER_FIFO,
        signal: context?.signal ?? null,
    });

    // fetch と body read を一つの AbortController へ束ねる。
    // 上位の取り消しと停滞タイムアウトの双方をここで受ける。
    let controller = new AbortController();
    const abortFromParent = () => controller.abort();
    context?.signal?.addEventListener('abort', abortFromParent, { once: true });
    let stalled = false;
    const onStall = () => {
        stalled = true;
        controller.abort();
    };
    let stream = null;
    let openTimer = setTimeout(onStall, PNG_STREAM_STALL_TIMEOUT_MS);

    try {
        stream = await openStream(controller.signal);
        clearTimeout(openTimer);
        openTimer = null;
        if (!stream) return null;
        // 流れている先頭 bytes を控え、署名プローブに使う（追加取得なし）。
        const tap = createHeadTapStream(stream, PNG_STREAM_PROBE_TAP_BYTES);
        const result = await scanPngMetadataStream(
            withStallTimeout(tap, onStall, controller.signal),
            {
                signal: controller.signal,
                debugAllDetections: context?.debugAllDetections === true,
                forceStealth: context?.forceStealth === true,
                salvage: context?.forceStealth === true || context?.debugForceFullFetch === true,
                ...(level2PngScanLimits(context?.debugForceFullFetch === true) || {}),
            }
        );
        if (result && typeof result === 'object') {
            result.streamHead = tap.headBytes();
        }
        if (stalled) {
            const stallError = new Error(
                `PNG stream stalled for more than ${PNG_STREAM_STALL_TIMEOUT_MS}ms.`
            );
            stallError.name = 'TimeoutError';
            throw stallError;
        }
        if (context?.signal?.aborted) throw createAnalysisAbortError();
        return result;
    } catch (error) {
        if (stalled) {
            const stallError = new Error(
                `PNG stream stalled for more than ${PNG_STREAM_STALL_TIMEOUT_MS}ms.`
            );
            stallError.name = 'TimeoutError';
            throw stallError;
        }
        if (context?.signal?.aborted) throw createAnalysisAbortError();
        throw error;
    } finally {
        if (openTimer !== null) clearTimeout(openTimer);
        // scannerがreaderを取得する前の例外やgate中断でもbodyを残さない。
        if (stream?.cleanup) {
            try { await stream.cleanup(controller.signal.reason); } catch (cleanupError) { }
        }
        context?.signal?.removeEventListener('abort', abortFromParent);
        controller = null;
        release();
    }
}

async function runGatedPngBufferScan({ buffer, charge, context }) {
    const release = await pngFullStreamGate.acquire({
        charge,
        priority: () => context?.priority ?? ANALYSIS_PRIORITY_BATCH,
        tabId: context?.tabId ?? null,
        order: context?.order ?? ANALYSIS_ORDER_FIFO,
        signal: context?.signal ?? null,
    });
    try {
        const result = scanPngMetadataBuffer(buffer, {
            signal: context?.signal ?? null,
            debugAllDetections: context?.debugAllDetections === true,
            forceStealth: context?.forceStealth === true,
            salvage: context?.forceStealth === true || context?.debugForceFullFetch === true,
            ...(level2PngScanLimits(context?.debugForceFullFetch === true) || {}),
        });
        if (context?.signal?.aborted) throw createAnalysisAbortError();
        return result;
    } finally {
        release();
    }
}

/**
 * Level 2 でだけ広げる PNG の走査範囲。通常経路は null（既定値のまま）。
 * 入力は既に取得済みなので、追加の通信は発生しない。
 * @param {boolean} fullFetch
 * @returns {{maxTrailingBytes:number, maxExifChunkBytes:number}|null}
 */
function level2PngScanLimits(fullFetch) {
    if (fullFetch !== true) return null;
    return {
        maxTrailingBytes: Number.MAX_SAFE_INTEGER,
        maxExifChunkBytes: Number.MAX_SAFE_INTEGER,
    };
}

/**
 * 1 件の解析がゲートを握ってよい時間の上限。
 *
 * 応答が返らない要求が集約ゲートを握り続けると、後続の解析が一斉に滞留する。
 * 時間で打ち切って「未確定」の応答を返し、呼び出し側が再試行できるようにする。
 * 根拠: 1 回の Range 取得は 10 秒（RANGE_REQUEST_TIMEOUT_MS）、PNG の stream
 * 停滞は 15 秒（PNG_STREAM_STALL_TIMEOUT_MS）で打ち切られる。1 枚の解析は
 * 数回の取得で終わるため、正当な最長処理は 1 分程度。3 分は通常の遅延では
 * 発火せず、content 側の見切り（4 分）より先に応答を返す値。
 */
const ANALYSIS_REQUEST_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * 解析の実行時間に上限を設ける。時間になったら controller を abort し、
 * 呼び出し側が「未確定（再試行可）」として扱える結果を返す。
 * @param {AbortController} controller
 * @param {number} timeoutMs
 * @returns {{timedOut: () => boolean, clear: () => void, result: () => Object}}
 */
function createAnalysisTimeout(controller, timeoutMs) {
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        try {
            controller.abort();
        } catch (error) {
            // abort できなくても、呼び出し側は上限で抜ける。
        }
    }, timeoutMs);
    return {
        timedOut: () => timedOut,
        clear: () => clearTimeout(timer),
        result: () => ({
            success: false,
            analysisState: 'unresolved',
            timedOut: true,
            diagnostics: {
                category: 'acquisition',
                phase: 'background',
                errorType: 'timeout',
                retryable: true,
            },
        }),
    };
}

// metadata head 取得のゲート。軽いので比較的広く取る。
const metadataHeadGate = new ConcurrencyGate({
    name: 'metadata-head',
    maxConcurrent: MAX_CONCURRENT_METADATA_HEAD_FETCHES,
});

// Level 2 の非 PNG 全取得のゲート。本体を丸ごと保持するので、保持量が
// 予算を超えないよう本数を絞る。
const fullFetchBodyGate = new ConcurrencyGate({
    name: 'full-fetch-body',
    maxConcurrent: MAX_CONCURRENT_FULL_FETCH_BODIES,
    budgetBytes: FULL_FETCH_BODY_INFLIGHT_BUDGET_BYTES,
});

// 全body stream のゲート。本数と in-flight byte 予算の両方を適用する。
const pngFullStreamGate = new ConcurrencyGate({
    name: 'png-full-stream',
    maxConcurrent: MAX_CONCURRENT_PNG_FULL_STREAMS,
    budgetBytes: PNG_FULL_STREAM_INFLIGHT_BUDGET_BYTES,
});

/**
 * URL単位で解析を共有する。
 * 同一URLを複数tab・複数frameが要求しても解析は1本に集約し、
 * すべての要求元が取り消したときだけ中断する。
 * handleFetchImageMetadata() の引数契約を変えずに、AbortSignal と
 * ゲート用contextを内部から参照するための仕組みでもある。
 */
const inFlightAnalyses = new Map();
const inFlightVideoAnalyses = new Map();

/**
 * 現在進行中の解析contextを取得する
 * @param {string} imageUrl
 * @returns {Object|null}
 */
function getAnalysisContext(imageUrl) {
    return inFlightAnalyses.get(imageUrl) || null;
}

/**
 * 解析を開始または既存の解析へ合流する
 * @param {string} imageUrl - 対象URL
 * @param {Object} [options]
 * @param {number|null} [options.tabId] - 要求元tab
 * @param {number} [options.priority] - 優先度
 * @param {string} [options.order] - 取り出し順
 * @returns {Promise<Object>} - handleFetchImageMetadata の結果
 */

// ---------------------------------------------------------------------------
// PNG 色情報のオンデマンド probe（Stealth 判定ボタンの可否判定用）
// ---------------------------------------------------------------------------
const PNG_INFO_PROBE_BYTES = 64;
const PNG_INFO_PROBE_TIMEOUT_MS = 8000;
const PNG_INFO_PROBE_CACHE_LIMIT = 512;
// 失敗（401/403・タイムアウト等）は短時間だけ覚える。同じ URL のモーダルを
// 開き直すたびに取りに行かないようにしつつ、権限や配信の回復後には再試行する。
const PNG_INFO_PROBE_FAILURE_TTL_MS = 30 * 1000;
const pngInfoProbeCache = new Map();
// file:// は拡張子が実体を表す。PNG でないと分かるファイルは probe しない
// （stealth は PNG 専用で、取得しても意味が無い。それ以上に、ローカルファイルの
// 取得はブラウザ側で拒否されることがあり、その失敗がコンソールへ
// "Not allowed to load local resource" として出る）。
// ここで落とすのは probe だけで、メタデータ取得（バッジ）の経路には触れない。
const NON_PNG_LOCAL_FILE = /\.(?:jpe?g|jfif|pjpeg|jpe|webp|gif|avif|bmp|dib|tiff?|heic|heif|svg|ico|mp4|m4v|mov|webm|mkv|ogv|mp3|wav|flac|pdf|txt|html?|json)$/i;

/**
 * 先頭数十 bytes だけを読み、PNG の IHDR 情報を返す。
 * Range 非対応サーバでは body の先頭だけ読んで cancel するため、
 * フル取得にはならない。
 * @param {string} imageUrl
 * @returns {Promise<Object>} - { success, format, colorType, bitDepth, hasAlpha, stealthEligible, ... }
 */
async function probePngInfo(imageUrl, requestIntervalMs = 0) {
    const pacingHint = Number(requestIntervalMs);
    if (Number.isFinite(pacingHint) && pacingHint > 0) {
        noteHostPacingTargetOrigin(getHostPacingOrigin(imageUrl), pacingHint);
    }
    if (typeof imageUrl !== 'string' || imageUrl.length === 0) return { success: false };
    const cached = pngInfoProbeCacheable(imageUrl) ? readPngInfoProbe(imageUrl) : undefined;
    if (cached) return cached;

    // file:// はローカル読み出しなので Range に意味がなく、ヘッダを付けると
    // 取得そのものが失敗することがある。先頭 64 bytes だけ読んで cancel すれば
    // 通信量は HTTP の Range と同じ。
    const isLocalFileUrl = /^file:/i.test(imageUrl);
    if (isLocalFileUrl) {
        // 拡張子で PNG でないと分かるローカルファイルは、取得せずに「対象外」を返す。
        let pathname = '';
        try {
            pathname = new URL(imageUrl).pathname;
        } catch (error) {
            pathname = '';
        }
        if (NON_PNG_LOCAL_FILE.test(pathname)) {
            return rememberPngInfoProbe(imageUrl, { success: true, format: 'not-png' });
        }
    }

    const hostFetch = typeof pacedFetch === 'function' ? pacedFetch : (u, i) => fetch(u, i);
    let hostGate = null;
    let hostResultRecorded = false;
    if (!isLocalFileUrl && typeof acquireHostCooldownGate === 'function') {
        await waitForHostCooldownInit();
        hostGate = acquireHostCooldownGate(imageUrl);
        if (hostGate && hostGate.blocked) {
            return {
                success: false,
                hostCooldown: true,
                retryAfterMs: hostGate.retryAfterMs,
                ...(Number.isInteger(hostGate.status) ? { status: hostGate.status } : {}),
            };
        }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PNG_INFO_PROBE_TIMEOUT_MS);
    try {
        const response = await hostFetch(imageUrl, {
            redirect: 'follow',
            signal: controller.signal,
            ...(isLocalFileUrl ? {} : { headers: { Range: `bytes=0-${PNG_INFO_PROBE_BYTES - 1}` } }),
        });
        if (!response.ok && response.status !== HTTP_PARTIAL_CONTENT_STATUS) {
            const failureResult = {
                success: false,
                status: response.status,
                diagnostics: {
                    status: response.status,
                    retryable: response.status === 403 || response.status === 429 ||
                        (response.status >= 500 && response.status <= 599),
                    retryAfterMs: typeof getResponseRateLimitDelayMs === 'function'
                        ? getResponseRateLimitDelayMs(response) : 0,
                },
            };
            if (hostGate && typeof recordHostCooldownResult === 'function') {
                recordHostCooldownResult(hostGate, failureResult);
                hostResultRecorded = true;
            }
            const result = { success: false, status: response.status };
            if (failureResult.hostCooldown === true) {
                result.hostCooldown = true;
                result.retryAfterMs = failureResult.retryAfterMs;
            }
            return rememberPngInfoProbe(imageUrl, result);
        }
        const head = await readHeadBytes(response, PNG_INFO_PROBE_BYTES);
        const info = typeof parsePngIhdrInfo === 'function' ? parsePngIhdrInfo(head) : null;
        const result = info
            ? { success: true, ...info }
            : { success: true, format: 'not-png' };
        if (hostGate && typeof recordHostCooldownResult === 'function') {
            recordHostCooldownResult(hostGate, result);
            hostResultRecorded = true;
        }
        return rememberPngInfoProbe(imageUrl, result);
    } catch (error) {
        if (error?.pacingWait === true) {
            if (hostGate && typeof releaseHostCooldownProbe === 'function') {
                releaseHostCooldownProbe(hostGate);
                hostResultRecorded = true;
            }
            return { success: false, pacingWait: true };
        }
        const errorType = error?.name === 'AbortError' ? 'timeout' : 'unknown';
        if (hostGate && typeof recordHostCooldownResult === 'function') {
            recordHostCooldownResult(hostGate, {
                success: false,
                diagnostics: { errorType, retryable: true },
            });
            hostResultRecorded = true;
        }
        return rememberPngInfoProbe(imageUrl, {
            success: false,
            errorType,
        });
    } finally {
        clearTimeout(timer);
        if (hostGate && !hostResultRecorded && typeof releaseHostCooldownProbe === 'function') {
            releaseHostCooldownProbe(hostGate);
        }
    }
}

/**
 * probe 結果をキャッシュしてよい URL か。
 * @param {string} imageUrl
 * @returns {boolean}
 */
function pngInfoProbeCacheable(imageUrl) {
    return !/^file:/i.test(String(imageUrl || ''));
}

/**
 * probe 結果を上限付きでキャッシュする。
 * @param {string} imageUrl
 * @param {Object} result
 * @returns {Object} - 渡された result
 */
function rememberPngInfoProbe(imageUrl, result) {
    // ローカルファイルは同じパスのまま差し替わり得る。キャッシュすると
    // 差し替え後も古い判定（not-png 等）が残り、ボタンが出なくなる。
    if (!pngInfoProbeCacheable(imageUrl)) return result;
    if (pngInfoProbeCache.size >= PNG_INFO_PROBE_CACHE_LIMIT) {
        const oldest = pngInfoProbeCache.keys().next().value;
        if (oldest !== undefined) pngInfoProbeCache.delete(oldest);
    }
    // 失敗だけ有効期限を持たせる（成功した判定は変わらない）。
    const expiresAt = result && result.success === false ? Date.now() + PNG_INFO_PROBE_FAILURE_TTL_MS : 0;
    pngInfoProbeCache.set(imageUrl, { result, expiresAt });
    return result;
}

/**
 * probe キャッシュを読む（失敗エントリは期限切れなら捨てる）。
 * @param {string} imageUrl
 * @returns {Object|undefined}
 */
function readPngInfoProbe(imageUrl) {
    const entry = pngInfoProbeCache.get(imageUrl);
    if (!entry) return undefined;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
        pngInfoProbeCache.delete(imageUrl);
        return undefined;
    }
    return entry.result;
}

/**
 * レスポンス先頭の必要 bytes だけを読み、残りは破棄する。
 * @param {Response} response
 * @param {number} limit
 * @returns {Promise<Uint8Array>}
 */
async function readHeadBytes(response, limit) {
    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (total < limit) {
                const record = await reader.read();
                if (record.done) break;
                const chunk = record.value instanceof Uint8Array
                    ? record.value
                    : new Uint8Array(record.value);
                chunks.push(chunk);
                total += chunk.byteLength;
            }
        } finally {
            try { await reader.cancel(); } catch (cancelError) { /* ignore */ }
            try { reader.releaseLock(); } catch (releaseError) { /* ignore */ }
        }
        const head = new Uint8Array(Math.min(total, limit));
        let offset = 0;
        for (const chunk of chunks) {
            const take = Math.min(chunk.byteLength, head.length - offset);
            if (take <= 0) break;
            head.set(chunk.subarray(0, take), offset);
            offset += take;
        }
        return head;
    }
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer).subarray(0, limit);
}

function requestImageMetadata(imageUrl, { tabId = null, priority = ANALYSIS_PRIORITY_BATCH,
    order = ANALYSIS_ORDER_FIFO, forceStealth = false, skipAnimatedWebp = false,
    requestIntervalMs = 0 } = {}) {
    const pacingHint = Number(requestIntervalMs);
    if (Number.isFinite(pacingHint) && pacingHint > 0) {
        noteHostPacingTargetOrigin(getHostPacingOrigin(imageUrl), pacingHint);
    }
    const existing = inFlightAnalyses.get(imageUrl);
    if (existing && !existing.settled && existing.signal && !existing.signal.aborted) {
        if (existing.forceStealth === forceStealth &&
            existing.skipAnimatedWebp === skipAnimatedWebp) {
            existing.activeRefs += 1;
            // 後から届いた高優先度要求へ引き上げる
            if (priority > existing.priority) existing.priority = priority;
            if (tabId !== null) existing.tabIds.add(tabId);
            return existing.promise;
        }
        // Stealth 強制判定と通常解析は同じ結果を共有できないため、
        // 進行中の解析が終わってから要求し直す。再要求の結果をそのまま
        // 呼び出し元へ返す（`finally` は戻り値を捨ててしまう）。
        return existing.promise.then(() => requestImageMetadata(imageUrl, {
            tabId, priority, order, forceStealth, skipAnimatedWebp, requestIntervalMs,
        }));
    }

    const controller = new AbortController();
    const entry = {
        controller,
        signal: controller.signal,
        activeRefs: 1,
        settled: false,
        priority,
        order,
        tabId,
        tabIds: new Set(tabId === null ? [] : [tabId]),
        debugAllDetections: isDebugDetectionEnabled(),
        debugForceFullFetch: settings?.debugForceFullFetch === true,
        forceStealth,
        skipAnimatedWebp,
        requestIntervalMs: Number.isFinite(pacingHint) && pacingHint > 0 ? pacingHint : 0,
        promise: null,
    };
    inFlightAnalyses.set(imageUrl, entry);
    entry.promise = (async () => {
        let release = null;
        let releaseFullFetchBody = null;
        let analysisTimeout = null;
        let hostGate = null;
        let hostResultRecorded = false;
        try {
            // キャッシュ済み結果は冷却中でも返す（ネットワーク不要なので冷却状態も変えない）。
            if (typeof readCachedImageMetadataForRequest === 'function') {
                const cachedResult = await readCachedImageMetadataForRequest(imageUrl, entry);
                if (cachedResult) {
                    const gatedCached = applyMetadataDisplayGate(cachedResult);
                    if (entry.debugForceFullFetch === true && gatedCached && typeof gatedCached === 'object') {
                        gatedCached.fullFetch = true;
                    }
                    return gatedCached;
                }
            }
            let hostPreview = null;
            if (typeof acquireHostCooldownGate === 'function') {
                await waitForHostCooldownInit();
                hostPreview = acquireHostCooldownGate(imageUrl, { reserveProbe: false });
                if (hostPreview && hostPreview.blocked) {
                    return typeof createHostCooldownDeferredResult === 'function'
                        ? createHostCooldownDeferredResult(hostPreview)
                        : { success: false, analysisState: 'unresolved', hostCooldown: true, retryAfterMs: hostPreview.retryAfterMs };
                }
            }
            release = await metadataHeadGate.acquire({
                priority: () => entry.priority,
                tabId: entry.tabId,
                order: entry.order,
                signal: entry.signal,
            });
            // 応答が返らない要求がゲートを握り続けないよう、実行時間に上限を置く。
            analysisTimeout = createAnalysisTimeout(entry.controller, ANALYSIS_REQUEST_TIMEOUT_MS);
            // Level 2 の非 PNG 全取得は本体を丸ごと保持する。合計の保持量が
            // 予算を超えないよう、この経路だけ直列化する。
            if (entry.debugForceFullFetch === true && !looksLikePngUrl(imageUrl)) {
                releaseFullFetchBody = await fullFetchBodyGate.acquire({
                    priority: () => entry.priority,
                    tabId: entry.tabId,
                    order: entry.order,
                    signal: entry.signal,
                    charge: fullFetchSizeLimit(true),
                });
            }
            // キュー待ちの間に冷却が始まった場合に備え、取得直前に再判定する。
            if (typeof acquireHostCooldownGate === 'function') {
                hostGate = acquireHostCooldownGate(imageUrl);
                if (hostGate && hostGate.blocked) {
                    return typeof createHostCooldownDeferredResult === 'function'
                        ? createHostCooldownDeferredResult(hostGate)
                        : { success: false, analysisState: 'unresolved', hostCooldown: true, retryAfterMs: hostGate.retryAfterMs };
                }
            }
            const rawResult = await handleFetchImageMetadata(imageUrl);
            if (analysisTimeout.timedOut()) {
                const timeoutResult = analysisTimeout.result();
                if (hostGate && typeof recordHostCooldownResult === 'function') {
                    recordHostCooldownResult(hostGate, timeoutResult);
                    hostResultRecorded = true;
                    return timeoutResult;
                }
                if (analysisTimeout.timedOut()) return analysisTimeout.result();
            }
            const gatedResult = applyMetadataDisplayGate(rawResult);
            // Level 2（強制フル取得）で解析した結果は、通常の検知と区別できるよう
            // 印を付ける（バッジの色分けに使う）。Level 2 はキャッシュを使わない
            // ため、印が付く結果はすべて今回の取得で得たもの。
            if (entry.debugForceFullFetch === true && gatedResult && typeof gatedResult === 'object') {
                gatedResult.fullFetch = true;
            }
            if (hostGate && typeof recordHostCooldownResult === 'function') {
                recordHostCooldownResult(hostGate, gatedResult || rawResult);
                hostResultRecorded = true;
            }
            return gatedResult;
        } catch (error) {
            debugLog('[AI Meta Viewer] Analysis rejected before completion:', {
                url: imageUrl,
                name: error.name,
                message: error.message,
            });
            const errorResult = { success: false, error: error.message, aborted: error.name === 'AbortError' };
            if (hostGate && !hostResultRecorded && typeof recordHostCooldownResult === 'function') {
                recordHostCooldownResult(hostGate, errorResult);
                hostResultRecorded = true;
            }
            return errorResult;
        } finally {
            if (hostGate && !hostResultRecorded && typeof releaseHostCooldownProbe === 'function') {
                releaseHostCooldownProbe(hostGate);
            }
            if (analysisTimeout) analysisTimeout.clear();
            if (releaseFullFetchBody) releaseFullFetchBody();
            if (release) release();
            entry.settled = true;
            entry.activeRefs = 0;
            if (inFlightAnalyses.get(imageUrl) === entry) {
                inFlightAnalyses.delete(imageUrl);
            }
            entry.controller = null;
            entry.signal = null;
        }
    })();
    return entry.promise;
}

/**
 * URL から PNG と分かるか。分からない場合もゲート対象側に倒す（安全側）。
 * @param {string} imageUrl
 * @returns {boolean}
 */
function looksLikePngUrl(imageUrl) {
    try {
        const pathname = new URL(imageUrl).pathname || '';
        return /\.png$/i.test(pathname);
    } catch (_) {
        return /\.png(?:[?#]|$)/i.test(String(imageUrl || ''));
    }
}

function requestVideoMetadata(videoUrl, { tabId = null, fullFetch = false, requestIntervalMs = 0 } = {}) {
    const pacingHint = Number(requestIntervalMs);
    if (Number.isFinite(pacingHint) && pacingHint > 0) {
        noteHostPacingTargetOrigin(getHostPacingOrigin(videoUrl), pacingHint);
    }
    const cacheUrl = videoMetadataCacheUrl(videoUrl, fullFetch);
    const existing = inFlightVideoAnalyses.get(cacheUrl);
    if (existing && !existing.settled && !existing.signal?.aborted) {
        existing.activeRefs += 1;
        return existing.promise;
    }

    const controller = new AbortController();
    const entry = {
        controller,
        signal: controller.signal,
        activeRefs: 1,
        settled: false,
        tabId,
        fullFetch: fullFetch === true,
        promise: null,
    };
    inFlightVideoAnalyses.set(cacheUrl, entry);
    entry.promise = (async () => {
        let release = null;
        let analysisTimeout = null;
        let hostGate = null;
        let hostResultRecorded = false;
        try {
            if (typeof readCachedVideoMetadataForRequest === 'function') {
                const cachedResult = await readCachedVideoMetadataForRequest(cacheUrl);
                if (cachedResult) {
                    if (entry.fullFetch === true && cachedResult && typeof cachedResult === 'object') {
                        cachedResult.fullFetch = true;
                    }
                    return cachedResult;
                }
            }
            if (typeof acquireHostCooldownGate === 'function') {
                await waitForHostCooldownInit();
                const hostPreview = acquireHostCooldownGate(videoUrl, { reserveProbe: false });
                if (hostPreview && hostPreview.blocked) {
                    return typeof createHostCooldownDeferredResult === 'function'
                        ? createHostCooldownDeferredResult(hostPreview)
                        : { success: false, analysisState: 'unresolved', hostCooldown: true, retryAfterMs: hostPreview.retryAfterMs };
                }
            }
            release = await metadataHeadGate.acquire({
                priority: ANALYSIS_PRIORITY_VIEWPORT,
                tabId: entry.tabId,
                order: ANALYSIS_ORDER_LIFO,
                signal: entry.signal,
            });
            // 画像経路と同じく、ゲートを握る時間に上限を置く。
            analysisTimeout = createAnalysisTimeout(entry.controller, ANALYSIS_REQUEST_TIMEOUT_MS);
            if (typeof acquireHostCooldownGate === 'function') {
                hostGate = acquireHostCooldownGate(videoUrl);
                if (hostGate && hostGate.blocked) {
                    return typeof createHostCooldownDeferredResult === 'function'
                        ? createHostCooldownDeferredResult(hostGate)
                        : { success: false, analysisState: 'unresolved', hostCooldown: true, retryAfterMs: hostGate.retryAfterMs };
                }
            }
            const result = await handleFetchVideoMetadata(videoUrl, entry.signal, cacheUrl, {
                fullFetch: entry.fullFetch === true,
            });
            if (analysisTimeout.timedOut()) {
                const timeoutResult = analysisTimeout.result();
                if (hostGate && typeof recordHostCooldownResult === 'function') {
                    recordHostCooldownResult(hostGate, timeoutResult);
                    hostResultRecorded = true;
                    return timeoutResult;
                }
                if (analysisTimeout.timedOut()) return analysisTimeout.result();
            }
            // 強制フル取得で得た結果であることを、画像経路と同じ印で示す。
            if (entry.fullFetch === true && result && typeof result === 'object') {
                result.fullFetch = true;
            }
            if (hostGate && typeof recordHostCooldownResult === 'function') {
                recordHostCooldownResult(hostGate, result);
                hostResultRecorded = true;
            }
            return result;
        } catch (error) {
            const errorResult = {
                success: false,
                analysisState: error?.name === 'AbortError' ? 'failure' : 'unresolved',
                diagnostics: {
                    category: error?.name === 'AbortError' ? 'cancelled' : 'acquisition',
                    phase: 'background',
                    errorType: error?.name === 'AbortError' ? 'abort' : 'unknown',
                    retryable: true,
                },
            };
            if (hostGate && !hostResultRecorded && typeof recordHostCooldownResult === 'function') {
                recordHostCooldownResult(hostGate, errorResult);
                hostResultRecorded = true;
            }
            return errorResult;
        } finally {
            if (hostGate && !hostResultRecorded && typeof releaseHostCooldownProbe === 'function') {
                releaseHostCooldownProbe(hostGate);
            }
            if (analysisTimeout) analysisTimeout.clear();
            if (release) release();
            entry.settled = true;
            entry.activeRefs = 0;
            if (inFlightVideoAnalyses.get(cacheUrl) === entry) inFlightVideoAnalyses.delete(cacheUrl);
            entry.controller = null;
            entry.signal = null;
        }
    })();
    return entry.promise;
}

function videoMetadataCacheUrl(videoUrl, fullFetch) {
    // Level 2 の結果は取得範囲も抑制の有無も違うため、通常取得と共有しない。
    return `video-metadata-v2:${fullFetch === true ? 'full:' : ''}${videoUrl}`;
}

function cancelVideoMetadata(videoUrl, { fullFetch = false } = {}) {
    // 開始時と同じモードのキーを先に見る（同じ URL でも Level 2 は別エントリ）。
    const entry = inFlightVideoAnalyses.get(videoMetadataCacheUrl(videoUrl, fullFetch)) ||
        inFlightVideoAnalyses.get(videoMetadataCacheUrl(videoUrl, false)) ||
        inFlightVideoAnalyses.get(videoMetadataCacheUrl(videoUrl, true));
    if (!entry || entry.settled || entry.activeRefs <= 0) return false;
    entry.activeRefs -= 1;
    if (entry.activeRefs > 0 || !entry.controller) return false;
    if (entry.controller.signal.aborted) return true;
    entry.controller.abort();
    return true;
}

/**
 * 解析の取り消しを要求する。
 * すべての要求元が取り消したときだけ実際に中断する。
 * @param {string} imageUrl - 対象URL
 * @returns {boolean} - 実際に中断した場合 true
 */
function cancelImageMetadata(imageUrl) {
    const entry = inFlightAnalyses.get(imageUrl);
    if (!entry || entry.settled || entry.activeRefs <= 0) return false;
    entry.activeRefs -= 1;
    if (entry.activeRefs > 0 || !entry.controller) return false;
    if (entry.controller.signal.aborted) return true;
    entry.controller.abort();
    return true;
}

/**
 * 要求した Range 上限を超える 206 応答を表す error 名。
 * Content-Range 自体は自己整合しており Range 実装の不備ではないため、
 * この失敗で domain 全体の Range を無効化してはならない。
 */
const RANGE_OVER_DELIVERY_ERROR_NAME = 'RangeOverDeliveryError';

/**
 * 要求範囲を超えて配送された 206 応答用の error を生成する
 * @param {number} observedEnd - 応答が示した end
 * @param {number} requestedEnd - 要求した end
 * @returns {Error}
 */
function createRangeOverDeliveryError(observedEnd, requestedEnd) {
    const error = new Error(
        `Content-Range end (${observedEnd}) exceeds requested range end (${requestedEnd}).`
    );
    error.name = RANGE_OVER_DELIVERY_ERROR_NAME;
    return error;
}

/**
 * 非PNG入力が容量上限を超えたことを表す error 名。
 * 同じ応答を取り直しても結果は変わらないため、full fetch へ fallback しない。
 */
const METADATA_SIZE_LIMIT_ERROR_NAME = 'MetadataSizeLimitError';
const METADATA_HEAD_BUDGET_ERROR_NAME = 'MetadataHeadBudgetError';
const METADATA_JPEG_HEAD_BUDGET_BYTES = 256 * 1024;
const METADATA_AVIF_HEAD_BUDGET_BYTES = 256 * 1024;
const METADATA_WEBP_HEAD_BUDGET_BYTES = 64 * 1024;
// WebP の EXIF/XMP 取り込み上限。ヘッド取得（先頭 64KiB）とは別で、scanner が
// 保持してよいメタデータ量。workflow 入りの WebP を取りこぼさない大きさにする。
const MAX_WEBP_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_WEBP_RIFF_SIZE_BYTES = 256 * 1024 * 1024;
const MAX_WEBP_STREAM_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_WEBP_DEEP_SCAN_BYTES = MAX_WEBP_RIFF_SIZE_BYTES;
const MAX_WEBP_BODYLESS_BUFFER_BYTES = 2 * 1024 * 1024;
const METADATA_SAFETENSORS_HEAD_BUDGET_BYTES = 16 * 1024 * 1024;

/**
 * Content-Length がない応答を長さ0として扱わない。
 * Headers#get は未設定時に null を返すため、Number(null) の0化を避ける。
 * @param {Headers|Object|null} headers - response headers
 * @returns {number|null} 有効な宣言長。欠落または不正なら null
 */
function getDeclaredContentLength(headers) {
    const headerValue = headers?.get?.('content-length');
    if (headerValue === null || headerValue === undefined || String(headerValue).trim() === '') {
        return null;
    }
    const normalizedHeaderValue = String(headerValue).trim();
    if (!/^\d+$/.test(normalizedHeaderValue)) {
        return null;
    }
    const contentLength = Number(normalizedHeaderValue);
    return Number.isSafeInteger(contentLength) && contentLength >= 0 ? contentLength : null;
}

/**
 * parserの内部状態をbackground側の互換入力から解決する。
 * @param {Object} metadata - parser結果
 * @returns {string} - resolved / empty-confirmed / resource-limit / unresolved / unsupported-format
 */
function getMetadataState(metadata) {
    if (!metadata || typeof metadata !== 'object') return 'unresolved';
    if (metadata.parserState) return metadata.parserState;
    if (metadata.isIncomplete || metadata.requiresTailFetch) return 'unresolved';
    return Object.keys(metadata).length > 0 ? 'resolved' : 'empty-confirmed';
}

function isMetadataScanComplete(metadata) {
    const state = getMetadataState(metadata);
    return state === 'empty-confirmed' ||
        state === 'resolved' && metadata?.metadataPartial !== true;
}

function hasMetadataPayload(metadata) {
    return Boolean(metadata && typeof metadata === 'object' &&
        Object.keys(metadata).some(key => key !== 'isIncomplete' && key !== 'requiresTailFetch'));
}

/**
 * 抽出結果に表示の根拠（生成シグナル／workflow シグナル）があるか。
 * 分類は metadata_classifier.js が唯一の正（原則2）。分類器が読めていない
 * 場合だけ従来の「キーが1つでもあれば有る」へ退避する。
 * @param {Object|null} metadata
 * @returns {boolean}
 */
function hasDisplayableMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object') return false;
    if (typeof MetadataClassifier !== 'undefined' && MetadataClassifier) {
        return MetadataClassifier.hasDisplaySignal(metadata);
    }
    return hasMetadataPayload(metadata);
}

/**
 * 表示ゲート（原則1 / REQ-G1〜G7）。
 * 来歴・日時・署名・Software だけの結果は「メタデータなし」と同じ契約へ
 * 落とす。抽出そのものは変えない: キャッシュには生のメタデータが残るので、
 * 取得済みのデータを捨てずに表示だけを止める。
 * @param {Object} result - handleFetchImageMetadata の戻り値
 * @returns {Object} - 表示ゲート適用後の結果
 */
/**
 * 画像取得の最終応答を組み立てる。空結果と未対応形式は種別を content へ残し、
 * 候補打ち切りの判断材料にする。
 * @param {Object} metadata
 * @param {string|undefined} metadataState
 * @returns {Object}
 */
function buildImageMetadataSuccessResult(metadata, metadataState) {
    const result = {
        success: true,
        metadata,
        ...(metadata?.metadataPartial === true ? { metadataPartial: true } : {}),
        ...(metadata?.__debugDetection ? { debug: metadata.__debugDetection } : {}),
    };
    if (metadataState === 'empty-confirmed' || metadataState === 'unsupported-format') {
        return {
            ...result,
            metadata: {},
            analysisState: 'confirmed-empty',
            parserState: metadataState,
        };
    }
    if (metadataState) result.parserState = metadataState;
    return result;
}

function applyMetadataDisplayGate(result) {
    if (!result || typeof result !== 'object') return result;
    if (result.success !== true) return result;
    if (result.analysisState && result.analysisState !== 'resolved') return result;
    const metadata = result.metadata;
    if (!metadata || typeof metadata !== 'object') return result;
    // 途中までしか読めていない結果は、表示可否ではなく取得継続の話。
    if (metadata.metadataPartial === true || result.metadataPartial === true) return result;
    if (hasDisplayableMetadata(metadata)) return result;
    // 追補5 A': 画素 LSB の署名だけを確認できた PNG は、生成記録ではないが
    // stealth 全文抽出への導線として表示を成立させる。来歴は Other に残す。
    if (result.stealthCandidate === true) return result;

    const downgraded = {
        ...result,
        metadata: {},
        analysisState: 'confirmed-empty',
        displaySuppressed: true,
    };
    if (result.parserState === 'resolved') downgraded.parserState = 'empty-confirmed';
    // オンデマンドの Stealth 走査は通常メタデータとは別の結果を持つ。
    if (result.stealth) downgraded.stealth = result.stealth;
    if (result.debug) downgraded.debug = result.debug;
    return downgraded;
}

/**
 * not-found になった PNG のネガティブキャッシュを書く。
 *
 * 通常の走査では常に書く。強制走査では、走査前が署名候補だった場合だけ書く
 * （候補を残すと、再訪のたびにバッジだけが出て走査しても「なし」になる）。
 * 走査で payload が見つかった場合はここへ来ない（候補はそのまま維持される）。
 *
 * @param {string} imageUrl
 * @param {{forcedStealthScan:boolean, stealthCandidate:boolean,
 *   cachedStateBeforeScan:(string|undefined), cache:(Object|null)}} options
 * @returns {Promise<boolean>} 書いたら true
 */
/**
 * 強制 stealth 走査で partial / undecodable だったときに、キャッシュへ残す
 * メタデータを選ぶ。状態だけを覚えたい場面でも、既存の実メタデータ
 * （parameters / workflow）を空で上書きしない。
 * @param {Object|null} cachedBeforeScan - 走査前のキャッシュ内容
 * @param {Object|null} scanMetadata - 今回の走査で読めた通常メタデータ
 * @returns {Object}
 */
function preservedSalvageMetadata(cachedBeforeScan, scanMetadata) {
    const fromCache = cachedBeforeScan && typeof cachedBeforeScan === 'object'
        ? Object.entries(cachedBeforeScan)
        : [];
    if (fromCache.length > 0) return Object.fromEntries(fromCache);
    const fromScan = scanMetadata && typeof scanMetadata === 'object'
        ? Object.entries(scanMetadata)
        : [];
    return Object.fromEntries(fromScan);
}

async function cachePngNotFoundState(imageUrl, options = {}) {
    const { forcedStealthScan, stealthCandidate, cachedStateBeforeScan } = options;
    const cache = options.cache === undefined ? metadataCache : options.cache;
    const wasCandidate = cachedStateBeforeScan === STEALTH_CANDIDATE_STATE;
    if (forcedStealthScan && stealthCandidate !== true && !wasCandidate) return false;
    if (!cache) return false;
    await cache.set(imageUrl, {}, {
        scannerVersion: PNG_SCANNER_CACHE_VERSION,
        parserState: 'empty-confirmed',
        animatedWebp: false,
    });
    return true;
}

/**
 * キャッシュ済みの結果を、要求されたアニメーション WebP の指定で使い回せるか。
 *
 * キャッシュは URL だけをキーにしているため、`skipAnimatedWebp` の指定が
 * 違う要求へ同じ結果を返さない。アニメーションかどうかの記録が無い旧エントリは
 * 「不明」として取り直す（skip の指定を無視して表示してしまわない）。
 *
 * @param {Object} cachedMetadata - キャッシュから読んだメタデータ
 * @param {boolean} skipAnimatedWebp - 今回の要求の指定
 * @returns {{reuse:boolean, skip:boolean}} - reuse: 使い回す / skip: 空として打ち切る
 */
function resolveAnimatedWebpCacheUse(cachedMetadata, skipAnimatedWebp) {
    if (!cachedMetadata || typeof cachedMetadata !== 'object') return { reuse: true, skip: false };
    const state = cachedMetadata.cacheEntryAnimatedWebp;
    const animatedState = typeof state === 'boolean' ? state : null;
    if (skipAnimatedWebp !== true) {
        // skip 用に作られた空の結果を、skip を要さない要求へ返さない。
        return cachedMetadata.cacheEntryReason === 'animated-webp-skipped'
            ? { reuse: false, skip: false }
            : { reuse: true, skip: false };
    }
    if (animatedState === true) return { reuse: false, skip: true };
    if (animatedState === null) return { reuse: false, skip: false };
    return { reuse: true, skip: false };
}

/**
 * 解析前のキャッシュ判定。アニメーション WebP の指定を反映したうえで、
 * 「そのまま使う」「取り直す」「空として打ち切る」のどれかを返す。
 *
 * @param {Object|undefined} cachedMetadata - キャッシュから読んだ値
 * @param {boolean} skipAnimatedWebp - 今回の要求の指定
 * @returns {{cachedMetadata:(Object|undefined), skipResult:(Object|null)}}
 */
function resolveImageCacheRead(cachedMetadata, skipAnimatedWebp) {
    if (cachedMetadata === undefined) return { cachedMetadata: undefined, skipResult: null };
    const use = resolveAnimatedWebpCacheUse(cachedMetadata, skipAnimatedWebp);
    if (use.skip) {
        return {
            cachedMetadata: undefined,
            skipResult: {
                success: true,
                metadata: {},
                analysisState: 'confirmed-empty',
                parserState: 'unsupported-format',
                cached: true,
            },
        };
    }
    return { cachedMetadata: use.reuse ? cachedMetadata : undefined, skipResult: null };
}

function mergeWebpStreamMetadata(metadata, result) {
    const merged = metadata && typeof metadata === 'object' ? metadata : {};
    if (!result || typeof result !== 'object') return merged;
    // アニメーション WebP かどうかは表示に影響しないが、キャッシュの読み書きで
    // skipAnimatedWebp の指定と突き合わせるため結果に残す。
    if (result.webpAnimated === true) {
        Object.defineProperty(merged, 'webpAnimated', {
            value: true,
            enumerable: false,
            configurable: true,
        });
    }
    const alreadyPartial = merged.metadataPartial === true;
    const existingMetadataKeys = Object.keys(merged)
        .filter(key => key !== 'isIncomplete' && key !== 'requiresTailFetch');
    const streamMetadata = result.metadata && typeof result.metadata === 'object'
        ? result.metadata
        : {};
    for (const [key, value] of Object.entries(result.metadata || {})) merged[key] = value;
    delete merged.requiresTailFetch;
    const hasMetadata = Object.keys(merged).some(key => key !== 'isIncomplete' && key !== 'requiresTailFetch');
    const streamState = result.state;
    let state = 'unresolved';
    if (streamState === 'resolved' || hasMetadata) state = 'resolved';
    else if (streamState === 'resource-limit') state = 'resource-limit';
    else if (result.complete === true && streamState === 'empty-confirmed') state = 'empty-confirmed';
    else if (result.complete === true && streamState === 'invalid') state = 'invalid';
    if (state === 'unresolved') merged.isIncomplete = true;
    else delete merged.isIncomplete;
    Object.defineProperty(merged, 'parserState', {
        value: state,
        enumerable: false,
        configurable: true,
    });
    const fullStreamSupersedesExistingMetadata = result.complete === true &&
        streamState === 'resolved' &&
        existingMetadataKeys.every(key => Object.prototype.hasOwnProperty.call(streamMetadata, key));
    if (result.complete !== true || result.metadataPartial === true || result.incompleteMetadataChunk === true ||
        (alreadyPartial && !fullStreamSupersedesExistingMetadata)) {
        Object.defineProperty(merged, 'metadataPartial', {
            value: true,
            enumerable: false,
            configurable: true,
        });
    } else {
        delete merged.metadataPartial;
    }
    return merged;
}

/**
 * 非 PNG の全取得上限。通常経路と Level 2 で切り替える。
 * @param {boolean} fullFetch - Level 2（強制フル取得）か
 * @returns {number}
 */
/**
 * 動画メタデータ取得の範囲。Level 2（強制フル取得）のときだけ広げる。
 * 通常時は従来の上限をそのまま返す（ベースライン不変）。
 * @param {boolean} fullFetch
 * @returns {{maxBytes:number, headBytes:number, maxReads:number,
 *   maxTagBytes:number, maxBoxes:number, debugAllDetections:boolean}}
 */
function videoMetadataLimits(fullFetch) {
    if (fullFetch !== true) {
        return {
            maxBytes: VIDEO_METADATA_MAX_BYTES,
            headBytes: VIDEO_METADATA_HEAD_BYTES,
            maxReads: WEBM_MAX_RANGE_READS,
            maxTagBytes: WEBM_MAX_TAG_BYTES,
            maxBoxes: 64,
            debugAllDetections: false,
        };
    }
    return {
        maxBytes: VIDEO_METADATA_LEVEL2_MAX_BYTES,
        headBytes: VIDEO_METADATA_LEVEL2_HEAD_BYTES,
        maxReads: WEBM_LEVEL2_MAX_RANGE_READS,
        maxTagBytes: WEBM_LEVEL2_MAX_TAG_BYTES,
        maxBoxes: VIDEO_LEVEL2_MAX_BOXES,
        debugAllDetections: true,
    };
}

function fullFetchSizeLimit(fullFetch) {
    return fullFetch === true ? FULL_FETCH_LEVEL2_SIZE_LIMIT : FULL_FETCH_SIZE_LIMIT;
}

/**
 * 形式ごとの取得上限。Level 2 では JPEG／AVIF の head budget を外し、
 * 取得済みバッファ全体をパーサへ渡す（パーサ側の仕様は変えない）。
 * @param {string|null} format
 * @param {{fullFetch?: boolean}} [options]
 * @returns {number}
 */
function getMetadataHeadBudget(format, options = {}) {
    const fullFetch = options.fullFetch === true;
    switch (format) {
        case 'jpeg': return fullFetch ? FULL_FETCH_LEVEL2_SIZE_LIMIT : METADATA_JPEG_HEAD_BUDGET_BYTES;
        case 'avif': return fullFetch ? FULL_FETCH_LEVEL2_SIZE_LIMIT : METADATA_AVIF_HEAD_BUDGET_BYTES;
        case 'webp': return METADATA_WEBP_HEAD_BUDGET_BYTES;
        case 'safetensors': return METADATA_SAFETENSORS_HEAD_BUDGET_BYTES;
        default: return fullFetchSizeLimit(fullFetch);
    }
}

/**
 * WebP RIFFヘッダーに含まれる宣言サイズを安全に取得する。
 * Content-Lengthがない場合でもWebPストリーム上限判定に利用する。
 * @param {Uint8Array|ArrayBuffer} value - 先頭bytes
 * @returns {number|null} - RIFF全体の宣言サイズ、または不明
 */
function getDeclaredWebpSize(value) {
    const view = value instanceof Uint8Array ? value : new Uint8Array(value || 0);
    if (view.length < 12 ||
        view[0] !== 0x52 || view[1] !== 0x49 || view[2] !== 0x46 || view[3] !== 0x46 ||
        view[8] !== 0x57 || view[9] !== 0x45 || view[10] !== 0x42 || view[11] !== 0x50) {
        return null;
    }
    const riffPayloadSize = view[4] + (view[5] << 8) + (view[6] << 16) + (view[7] * 0x1000000);
    const totalSize = riffPayloadSize + 8;
    return Number.isSafeInteger(totalSize) && totalSize >= 12 &&
        totalSize <= MAX_WEBP_RIFF_SIZE_BYTES ? totalSize : null;
}

function isBoundedMetadataFormat(format) {
    return ['jpeg', 'avif', 'webp', 'safetensors'].includes(format);
}

/**
 * 形式別head budgetを使い切っても完了条件に到達しなかった場合のerror。
 * @param {number} observed - 保持したbyte数
 * @param {number} limit - 形式別budget
 * @param {string} format - 形式
 * @returns {Error}
 */
function createMetadataHeadBudgetError(observed, limit, format) {
    const error = new Error(
        `${format} metadata head (${observed} bytes) reached budget (${limit} bytes) without a complete parse.`
    );
    error.name = METADATA_HEAD_BUDGET_ERROR_NAME;
    error.format = format;
    error.limit = limit;
    error.observed = observed;
    return error;
}

/**
 * 容量上限超過の error を生成する。
 * @param {number} observed - 観測したbyte数
 * @param {number} limit - 上限
 * @returns {Error}
 */
function createMetadataSizeLimitError(observed, limit) {
    const error = new Error(
        `File size (${observed} bytes) exceeds safety limit (${limit} bytes).`
    );
    error.name = METADATA_SIZE_LIMIT_ERROR_NAME;
    return error;
}

/**
 * Range Request 失敗を rangeRequestBlockList へ登録すべきかを判定する。
 * サーバーが Range を構造的に扱えないと判断できる場合だけ登録する。
 * timeout・abort・一過性のネットワークエラーで登録すると、その domain の
 * 以降の全画像が full fetch へ退行し、非PNGの容量上限に直撃するため除外する。
 * @param {Error} error - 発生した例外
 * @param {number|undefined} status - HTTP ステータス
 * @returns {boolean} - block list へ登録する場合 true
 */
function isStructuralRangeFailure(error, status) {
    // AbortError は timeout もしくは明示的な中断であり、Range 非対応の根拠にならない
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return false;
    // 過剰配送は当該リクエストだけの問題であり、以降の Range を諦める理由にならない
    if (error && error.name === RANGE_OVER_DELIVERY_ERROR_NAME) return false;
    // ステータスを得られていない場合はネットワーク層の失敗であり構造的判断ができない
    if (typeof status !== 'number') return false;
    // 206 を返しているのに解析できなかった場合は Range 実装の不備として扱う
    if (status === HTTP_PARTIAL_CONTENT_STATUS) return true;
    // 200 は Range 無視、416 は Range 非対応として扱う。
    // 429・5xxなどのリソース／一時障害はdomain全体のblock根拠にしない。
    return status === HTTP_OK_STATUS || status === 416;
}

// デフォルト設定
const DEFAULT_SETTINGS = {
    debugMode: false,
    debugAllDetections: false,
    debugForceFullFetch: false,
    errorNotification: false,
    minPixelCount: 250000,
    downloaderFolderMode: 'id_pageTitle', // 'id_pageTitle', 'pageTitle', 'domain', 'none'
    downloaderBaseFolder: 'AI_Meta_Viewer',
    downloaderUseRoot: false,
    version: chrome.runtime.getManifest().version,
    // 共有設定の追加
    modalWidth: 800,
    modalHeight: 600,
    modalX: 'center',
    modalY: 'center',
    enableMetadataEditing: false,
    advancedModeEnabled: false,
    enableExperimentalWriting: false,
    // スキャン機能設定
    disableScanner: false // ページスキャン機能の無効化
};

// 現在の設定（起動時に読み込み）
settings = { ...DEFAULT_SETTINGS };

/**
 * Range Request の失敗情報を標準化してログに出力する
 * @param {Object} details - リクエストの詳細
 */
function logRangeRequestFailure(details) {
    debugLog('[AI Meta Viewer] Range Request failure details:', {
        phase: details.phase,
        domain: details.domain || '(unknown)',
        url: details.url,
        status: details.status ?? null,
        errorName: details.error?.name || 'Error',
        errorMessage: details.error?.message || String(details.error || 'Unknown error')
    });
}

// 設定を読み込む
async function loadSettings() {
    const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
    settings = stored;
    settingsLoaded = true;
    debugLog('[AI Meta Viewer] Settings loaded:', settings);
    if (settings.debugMode === true) {
        for (const diagnostic of pendingContentDiagnosticLogs.splice(0)) {
            debugLog(diagnostic);
        }
    } else {
        pendingContentDiagnosticLogs.length = 0;
    }
}

// 初期化時に設定を読み込む
loadSettings();

// 起動時のCivitai.comドメインクリーンアップ
CivitaiDomainManager.removeCivitaiFromBlockList();

// 起動時のHuggingFace.coドメインクリーンアップ
HuggingFaceDomainManager.removeHuggingFaceFromBlockList();

/**
 * 拡張機能のインストール・アップデート時の処理
 */
chrome.runtime.onInstalled.addListener(async (details) => {
    if (details.reason === 'install') {
        // 新規インストール時はデフォルト設定を書き込む
        await chrome.storage.sync.set(DEFAULT_SETTINGS);
        debugLog('[AI Meta Viewer] Extension installed. Default settings applied.');
    } else if (details.reason === 'update') {
        // アップデート時のマイグレーション
        const stored = await chrome.storage.sync.get(['downloaderFolderMode', 'version']);

        // マイグレーション 1: downloaderFolderMode のアップグレード (pageTitle -> id_pageTitle)
        // ユーザーが以前のデフォルト（pageTitle）のままだった場合、新しい推奨設定（id_pageTitle）へ自動アップグレード
        if (stored.downloaderFolderMode === 'pageTitle') {
            await chrome.storage.sync.set({ downloaderFolderMode: 'id_pageTitle' });
            settings.downloaderFolderMode = 'id_pageTitle'; // メモリ上の設定も更新
            debugLog(`[AI Meta Viewer] Migrated downloaderFolderMode from 'pageTitle' to 'id_pageTitle' (update from ${details.previousVersion})`);
        }

        // 最後に現在のバージョンを記録
        await chrome.storage.sync.set({ version: chrome.runtime.getManifest().version });
    }
});

/**
 * Content Scriptからのメッセージを処理
 */
// --- 遅延注入（Phase 1） ---
// module の値はこの固定対応表のキーとしてのみ解釈する。
// リクエスト内のファイル名・パスは一切使用しない。
const LAZY_MODULE_FILES = Object.freeze({
    ui: Object.freeze({
        scripts: Object.freeze(['ui_guard.js', 'metadata_classifier.js', 'comfyui_parser.js', 'ui.js']),
        styles: Object.freeze(['ui.css']),
    }),
});
const SCANNER_SCRIPT_FILES = Object.freeze([
    'scanner/utils.js',
    'scanner/progress-ui.js',
    'scanner/thumbnail-finder.js',
    'scanner/core.js',
    'scanner/ui.js',
    'scanner/controller.js',
    'scanner.js',
]);
const LAZY_INJECTION_PROMISES = new Map();
// about:/data: フレームはモーダル UI を載せる対象ではなく、Chrome は
// そうしたフレームの sender.url に開始元の URL を返すことがある。
// その場合ナビゲーション照合は永久に失敗し、再試行のたびに無駄な注入を試みていた。
const UNSUPPORTED_LAZY_FRAME_URL = /^(?:about|data|chrome|chrome-extension|devtools|edge|moz-extension|safari-web-extension):/i;
const SCANNER_INJECTION_PROMISES = new Map();
const LAZY_MODULE_STYLE_READY = new Set();

function toHashlessUrl(value) {
    if (typeof value !== 'string') return '';
    const hashIndex = value.indexOf('#');
    return hashIndex === -1 ? value : value.slice(0, hashIndex);
}

function matchesExcludedSitePattern(pattern, hostname, url) {
    if (typeof pattern !== 'string' || pattern.length === 0) return false;
    try {
        const regex = new RegExp(
            '^' + pattern
                .replace(/[.+^${}()|[\]\\]/g, '\\$&')
                .replace(/\*/g, '.*')
                .replace(/\?/g, '.') + '$',
            'i',
        );
        return regex.test(hostname) || regex.test(url);
    } catch (_) {
        return false;
    }
}

async function isUrlExcludedBySettings(url) {
    if (typeof url !== 'string' || url.length === 0) return false;
    try {
        const stored = await chrome.storage.sync.get({ excludedSites: [] });
        const excludedSites = Array.isArray(stored?.excludedSites) ? stored.excludedSites : [];
        if (excludedSites.length === 0) return false;
        const hostname = new URL(url).hostname;
        return excludedSites.some((pattern) => matchesExcludedSitePattern(pattern, hostname, url));
    } catch (error) {
        debugLog({
            category: 'settings',
            phase: 'background',
            errorType: 'storage',
        });
        return false;
    }
}

async function injectLazyModule(moduleName, sender) {
    const config = LAZY_MODULE_FILES[moduleName];
    const tabId = sender?.tab?.id;
    const frameId = Number.isInteger(sender?.frameId) ? sender.frameId : 0;
    const senderUrl = typeof sender?.url === 'string' ? sender.url : '';
    if (!config || !Number.isInteger(tabId) || senderUrl.length === 0) {
        return { success: false, error: 'invalid-module-request' };
    }
    if (!chrome.scripting?.executeScript) {
        return { success: false, error: 'scripting-unavailable' };
    }
    if (await isUrlExcludedBySettings(senderUrl)) {
        return { success: false, error: 'site-excluded' };
    }
    if (UNSUPPORTED_LAZY_FRAME_URL.test(senderUrl)) {
        return { success: false, error: 'unsupported-frame-url' };
    }

    const target = { tabId, frameIds: [frameId] };
    const expectedUrl = toHashlessUrl(senderUrl);
    const styleKey = `${tabId}:${frameId}:${moduleName}`;
    const moduleReadyProbe = () => chrome.scripting.executeScript({
        target,
        world: 'ISOLATED',
        func: () => window.__aiMetaViewerUiModuleReady === true &&
            typeof window.observeVideoMetadata === 'function' &&
            typeof window.observeGenericSafetensorsLinks === 'function',
    });
    const ensureStyles = async () => {
        if (!config.styles || config.styles.length === 0) return true;
        if (LAZY_MODULE_STYLE_READY.has(styleKey)) return true;
        try {
            await chrome.scripting.insertCSS({ target, files: config.styles });
            LAZY_MODULE_STYLE_READY.add(styleKey);
            return true;
        } catch (error) {
            LAZY_MODULE_STYLE_READY.delete(styleKey);
            debugLog({ category: 'message', phase: 'background', errorType: 'import' });
            return false;
        }
    };
    try {
        const alreadyReady = await moduleReadyProbe();
        if (Array.isArray(alreadyReady) && alreadyReady.some((entry) => entry.result === true)) {
            if (!(await ensureStyles())) {
                return { success: false, error: 'style-injection-failed' };
            }
            return { success: true, cached: true };
        }
        LAZY_MODULE_STYLE_READY.delete(styleKey);
        // 注入前に自フレームの URL を読み、送信元と一致するときだけファイルを注入する。
        // 不一致のまま注入すると（ui_guard.js が abort するので）未捕捉エラーが
        // ページのコンソールに溜まる。content 側は次のバッジ操作で再試行するため、
        // ここで何も注入せずに返せば失うものは無い。
        // 照合と状態の書き込みを 1 回の呼び出しで行う。2 回に分けると、その間に
        // ナビゲーションが起きた場合に古い期待 URL が新しいドキュメントへ残る。
        // 不一致のときは何も書き換えずに、読んだ URL だけを返す。
        const urlProbe = await chrome.scripting.executeScript({
            target,
            world: 'ISOLATED',
            func: (expected) => {
                const href = String(window.location.href || '');
                const hashIndex = href.indexOf('#');
                const actual = hashIndex === -1 ? href : href.slice(0, hashIndex);
                if (actual !== expected) return actual;
                window.__aiMetaViewerExpectedLazyUrl = expected;
                window.__aiMetaViewerAbortUiModule = false;
                window.__aiMetaViewerUiModuleReady = false;
                return actual;
            },
            args: [expectedUrl],
        });
        const probedUrl = Array.isArray(urlProbe) && urlProbe.length > 0 ? urlProbe[0]?.result : null;
        if (typeof probedUrl !== 'string' || probedUrl !== expectedUrl) {
            return { success: false, error: 'navigation-mismatch' };
        }
        await chrome.scripting.executeScript({
            target,
            world: 'ISOLATED',
            files: config.scripts,
        });
        const ready = await moduleReadyProbe();
        if (!Array.isArray(ready) || !ready.some((entry) => entry.result === true)) {
            return { success: false, error: 'navigation-mismatch' };
        }
        if (!(await ensureStyles())) {
            return { success: false, error: 'style-injection-failed' };
        }
        return { success: true };
    } catch (error) {
        debugLog({ category: 'message', phase: 'background', errorType: 'import' });
        return { success: false, error: 'module-script-failed' };
    }
}

async function injectScannerIntoFrames(tabId) {
    if (!Number.isInteger(tabId) || !chrome.scripting?.executeScript) {
        return { success: false, error: 'scripting-unavailable', frames: [] };
    }
    let probe = [];
    try {
        probe = await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            world: 'ISOLATED',
            func: () => ({
                loaded: window.__aiMetaViewerScannerLoaded === true,
                isTop: window.top === window,
            }),
        });
    } catch (error) {
        debugLog({ category: 'message', phase: 'background', errorType: 'import' });
        return { success: false, error: 'frame-probe-failed', frames: [] };
    }
    const frames = (Array.isArray(probe) ? probe : [])
        .filter((entry) => Number.isInteger(entry.frameId))
        .map((entry) => ({
            frameId: entry.frameId,
            loaded: entry.result?.loaded === true,
            isTop: entry.result?.isTop === true,
        }));
    if (frames.length === 0) {
        return { success: false, error: 'no-injectable-frames', frames: [] };
    }

    const injectableFrames = [];
    for (const frame of frames) {
        if (frame.loaded) {
            injectableFrames.push(frame);
            continue;
        }
        const target = { tabId, frameIds: [frame.frameId] };
        try {
            await chrome.scripting.insertCSS({ target, files: ['ui.css'] });
        } catch (error) {
            // CSS 失敗だけでスキャン機能を落とさない。
            debugLog({ category: 'message', phase: 'background', errorType: 'import' });
        }
        try {
            await chrome.scripting.executeScript({
                target,
                world: 'ISOLATED',
                files: SCANNER_SCRIPT_FILES,
            });
            injectableFrames.push(frame);
        } catch (error) {
            debugLog({ category: 'message', phase: 'background', errorType: 'import' });
        }
    }
    if (!injectableFrames.some((frame) => frame.frameId === 0)) {
        return {
            success: false,
            error: 'top-frame-injection-failed',
            frames: injectableFrames,
        };
    }
    return {
        success: true,
        error: null,
        frames: injectableFrames,
    };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'ensureModule') {
        const moduleName = typeof request.module === 'string' ? request.module : '';
        if (!Object.prototype.hasOwnProperty.call(LAZY_MODULE_FILES, moduleName)) {
            debugLog({ category: 'message', phase: 'background', errorType: 'invalid-response' });
            sendResponse({ success: false, error: 'unknown-module' });
            return false;
        }
        const tabId = sender?.tab?.id;
        const frameId = Number.isInteger(sender?.frameId) ? sender.frameId : 0;
        if (!Number.isInteger(tabId)) {
            sendResponse({ success: false, error: 'invalid-sender' });
            return false;
        }
        const key = `${tabId}:${frameId}:${moduleName}`;
        if (!LAZY_INJECTION_PROMISES.has(key)) {
            const promise = injectLazyModule(moduleName, sender)
                .finally(() => LAZY_INJECTION_PROMISES.delete(key));
            LAZY_INJECTION_PROMISES.set(key, promise);
        }
        LAZY_INJECTION_PROMISES.get(key)
            .then((result) => sendResponse(result))
            .catch(() => sendResponse({ success: false, error: 'module-injection-failed' }));
        return true;
    }

    if (request.action === 'scannerFrameResults') {
        const tabId = sender?.tab?.id;
        const frameId = sender?.frameId;
        if (!Number.isInteger(tabId) || !Number.isInteger(frameId) || frameId === 0 ||
            typeof request.scanId !== 'string') {
            sendResponse({ success: false, error: 'invalid-frame-result' });
            return false;
        }
        const candidates = Array.isArray(request.candidates) ? request.candidates : [];
        chrome.tabs.sendMessage(tabId, {
            action: 'scannerFrameResults',
            scanId: request.scanId,
            frameId,
            success: request.success === true,
            error: typeof request.error === 'string' ? request.error : null,
            candidates,
            context: request.context && typeof request.context === 'object' ? request.context : {},
        }, { frameId: 0 }).catch(() => {});
        sendResponse({ success: true });
        return false;
    }

    // Content Script の画像診断ログを Service Worker の DevTools に集約する。
    // background 側で再度 allowlist を通すため、任意文字列や URL は出力されない。
    if (request.action === 'contentDiagnostic') {
        if (sender?.id === chrome.runtime.id && request.diagnostic && typeof request.diagnostic === 'object') {
            const diagnostic = toSafeDiagnostic({
                ...request.diagnostic,
                category: 'scanner',
                phase: 'content',
            });
            if (settingsLoaded) {
                if (settings.debugMode === true) debugLog(diagnostic);
            } else if (pendingContentDiagnosticLogs.length < MAX_PENDING_CONTENT_DIAGNOSTIC_LOGS) {
                pendingContentDiagnosticLogs.push(diagnostic);
            }
        }
        sendResponse({ success: true });
        return true;
    }

    // Brave 診断用テスト
    if (request.action === 'brave_diagnostic_test') {
        debugLog('[AI Meta Viewer] Brave diagnostic test message received');
        sendResponse({ success: true, message: 'Brave background alive' });
        return true;
    }

    if (request.action === 'fetchImageMetadata') {
        // 優先度と取り出し順はメッセージ本体ではなく action で表現し、
        // fetchImageMetadata の契約を { action, imageUrl } のまま維持する。
        requestImageMetadata(request.imageUrl, {
            tabId: sender?.tab?.id ?? null,
            priority: ANALYSIS_PRIORITY_BATCH,
            order: ANALYSIS_ORDER_FIFO,
            skipAnimatedWebp: request.skipAnimatedWebp === true,
            requestIntervalMs: request.requestIntervalMs,
        })
            .then(sendResponse)
            .catch(error => {
                debugLog('Metadata fetch error', error);
                sendResponse({ success: false, error: error.message });
            });

        // 非同期レスポンスを返すため true を返す
        return true;
    }


    // PNG の IHDR だけを読む軽量 probe（Stealth 判定ボタンの表示可否）
    if (request.action === 'probePngInfo') {
        probePngInfo(request.imageUrl, request.requestIntervalMs)
            .then(sendResponse)
            .catch(() => sendResponse({ success: false }));
        return true;
    }

    // オンデマンドの Stealth 判定。通常メタデータがあっても抑制せずに
    // 画素 LSB を走査する（結果は永続キャッシュへ書き込まない）。
    if (request.action === 'scanStealthMetadata') {
        if (typeof request.imageUrl !== 'string' || request.imageUrl.length === 0) {
            sendResponse({ success: false, error: 'invalid-url' });
            return false;
        }
        requestImageMetadata(request.imageUrl, {
            tabId: sender?.tab?.id ?? null,
            priority: ANALYSIS_PRIORITY_HOVER,
            forceStealth: true,
            skipAnimatedWebp: request.skipAnimatedWebp === true,
            requestIntervalMs: request.requestIntervalMs,
        })
            .then(response => sendResponse({
                success: response?.success !== false,
                stealth: response?.stealth || null,
                scannerStatus: response?.scannerStatus || null,
                diagnostics: response?.diagnostics || [],
            }))
            .catch(error => sendResponse({
                success: false,
                error: error?.message || 'stealth scan failed',
            }));
        return true;
    }

    // 開発用: アダプターの状態を Service Worker 側のコンソールへ出す。
    // content script の console.log はページ側のコンソールに出るため、
    // ここで受け取って background.js の行として表示する。
    if (request.action === 'adapterDiagnostics') {
        if (settings?.debugMode !== true) {
            sendResponse({ success: false, error: 'debug-disabled' });
            return false;
        }
        try {
            const payload = request.payload && typeof request.payload === 'object' ? request.payload : {};
            const safe = {};
            for (const [key, value] of Object.entries(payload)) {
                if (typeof value === 'string') safe[key] = value.slice(0, 160);
                else if (typeof value === 'number' || typeof value === 'boolean' || value === null) safe[key] = value;
                else if (Array.isArray(value)) {
                    safe[key] = value.slice(0, 8).map(item => (typeof item === 'string' ? item.slice(0, 120) : item));
                }
            }
            let text = '';
            try { text = JSON.stringify(safe).slice(0, 800); } catch (err) { text = ''; }
            console.log(`[AI Meta Viewer] ${safe.label || 'adapter diagnostics'}`, text || safe);
        } catch (error) {
            // 診断失敗は無視する。
        }
        sendResponse({ success: true });
        return false;
    }

    if (request.action === 'fetchVideoMetadata') {
        if (typeof request.videoUrl !== 'string' || request.videoUrl.length === 0) {
            sendResponse({ success: false, analysisState: 'failure', diagnostics: { category: 'message', phase: 'background', errorType: 'invalid-response' } });
            return false;
        }
        requestVideoMetadata(request.videoUrl, {
            tabId: sender?.tab?.id ?? null,
            fullFetch: settings?.debugForceFullFetch === true,
            requestIntervalMs: request.requestIntervalMs,
        })
            .then(sendResponse)
            .catch(() => sendResponse({
                success: false,
                analysisState: 'unresolved',
                diagnostics: { category: 'acquisition', phase: 'background', errorType: 'unknown', retryable: true },
            }));
        return true;
    }

    // viewport 由来の解析。待機列は LIFO とし、スクロール中は最新の可視領域を優先する。
    if (request.action === 'fetchImageMetadataForViewport') {
        requestImageMetadata(request.imageUrl, {
            tabId: sender?.tab?.id ?? null,
            priority: ANALYSIS_PRIORITY_VIEWPORT,
            order: ANALYSIS_ORDER_LIFO,
            skipAnimatedWebp: request.skipAnimatedWebp === true,
            requestIntervalMs: request.requestIntervalMs,
        })
            .then(sendResponse)
            .catch(error => {
                debugLog('Metadata fetch error', error);
                sendResponse({ success: false, error: error.message });
            });
        return true;
    }

    // hover 由来の解析。待機列の先頭へ昇格させ、待たせない。
    if (request.action === 'fetchImageMetadataForHover') {
        requestImageMetadata(request.imageUrl, {
            tabId: sender?.tab?.id ?? null,
            priority: ANALYSIS_PRIORITY_HOVER,
            order: ANALYSIS_ORDER_LIFO,
            requestIntervalMs: request.requestIntervalMs,
        })
            .then(sendResponse)
            .catch(error => {
                debugLog('Metadata fetch error', error);
                sendResponse({ success: false, error: error.message });
            });
        return true;
    }

    // 画面外へ出た画像などの解析取り消し
    if (request.action === 'cancelImageMetadata') {
        const cancelled = cancelImageMetadata(request.imageUrl);
        debugLog({
            category: 'cancelled',
            phase: 'background',
            event: 'cancel',
            urlId: getSafeUrlId(request.imageUrl),
            cancelled,
        });
        sendResponse({ success: true, cancelled });
        return true;
    }

    if (request.action === 'cancelVideoMetadata') {
        const cancelled = cancelVideoMetadata(request.videoUrl, {
            fullFetch: settings?.debugForceFullFetch === true,
        });
        debugLog({
            category: 'cancelled',
            phase: 'background',
            event: 'cancel',
            urlId: getSafeUrlId(request.videoUrl),
            cancelled,
        });
        sendResponse({ success: true, cancelled });
        return true;
    }

    if (request.action === 'settingsUpdated') {
        // 設定が更新された
        settings = request.settings;
        debugLog('[AI Meta Viewer] Settings updated:', settings);
        sendResponse({ success: true });
        return true;
    }

    if (request.action === 'clearCache') {
        // キャッシュをクリア
        Promise.all([metadataCache.clear(), clearHostCooldownStates()]).then(([result]) => {
            debugLog('[AI Meta Viewer] Cache cleared');
            sendResponse({
                success: true,
                full: result?.full !== false,
                removed: result?.removed || 0,
            });
        }).catch((error) => {
            debugLog('Cache clear error', error);
            sendResponse({ success: false, error: error.message });
        });
        return true;
    }

    if (request.action === 'clearHostCooldown') {
        clearHostCooldownStates().then(() => {
            sendResponse({ success: true });
        }).catch(error => {
            sendResponse({ success: false, error: error?.message || 'unknown' });
        });
        return true;
    }

    if (request.action === 'clearAllData') {
        // 全データクリア
        Promise.all([DataManager.clearAllData(), clearHostCooldownStates()])
            .then(([result]) => {
                debugLog('[AI Meta Viewer] All data cleared:', result);
                sendResponse(result);
            })
            .catch(error => {
                debugLog('Clear all data error', error);
                sendResponse({ success: false, error: error.message });
            });
        return true;
    }

    if (request.action === 'getDataStatistics') {
        // データ統計取得
        DataManager.getDataStatistics()
            .then(statistics => {
                debugLog('[AI Meta Viewer] Data statistics retrieved:', statistics);
                sendResponse({ success: true, statistics: statistics });
            })
            .catch(error => {
                debugLog('Get data statistics error', error);
                sendResponse({ success: false, error: error.message });
            });
        return true;
    }

    if (request.action === 'downloadImages') {
        const folderContext = request.context || { folderName: request.folderName };
        handleDownloadImages(request.images, folderContext)
            .then(count => sendResponse({ success: true, count }))
            .catch(error => sendResponse({ success: false, error: error.message }));
        return true;
    }

    if (request.action === 'getMediaSize') {
        handleGetMediaSize(request.url)
            .then(sendResponse)
            .catch(error => {
                debugLog('Size fetch error', error);
                sendResponse({ success: false, error: error.message });
            });
        return true;
    }

    if (request.action === 'writeMetadataAndDownload') {
        handleWriteMetadataAndDownload(request.imageUrl, request.metadata)
            .then(sendResponse)
            .catch(error => {
                debugLog('Write metadata error', error);
                sendResponse({ success: false, error: error.message });
            });
        return true;
    }
});

/**
 * メタデータを書き換えてダウンロードを実行
 * (隠し機能)
 */
async function handleWriteMetadataAndDownload(imageUrl, metadataObj) {
    debugLog('[AI Meta Viewer] Starting metadata rewrite/download for:', imageUrl);
    try {
        const response = await fetch(imageUrl);
        if (!response.ok) throw new Error(`Failed to fetch image: ${response.status}`);

        const buffer = await response.arrayBuffer();

        // メタデータの統合 (Positive, Negative, Other を A1111 形式に再構成)
        let finalMetadataText = '';
        if (typeof metadataObj === 'string') {
            finalMetadataText = metadataObj;
        } else {
            const { positive, negative, other } = metadataObj;
            finalMetadataText = (positive || '').trim();
            if (negative && negative.trim()) {
                finalMetadataText += `\nNegative prompt: ${(negative || '').trim()}`;
            }
            if (other && other.trim()) {
                finalMetadataText += `\n${(other || '').trim()}`;
            }
        }

        const modifiedBytes = await rewriteImageMetadata(buffer, finalMetadataText);
        const format = detectImageFormat(buffer);
        // NOTE: rewriteImageMetadata throws for AVIF, so 'image/avif' branch is unreachable.
        // Kept for completeness in case AVIF write support is added in the future.
        const mimeType = format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : format === 'avif' ? 'image/avif' : 'image/jpeg';
        const blob = new Blob([modifiedBytes], { type: mimeType });

        // Service Worker 環境での Data URL 化
        const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });

        // 元のファイル名を維持
        const urlObj = new URL(imageUrl);
        const pathSegments = urlObj.pathname.split('/');
        let filename = pathSegments.pop() || 'image';

        // デコードとクエリパラメータ除去
        try {
            filename = decodeURIComponent(filename.split('?')[0]);
        } catch (e) {
            filename = filename.split('?')[0];
        }

        // 元のベース名と拡張子を分離
        const dotIndex = filename.lastIndexOf('.');
        let baseName = dotIndex !== -1 ? filename.substring(0, dotIndex) : filename;
        // 拡張子を小文字に正規化
        const extension = (dotIndex !== -1 ? filename.substring(dotIndex) : `.${format || 'png'}`).toLowerCase();

        // ファイル名として不適切な文字を置換 (Windows/OSの制限)
        baseName = baseName.replace(/[\\/:*?"<>|]/g, '_');

        // ファイル名長制限
        const MAX_BASENAME_LENGTH = 80;
        if (baseName.length > MAX_BASENAME_LENGTH) {
            baseName = baseName.substring(0, MAX_BASENAME_LENGTH);
        }

        // フォルダ名をプレフィックスとして付与し、ブラウザに「意図的な保存」であることを伝える
        // これにより Data URL 使用時でも指定名が優先されやすくなる
        const finalPath = `AI_Meta_Viewer/${baseName}_edited${extension}`;
        debugLog('[AI Meta Viewer] Final download path:', finalPath);
        debugLog('[AI Meta Viewer] Data URL length:', dataUrl.length);

        await chrome.downloads.download({
            url: dataUrl,
            filename: finalPath,
            saveAs: true
        });

        return { success: true };
    } catch (e) {
        throw e;
    }
}

/**
 * メディアのファイルサイズを取得(HEADリクエスト)
 */
async function handleGetMediaSize(url) {
    try {
        const response = await fetch(url, { method: 'HEAD' });
        if (!response.ok) {
            // HEADが拒否される場合はRangeで1バイトだけ試す
            const rangeResp = await fetch(url, { headers: { 'Range': 'bytes=0-0' } });
            if (!rangeResp.ok) throw new Error(`HTTP ${rangeResp.status}`);

            const size = rangeResp.headers.get('Content-Range')?.split('/')?.[1];
            return { success: true, size: size ? parseInt(size, 10) : null };
        }

        const size = response.headers.get('Content-Length');
        return { success: true, size: size ? parseInt(size, 10) : null };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

/**
 * 拡張機能アイコンがクリックされた時の処理
 */
chrome.action.onClicked.addListener(async (tab) => {
    debugLog('[AI Meta Viewer] Extension icon clicked on tab:', tab.id);

    if (!Number.isInteger(tab?.id)) return;

    // スキャン機能が無効化されている場合は何もしない
    // (Service Worker 再起動直後でも確実に判定できるよう、ストレージから直接読み込む)
    try {
        const { disableScanner } = await chrome.storage.sync.get({ disableScanner: false });
        if (disableScanner) {
            debugLog('[AI Meta Viewer] Scanner is disabled by settings, ignoring icon click');
            return;
        }
    } catch (e) {
        debugLog('[AI Meta Viewer] Failed to check scanner setting:', e);
        return;
    }

    if (await isUrlExcludedBySettings(tab.url || '')) {
        debugLog('[AI Meta Viewer] Scanner is disabled on an excluded site');
        return;
    }

    const injection = await injectScannerIntoFrames(tab.id);
    if (!injection.success) {
        debugLog({
            category: 'message',
            phase: 'background',
            errorType: 'import',
            retryable: true,
        });
        return;
    }

    const scanId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const frames = [...injection.frames].sort((left, right) => Number(right.isTop) - Number(left.isTop));
    const frameIds = frames.map((frame) => frame.frameId);
    for (const frame of frames) {
        chrome.tabs.sendMessage(tab.id, {
            action: 'scanPage',
            scanId,
            frameIds,
            isTopFrame: frame.isTop,
        }, { frameId: frame.frameId }).catch(err => {
            debugLog('[AI Meta Viewer] Failed to send scanPage message', err);
        });
    }
});

/**
 * 画像リストを一括ダウンロード
 */
async function handleDownloadImages(images, context) {
    const { pageTitle, domain } = context || {};
    const pageUrl = context.url || (typeof window !== 'undefined' ? window.location.href : '');
    debugLog('[AI Meta Viewer] Starting download loop. Images:', images.length);

    // フォルダ・ファイル名に使用できない文字のサニタイズ (Windows/macOS/Linux共通)
    const sanitize = (str) => {
        if (!str) return '';
        return str
            .replace(/[\\/:*?"<>|]/g, '_') // Windows基本禁止文字
            .replace(/^\.+|\.+$/g, '_')    // 先頭・末尾のドットを '_' に (Windowsフォルダ制限)
            .trim();
    };

    let downloadPath = '';
    // ルート保存設定がオフの場合のみメインフォルダを作成
    if (!settings.downloaderUseRoot) {
        const base = sanitize(settings.downloaderBaseFolder || 'AI_Meta_Viewer');
        if (base && base !== '_') {
            downloadPath = base;
        }
    }

    let subFolder = '';

    if (settings.downloaderFolderMode === 'id_pageTitle' && pageTitle) {
        // スレッドIDの抽出を試みる (2chan, 5chなど)
        let threadId = '';
        const urlMatch = context.url ? context.url.match(/res\/(\d+)\.htm/) || context.url.match(/test\/read\.cgi\/\w+\/(\d+)/) : null;
        if (urlMatch) {
            threadId = urlMatch[1];
        } else if (pageTitle.match(/^(\d{10})/)) {
            // タイトル先頭が10桁の数字ならそれをIDとする
            threadId = pageTitle.match(/^(\d{10})/)[1];
        }

        const cleanTitle = sanitize(pageTitle).substring(0, 30);
        subFolder = threadId ? `${threadId}_${cleanTitle}` : cleanTitle;
    } else if (settings.downloaderFolderMode === 'pageTitle' && pageTitle) {
        subFolder = sanitize(pageTitle).substring(0, 32);
    } else if (settings.downloaderFolderMode === 'domain' && domain) {
        subFolder = sanitize(domain);
    }

    if (subFolder) {
        if (downloadPath) {
            downloadPath += `/${subFolder}`;
        } else {
            downloadPath = subFolder;
        }
    }

    // どちらも空の場合はファイル名のみ（ダウンロード直下）
    if (!downloadPath) {
        debugLog('[AI Meta Viewer] Saving directly to Downloads root');
    } else {
        debugLog('[AI Meta Viewer] Final download directory (relative to Downloads):', downloadPath);
    }

    // --- Civitai 特殊処理: safetensors はルート、画像は zip 圧縮 ---
    if (context.isCivitai && images.some(img => img.isCivitaiModel)) {
        return handleCivitaiZipDownload(images, context);
    }

    let downloadedCount = 0;
    for (const img of images) {
        try {
            let safeFilename = sanitize(img.filename);
            if (!safeFilename || safeFilename === '_') {
                safeFilename = `image_${Date.now()}_${downloadedCount}.png`;
            }

            const fullFilename = downloadPath ? `${downloadPath}/${safeFilename}` : safeFilename;
            debugLog('[AI Meta Viewer] Registering path & Requesting download:', fullFilename);

            // イベントリスナー用にキューへパスを登録
            if (!downloadPathQueue.has(img.url)) {
                downloadPathQueue.set(img.url, []);
            }
            downloadPathQueue.get(img.url).push(fullFilename);

            chrome.downloads.download({
                url: img.url,
                filename: fullFilename,
                conflictAction: 'uniquify',
                saveAs: false
            }, (downloadId) => {
                if (chrome.runtime.lastError) {
                    debugLog('[AI Meta Viewer] Download API error', { category: 'download', phase: 'download', errorType: 'unknown' });
                    // 失敗した場合はキューから削除を試みる
                    const q = downloadPathQueue.get(img.url);
                    if (q) {
                        q.shift();
                        if (q.length === 0) downloadPathQueue.delete(img.url);
                    }
                } else {
                    debugLog(`[AI Meta Viewer] Download started with ID: ${downloadId}`);
                }
            });

            downloadedCount++;
        } catch (e) {
            debugLog('[AI Meta Viewer] Download request error', { category: 'download', phase: 'download', errorType: 'unknown' });
        }
    }

    return downloadedCount;
}

/**
 * Civitai 専用のダウンロード処理
 * safetensors はルート直下へ、画像群は zip に圧縮
 */
async function handleCivitaiZipDownload(images, context) {
    if (typeof JSZip === 'undefined') {
        throw new Error('JSZip library not loaded');
    }

    const modelFiles = images.filter(img => img.isCivitaiModel);
    const galleryImages = images.filter(img => !img.isCivitaiModel);
    const modelName = context.modelName || 'Civitai_Model';

    let downloadedCount = 0;

    const sanitize = (str) => {
        if (!str) return '';
        return str.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+|\.+$/g, '_').trim();
    };

    // 1. モデルファイル (safetensors) のダウンロード (ルート直下)
    for (const model of modelFiles) {
        let safeFilename = sanitize(model.filename);
        if (!safeFilename || safeFilename === '_') {
            safeFilename = `model_${Date.now()}_${downloadedCount}.safetensors`;
        }
        // ルートに保存するため、パスはファイル名のみ
        if (!downloadPathQueue.has(model.url)) downloadPathQueue.set(model.url, []);
        downloadPathQueue.get(model.url).push(safeFilename);

        chrome.downloads.download({
            url: model.url,
            filename: safeFilename,
            conflictAction: 'uniquify',
            saveAs: false
        });
        downloadedCount++;
    }

    // 2. 画像群の ZIP 圧縮
    if (galleryImages.length > 0) {
        try {
            const zip = new JSZip();
            const zipFileName = `${sanitize(modelName)}.zip`;

            // 画像を一つずつ取得して ZIP に追加
            for (const img of galleryImages) {
                try {
                    const response = await fetch(img.url);
                    if (response.ok) {
                        const blob = await response.blob();
                        zip.file(sanitize(img.filename), blob);
                    }
                } catch (e) {
                    debugLog('[AI Meta Viewer] ZIP image fetch error', { category: 'download', phase: 'download', errorType: 'unknown' });
                }
            }

            const zipContent = await zip.generateAsync({ type: 'blob' });
            const zipUrl = URL.createObjectURL(zipContent);

            // ZIPをダウンロード
            if (!downloadPathQueue.has(zipUrl)) downloadPathQueue.set(zipUrl, []);
            downloadPathQueue.get(zipUrl).push(zipFileName);

            chrome.downloads.download({
                url: zipUrl,
                filename: zipFileName,
                conflictAction: 'uniquify',
                saveAs: false
            }, () => {
                // ダウンロード開始後に URL を解放 (少し待つ必要があるかもしれないが、通常のAPIなら即座でもいけるはず)
                setTimeout(() => URL.revokeObjectURL(zipUrl), 60000);
            });

            downloadedCount += galleryImages.length;
        } catch (e) {
            debugLog('[AI Meta Viewer] ZIP compression error', e);
            throw e;
        }
    }

    return downloadedCount;
}


/**
 * Video metadata専用の取得。HTTP Rangeとfile://の両方で全body保持を避ける。
 * @param {string} videoUrl
 * @param {AbortSignal|null} signal
 * @param {string} cacheUrl
 */
async function handleFetchVideoMetadata(videoUrl, signal, cacheUrl, options = {}) {
    const hostFetch = typeof pacedFetch === 'function' ? pacedFetch : (u, i) => fetch(u, i);
    if (typeof initializationState !== 'undefined' &&
        typeof INITIALIZATION_STATES !== 'undefined' &&
        initializationState === INITIALIZATION_STATES.FATAL) {
        return createInitializationUnavailableResult();
    }
    let parsedUrl;
    try { parsedUrl = new URL(videoUrl); } catch (_) {
        return { success: false, analysisState: 'failure', diagnostics: { category: 'acquisition', phase: 'background', errorType: 'invalid-response' } };
    }
    const urlId = getSafeUrlId(videoUrl);
    if (parsedUrl.protocol === 'blob:') {
        return { success: true, analysisState: 'confirmed-empty', metadata: {}, parserState: 'unsupported-format' };
    }
    if (!['http:', 'https:', 'file:'].includes(parsedUrl.protocol)) {
        return { success: false, analysisState: 'failure', diagnostics: { category: 'acquisition', phase: 'background', errorType: 'invalid-response', retryable: false } };
    }

    const cached = await metadataCache.get(cacheUrl);
    const cachedState = cached?.cacheEntryState;
    if (cachedState === 'empty-confirmed' || cachedState === 'unsupported-format') {
        return { success: true, analysisState: 'confirmed-empty', metadata: {}, cached: true, parserState: cachedState };
    }
    if (cached && typeof cached === 'object' && Object.keys(cached).length > 0) {
        return { success: true, analysisState: 'resolved', metadata: cached, cached: true };
    }

    debugLog({ category: 'acquisition', phase: 'background', event: 'request-start', urlId });
    // Level 2 では画像経路と同じく取得範囲を広げ、検知抑制を外す。
    const limits = videoMetadataLimits(options.fullFetch === true);
    const parserOptions = extra => ({
        maxBytesCap: limits.maxBytes,
        maxTagBytesCap: limits.maxTagBytes,
        debugAllDetections: limits.debugAllDetections,
        ...extra,
    });
    const isFile = parsedUrl.protocol === 'file:';
    let totalSize = null;
    let totalFetched = 0;
    let rangeIgnoredBody = null;
    let rangeIgnoredComplete = false;
    let rangeIgnoredOverLimit = false;
    let fetchBudgetBlocked = false;
    let responseStatus = null;
    let rateLimitRetryAfterMs = 0;
    let rangeValidator = null;
    let rangeIdentityUnavailable = false;
    let rangeRepresentationChanged = false;
    let rangeContentEncodingUnsupported = false;
    const fetchedRanges = [];
    const aborted = () => signal?.aborted === true;
    const cancelResponseBody = async response => {
        try { await response?.body?.cancel?.(); } catch (_) { }
    };

    const fetchBytes = async (offset, length) => {
        if (aborted()) throw createAnalysisAbortError();
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1) return null;
        if (length > limits.maxBytes) {
            fetchBudgetBlocked = true;
            return null;
        }
        if (rangeIgnoredBody) {
            if (offset + length <= rangeIgnoredBody.length) return rangeIgnoredBody.subarray(offset, offset + length);
            if (rangeIgnoredOverLimit) fetchBudgetBlocked = true;
            return null;
        }
        for (const cachedRange of fetchedRanges) {
            if (offset >= cachedRange.start && offset + length <= cachedRange.end) {
                return cachedRange.bytes.subarray(offset - cachedRange.start, offset - cachedRange.start + length);
            }
        }
        if (!isFile && fetchedRanges.length > 0 && !rangeValidator) {
            // バリデータが無い CDN でも取得を続ける（total の不一致で改変は検出できる）。
            rangeIdentityUnavailable = true;
        }
        if (totalFetched + length > limits.maxBytes) {
            fetchBudgetBlocked = true;
            return null;
        }

        const controller = new AbortController();
        const abortFromParent = () => controller.abort();
        if (signal) {
            if (signal.aborted) controller.abort();
            else signal.addEventListener('abort', abortFromParent, { once: true });
        }
        let timedOut = false;
        const timeoutId = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, RANGE_REQUEST_TIMEOUT_MS);
        try {
            const headers = isFile ? undefined : {
                Range: `bytes=${offset}-${offset + length - 1}`,
                ...(rangeValidator ? { 'If-Range': rangeValidator.value } : {}),
            };
            const response = await hostFetch(videoUrl, {
                headers,
                redirect: 'follow',
                signal: controller.signal,
            });
            responseStatus = response.status;
            if (response.status === 403 || response.status === 408 || response.status === 429 ||
                (response.status >= 500 && response.status <= 599)) {
                const waitMs = typeof getResponseRateLimitDelayMs === 'function'
                    ? getResponseRateLimitDelayMs(response) : 0;
                if (waitMs > rateLimitRetryAfterMs) rateLimitRetryAfterMs = waitMs;
            }
            if (response.status === HTTP_PARTIAL_CONTENT_STATUS && !isFile) {
                const contentEncoding = response.headers.get('content-encoding');
                if (typeof contentEncoding === 'string' && contentEncoding.trim() !== '') {
                    rangeContentEncodingUnsupported = true;
                    await cancelResponseBody(response);
                    return null;
                }
                const range = parseContentRangeHeader(response.headers.get('content-range'));
                if (!range || range.start !== offset || range.end > offset + length - 1 || range.length > length) {
                    await cancelResponseBody(response);
                    return null;
                }
                if (fetchedRanges.length > 0 && totalSize !== null && range.total !== null && range.total !== totalSize) {
                    rangeRepresentationChanged = true;
                    await cancelResponseBody(response);
                    return null;
                }
                if (rangeValidator) {
                    // 検証子は種類ごとに比べる。ETag の欄に Last-Modified を入れて
                    // 突き合わせると、同じ応答でも必ず不一致になってしまう。
                    const observedValidator = response.headers.get(rangeValidator.kind);
                    if (typeof observedValidator === 'string' && observedValidator.trim() &&
                        observedValidator.trim() !== rangeValidator.value) {
                        rangeRepresentationChanged = true;
                        await cancelResponseBody(response);
                        return null;
                    }
                } else if (fetchedRanges.length === 0) {
                    // この CDN は ETag を返さず Last-Modified だけを返す。
                    // どちらも無い場合は同一性なしとして扱い、Content-Range の
                    // total 一致だけで判定する（取得は続行する）。
                    const etag = response.headers.get('etag');
                    const lastModified = response.headers.get('last-modified');
                    const strongEtag = typeof etag === 'string' && etag.trim() && !/^W\//i.test(etag.trim())
                        ? etag.trim()
                        : '';
                    const dateValidator = typeof lastModified === 'string' && lastModified.trim()
                        ? lastModified.trim()
                        : '';
                    if (strongEtag) rangeValidator = { kind: 'etag', value: strongEtag };
                    else if (dateValidator) rangeValidator = { kind: 'last-modified', value: dateValidator };
                }
                if (range.total !== null) totalSize = range.total;
                const body = await readVideoResponsePrefix(response, range.length, controller.signal);
                if (controller.signal.aborted) throw createAnalysisAbortError();
                totalFetched += body.observedBytes ?? body.bytes.length;
                if (!body.complete || body.overLimit || body.bytes.length !== range.length) return null;
                fetchedRanges.push({ start: offset, end: offset + body.bytes.length, bytes: body.bytes });
                return body.bytes;
            }
            if (response.status !== HTTP_OK_STATUS) {
                await cancelResponseBody(response);
                return null;
            }
            const contentLength = response.headers.get('content-length');
            const contentEncoding = response.headers.get('content-encoding');
            const hasContentEncoding = typeof contentEncoding === 'string' && contentEncoding.trim() !== '';
            if (!hasContentEncoding && typeof contentLength === 'string' && /^\d+$/.test(contentLength)) {
                const parsedLength = Number(contentLength);
                if (Number.isSafeInteger(parsedLength)) totalSize = parsedLength;
            }
            // A server can ignore a later Range request after earlier 206 responses.
            // Count that full-body fallback against the bytes already fetched.
            const remainingBytes = limits.maxBytes - totalFetched;
            const body = await readVideoResponsePrefix(response, remainingBytes, controller.signal);
            if (controller.signal.aborted) throw createAnalysisAbortError();
            rangeIgnoredBody = body.bytes;
            rangeIgnoredComplete = body.complete;
            rangeIgnoredOverLimit = body.overLimit;
            totalFetched += body.observedBytes ?? body.bytes.length;
            fetchedRanges.length = 0;
            if (body.complete && hasContentEncoding) totalSize = body.bytes.length;
            else if (totalSize === null && body.complete) totalSize = body.bytes.length;
            if (offset + length <= body.bytes.length) return body.bytes.subarray(offset, offset + length);
            return null;
        } catch (error) {
            if (error?.pacingWait === true) throw error;
            if (timedOut && !signal?.aborted) {
                const timeoutError = new Error('Video metadata request timed out.');
                timeoutError.name = 'TimeoutError';
                throw timeoutError;
            }
            throw error;
        } finally {
            clearTimeout(timeoutId);
            signal?.removeEventListener('abort', abortFromParent);
        }
    };

    const buildResult = async parserResult => {
        if (aborted()) throw createAnalysisAbortError();
        const state = parserResult?.parserState || 'unresolved';
        const isResourceLimit = state === 'resource-limit' || fetchBudgetBlocked || rangeIgnoredOverLimit;
        if (state === 'resolved' && Object.keys(parserResult).length > 0) {
            const metadata = {};
            for (const [key, value] of Object.entries(parserResult)) metadata[key] = value;
            await metadataCache.set(cacheUrl, metadata, {
                parserState: 'resolved',
                videoParserVersion: VIDEO_PARSER_CACHE_VERSION,
                // 動画はアニメーション WebP ではない。
                animatedWebp: false,
            });
            return { success: true, analysisState: 'resolved', metadata, format: parserResult.format || 'video' };
        }
        if (state === 'empty-confirmed' || state === 'unsupported-format') {
            // 表示は空でも、抽出済みの来歴はキャッシュに残す（表示ゲートは
            // 抽出結果を壊さない）。読み出し時は parserState が空確定なので
            // 表示には回らない。
            const provenance = parserResult?.suppressedMetadata;
            const cachedMetadata = provenance && typeof provenance === 'object' ? provenance : {};
            await metadataCache.set(cacheUrl, cachedMetadata, {
                parserState: state,
                videoParserVersion: VIDEO_PARSER_CACHE_VERSION,
                animatedWebp: false,
            });
            return { success: true, analysisState: 'confirmed-empty', metadata: {}, parserState: state, format: parserResult.format || 'video' };
        }
        return {
            success: false,
            analysisState: 'unresolved',
            parserState: state,
            ...(rateLimitRetryAfterMs > 0 ? { retryAfterMs: rateLimitRetryAfterMs } : {}),
            reason: isResourceLimit
                ? (state === 'resource-limit' ? parserResult?.parserReason || parserResult?.reason || 'resource-limit' : 'resource-limit')
                : parserResult?.parserReason || parserResult?.reason || 'metadata-unresolved',
            diagnostics: {
                category: isResourceLimit ? 'resource-limit' : 'acquisition',
                phase: 'background',
                errorType: 'unknown',
                retryable: true,
                scheme: isFile ? 'file' : undefined,
                status: responseStatus || undefined,
                bodyPresent: totalFetched > 0,
                ...(rateLimitRetryAfterMs > 0 ? { retryAfterMs: rateLimitRetryAfterMs } : {}),
            },
        };
    };

    try {
        if (typeof extractVideoMetadata !== 'function' || typeof scanWebmVideoMetadata !== 'function' ||
            typeof scanMp4VideoMetadata !== 'function') {
            return { success: false, analysisState: 'failure', diagnostics: { category: 'parser', phase: 'background', errorType: 'import' } };
        }

        const head = await fetchBytes(0, limits.headBytes);
        const wholeResourceAvailable = rangeIgnoredComplete ||
            (!rangeIgnoredOverLimit && head && Number.isSafeInteger(totalSize) && head.length >= totalSize);
        if (!head || head.length < 4) {
            if (rangeIgnoredComplete && rangeIgnoredBody) {
                const fullFormat = detectVideoContainer(rangeIgnoredBody);
                return buildResult(extractVideoMetadata(rangeIgnoredBody, parserOptions({ format: fullFormat || undefined, inputComplete: true, totalSize })));
            }
            if (wholeResourceAvailable && head) {
                return buildResult(extractVideoMetadata(head, parserOptions({ inputComplete: true, totalSize })));
            }
            return buildResult({ parserState: rangeIgnoredOverLimit ? 'resource-limit' : 'unresolved', reason: 'head-unavailable' });
        }
        const format = detectVideoContainer(head);
        if (!format) return buildResult({ parserState: wholeResourceAvailable ? 'unsupported-format' : 'unresolved', format: 'unknown' });

        if (rangeIgnoredComplete && rangeIgnoredBody) {
            return buildResult(extractVideoMetadata(rangeIgnoredBody, parserOptions({
                format,
                inputComplete: true,
                totalSize: rangeIgnoredBody.length,
            })));
        }

        if (format === 'webm') {
            const result = await scanWebmVideoMetadata(fetchBytes, totalSize, {
                maxBytes: limits.maxBytes,
                maxReads: limits.maxReads,
                maxTagBytes: limits.maxTagBytes,
                maxBytesCap: limits.maxBytes,
                maxReadsCap: limits.maxReads,
                maxTagBytesCap: limits.maxTagBytes,
                debugAllDetections: limits.debugAllDetections,
            });
            return buildResult(result);
        }

        const headComplete = totalSize !== null && head.length >= totalSize;
        let result = extractVideoMetadata(head, parserOptions({ format, inputComplete: headComplete, totalSize }));
        if (result.parserState === 'resolved') return buildResult(result);
        if (headComplete && result.parserState === 'empty-confirmed') return buildResult(result);

        // If a moov atom begins in the head but exceeds it, fetch that atom exactly.
        if (result.moovStart !== undefined && result.moovSize > 0 && result.moovSize > limits.maxBytes - totalFetched) {
            return buildResult({ parserState: 'resource-limit', reason: 'moov-byte-budget' });
        }
        if (result.moovStart !== undefined && result.moovSize > 0) {
            const moovBytes = await fetchBytes(result.moovStart, result.moovSize);
            if (moovBytes) {
                const moovResult = extractVideoMetadata(moovBytes, parserOptions({
                    format,
                    startOffset: result.moovStart,
                    inputComplete: true,
                    totalSize,
                    atBoxBoundary: true,
                }));
                if (['resolved', 'empty-confirmed', 'resource-limit'].includes(moovResult.parserState)) return buildResult(moovResult);
                result = moovResult;
            }
        }

        if (rangeIgnoredBody) {
            if (rangeIgnoredComplete) {
                return buildResult(extractVideoMetadata(rangeIgnoredBody, parserOptions({ format, inputComplete: true, totalSize })));
            }
            return buildResult({ parserState: 'unresolved', reason: rangeIgnoredOverLimit ? 'resource-limit' : 'head-incomplete' });
        }

        if (Number.isSafeInteger(totalSize) && totalSize > 0 && Number.isSafeInteger(result.nextBoxOffset)) {
            const scanResult = await scanMp4VideoMetadata(fetchBytes, totalSize, {
                startOffset: result.nextBoxOffset,
                maxBytes: Math.max(0, limits.maxBytes - totalFetched),
                maxBoxes: limits.maxBoxes,
                maxBytesCap: limits.maxBytes,
                maxBoxesCap: limits.maxBoxes,
                debugAllDetections: limits.debugAllDetections,
            });
            if (['resolved', 'empty-confirmed', 'resource-limit'].includes(scanResult.parserState)) return buildResult(scanResult);
            result = scanResult;
        }
        return buildResult({
            parserState: fetchBudgetBlocked || rangeIgnoredOverLimit ? 'resource-limit' : 'unresolved',
            reason: fetchBudgetBlocked || rangeIgnoredOverLimit ? 'resource-limit' :
                rangeContentEncodingUnsupported ? 'encoded-range-unsupported' :
                    rangeRepresentationChanged ? 'range-representation-changed' :
                        rangeIdentityUnavailable ? 'range-representation-unverified' : 'metadata-not-complete',
        });
    } catch (error) {
        if (error?.pacingWait === true) {
            return {
                success: false,
                analysisState: 'cancelled',
                pacingWait: true,
                diagnostics: { category: 'cancelled', phase: 'background', errorType: 'abort', retryable: true },
            };
        }
        if (error?.name === 'TimeoutError' && !signal?.aborted) {
            debugLog({ category: 'acquisition', phase: 'background', errorType: 'timeout', urlId, retryable: true });
            return {
                success: false,
                analysisState: 'unresolved',
                ...(rateLimitRetryAfterMs > 0 ? { retryAfterMs: rateLimitRetryAfterMs } : {}),
                diagnostics: {
                    category: 'acquisition',
                    phase: 'background',
                    errorType: 'timeout',
                    retryable: true,
                    scheme: isFile ? 'file' : undefined,
                    status: responseStatus || undefined,
                    bodyPresent: totalFetched > 0,
                    ...(rateLimitRetryAfterMs > 0 ? { retryAfterMs: rateLimitRetryAfterMs } : {}),
                },
            };
        }
        if (error?.name === 'AbortError' || signal?.aborted) {
            return { success: false, analysisState: 'failure', diagnostics: { category: 'cancelled', phase: 'background', errorType: 'abort', retryable: true } };
        }
        debugLog({ category: 'acquisition', phase: 'background', errorType: 'unknown', urlId, retryable: true });
        return { success: false, analysisState: 'unresolved', diagnostics: { category: 'acquisition', phase: 'background', errorType: 'unknown', retryable: true } };
    }
}

/**
 * 画像を取得してメタデータを抽出
 * Adaptive Range Request Logic 実装
 */
async function handleFetchImageMetadata(imageUrl) {
    const hostFetch = typeof pacedFetch === 'function' ? pacedFetch : (u, i) => fetch(u, i);
    if (typeof initializationState !== 'undefined' &&
        typeof INITIALIZATION_STATES !== 'undefined' &&
        initializationState === INITIALIZATION_STATES.FATAL) {
        return createInitializationUnavailableResult();
    }

    // 取得開始前にschemeを一度だけ解決し、file:をHTTP取得経路から分離する。
    let parsedImageUrl = null;
    let imageScheme = '';
    try {
        parsedImageUrl = new URL(imageUrl);
        imageScheme = parsedImageUrl.protocol;
    } catch (urlError) {
        // 後続の既存取得経路で従来どおり失敗分類するため、schemeは空のままにする。
    }
    const isFileScheme = imageScheme === 'file:';
    const requestContext = getAnalysisContext(imageUrl);
    const debugForceFullFetch = requestContext
        ? requestContext.debugForceFullFetch === true
        : settings?.debugForceFullFetch === true;
    const debugAllDetections = debugForceFullFetch || (requestContext
        ? requestContext.debugAllDetections === true
        : isDebugDetectionEnabled());
    // アニメーション WebP を検知したら即座に打ち切る（アダプターが宣言したサイトのみ）。
    const skipAnimatedWebp = requestContext?.skipAnimatedWebp === true;
    const urlId = getSafeUrlId(imageUrl);

    debugLog('[AI Meta Viewer] Fetching metadata for:', imageUrl);
    debugLog({ category: 'acquisition', phase: 'background', event: 'request-start', urlId });

    // blob: URL は Service Worker からアクセス不可のためスキップ
    if (imageUrl.startsWith('blob:')) {
        debugLog('[AI Meta Viewer] Skipping blob: URL (not accessible from Service Worker):', imageUrl);
        return { success: true, metadata: {} };
    }

    // 1. キャッシュチェック (Async)
    // 強制走査でも、走査前のキャッシュ状態だけは見ておく（署名候補だった
    // 画像を、走査で中身が読めなかった時点で候補から外すため）。
    const cachedBeforeScan = await metadataCache.get(imageUrl);
    const cachedStateBeforeScan = cachedBeforeScan && typeof cachedBeforeScan === 'object'
        ? cachedBeforeScan.cacheEntryState
        : undefined;
    let cachedMetadata = requestContext?.forceStealth === true ? undefined : cachedBeforeScan;
    const isSafetensorsUrl = imageUrl.toLowerCase().includes('.safetensors') || imageUrl.toLowerCase().includes('format=safetensor');
    const cachedParserState = cachedMetadata?.cacheEntryState;
    const cacheState = cachedMetadata === undefined
        ? 'miss'
        : cachedParserState === 'empty-confirmed' || cachedParserState === 'unsupported-format'
            ? 'hit-empty'
            : cachedMetadata && typeof cachedMetadata === 'object' && Object.keys(cachedMetadata).length > 0
                ? 'hit-positive'
                : 'legacy-empty-reparse';
    debugLog({ category: 'cache', phase: 'background', event: 'cache-lookup', cacheState, urlId });

    if (cachedMetadata !== undefined) {
        const cacheRead = resolveImageCacheRead(cachedMetadata, skipAnimatedWebp);
        if (cacheRead.skipResult) return cacheRead.skipResult;
        cachedMetadata = cacheRead.cachedMetadata;
    }

    if (cachedMetadata !== undefined) {
        debugLog('[AI Meta Viewer] Cache lookup result:', {
            isSafetensorsUrl: isSafetensorsUrl,
            cachedMetadataKeys: Object.keys(cachedMetadata),
            cachedMetadataLength: Object.keys(cachedMetadata).length,
            cachedMetadata: cachedMetadata
        });

        if (cachedMetadata.cacheEntryState === STEALTH_CANDIDATE_STATE) {
            // 署名プローブの候補。通常メタデータは無い（来歴が同居していれば
            // そのまま返す）が、表示は成立させる。部分復号・復号不能の状態も
            // 覚えていれば一緒に返す。
            const candidateState = cachedMetadata.cacheEntryStealthState || undefined;
            const candidateSignature = cachedMetadata.cacheEntryStealthSignature || undefined;
            return isFileScheme
                ? {
                    analysisState: 'resolved',
                    success: true,
                    metadata: cachedMetadata,
                    parserState: 'resolved',
                    stealthCandidate: true,
                    ...(candidateState ? { stealthState: candidateState } : {}),
                    ...(candidateSignature ? { stealthSignature: candidateSignature } : {}),
                    cached: true,
                }
                : {
                    success: true,
                    metadata: cachedMetadata,
                    analysisState: 'resolved',
                    stealthCandidate: true,
                    ...(candidateState ? { stealthState: candidateState } : {}),
                    ...(candidateSignature ? { stealthSignature: candidateSignature } : {}),
                    cached: true,
                };
        }
        if (cachedMetadata.cacheEntryState === 'empty-confirmed' ||
            cachedMetadata.cacheEntryState === 'unsupported-format') {
            if (!isFileScheme) return { success: true, metadata: {}, cached: true };
            // ローカルファイルは後からメタデータが書き込まれ得る。空の結果を
            // そのまま返すと永久に「メタデータなし」になるので読み直す。
            debugLog('[AI Meta Viewer] file:// empty cache re-parsed:', imageUrl);
        } else if (Object.keys(cachedMetadata).length === 0) {
            if (isSafetensorsUrl) {
                debugLog('[AI Meta Viewer] Cached metadata is empty for Safetensors. Bypassing cache to retry with new logic...', imageUrl);
            } else {
                debugLog('[AI Meta Viewer] Empty cached metadata treated as a cache miss:', imageUrl);
            }
        } else {
            debugLog('[AI Meta Viewer] Persistent Cache hit:', imageUrl, 'Keys:', Object.keys(cachedMetadata).join(', '));
            return isFileScheme
                ? {
                    analysisState: 'resolved',
                    success: true,
                    metadata: cachedMetadata,
                    cached: true,
                }
                : { success: true, metadata: cachedMetadata, cached: true };
        }
    }

    // parser.js チェックはfile診断helper定義後に行い、失敗も状態契約へ写像する。
    let filePhase = isFileScheme ? 'acquisition' : null;
    let fileResponseStatus;
    let fileBodyPresent;
    let fileFormat = null;
    const SAFE_RESULT_FORMATS = new Set(['jpeg', 'webp', 'avif', 'png', 'safetensors', 'unknown']);
    const SAFE_RESULT_STATES = new Set([
        'resolved', 'confirmed-empty', 'empty-confirmed', 'unresolved',
        'resource-limit', 'invalid', 'failure', 'unsupported-format',
    ]);
    const SAFE_RESULT_REASONS = new Set([
        'access-denied', 'acquisition-failed', 'aborted', 'cancelled', 'timeout',
        'body-missing', 'status-error', 'read-error', 'representation-incomplete',
        'metadata-unresolved', 'parser-failure', 'scanner-failure', 'invalid-png',
        'resource-limit', 'truncated', 'structural', 'invalid-exif', 'not-found', 'unsupported-format',
        'found',
    ]);
    const SAFE_ERROR_NAMES = new Set([
        'AbortError', 'TimeoutError', 'NotAllowedError', 'SecurityError', 'NetworkError',
        'TypeError', 'ResponseStatusError', 'RepresentationMismatchError',
        'MetadataResourceLimitError', 'MetadataHeadBudgetError', 'PngScannerError', 'Error',
    ]);
    const SAFE_SCANNER_RESULT_STATUSES = new Set([
        'normal', 'stealth', 'not-found', 'invalid-png', 'resource-limit',
        'scanner-failure', 'cancelled', 'unresolved',
    ]);
    const SAFE_RESULT_CATEGORIES = new Set([
        'acquisition', 'file-access', 'representation-mismatch', 'resource-limit',
        'scanner-failure', 'parser', 'scanner', 'timeout', 'abort', 'cancelled', 'unknown',
    ]);
    const normalizeSafeCategory = (category, fallback = 'acquisition') => {
        if (SAFE_RESULT_CATEGORIES.has(category)) return category;
        if (category === 'access-denied' || category === 'file-access') return 'file-access';
        if (category === 'parser-failure') return 'parser';
        if (category === 'scanner-failure' || category === 'invalid-png') return 'scanner-failure';
        if (category === 'resource-limit') return 'resource-limit';
        return SAFE_RESULT_CATEGORIES.has(fallback) ? fallback : 'acquisition';
    };
    const normalizeSafeScannerStatus = (status) =>
        SAFE_SCANNER_RESULT_STATUSES.has(status) ? status : 'scanner-failure';
    const normalizeSafeFormat = (format) =>
        SAFE_RESULT_FORMATS.has(format) ? format : 'unknown';
    const normalizeSafeState = (state) =>
        SAFE_RESULT_STATES.has(state) ? state : 'failure';
    const normalizeSafeReason = (reason, fallback = 'acquisition-failed') => {
        if (typeof reason === 'string') {
            const value = reason.toLowerCase().replace(/[^a-z-]/g, '-');
            if (SAFE_RESULT_REASONS.has(value)) return value;
            if (value.includes('timeout') || value.includes('stall')) return 'timeout';
            if (value.includes('abort')) return 'aborted';
            if (value.includes('cancel')) return 'cancelled';
            if (value.includes('resource') || value.includes('limit')) return 'resource-limit';
            if (value.includes('truncat')) return 'truncated';
            if (value.includes('invalid')) return 'invalid-png';
            if (value.includes('parse')) return 'parser-failure';
            if (value.includes('scan')) return 'scanner-failure';
            if (value.includes('unresolved') || value.includes('incomplete')) return 'metadata-unresolved';
            if (value.includes('access') || value.includes('security')) return 'access-denied';
            if (value.includes('status')) return 'status-error';
            if (value.includes('body') || value.includes('read')) return 'read-error';
        }
        return SAFE_RESULT_REASONS.has(fallback) ? fallback : 'acquisition-failed';
    };
    const normalizeSafeErrorName = (error) =>
        SAFE_ERROR_NAMES.has(error?.name) ? error.name : 'Error';
    const classifyFileError = (error) => {
        if (error?.name === 'AbortError') {
            return error?.isTimeout || /stalled|timeout/i.test(error.message || '')
                ? 'timeout'
                : 'aborted';
        }
        if (error?.name === 'TimeoutError' || /stalled|timeout/i.test(error?.message || '')) {
            return 'timeout';
        }
        if (filePhase === 'acquisition' &&
            ['NotAllowedError', 'SecurityError', 'NetworkError'].includes(error?.name)) {
            return 'access-denied';
        }
        if (error?.name === 'MetadataResourceLimitError' ||
            error?.name === 'MetadataHeadBudgetError') return 'resource-limit';
        if (filePhase === 'scanner') return 'scanner-failure';
        if (filePhase === 'parser') return 'parser-failure';
        return 'acquisition-failed';
    };
    const createFileResult = ({
        state,
        metadata = {},
        format = fileFormat,
        parserState,
        parserReason,
        scannerStatus,
        metadataPartial = false,
        reason,
        error,
        debug = null,
        cached = false,
        stealth = null,
    }) => {
        const analysisState = state === 'empty-confirmed' || state === 'unsupported-format'
            ? 'confirmed-empty'
            : state === 'resolved'
                ? 'resolved'
                : state === 'unresolved'
                    ? 'unresolved'
                    : 'failure';
        const safeParserState = parserState ? normalizeSafeState(parserState) : undefined;
        const safeReason = normalizeSafeReason(
            reason || parserReason || scannerStatus,
            analysisState === 'unresolved' ? 'metadata-unresolved' : 'acquisition-failed',
        );
        const diagnostic = {
            category: normalizeSafeCategory(
                error?.category || (safeReason === 'access-denied'
                    ? 'file-access'
                    : safeReason === 'timeout'
                        ? 'timeout'
                        : safeReason === 'aborted'
                            ? 'abort'
                            : safeReason === 'cancelled'
                                ? 'cancelled'
                                : safeReason === 'resource-limit'
                                    ? 'resource-limit'
                                    : filePhase === 'scanner'
                                        ? 'scanner-failure'
                                        : filePhase === 'parser'
                                            ? 'parser'
                                            : 'acquisition'),
                'acquisition',
            ),
            scheme: 'file',
            phase: filePhase || 'acquisition',
            status: typeof fileResponseStatus === 'number' ? fileResponseStatus : undefined,
            bodyPresent: fileBodyPresent === true,
            errorName: normalizeSafeErrorName(error),
            format: normalizeSafeFormat(format),
            ...(safeParserState ? { parserState: safeParserState } : {}),
            ...(scannerStatus ? { scannerStatus: normalizeSafeScannerStatus(scannerStatus) } : {}),
            reason: safeReason,
        };
        return {
            analysisState,
            success: analysisState === 'resolved' || analysisState === 'confirmed-empty',
            ...(analysisState === 'resolved' || analysisState === 'confirmed-empty'
                ? { metadata: analysisState === 'resolved' ? metadata : {} } : {}),
            format: normalizeSafeFormat(format),
            ...(safeParserState ? { parserState: safeParserState } : {}),
            ...(parserReason ? { parserReason: normalizeSafeReason(parserReason, safeReason) } : {}),
            ...(scannerStatus ? { scannerStatus: normalizeSafeScannerStatus(scannerStatus) } : {}),
            ...(metadataPartial ? { metadataPartial: true } : {}),
            ...(debug ? { debug } : {}),
            ...(stealth ? { stealth } : {}),
            reason: safeReason,
            ...(cached ? { cached: true } : {}),
            diagnostics: diagnostic,
        };
    };
    const createFileFailureResult = (error, details = {}) => createFileResult({
        state: details.analysisState || 'failure',
        format: details.format || error?.format || fileFormat,
        parserState: details.parserState || error?.parserState,
        parserReason: details.parserReason || error?.parserReason,
        scannerStatus: details.scannerStatus || error?.scannerStatus,
        reason: details.reason || error?.reason || error?.category || classifyFileError(error),
        error,
    });

    if (typeof extractMetadata !== 'function') {
        debugLog('[AI Meta Viewer] Error: extractMetadata function not found');
        return isFileScheme
            ? createFileFailureResult(new Error('Parser unavailable.'), {
                reason: 'parser-failure',
            })
            : { success: false, error: 'Parser not loaded' };
    }

    try {
        let buffer;
        let isRangeRequest = false;
        let rangeRepresentationComplete = false;
        let domain = parsedImageUrl?.hostname || '';
        let totalFileSize = 0; // 追加：Rangeリクエスト時の総サイズ保持
        // Content-Range の complete-length が `*` の場合、総サイズは不明となる。
        // 続きのRange取得は総サイズ既知と不明を区別する。
        let totalFileSizeKnown = false;
        // PNG を全body保持せず stream で受け取った場合の入力。
        // これが設定されている間は buffer を持たない。
        let pngStreamInput = null;
        let webpStreamResult = null;
        let pngBufferRequiresGate = false;
        let pngBufferCharge = PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES;

        // 解析単位のAbortSignalを全取得・再試行経路へ伝播する。
        const analysisSignal = getAnalysisContext(imageUrl)?.signal || null;
        let activeUrl = imageUrl;

        /**
         * byte-0再取得でPNG以外のrepresentationが返った場合のerrorを生成する。
         * drift自体は検出せず、再取得結果をPNG入力として検証した結果だけを返す。
         * @param {Uint8Array} prefix - 再取得bodyの先頭bytes
         * @returns {Error} - representation mismatch error
         */
        const createRepresentationMismatchError = (prefix) => {
            const bytes = prefix instanceof Uint8Array ? prefix : new Uint8Array(prefix);
            const error = new Error(
                'PNG representation mismatch: byte-0 response does not start with the PNG signature.'
            );
            error.name = 'RepresentationMismatchError';
            error.category = 'representation-mismatch';
            error.diagnostics = [{
                category: 'representation-mismatch',
                expected: 'png-signature',
                observedPrefix: Array.from(bytes).map((value) => value.toString(16).padStart(2, '0')).join(' '),
            }];
            return error;
        };

        /**
         * 応答をmetadata解析用のbounded inputへ変換する。
         * PNGはsignature後にstreamへ渡し、非PNGは形式別完了条件またはhead budgetで止める。
         * @param {Response} response - 応答
         * @param {Object} [options] - PNG stream許可設定
         * @returns {Promise<Object>} - bufferまたはPNG streamの解析入力
         */
        const readResponseForMetadata = async (response, {
            allowPngStream = true,
            allowBodylessFileFallback = false,
            signal = null,
            maxWebpScanBytes = MAX_WEBP_STREAM_SCAN_BYTES,
        } = {}) => {
            const declaredLength = getDeclaredContentLength(response.headers);
            const hasDeclaredLength = declaredLength !== null;
            const contentRange = response.status === HTTP_PARTIAL_CONTENT_STATUS
                ? parseContentRangeHeader(response.headers?.get?.('content-range'))
                : null;
            const responseInputComplete = response.status !== HTTP_PARTIAL_CONTENT_STATUS ||
                Boolean(contentRange && contentRange.start === 0 && contentRange.total !== null &&
                    contentRange.end + 1 === contentRange.total);
            const charge = declaredLength !== null && declaredLength > 0
                ? declaredLength
                : PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES;
            const formatPrefixLimit = 12;
            const webpScanLimitBytes = Math.min(
                Number.isSafeInteger(maxWebpScanBytes) && maxWebpScanBytes > 0
                    ? maxWebpScanBytes
                    : MAX_WEBP_STREAM_SCAN_BYTES,
                MAX_WEBP_DEEP_SCAN_BYTES,
            );

            if (!response.body || typeof response.body.getReader !== 'function') {
                const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
                const bodylessPng = contentType.includes('image/png');
                const bodylessLimit = allowBodylessFileFallback
                    ? FILE_BODYLESS_FALLBACK_LIMIT
                    : bodylessPng
                        ? BODYLESS_PNG_FALLBACK_LIMIT
                        : fullFetchSizeLimit(debugForceFullFetch);
                if (!hasDeclaredLength || declaredLength > bodylessLimit) {
                    throw createMetadataSizeLimitError(
                        hasDeclaredLength ? declaredLength : bodylessLimit + 1,
                        bodylessLimit,
                    );
                }
                const fullBuffer = await response.arrayBuffer();
                if (signal?.aborted) throw createAnalysisAbortError();
                if (fullBuffer.byteLength > bodylessLimit ||
                    (hasDeclaredLength && fullBuffer.byteLength > declaredLength)) {
                    throw createMetadataSizeLimitError(fullBuffer.byteLength, bodylessLimit);
                }
                const pngPrefix = classifyPngPrefix(fullBuffer);
                if (pngPrefix === PNG_PREFIX_PNG) {
                    if (!allowPngStream) {
                        throw createRepresentationMismatchError(
                            new Uint8Array(fullBuffer).subarray(0, PNG_SIGNATURE.length)
                        );
                    }
                    return {
                        kind: 'png-buffer',
                        buffer: fullBuffer,
                        charge,
                        gateRequired: true,
                    };
                }
                const format = detectImageFormat(fullBuffer);
                if (format === 'webp' && typeof createWebpMetadataStreamScanner === 'function') {
                    const scanner = createWebpMetadataStreamScanner({ skipAnimated: skipAnimatedWebp,
                        maxMetadataBytes: MAX_WEBP_METADATA_BYTES,
                        maxContainerBytes: MAX_WEBP_RIFF_SIZE_BYTES,
                    });
                    scanner.push(new Uint8Array(fullBuffer, 0, Math.min(fullBuffer.byteLength, webpScanLimitBytes)));
                    let result = scanner.finish({ inputComplete: responseInputComplete });
                    if (fullBuffer.byteLength > webpScanLimitBytes && result.complete !== true &&
                        result.state !== 'resource-limit') {
                        result = { ...result, state: 'resource-limit', complete: false, scanLimitReached: true };
                    }
                    const head = fullBuffer.slice(0, METADATA_WEBP_HEAD_BUDGET_BYTES);
                    return {
                        kind: 'buffer',
                        buffer: head,
                        webpStreamResult: result,
                        inputComplete: result.complete === true,
                        totalFileSize: fullBuffer.byteLength,
                        totalFileSizeKnown: true,
                    };
                }
                const budget = getMetadataHeadBudget(format, { fullFetch: debugForceFullFetch });
                if (isBoundedMetadataFormat(format) && fullBuffer.byteLength > budget) {
                    const limited = fullBuffer.slice(0, budget);
                    const boundedMetadata = extractMetadata(limited, { skipAnimated: skipAnimatedWebp,
                        format,
                        inputComplete: false,
                    });
                    if (isMetadataScanComplete(boundedMetadata)) {
                        return { kind: 'buffer', buffer: limited };
                    }
                    if (boundedMetadata.metadataPartial === true && hasMetadataPayload(boundedMetadata)) {
                        return { kind: 'buffer', buffer: limited, inputComplete: false };
                    }
                    throw createMetadataHeadBudgetError(fullBuffer.byteLength, budget, format);
                }
                const unknownFormatLimit = fullFetchSizeLimit(debugForceFullFetch);
                if (!format && fullBuffer.byteLength > unknownFormatLimit) {
                    throw createMetadataSizeLimitError(fullBuffer.byteLength, unknownFormatLimit);
                }
                return { kind: 'buffer', buffer: fullBuffer };
            }

            const reader = response.body.getReader();
            const chunks = [];
            const prefix = new Uint8Array(formatPrefixLimit);
            let prefixLength = 0;
            let totalLength = 0;
            let sourceBytesRead = 0;
            let pngPrefix = PNG_PREFIX_UNDETERMINED;
            let format = null;
            let handedOverToScanner = false;
            let boundedMetadata = null;
            let nextParseAt = 0;
            let webpScanner = null;
            let webpScannerResult = null;
            let webpBytesScanned = 0;

            const materialize = () => {
                const buffer = new Uint8Array(totalLength);
                let offset = 0;
                for (const chunk of chunks) {
                    buffer.set(chunk, offset);
                    offset += chunk.byteLength;
                }
                return buffer.buffer;
            };
            let readerCancelled = false;
            let readerCancellationPromise = null;
            let readerReleased = false;
            let abortListener = null;
            let readerTerminationError = null;
            const rememberReaderTermination = (reason) => {
                if (reason && !readerTerminationError) readerTerminationError = reason;
            };
            const assertReaderActive = () => {
                if (readerTerminationError) throw readerTerminationError;
                if (signal?.aborted) {
                    const abortError = createAnalysisAbortError();
                    rememberReaderTermination(abortError);
                    throw abortError;
                }
            };
            const cancelReader = async (reason = null) => {
                rememberReaderTermination(reason);
                if (readerCancellationPromise) {
                    await readerCancellationPromise;
                    return;
                }
                readerCancelled = true;
                readerCancellationPromise = Promise.resolve()
                    .then(() => reader.cancel(reason))
                    .catch((error) => {
                        debugLog('[AI Meta Viewer] metadata reader cancel failed:', error);
                    });
                await readerCancellationPromise;
            };
            const releaseReader = () => {
                if (readerReleased) return;
                readerReleased = true;
                try { reader.releaseLock(); } catch (e) { debugLog('[AI Meta Viewer] metadata reader release failed:', e.message); }
            };
            if (signal) {
                abortListener = () => {
                    const abortError = createAnalysisAbortError();
                    rememberReaderTermination(abortError);
                    void cancelReader(abortError);
                };
                signal.addEventListener('abort', abortListener, { once: true });
                if (signal.aborted) abortListener();
            }
            const readWithStallTimeout = async () => {
                let timer = null;
                const timeoutPromise = new Promise((resolve, reject) => {
                    timer = setTimeout(() => {
                        const timeoutError = new Error('Metadata response stream stalled.');
                        timeoutError.name = 'TimeoutError';
                        rememberReaderTermination(timeoutError);
                        void cancelReader(timeoutError);
                        reject(timeoutError);
                    }, PNG_STREAM_STALL_TIMEOUT_MS);
                });
                try {
                    const record = await Promise.race([reader.read(), timeoutPromise]);
                    assertReaderActive();
                    return record;
                } finally {
                    if (timer !== null) clearTimeout(timer);
                }
            };

            try {
                while (true) {
                    const record = await readWithStallTimeout();
                    // cancel後のpending readがdoneで解決しても、終了理由をEOFへ変換しない。
                    assertReaderActive();
                    if (record.done) break;
                    const chunk = record.value instanceof Uint8Array
                        ? record.value
                        : new Uint8Array(record.value);
                    const chunkStart = sourceBytesRead;
                    sourceBytesRead += chunk.byteLength;

                    if (prefixLength < prefix.length) {
                        const amount = Math.min(prefix.length - prefixLength, chunk.byteLength);
                        prefix.set(chunk.subarray(0, amount), prefixLength);
                        prefixLength += amount;
                    }
                    if (pngPrefix === PNG_PREFIX_UNDETERMINED) {
                        pngPrefix = classifyPngPrefix(prefix.subarray(0, prefixLength));
                    }
                    if (pngPrefix === PNG_PREFIX_PNG) {
                        assertReaderActive();
                        if (!allowPngStream) {
                            await cancelReader();
                            throw createRepresentationMismatchError(prefix.subarray(0, prefixLength));
                        }
                        chunks.push(chunk);
                        totalLength += chunk.byteLength;
                        handedOverToScanner = true;
                        return {
                            kind: 'png-stream',
                            stream: createReplayStream(chunks, reader),
                            charge,
                        };
                    }

                    if (!format && prefixLength >= 3) {
                        format = detectImageFormatDetailed(prefix.subarray(0, prefixLength)).format;
                    }
                    if (format === 'webp' && typeof createWebpMetadataStreamScanner === 'function') {
                        if (!webpScanner) {
                            webpScanner = createWebpMetadataStreamScanner({ skipAnimated: skipAnimatedWebp,
                                maxMetadataBytes: MAX_WEBP_METADATA_BYTES,
                                maxContainerBytes: MAX_WEBP_RIFF_SIZE_BYTES,
                            });
                            const priorBytes = materialize();
                            if (priorBytes.byteLength > 0) {
                                webpScannerResult = webpScanner.push(priorBytes);
                                webpBytesScanned = priorBytes.byteLength;
                            }
                        }
                        const alreadyScanned = Math.max(0, webpBytesScanned - chunkStart);
                        if (alreadyScanned < chunk.byteLength && webpBytesScanned < webpScanLimitBytes) {
                            const scanLength = Math.min(
                                chunk.byteLength - alreadyScanned,
                                webpScanLimitBytes - webpBytesScanned,
                            );
                            webpScannerResult = webpScanner.push(
                                chunk.subarray(alreadyScanned, alreadyScanned + scanLength),
                            );
                            webpBytesScanned += scanLength;
                        }
                    }
                    const budget = getMetadataHeadBudget(format, { fullFetch: debugForceFullFetch });
                    const remaining = budget - totalLength;
                    if (remaining <= 0 && format !== 'webp') {
                        await cancelReader();
                        throw createMetadataHeadBudgetError(totalLength, budget, format || 'unknown');
                    }
                    const accepted = chunk.byteLength > Math.max(0, remaining)
                        // budgetを跨ぐchunkは必要prefixだけを独立保持し、
                        // 元chunkの超過領域をbacking store経由で保持しない。
                        ? chunk.slice(0, Math.max(0, remaining))
                        : chunk;
                    if (accepted.byteLength > 0) chunks.push(accepted);
                    totalLength += accepted.byteLength;

                    if (format && format !== 'webp') {
                        if (nextParseAt === 0) {
                            nextParseAt = Math.min(budget, Math.max(formatPrefixLimit, 4096));
                        }
                        // chunkごとのmaterializeを避け、解析点を指数的に増やす。
                        // これにより大きな非PNG streamでも累積O(n²)にならない。
                        const shouldParse = totalLength >= nextParseAt || totalLength >= budget;
                        if (shouldParse) {
                            const partialBuffer = materialize();
                            const partialMetadata = extractMetadata(partialBuffer, { skipAnimated: skipAnimatedWebp,
                                format,
                                inputComplete: false,
                            });
                            boundedMetadata = partialMetadata;
                            if (format !== 'webp' && isMetadataScanComplete(partialMetadata)) {
                                await cancelReader();
                                assertReaderActive();
                                return { kind: 'buffer', buffer: partialBuffer };
                            }
                            nextParseAt = Math.min(
                                budget,
                                Math.max(nextParseAt * 2, nextParseAt + 4096),
                            );
                        }
                    }

                    const webpScanLimitExceeded = webpBytesScanned >= webpScanLimitBytes &&
                        (sourceBytesRead > webpBytesScanned ||
                            (hasDeclaredLength && declaredLength > webpBytesScanned));
                    if (format === 'webp' && webpScanner &&
                        (webpScanLimitExceeded || webpScannerResult?.state === 'resource-limit')) {
                        await cancelReader();
                        assertReaderActive();
                        const snapshot = webpScanner.finish({ inputComplete: responseInputComplete });
                        const result = snapshot.complete === true || snapshot.state === 'resource-limit'
                            ? snapshot
                            : { ...snapshot, state: 'resource-limit', complete: false, scanLimitReached: true };
                        return {
                            kind: 'buffer',
                            buffer: materialize(),
                            webpStreamResult: result,
                            inputComplete: result.complete === true,
                            totalFileSize: hasDeclaredLength ? declaredLength : sourceBytesRead,
                            totalFileSizeKnown: hasDeclaredLength,
                        };
                    }

                    if (format !== 'webp' && (chunk.byteLength > accepted.byteLength || totalLength >= budget)) {
                        await cancelReader();
                        if (boundedMetadata?.metadataPartial === true && hasMetadataPayload(boundedMetadata)) {
                            assertReaderActive();
                            return {
                                kind: 'buffer',
                                buffer: materialize(),
                                inputComplete: false,
                                totalFileSize: hasDeclaredLength ? declaredLength : sourceBytesRead,
                                totalFileSizeKnown: hasDeclaredLength,
                            };
                        }
                        throw createMetadataHeadBudgetError(totalLength, budget, format || 'unknown');
                    }
                }
            } finally {
                if (signal && abortListener) {
                    signal.removeEventListener('abort', abortListener);
                }
                if (!handedOverToScanner) {
                    await cancelReader();
                    releaseReader();
                }
            }

            if (pngPrefix === PNG_PREFIX_UNDETERMINED) pngPrefix = PNG_PREFIX_NOT_PNG;
            assertReaderActive();
            const buffer = materialize();
            if (!format && prefixLength >= 3) {
                format = detectImageFormat(buffer);
            }
            if (format === 'webp') {
                let result = webpScanner?.finish({ inputComplete: responseInputComplete }) || webpScannerResult;
                if (webpBytesScanned >= webpScanLimitBytes && result?.complete !== true &&
                    result?.state !== 'resource-limit') {
                    result = { ...result, state: 'resource-limit', complete: false, scanLimitReached: true };
                }
                return {
                    kind: 'buffer',
                    buffer,
                    webpStreamResult: result || null,
                    inputComplete: result?.complete === true,
                    totalFileSize: hasDeclaredLength ? declaredLength : sourceBytesRead,
                    totalFileSizeKnown: hasDeclaredLength,
                };
            }
            if (pngPrefix === PNG_PREFIX_PNG) {
                if (!allowPngStream) {
                    throw createRepresentationMismatchError(
                        new Uint8Array(buffer).subarray(0, PNG_SIGNATURE.length)
                    );
                }
                return { kind: 'png-buffer', buffer };
            }
            if (format) {
                const finalMetadata = extractMetadata(buffer, { skipAnimated: skipAnimatedWebp,
                    format,
                    inputComplete: true,
                });
                const finalBudget = getMetadataHeadBudget(format, { fullFetch: debugForceFullFetch });
                if (getMetadataState(finalMetadata) === 'unresolved' &&
                    isBoundedMetadataFormat(format) && totalLength >= finalBudget) {
                    throw createMetadataHeadBudgetError(totalLength, finalBudget, format);
                }
            } else if (totalLength > fullFetchSizeLimit(debugForceFullFetch)) {
                throw createMetadataSizeLimitError(totalLength, fullFetchSizeLimit(debugForceFullFetch));
            }
            assertReaderActive();
            return { kind: 'buffer', buffer };
        };


        /**
         * file://専用の bounded reader。
         * HTTPのRangeや再試行を使わず、非PNGは形式別の保持量だけを維持する。
         * @param {Response} response - file://の応答
         * @param {Object} options - reader設定
         * @returns {Promise<Object>} - bounded input
         */
        const readFileResponseForMetadata = async (response, {
            imageUrl: localImageUrl,
            signal = null,
            maxWebpScanBytes = MAX_WEBP_STREAM_SCAN_BYTES,
        } = {}) => {
            const declaredLength = getDeclaredContentLength(response.headers);
            const hasDeclaredLength = declaredLength !== null;
            const webpScanLimitBytes = Math.min(
                Number.isSafeInteger(maxWebpScanBytes) && maxWebpScanBytes > 0
                    ? maxWebpScanBytes
                    : MAX_WEBP_STREAM_SCAN_BYTES,
                MAX_WEBP_DEEP_SCAN_BYTES,
            );
            const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
            const urlLower = String(localImageUrl || '').toLowerCase();
            const formatHint = contentType.includes('png') || urlLower.endsWith('.png')
                ? 'png'
                : contentType.includes('webp') || urlLower.endsWith('.webp')
                    ? 'webp'
                    : contentType.includes('jpeg') || contentType.includes('jpg') ||
                        /\.(?:jpe?g)(?:[?#]|$)/i.test(urlLower)
                        ? 'jpeg'
                        : contentType.includes('avif') || urlLower.endsWith('.avif')
                            ? 'avif'
                            : contentType.includes('safetensor') || urlLower.includes('.safetensors')
                                ? 'safetensors'
                                : null;
            const localPngLimit = PNG_FULL_STREAM_INFLIGHT_BUDGET_BYTES;
            // Level 2 では HTTP(S) 経路と同じ範囲まで読む（形式別 head budget を外す）。
            const localLevel2Limit = fullFetchSizeLimit(debugForceFullFetch);
            const getLocalLimit = (format) => {
                switch (format) {
                    case 'jpeg':
                    case 'avif':
                        return debugForceFullFetch ? localLevel2Limit : METADATA_JPEG_HEAD_BUDGET_BYTES;
                    case 'webp':
                        return MAX_WEBP_BODYLESS_BUFFER_BYTES;
                    case 'safetensors':
                        return METADATA_SAFETENSORS_HEAD_BUDGET_BYTES;
                    case 'png':
                        return localPngLimit;
                    default:
                        // Bodyless応答は読み込み前にsignatureを調べられないため、
                        // 形式不明時は対応形式の最大上限まで検出用に読む。
                        return debugForceFullFetch ? localLevel2Limit : METADATA_SAFETENSORS_HEAD_BUDGET_BYTES;
                }
            };
            const localHeadLimit = (format) => {
                switch (format) {
                    case 'jpeg':
                    case 'avif':
                        return debugForceFullFetch ? localLevel2Limit : METADATA_JPEG_HEAD_BUDGET_BYTES;
                    case 'webp':
                        return METADATA_WEBP_HEAD_BUDGET_BYTES;
                    case 'safetensors':
                        return METADATA_SAFETENSORS_HEAD_BUDGET_BYTES;
                    default:
                        return debugForceFullFetch ? localLevel2Limit : METADATA_SAFETENSORS_HEAD_BUDGET_BYTES;
                }
            };

            if (!response.body || typeof response.body.getReader !== 'function') {
                const preReadLimit = getLocalLimit(formatHint);
                if (!hasDeclaredLength || declaredLength > preReadLimit) {
                    throw createMetadataSizeLimitError(
                        hasDeclaredLength ? declaredLength : preReadLimit + 1,
                        preReadLimit,
                    );
                }
                if (typeof response.arrayBuffer !== 'function') {
                    throw new Error('File response body is unavailable.');
                }
                const fullBuffer = await response.arrayBuffer();
                if (signal?.aborted) throw createAnalysisAbortError();
                if (!(fullBuffer instanceof ArrayBuffer) || fullBuffer.byteLength === 0) {
                    throw new Error('File response body is empty.');
                }
                if (fullBuffer.byteLength > declaredLength || fullBuffer.byteLength > preReadLimit) {
                    throw createMetadataSizeLimitError(fullBuffer.byteLength, preReadLimit);
                }
                const bytes = new Uint8Array(fullBuffer);
                const format = detectImageFormat(bytes);
                const detectedLimit = getLocalLimit(format || formatHint);
                if (fullBuffer.byteLength > detectedLimit) {
                    throw createMetadataSizeLimitError(fullBuffer.byteLength, detectedLimit);
                }
                if (format === 'png') {
                    return {
                        kind: 'png-buffer',
                        buffer: fullBuffer,
                        // 宣言長がないbodyless応答は、stream経路と同じ未知長chargeを使う。
                        charge: hasDeclaredLength
                            ? declaredLength
                            : PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES,
                        gateRequired: true,
                    };
                }
                if (format === 'webp' && typeof createWebpMetadataStreamScanner === 'function') {
                    const scanner = createWebpMetadataStreamScanner({ skipAnimated: skipAnimatedWebp,
                        maxMetadataBytes: MAX_WEBP_METADATA_BYTES,
                        maxContainerBytes: MAX_WEBP_RIFF_SIZE_BYTES,
                    });
                    scanner.push(bytes.subarray(0, Math.min(bytes.byteLength, webpScanLimitBytes)));
                    const result = scanner.finish();
                    const head = bytes.slice(0, METADATA_WEBP_HEAD_BUDGET_BYTES);
                    return {
                        kind: 'buffer',
                        buffer: head.buffer,
                        webpStreamResult: result,
                        inputComplete: result.complete === true,
                        totalFileSize: bytes.byteLength,
                        totalFileSizeKnown: true,
                    };
                }
                const budget = localHeadLimit(format || formatHint);
                if (bytes.byteLength > budget) {
                    const limited = bytes.slice(0, budget);
                    const boundedMetadata = format
                        ? extractMetadata(limited, { skipAnimated: skipAnimatedWebp, format, inputComplete: false })
                        : null;
                    if (boundedMetadata && isMetadataScanComplete(boundedMetadata)) {
                        return {
                            kind: 'buffer',
                            buffer: limited.buffer,
                            inputComplete: false,
                            totalFileSize: bytes.byteLength,
                            totalFileSizeKnown: true,
                        };
                    }
                    if (boundedMetadata?.metadataPartial === true && hasMetadataPayload(boundedMetadata)) {
                        return {
                            kind: 'buffer',
                            buffer: limited.buffer,
                            inputComplete: false,
                            totalFileSize: bytes.byteLength,
                            totalFileSizeKnown: true,
                        };
                    }
                    throw createMetadataHeadBudgetError(bytes.byteLength, budget, format || 'unknown');
                }
                return {
                    kind: 'buffer',
                    buffer: fullBuffer,
                    inputComplete: true,
                    totalFileSize: fullBuffer.byteLength,
                    totalFileSizeKnown: true,
                };
            }

            const reader = response.body.getReader();
            const headChunks = [];
            const prefix = new Uint8Array(12);
            let prefixLength = 0;
            let headLength = 0;
            let totalLength = 0;
            let format = null;
            let handedOverToScanner = false;
            let webpHeadFinalized = false;
            let webpScanner = null;
            let webpScannerResult = null;
            let webpBytesScanned = 0;
            let readerCancellationPromise = null;
            const prefixChunks = [];
            let readerReleased = false;
            let terminationError = null;
            let abortListener = null;

            const rememberTermination = (error) => {
                if (error && !terminationError) terminationError = error;
            };
            const cancelReader = async (reason = null) => {
                rememberTermination(reason);
                if (readerCancellationPromise) {
                    await readerCancellationPromise;
                    return;
                }
                readerCancellationPromise = Promise.resolve()
                    .then(() => reader.cancel(reason))
                    .catch(() => { });
                await readerCancellationPromise;
            };
            const releaseReader = () => {
                if (readerReleased) return;
                readerReleased = true;
                try { reader.releaseLock(); } catch (error) { /* lock解放済み */ }
            };
            const assertActive = () => {
                if (terminationError) throw terminationError;
                if (signal?.aborted) {
                    const error = createAnalysisAbortError();
                    rememberTermination(error);
                    throw error;
                }
            };
            const materialize = (chunks, length) => {
                const result = new Uint8Array(length);
                let offset = 0;
                for (const chunk of chunks) {
                    result.set(chunk, offset);
                    offset += chunk.byteLength;
                }
                return result;
            };
            const appendHead = (value, limit) => {
                const remaining = limit - headLength;
                if (remaining <= 0) return value;
                const acceptedLength = Math.min(value.byteLength, remaining);
                if (acceptedLength > 0) {
                    headChunks.push(value.slice(0, acceptedLength));
                    headLength += acceptedLength;
                }
                return value.slice(acceptedLength);
            };
            const detectLocalFormat = () => {
                if (prefixLength < 3) return null;
                const detailed = typeof detectImageFormatDetailed === 'function'
                    ? detectImageFormatDetailed(prefix.subarray(0, prefixLength))
                    : { format: detectImageFormat(prefix.subarray(0, prefixLength)) };
                return detailed?.format || null;
            };
            const checkWebpDeclaredSize = (bytes) => {
                if (bytes.length < 12 || bytes[0] !== 0x52 || bytes[1] !== 0x49 ||
                    bytes[2] !== 0x46 || bytes[3] !== 0x46 || bytes[8] !== 0x57 ||
                    bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) return;
                const declared = getDeclaredWebpSize(bytes);
                if (!Number.isSafeInteger(declared) || declared > MAX_WEBP_RIFF_SIZE_BYTES) {
                    throw createMetadataSizeLimitError(
                        Number.isSafeInteger(declared) ? declared : MAX_WEBP_RIFF_SIZE_BYTES + 1,
                        MAX_WEBP_RIFF_SIZE_BYTES,
                    );
                }
                if (hasDeclaredLength && declared > MAX_WEBP_RIFF_SIZE_BYTES) {
                    throw createMetadataSizeLimitError(declaredLength, MAX_WEBP_RIFF_SIZE_BYTES);
                }
            };
            const repartitionHead = () => {
                const allHead = materialize(headChunks, headLength);
                if (format === 'webp') {
                    checkWebpDeclaredSize(allHead);
                    const boundedHead = allHead.subarray(0, METADATA_WEBP_HEAD_BUDGET_BYTES);
                    headChunks.length = 0;
                    headChunks.push(boundedHead.slice());
                    headLength = boundedHead.byteLength;
                    return;
                }
                const budget = localHeadLimit(format);
                if (allHead.byteLength > budget) {
                    headChunks.length = 0;
                    headChunks.push(allHead.slice(0, budget));
                    headLength = budget;
                }
            };
            const parseHead = (inputComplete) => {
                if (!format || format === 'png' || headLength === 0) return null;
                const parsed = extractMetadata(materialize(headChunks, headLength).buffer, { skipAnimated: skipAnimatedWebp,
                    format,
                    inputComplete,
                });
                if (format === 'webp') checkWebpDeclaredSize(materialize(headChunks, headLength));
                return parsed;
            };
            const feedWebpScanner = (chunk, copiedFromChunk) => {
                if (format !== 'webp' || typeof createWebpMetadataStreamScanner !== 'function') return;
                const pushWebpBytes = (bytes) => {
                    const remaining = webpScanLimitBytes - webpBytesScanned;
                    if (remaining <= 0 || bytes.byteLength === 0) return;
                    const accepted = bytes.subarray(0, Math.min(bytes.byteLength, remaining));
                    webpScannerResult = webpScanner.push(accepted);
                    webpBytesScanned += accepted.byteLength;
                };
                if (!webpScanner) {
                    webpScanner = createWebpMetadataStreamScanner({ skipAnimated: skipAnimatedWebp,
                        maxMetadataBytes: MAX_WEBP_METADATA_BYTES,
                        maxContainerBytes: MAX_WEBP_RIFF_SIZE_BYTES,
                    });
                    const priorPrefix = materialize(prefixChunks, prefixLength);
                    if (priorPrefix.byteLength > 0) {
                        pushWebpBytes(priorPrefix);
                    }
                    if (copiedFromChunk < chunk.byteLength) {
                        pushWebpBytes(chunk.subarray(copiedFromChunk));
                    }
                    return;
                }
                pushWebpBytes(chunk);
            };
            const readWithTimeout = async () => {
                let timer = null;
                const timeoutPromise = new Promise((resolve, reject) => {
                    timer = setTimeout(() => {
                        const error = new Error('File metadata response stream stalled.');
                        error.name = 'TimeoutError';
                        rememberTermination(error);
                        void cancelReader(error);
                        reject(error);
                    }, PNG_STREAM_STALL_TIMEOUT_MS);
                });
                try {
                    const record = await Promise.race([reader.read(), timeoutPromise]);
                    assertActive();
                    return record;
                } finally {
                    if (timer !== null) clearTimeout(timer);
                }
            };

            if (signal) {
                abortListener = () => {
                    const error = createAnalysisAbortError();
                    rememberTermination(error);
                    void cancelReader(error);
                };
                signal.addEventListener('abort', abortListener, { once: true });
            }

            try {
                while (true) {
                    const record = await readWithTimeout();
                    assertActive();
                    if (record.done) break;
                    const chunk = record.value instanceof Uint8Array
                        ? record.value
                        : new Uint8Array(record.value);
                    if (chunk.byteLength === 0) continue;
                    totalLength += chunk.byteLength;
                    let copiedFromChunk = 0;
                    if (prefixLength < prefix.byteLength) {
                        copiedFromChunk = Math.min(prefix.byteLength - prefixLength, chunk.byteLength);
                        prefixChunks.push(chunk.slice(0, copiedFromChunk));
                        prefix.set(chunk.subarray(0, copiedFromChunk), prefixLength);
                        prefixLength += copiedFromChunk;
                    }
                    if (!format) {
                        format = detectLocalFormat();
                        if (format === 'png') {
                            if (prefixLength < PNG_SIGNATURE.length ||
                                classifyPngPrefix(prefix.subarray(0, prefixLength)) !== PNG_PREFIX_PNG) {
                                throw createRepresentationMismatchError(prefix.subarray(0, prefixLength));
                            }
                            const replayChunks = prefixChunks.slice();
                            const remainder = chunk.slice(copiedFromChunk);
                            if (remainder.byteLength > 0) replayChunks.push(remainder);
                            handedOverToScanner = true;
                            return {
                                kind: 'png-stream',
                                stream: createReplayStream(replayChunks, reader),
                                charge: hasDeclaredLength && declaredLength > 0
                                    ? declaredLength
                                    : PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES,
                            };
                        }
                    }
                    if (format === 'webp') {
                        checkWebpDeclaredSize(prefix.subarray(0, prefixLength));
                        feedWebpScanner(chunk, copiedFromChunk);
                    }
                    const storageLimit = format
                        ? localHeadLimit(format)
                        : (debugForceFullFetch ? localLevel2Limit : METADATA_SAFETENSORS_HEAD_BUDGET_BYTES);
                    if (format === 'webp') {
                        appendHead(chunk, storageLimit);
                        if (!webpHeadFinalized && headLength >= METADATA_WEBP_HEAD_BUDGET_BYTES) {
                            repartitionHead();
                            webpHeadFinalized = true;
                        }
                    } else {
                        const overflow = appendHead(chunk, storageLimit);
                        if (overflow.byteLength > 0) {
                            const partial = parseHead(false);
                            if (!isMetadataScanComplete(partial)) {
                                await cancelReader();
                                if (partial?.metadataPartial === true && hasMetadataPayload(partial)) {
                                    return {
                                        kind: 'buffer',
                                        buffer: materialize(headChunks, headLength).buffer,
                                        inputComplete: false,
                                        totalFileSize: hasDeclaredLength ? declaredLength : totalLength,
                                        totalFileSizeKnown: hasDeclaredLength,
                                    };
                                }
                                throw createMetadataHeadBudgetError(headLength, storageLimit, format || 'unknown');
                            }
                        }
                    }
                    if (format && format !== 'webp' && headLength >= storageLimit) {
                        const partial = parseHead(false);
                        if (isMetadataScanComplete(partial)) {
                            await cancelReader();
                            return {
                                kind: 'buffer',
                                buffer: materialize(headChunks, headLength).buffer,
                                inputComplete: true,
                                totalFileSize: totalLength,
                                totalFileSizeKnown: hasDeclaredLength,
                            };
                        }
                        if (partial?.metadataPartial === true && hasMetadataPayload(partial)) {
                            await cancelReader();
                            return {
                                kind: 'buffer',
                                buffer: materialize(headChunks, headLength).buffer,
                                inputComplete: false,
                                totalFileSize: hasDeclaredLength ? declaredLength : totalLength,
                                totalFileSizeKnown: hasDeclaredLength,
                            };
                        }
                    }
                    if (!format && headLength >= METADATA_SAFETENSORS_HEAD_BUDGET_BYTES) {
                        await cancelReader();
                        throw createMetadataHeadBudgetError(headLength, METADATA_SAFETENSORS_HEAD_BUDGET_BYTES, 'unknown');
                    }
                    if (hasDeclaredLength && totalLength > declaredLength) {
                        await cancelReader();
                        throw new Error('File response exceeded its declared length.');
                    }
                    const webpScanLimitExceeded = webpBytesScanned >= webpScanLimitBytes &&
                        (totalLength > webpBytesScanned ||
                            (hasDeclaredLength && declaredLength > webpBytesScanned));
                    if (format === 'webp' &&
                        (webpScanLimitExceeded || webpScannerResult?.state === 'resource-limit')) {
                        const snapshot = webpScanner?.finish() || webpScannerResult;
                        const result = snapshot?.complete === true || snapshot?.state === 'resource-limit'
                            ? snapshot
                            : { ...snapshot, state: 'resource-limit', complete: false, scanLimitReached: true };
                        return {
                            kind: 'buffer',
                            buffer: materialize(headChunks, headLength).buffer,
                            webpStreamResult: result || null,
                            inputComplete: result?.complete === true,
                            totalFileSize: hasDeclaredLength ? declaredLength : totalLength,
                            totalFileSizeKnown: hasDeclaredLength,
                        };
                    }
                }

                assertActive();
                if (!format) format = detectImageFormat(materialize(headChunks, headLength));
                if (format === 'webp') {
                    let result = webpScanner?.finish() || webpScannerResult;
                    if (webpBytesScanned >= webpScanLimitBytes && result?.complete !== true &&
                        result?.state !== 'resource-limit') {
                        result = { ...result, state: 'resource-limit', complete: false, scanLimitReached: true };
                    }
                    const head = materialize(headChunks, headLength);
                    return {
                        kind: 'buffer',
                        buffer: head.buffer,
                        webpStreamResult: result || null,
                        inputComplete: result?.complete === true,
                        totalFileSize: hasDeclaredLength ? declaredLength : totalLength,
                        totalFileSizeKnown: hasDeclaredLength,
                    };
                }
                const finalBuffer = materialize(headChunks, headLength);
                if (format) {
                    // JPEG/AVIFは既存parserのSOS/meta box完了条件を優先し、
                    // SafetensorsだけはEOFをtruncated判定へ渡す。
                    const parserInputComplete = format === 'safetensors';
                    const parsed = extractMetadata(finalBuffer.buffer, { skipAnimated: skipAnimatedWebp,
                        format,
                        inputComplete: parserInputComplete,
                    });
                    if (getMetadataState(parsed) === 'unresolved' &&
                        format === 'safetensors') {
                        throw createMetadataHeadBudgetError(
                            headLength,
                            localHeadLimit(format),
                            format,
                        );
                    }
                    const parserComplete = getMetadataState(parsed) !== 'unresolved';
                    return {
                        kind: 'buffer',
                        buffer: finalBuffer.buffer,
                        inputComplete: parserComplete,
                        totalFileSize: totalLength,
                        totalFileSizeKnown: hasDeclaredLength,
                    };
                } else if (totalLength > FULL_FETCH_SIZE_LIMIT) {
                    throw createMetadataSizeLimitError(totalLength, FULL_FETCH_SIZE_LIMIT);
                }
                return {
                    kind: 'buffer',
                    buffer: finalBuffer.buffer,
                    inputComplete: true,
                    totalFileSize: totalLength,
                    totalFileSizeKnown: hasDeclaredLength,
                };
            } finally {
                if (signal && abortListener) signal.removeEventListener('abort', abortListener);
                if (!handedOverToScanner) {
                    await cancelReader(terminationError);
                    releaseReader();
                }
            }
        };

        /**
         * 全取得のヘッダー待ちを制限し、応答本文の読取中は親のAbortSignalを維持する。
         * @param {string} url - 取得URL
         * @param {AbortSignal|null} signal - 親解析のAbortSignal
         * @param {Function} consumeResponse - responseと合成signalを受け取る本文処理
         * @returns {Promise<*>} - 本文処理の結果
         */
        const withFullFetchHeadersTimeout = async (url, signal, consumeResponse) => {
            const controller = new AbortController();
            let timedOut = false;
            let timeoutId = null;
            const abortFromAnalysis = () => controller.abort();
            const createHeadersTimeoutError = () => {
                const error = new Error(`Full fetch response headers timed out after ${FULL_FETCH_HEADERS_TIMEOUT_MS}ms.`);
                error.name = 'TimeoutError';
                return error;
            };

            if (signal?.aborted) throw createAnalysisAbortError();
            if (signal) signal.addEventListener('abort', abortFromAnalysis, { once: true });
            timeoutId = setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, FULL_FETCH_HEADERS_TIMEOUT_MS);

            try {
                let response;
                try {
                    response = await hostFetch(url, { redirect: 'follow', signal: controller.signal });
                } catch (error) {
                    if (error?.pacingWait === true) throw error;
                    if (signal?.aborted) throw createAnalysisAbortError();
                    if (timedOut) throw createHeadersTimeoutError();
                    throw error;
                }
                if (signal?.aborted) throw createAnalysisAbortError();
                if (timedOut) throw createHeadersTimeoutError();
                clearTimeout(timeoutId);
                timeoutId = null;
                return await consumeResponse(response, controller.signal);
            } finally {
                if (timeoutId !== null) clearTimeout(timeoutId);
                if (signal) signal.removeEventListener('abort', abortFromAnalysis);
            }
        };

        /**
         * 初期取得用の全取得 Fetch。PNGはstreamで受け取れる。
         * @param {string} url - 取得URL
         * @returns {Promise<Object>} - readResponseForMetadata の結果
         */
        const safeFetchFullInput = (url, signal = null, options = {}) => withFullFetchHeadersTimeout(
            url,
            signal,
            (response, requestSignal) => {
                if (response.status !== HTTP_OK_STATUS) throw createResponseStatusError(response, `HTTP ${response.status}`);
                return readResponseForMetadata(response, {
                    allowPngStream: true,
                    signal: requestSignal,
                    maxWebpScanBytes: options.maxWebpScanBytes ||
                        (debugForceFullFetch ? MAX_WEBP_DEEP_SCAN_BYTES : undefined),
                });
            }
        );

        const safeFetchFullWebpInput = async (url, signal = null, { deepScan = false } = {}) => {
            const readFullWebpInput = async (maxWebpScanBytes) => {
                if (!isFileScheme) {
                    return safeFetchFullInput(url, signal, { maxWebpScanBytes });
                }
                const response = await hostFetch(url, { redirect: 'follow', signal });
                if (!response || response.status !== HTTP_OK_STATUS) {
                    throw createResponseStatusError(response, `WebP full scan failed with HTTP ${response?.status ?? 'unknown'}.`);
                }
                return readFileResponseForMetadata(response, {
                    imageUrl: url,
                    signal,
                    maxWebpScanBytes,
                });
            };

            const input = await readFullWebpInput(
                deepScan ? MAX_WEBP_DEEP_SCAN_BYTES : MAX_WEBP_STREAM_SCAN_BYTES,
            );
            if (!deepScan && input.webpStreamResult?.scanLimitReached === true) {
                return readFullWebpInput(MAX_WEBP_DEEP_SCAN_BYTES);
            }
            return input;
        };

        /**
         * 非PNG経路の再試行用の全取得 Fetch。buffer だけを返す。
         * この経路は既に非PNGと判定された画像にだけ使われるため、
         * PNG が返った場合は representation drift として失敗させる。
         * @param {string} url - 取得URL
         * @returns {Promise<ArrayBuffer>}
         */
        const safeFetchFull = (url, signal = null) => withFullFetchHeadersTimeout(
            url,
            signal,
            async (response, requestSignal) => {
                if (response.status !== HTTP_OK_STATUS) throw createResponseStatusError(response, `HTTP ${response.status}`);
                const input = await readResponseForMetadata(response, {
                    allowPngStream: false,
                    signal: requestSignal,
                });
                if (input.kind === 'png-buffer') {
                    throw createRepresentationMismatchError(
                        new Uint8Array(input.buffer).subarray(0, PNG_SIGNATURE.length)
                    );
                }
                return input.buffer;
            }
        );

        if (isFileScheme) {
            let fileController = new AbortController();
            const analysisContext = getAnalysisContext(imageUrl);
            const parentSignal = analysisContext?.signal;
            const abortFromParent = () => fileController?.abort();
            let parentListenerAttached = false;
            try {
                if (parentSignal) {
                    if (parentSignal.aborted) throw createAnalysisAbortError();
                    parentSignal.addEventListener('abort', abortFromParent, { once: true });
                    parentListenerAttached = true;
                }
                const response = await hostFetch(imageUrl, {
                    redirect: 'follow',
                    signal: fileController.signal,
                });
                fileResponseStatus = response?.status;
                fileBodyPresent = Boolean(response?.body);
                if (!response || response.status !== HTTP_OK_STATUS) {
                    throw createResponseStatusError(
                        response,
                        `File fetch failed with HTTP ${response?.status ?? 'unknown'}.`
                    );
                }
                const input = await readFileResponseForMetadata(response, {
                    imageUrl,
                    signal: fileController.signal,
                });
                if (input.kind === 'png-stream') {
                    pngStreamInput = input;
                    rangeRepresentationComplete = true;
                } else {
                    buffer = input.buffer;
                    webpStreamResult = input.webpStreamResult || null;
                    pngBufferRequiresGate = input.gateRequired === true;
                    pngBufferCharge = input.charge || PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES;
                    totalFileSizeKnown = input.totalFileSizeKnown !== false;
                    totalFileSize = totalFileSizeKnown
                        ? (input.totalFileSize || buffer.byteLength)
                        : buffer.byteLength;
                    rangeRepresentationComplete = input.inputComplete !== false;
                }
            } catch (error) {
                if (pngStreamInput?.stream?.cleanup) {
                    try { await pngStreamInput.stream.cleanup(error); } catch (cleanupError) { }
                    pngStreamInput = null;
                }
                return createFileFailureResult(error);
            } finally {
                if (parentSignal && parentListenerAttached) {
                    parentSignal.removeEventListener('abort', abortFromParent);
                }
                fileController = null;
            }
        } else {
            // URLフェッチ: Range Request 試行
            const shouldUseRange = !debugForceFullFetch && !rangeRequestBlockList.has(domain);

            if (shouldUseRange) {
                const rangeSize = 65535;
                let response;
                try {
                    // URL タイプの判定
                    const isCivitaiApiUrl = /civitai\.(?:com|red)\/api\/download\/models\//i.test(imageUrl);
                    const isCloudflareCDN = imageUrl.includes('cloudflarestorage.com');

                    if (isCivitaiApiUrl || isCloudflareCDN) {
                        debugLog('[AI Meta Viewer] Resolving final URL for Range request:', imageUrl.substring(0, 80));
                        try {
                            const headResp = await hostFetch(imageUrl, {
                                method: 'HEAD',
                                redirect: 'follow',
                                signal: analysisSignal,
                            });
                            if (headResp.ok) {
                                activeUrl = headResp.url;
                                debugLog('[AI Meta Viewer] ✓ Final URL resolved:', activeUrl.substring(0, 80));
                            }
                        } catch (headErr) {
                            debugLog('[AI Meta Viewer] ⚠ URL resolution failed, using original:', headErr.message);
                        }
                    }

                    const rangeHeader = `bytes=0-${rangeSize}`;
                    debugLog('[AI Meta Viewer] Range Request attempt:', {
                        domain: domain || '(unknown)',
                        url: activeUrl,
                        range: rangeHeader
                    });

                    const controller = new AbortController();
                    const abortFromAnalysis = () => controller.abort();
                    if (analysisSignal) {
                        if (analysisSignal.aborted) controller.abort();
                        else analysisSignal.addEventListener('abort', abortFromAnalysis, { once: true });
                    }
                    const timeoutId = setTimeout(
                        () => controller.abort(),
                        RANGE_REQUEST_TIMEOUT_MS
                    );

                    try {
                        response = await hostFetch(activeUrl, {
                            headers: { 'Range': rangeHeader },
                            signal: controller.signal
                        });

                        debugLog('[AI Meta Viewer] Range Request response:', {
                            domain: domain || '(unknown)',
                            url: activeUrl,
                            status: response.status,
                            ok: response.ok,
                            range: rangeHeader
                        });

                        if (response.status === HTTP_PARTIAL_CONTENT_STATUS) {
                            const contentRange = parseContentRangeHeader(response.headers.get('Content-Range'));
                            if (!contentRange || contentRange.start !== 0) {
                                throw new Error('Invalid Content-Range for initial PNG representation.');
                            }
                            // 要求範囲より広い応答を受理すると、上限を迂回した保持量になる。
                            // Content-Range は body より先に届くため、body を materialize
                            // する前に判定してキャンセルできる。
                            if (contentRange.end > rangeSize) {
                                if (response.body && typeof response.body.cancel === 'function') {
                                    // 過剰配送された payload を読み込まずに破棄する
                                    Promise.resolve(response.body.cancel()).catch(() => { });
                                }
                                throw createRangeOverDeliveryError(contentRange.end, rangeSize);
                            }
                            isRangeRequest = true;
                            buffer = await response.arrayBuffer();
                            if (analysisSignal?.aborted) throw createAnalysisAbortError();
                            if (buffer.byteLength !== contentRange.length) {
                                throw new Error('Content-Range length does not match response body length.');
                            }
                            // total が `*` のときは表現全体か判定できないため partial として扱う
                            totalFileSizeKnown = contentRange.total !== null;
                            totalFileSize = totalFileSizeKnown ? contentRange.total : 0;
                            rangeRepresentationComplete = totalFileSizeKnown &&
                                contentRange.length === contentRange.total;
                            debugLog(`[AI Meta Viewer] Content-Range validated: ${contentRange.start}-${contentRange.end}/${contentRange.total ?? '*'}`);
                        } else if (response.status === HTTP_OK_STATUS) {
                            // サーバーがRangeを無視した場合。PNGだけは2MB上限を適用せず、
                            // 全body を保持せず stream で scanner へ渡す。
                            const input = await readResponseForMetadata(response, {
                                signal: analysisSignal,
                            });
                            if (input.kind === 'png-stream') {
                                pngStreamInput = input;
                            } else {
                                buffer = input.buffer;
                                webpStreamResult = input.webpStreamResult || webpStreamResult;
                                pngBufferRequiresGate = input.gateRequired === true;
                                pngBufferCharge = input.charge || PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES;
                                totalFileSizeKnown = input.totalFileSizeKnown !== false;
                                totalFileSize = totalFileSizeKnown
                                    ? (input.totalFileSize || buffer.byteLength)
                                    : buffer.byteLength;
                                // 続きの取得が必要な場合だけRange再試行へ接続する。
                                isRangeRequest = input.requiresTailFetch === true && totalFileSizeKnown;
                                rangeRepresentationComplete = input.inputComplete !== false;
                            }
                            if (input.kind === 'png-stream') {
                                rangeRepresentationComplete = true;
                            }
                        } else {
                            throw createResponseStatusError(response, `Range request failed with status ${response.status}`);
                        }
                    } finally {
                        clearTimeout(timeoutId);
                        if (analysisSignal) {
                            analysisSignal.removeEventListener('abort', abortFromAnalysis);
                        }
                    }

                } catch (e) {
                    // 容量上限超過は同じ応答を取り直しても結果が変わらない。
                    // full fetch へ fallback せず、二重ダウンロードを避ける。
                    if (e.name === METADATA_SIZE_LIMIT_ERROR_NAME ||
                        e.name === METADATA_HEAD_BUDGET_ERROR_NAME) throw e;
                    // ホスト全体のブロック／レート制限では full fetch で再要求しない。
                    if (e.status === 403 || e.status === 429) throw e;
                    if (analysisSignal?.aborted) throw createAnalysisAbortError();

                    const rangeFailure = {
                        phase: 'initial',
                        domain,
                        url: activeUrl,
                        status: response?.status,
                        error: e
                    };
                    logRangeRequestFailure(rangeFailure);

                    const isCivitaiDomain = CivitaiDomainManager.shouldExemptFromBlocking(domain);
                    const isHuggingFaceDomain = HuggingFaceDomainManager.shouldExemptFromBlocking(domain);
                    if (isCivitaiDomain || isHuggingFaceDomain) {
                        debugLog('[AI Meta Viewer] Range Request block exemption:', {
                            domain,
                            reason: isCivitaiDomain
                                ? 'civitai.com / civitai.red domains are exempt from rangeRequestBlockList'
                                : 'huggingface.co domains are exempt from rangeRequestBlockList',
                            status: response?.status ?? null,
                            error: e.message
                        });
                    } else if (domain && !isStructuralRangeFailure(e, response?.status)) {
                        // timeout・abort・一過性ネットワークエラーでは domain を無効化しない。
                        // 1枚の失敗で domain 全体が full fetch へ退行すると容量上限に直撃する。
                        debugLog('[AI Meta Viewer] Range Request failure treated as transient, keeping domain enabled:', {
                            domain,
                            reason: e.message,
                            errorName: e.name ?? null,
                            status: response?.status ?? null
                        });
                    } else if (domain) {
                        debugLog('[AI Meta Viewer] Adding domain to rangeRequestBlockList:', {
                            domain,
                            reason: e.message,
                            status: response?.status ?? null
                        });
                        rangeRequestBlockList.add(domain);
                    } else {
                        debugLog('[AI Meta Viewer] Range Request failed without a blockable domain:', {
                            status: response?.status ?? null,
                            error: e.message
                        });
                    }

                    debugLog('[AI Meta Viewer] Falling back to safe full fetch after Range Request failure:', {
                        domain: domain || '(unknown)',
                        url: imageUrl
                    });
                    const fallbackInput = await safeFetchFullInput(activeUrl, getAnalysisContext(imageUrl)?.signal);
                    isRangeRequest = false;
                    rangeRepresentationComplete = true;
                    if (fallbackInput.kind === 'png-stream') {
                        pngStreamInput = fallbackInput;
                    } else {
                        buffer = fallbackInput.buffer;
                        webpStreamResult = fallbackInput.webpStreamResult || webpStreamResult;
                        pngBufferRequiresGate = fallbackInput.gateRequired === true;
                        pngBufferCharge = fallbackInput.charge || PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES;
                        totalFileSizeKnown = fallbackInput.totalFileSizeKnown !== false;
                        totalFileSize = totalFileSizeKnown
                            ? (fallbackInput.totalFileSize || buffer.byteLength)
                            : buffer.byteLength;
                        isRangeRequest = fallbackInput.requiresTailFetch === true && totalFileSizeKnown;
                        rangeRepresentationComplete = fallbackInput.inputComplete !== false;
                    }
                    if (fallbackInput.kind === 'png-stream') {
                        rangeRepresentationComplete = true;
                    }
                }
            } else {
                debugLog('[AI Meta Viewer] Range Request skipped:', {
                    domain: domain || '(unknown)',
                    reason: debugForceFullFetch
                        ? 'debug-force-full-fetch'
                        : 'domain is already in rangeRequestBlockList'
                });
                const blockedInput = await safeFetchFullInput(imageUrl, getAnalysisContext(imageUrl)?.signal);
                rangeRepresentationComplete = true;
                if (blockedInput.kind === 'png-stream') {
                    pngStreamInput = blockedInput;
                } else {
                    buffer = blockedInput.buffer;
                    webpStreamResult = blockedInput.webpStreamResult || webpStreamResult;
                    pngBufferRequiresGate = blockedInput.gateRequired === true;
                    pngBufferCharge = blockedInput.charge || PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES;
                    totalFileSizeKnown = blockedInput.totalFileSizeKnown !== false;
                    totalFileSize = totalFileSizeKnown
                        ? (blockedInput.totalFileSize || buffer.byteLength)
                        : buffer.byteLength;
                    isRangeRequest = blockedInput.requiresTailFetch === true && totalFileSizeKnown;
                    rangeRepresentationComplete = blockedInput.inputComplete !== false;
                }
                if (blockedInput.kind === 'png-stream') {
                    rangeRepresentationComplete = true;
                }
            }
        }

        const detectedFormat = pngStreamInput ? 'png' : detectImageFormat(buffer);
        if (isFileScheme) fileFormat = detectedFormat;
        // 解析で型が分かったので、PNG でないなら stealth probe の答えも決まる。
        // これを probe キャッシュへ先に置くと、モーダルを開いたときの
        // 「先頭 64 bytes の再取得」が丸ごと無くなる（ローカル／リモート共通）。
        if (detectedFormat && detectedFormat !== 'png') {
            rememberPngInfoProbe(imageUrl, { success: true, format: 'not-png' });
        }
        if (detectedFormat === 'png') {
            if (isFileScheme) filePhase = 'scanner';
            const analysisContext = getAnalysisContext(imageUrl);

            /**
             * byte 0 から取り直した全body stream を解析する。
             * ゲート枠を取得してから fetch するため、枠待ちの間に転送を始めない。
             * @param {string} url - 取得URL
             * @returns {Promise<Object>} - scanner結果
             */
            const scanPngFromByteZero = async (url) => {
                // 集約予算。total が不明な場合は仮計上する。
                const charge = totalFileSizeKnown && totalFileSize > 0
                    ? totalFileSize
                    : PNG_FULL_STREAM_UNKNOWN_SIZE_CHARGE_BYTES;
                let bufferedFallback = null;
                const streamed = await runGatedPngStreamScan({
                    charge,
                    context: analysisContext,
                    openStream: async (signal) => {
                        const response = await hostFetch(url, { redirect: 'follow', signal });
                        if (!response.ok) throw createResponseStatusError(response, `PNG fetch failed with HTTP ${response.status}`);

                        if (response.body && typeof response.body.getReader === 'function') {
                            const reader = response.body.getReader();
                            const prefixChunks = [];
                            const prefix = new Uint8Array(PNG_SIGNATURE.length);
                            let prefixLength = 0;
                            try {
                                while (prefixLength < PNG_SIGNATURE.length) {
                                    if (signal?.aborted) throw createAnalysisAbortError();
                                    const record = await reader.read();
                                    if (signal?.aborted) throw createAnalysisAbortError();
                                    if (record.done) break;
                                    const chunk = record.value instanceof Uint8Array
                                        ? record.value
                                        : new Uint8Array(record.value);
                                    prefixChunks.push(chunk);
                                    const amount = Math.min(
                                        PNG_SIGNATURE.length - prefixLength,
                                        chunk.byteLength,
                                    );
                                    prefix.set(chunk.subarray(0, amount), prefixLength);
                                    prefixLength += amount;
                                    if (classifyPngPrefix(prefix.subarray(0, prefixLength)) === PNG_PREFIX_NOT_PNG) {
                                        throw createRepresentationMismatchError(prefix.subarray(0, prefixLength));
                                    }
                                }
                                if (classifyPngPrefix(prefix.subarray(0, prefixLength)) !== PNG_PREFIX_PNG) {
                                    throw createRepresentationMismatchError(prefix.subarray(0, prefixLength));
                                }
                                if (signal?.aborted) throw createAnalysisAbortError();
                                return createReplayStream(prefixChunks, reader);
                            } catch (error) {
                                try { await reader.cancel(); } catch (cancelError) {
                                    debugLog('[AI Meta Viewer] byte-0 mismatch reader cancel failed:', cancelError.message);
                                }
                                try { reader.releaseLock(); } catch (releaseError) {
                                    debugLog('[AI Meta Viewer] byte-0 mismatch reader release failed:', releaseError.message);
                                }
                                throw error;
                            }
                        }

                        bufferedFallback = await response.arrayBuffer();
                        if (signal?.aborted) throw createAnalysisAbortError();
                        const prefix = new Uint8Array(bufferedFallback).subarray(0, PNG_SIGNATURE.length);
                        if (classifyPngPrefix(prefix) !== PNG_PREFIX_PNG) {
                            throw createRepresentationMismatchError(prefix);
                        }
                        return null;
                    },
                });
                if (streamed) return streamed;
                return runGatedPngBufferScan({
                    buffer: bufferedFallback,
                    charge,
                    context: analysisContext,
                });
            };

            const completeRepresentation = !isRangeRequest || rangeRepresentationComplete;
            if (analysisSignal?.aborted) throw createAnalysisAbortError();
            let scanResult;
            if (pngStreamInput) {
                // Rangeを無視されたHTTP 200など、全body を保持せず stream で受け取った入力。
                // 追加取得せず、そのまま同一scannerへ渡す。
                const streamInput = pngStreamInput;
                pngStreamInput = null;
                try {
                    scanResult = await runGatedPngStreamScan({
                        charge: streamInput.charge,
                        context: analysisContext,
                        openStream: async () => streamInput.stream,
                    });
                } finally {
                    try { await streamInput?.stream?.cleanup?.(); } catch (cleanupError) { }
                }
            } else if (pngBufferRequiresGate) {
                // Response.bodyが無い実装では全body bufferを取得済みでも、
                // PNGの展開・検証は全body gateの集約予算内で実行する。
                scanResult = await runGatedPngBufferScan({
                    buffer,
                    charge: pngBufferCharge,
                    context: analysisContext,
                });
            } else if (completeRepresentation) {
                // 初期206は要求Range上限で有界化されているため、保持済みbytesをbufferで渡す。
                scanResult = scanPngMetadataBuffer(buffer, {
                    signal: analysisSignal,
                    debugAllDetections,
                    forceStealth: requestContext?.forceStealth === true,
                    salvage: requestContext?.forceStealth === true || debugForceFullFetch,
                    ...(level2PngScanLimits(debugForceFullFetch) || {}),
                });
            } else {
                // partial headは後続断片へ接続せず、byte 0からのstreamだけを解析する。
                buffer = null;
                scanResult = await scanPngFromByteZero(activeUrl);
            }

            if (analysisSignal?.aborted) throw createAnalysisAbortError();
            if (debugForceFullFetch && scanResult.debug) {
                scanResult.debug.forcedFullFetch = true;
            }
            const forcedStealthScan = requestContext?.forceStealth === true;
            // 明示操作の走査で部分復号・復号不能になった場合、候補の状態として
            // 覚えておく（バッジを格下げせず、次回も状態を出せるようにする）。
            const salvagedState = scanResult.stealth && typeof scanResult.stealth === 'object'
                ? scanResult.stealth.state
                : null;
            if (forcedStealthScan && (salvagedState === 'partial' || salvagedState === 'undecodable')) {
                // 状態だけを覚えたいが、空のメタデータで上書きはしない。強制走査
                // でも通常のメタデータ（parameters / workflow）はそのまま残し、
                // 次回のモーダルで消えないようにする。
                const preserved = preservedSalvageMetadata(cachedBeforeScan, scanResult.metadata);
                await metadataCache.set(imageUrl, preserved, {
                    scannerVersion: PNG_SCANNER_CACHE_VERSION,
                    parserState: STEALTH_CANDIDATE_STATE,
                    stealthState: salvagedState,
                    stealthSignature: scanResult.stealth.signature,
                    animatedWebp: false,
                });
            }
            // 追補5 A': 通常抽出で生成／workflow シグナルが得られなかった PNG に
            // 限り、既に取得済みのヘッドバイトだけで stealth 署名を確認する。
            // 追加の取得はせず、判定できなければ何もしない。
            const probeBytes = buffer || scanResult.streamHead || null;
            // 控えた先頭バイトは応答・キャッシュへ持ち込まない。
            delete scanResult.streamHead;
            const stealthProbe = (() => {
                if (forcedStealthScan || !probeBytes) return null;
                if (hasDisplayableMetadata(scanResult.metadata)) return null;
                if (typeof probeStealthSignature !== 'function') return null;
                try {
                    return probeStealthSignature(probeBytes);
                } catch (error) {
                    return null;
                }
            })();
            const stealthCandidate = stealthProbe?.matched === true;
            if (scanResult.status === 'normal' || scanResult.status === 'stealth') {
                if (analysisSignal?.aborted) throw createAnalysisAbortError();
                const cacheResult = forcedStealthScan || scanResult.metadataPartial === true
                    ? null
                    : await metadataCache.set(
                        imageUrl,
                        scanResult.metadata,
                        {
                            scannerVersion: PNG_SCANNER_CACHE_VERSION,
                            // 署名プローブで拾った候補は、キャッシュから返すときも
                            // 候補として扱う（2回目以降もバッジを出す）。
                            ...(stealthCandidate ? { parserState: STEALTH_CANDIDATE_STATE } : {}),
                            // PNG なのでアニメーション WebP ではない。
                            animatedWebp: false,
                        },
                    );
                if (!isFileScheme && cacheResult && cacheResult.reason === 'size-limit') {
                    scanResult.diagnostics = [
                        ...(scanResult.diagnostics || []),
                        {
                            category: 'cache-skip',
                            detail: 'Valid PNG metadata exceeded the persistent cache item limit.',
                            limit: cacheResult.limit,
                            observed: cacheResult.observed,
                        },
                    ];
                }
                if (isFileScheme) {
                    const fileResult = createFileResult({
                        state: 'resolved',
                        format: 'png',
                        metadata: scanResult.metadata,
                        scannerStatus: scanResult.status,
                        metadataPartial: scanResult.metadataPartial === true,
                        debug: scanResult.debug || null,
                        ...(scanResult.stealth ? { stealth: scanResult.stealth } : {}),
                        reason: 'found',
                    });
                    if (stealthCandidate) fileResult.stealthCandidate = true;
                    return fileResult;
                }
                return {
                    success: true,
                    metadata: scanResult.metadata,
                    ...(scanResult.metadataPartial === true ? { metadataPartial: true } : {}),
                    ...(scanResult.debug ? { debug: scanResult.debug } : {}),
                    ...(scanResult.stealth ? { stealth: scanResult.stealth } : {}),
                    ...(stealthCandidate ? { stealthCandidate: true } : {}),
                    diagnostics: scanResult.diagnostics,
                };
            }
            if (scanResult.status === 'not-found') {
                if (analysisSignal?.aborted) throw createAnalysisAbortError();
                // 署名プローブが一致した場合は、通常メタデータは無いが画素 LSB に
                // stealth がある。バッジを出してモーダル経由の全文抽出へ繋ぐ
                // （追補5 A'）。負キャッシュは書かない（バッジの再現性のため）。
                if (stealthCandidate) {
                    // 候補は「なし確定」ではない。キャッシュにも候補として残し、
                    // 2 回目以降の表示でバッジが消えないようにする。
                    await metadataCache.set(imageUrl, {}, {
                        scannerVersion: PNG_SCANNER_CACHE_VERSION,
                        parserState: STEALTH_CANDIDATE_STATE,
                        animatedWebp: false,
                    });
                    const candidateResult = isFileScheme
                        ? createFileResult({
                            state: 'resolved',
                            format: 'png',
                            metadata: {},
                            scannerStatus: scanResult.status,
                            reason: 'found',
                        })
                        : {
                            success: true,
                            metadata: {},
                            analysisState: 'resolved',
                            parserState: 'resolved',
                            diagnostics: scanResult.diagnostics,
                        };
                    candidateResult.stealthCandidate = true;
                    if (stealthProbe) {
                        candidateResult.stealthSignature = stealthProbe.signature;
                        candidateResult.stealthMode = stealthProbe.mode;
                        candidateResult.stealthCompressed = stealthProbe.compressed === true;
                    }
                    return candidateResult;
                }
                // IENDまで到達したnot-foundだけを、版数付きnegative cacheへ保存する。
                // 署名プローブが候補にした画像は、強制走査で中身が読めなかった
                // 時点で候補を取り下げる（残すと再訪のたびにバッジだけが出る）。
                // PNG と分かっているのでアニメーション WebP ではない。明示しないと
                // skip 指定の要求で「不明」として毎回取り直しになる。
                await cachePngNotFoundState(imageUrl, {
                    forcedStealthScan,
                    stealthCandidate,
                    cachedStateBeforeScan,
                });
                if (isFileScheme) {
                    return createFileResult({
                        state: 'empty-confirmed',
                        format: 'png',
                        parserState: 'empty-confirmed',
                        scannerStatus: scanResult.status,
                        reason: 'not-found',
                    });
                }
                return {
                    success: true,
                    metadata: {},
                    diagnostics: scanResult.diagnostics,
                };
            }

            if (scanResult.status === 'unresolved') {
                if (isFileScheme) {
                    return createFileResult({
                        state: 'unresolved',
                        format: 'png',
                        parserState: 'unresolved',
                        scannerStatus: 'unresolved',
                        reason: scanResult.reason || 'metadata-unresolved',
                    });
                }
                return {
                    success: false,
                    analysisState: 'unresolved',
                    parserState: 'unresolved',
                    error: 'PNG metadata scan is incomplete.',
                    diagnostics: scanResult.diagnostics,
                };
            }

            const reason = scanResult.reason || scanResult.limit || scanResult.status;
            if (isFileScheme) {
                const scannerError = new Error('PNG scanner failed.');
                scannerError.name = 'PngScannerError';
                scannerError.category = scanResult.status === 'resource-limit'
                    ? 'resource-limit'
                    : 'scanner-failure';
                scannerError.format = 'png';
                scannerError.scannerStatus = scanResult.status;
                scannerError.reason = reason;
                return createFileFailureResult(scannerError, {
                    format: 'png',
                    scannerStatus: scanResult.status,
                    reason,
                });
            }
            return {
                success: false,
                error: `PNG scan failed: ${reason}`,
                diagnostics: scanResult.diagnostics,
            };
        }

        let metadata = {};
        let fullFetchFallbackAttempted = false;
        const fetchFullAndParse = async () => {
            if (fullFetchFallbackAttempted) {
                throw new Error('Full fetch fallback was already attempted.');
            }
            fullFetchFallbackAttempted = true;
            // Mark the fallback before awaiting it so an outer catch cannot download
            // the same full representation again when this attempt fails.
            isRangeRequest = false;
            const fullBuffer = await safeFetchFull(activeUrl, getAnalysisContext(imageUrl)?.signal);
            buffer = fullBuffer;
            totalFileSize = fullBuffer.byteLength;
            totalFileSizeKnown = true;
            rangeRepresentationComplete = true;
            metadata = extractMetadata(fullBuffer, { skipAnimated: skipAnimatedWebp,
                format: detectedFormat,
                inputComplete: true,
                debugAllDetections,
            });
            return metadata;
        };
        try {
            metadata = extractMetadata(buffer, { skipAnimated: skipAnimatedWebp,
                format: detectedFormat,
                inputComplete: rangeRepresentationComplete,
                debugAllDetections,
            });

            if (detectedFormat === 'webp' && webpStreamResult) {
                metadata = mergeWebpStreamMetadata(metadata, webpStreamResult);
            }

            const webpNeedsRecovery = detectedFormat === 'webp' &&
                (getMetadataState(metadata) === 'unresolved' || metadata.metadataPartial === true ||
                    webpStreamResult?.scanLimitReached === true) &&
                (!webpStreamResult || webpStreamResult.complete !== true) &&
                (webpStreamResult?.state !== 'resource-limit' || webpStreamResult?.scanLimitReached === true);
            if (webpNeedsRecovery && !debugForceFullFetch) {
                try {
                    const fullInput = await safeFetchFullWebpInput(
                        activeUrl,
                        getAnalysisContext(imageUrl)?.signal,
                        { deepScan: webpStreamResult?.scanLimitReached === true },
                    );
                    if (fullInput.kind === 'png-stream') {
                        if (fullInput.stream?.cleanup) await fullInput.stream.cleanup();
                        throw createRepresentationMismatchError(new Uint8Array(0));
                    }
                    buffer = fullInput.buffer;
                    webpStreamResult = fullInput.webpStreamResult || null;
                    totalFileSize = fullInput.totalFileSize || buffer.byteLength;
                    totalFileSizeKnown = fullInput.totalFileSizeKnown !== false;
                    rangeRepresentationComplete = fullInput.inputComplete === true;
                    metadata = extractMetadata(buffer, { skipAnimated: skipAnimatedWebp,
                        format: detectedFormat,
                        inputComplete: rangeRepresentationComplete,
                        debugAllDetections,
                    });
                    metadata = mergeWebpStreamMetadata(metadata, webpStreamResult);
                    isRangeRequest = false;
                } catch (webpScanError) {
                    debugLog('[AI Meta Viewer] ⚠ WebP structural scan failed:', webpScanError.message);
                }
            }

            // メタデータ不足時の再試行ロジック
            if (getMetadataState(metadata) === 'unresolved' && !isFileScheme && detectedFormat !== 'webp' && !debugForceFullFetch) {

                if (!isRangeRequest) {
                    // file:// URL 等で Range が暗黙的に効いてバッファが切り詰められたケース
                    // safeFetchFull で全ファイルを取得して再解析
                    debugLog('[AI Meta Viewer] ⚠ Metadata incomplete but not a Range request. Attempting full fetch fallback.');
                    try {
                        await fetchFullAndParse();

                        // full fetch 成功後、完全なメタデータが取得できた場合は以降の再試行をスキップ
                        if (getMetadataState(metadata) !== 'unresolved') {
                            debugLog('[AI Meta Viewer] ✅ Full fetch successful, metadata complete.');
                            // isRangeRequest は false のまま（Stealth PNG チェックでの重複ダウンロードを防ぐ）
                        } else {
                            // まだ incomplete の場合のみ、Range再試行を有効化
                            isRangeRequest = true;
                        }
                    } catch (fullFetchError) {
                        debugLog('[AI Meta Viewer] ⚠ Full fetch fallback failed:', fullFetchError.message);
                    }
                }

                // full fetch 後も metadata.isIncomplete を再チェック
                // 完全なメタデータが取得できた場合は以降の再試行をスキップ
                if (getMetadataState(metadata) === 'unresolved') {
                    const requestedRetryEnd = Number.isSafeInteger(metadata.suggestedSize) && metadata.suggestedSize > 0
                        ? metadata.suggestedSize
                        : 131072;
                    const retryBudget = getMetadataHeadBudget(detectedFormat, { fullFetch: debugForceFullFetch });
                    const maxRetryEnd = isBoundedMetadataFormat(detectedFormat)
                        ? retryBudget - 1
                        : fullFetchSizeLimit(debugForceFullFetch) - 1;
                    const retrySize = Math.min(Math.max(0, requestedRetryEnd), maxRetryEnd);
                    debugLog(`[AI Meta Viewer] ⚠ Metadata is incomplete. Retrying with larger range: 0-${retrySize}`);

                    let retryResponse;
                    try {
                        const retryRangeHeader = `bytes=0-${retrySize}`;
                        debugLog('[AI Meta Viewer] Range Request retry attempt:', {
                            domain: domain || '(unknown)',
                            url: activeUrl,
                            range: retryRangeHeader
                        });

                        const controller = new AbortController();
                        const abortFromAnalysis = () => controller.abort();
                        if (analysisSignal) {
                            if (analysisSignal.aborted) controller.abort();
                            else analysisSignal.addEventListener('abort', abortFromAnalysis, { once: true });
                        }
                        const timeoutId = setTimeout(
                            () => controller.abort(),
                            RANGE_REQUEST_TIMEOUT_MS
                        );
                        try {
                            retryResponse = await hostFetch(activeUrl, {
                                headers: { 'Range': retryRangeHeader },
                                signal: controller.signal
                            });

                            debugLog('[AI Meta Viewer] Range Request retry response:', {
                                domain: domain || '(unknown)',
                                url: activeUrl,
                                status: retryResponse.status,
                                ok: retryResponse.ok,
                                range: retryRangeHeader
                            });

                            if (retryResponse.status === 206) {
                                const retryRange = parseContentRangeHeader(
                                    retryResponse.headers?.get?.('Content-Range')
                                );
                                if (!retryRange || retryRange.start !== 0 || retryRange.end > retrySize) {
                                    try { await retryResponse.body?.cancel?.(); } catch (_) { }
                                    throw new Error('Invalid or over-delivered Content-Range for metadata retry.');
                                }
                                const newBuffer = await retryResponse.arrayBuffer();
                                if (newBuffer.byteLength !== retryRange.length) {
                                    throw new Error('Content-Range length does not match retry body length.');
                                }
                                const retryComplete = retryRange.total !== null &&
                                    retryRange.start === 0 && retryRange.end + 1 === retryRange.total &&
                                    retryRange.length === retryRange.total;
                                const nextMetadata = extractMetadata(newBuffer, { skipAnimated: skipAnimatedWebp,
                                    format: detectedFormat,
                                    inputComplete: retryComplete,
                                    debugAllDetections,
                                });
                                const retryState = getMetadataState(nextMetadata);
                                const budgetReached = isBoundedMetadataFormat(detectedFormat) &&
                                    newBuffer.byteLength >= getMetadataHeadBudget(detectedFormat, {
                                        fullFetch: debugForceFullFetch,
                                    });
                                if (retryState === 'unresolved' && !budgetReached &&
                                    !fullFetchFallbackAttempted) {
                                    debugLog('[AI Meta Viewer] ⚠ Still incomplete. Falling back to safe full fetch.');
                                    await fetchFullAndParse();
                                } else {
                                    buffer = newBuffer;
                                    metadata = nextMetadata;
                                }
                            } else if (retryResponse.status === HTTP_OK_STATUS) {
                                const retryInput = await readResponseForMetadata(retryResponse, {
                                    allowPngStream: false,
                                    signal: analysisSignal,
                                });
                                if (retryInput.kind === 'png-stream' || retryInput.kind === 'png-buffer') {
                                    throw createRepresentationMismatchError(
                                        new Uint8Array(retryInput.buffer || new ArrayBuffer(0)).subarray(0, PNG_SIGNATURE.length)
                                    );
                                }
                                buffer = retryInput.buffer;
                                totalFileSize = retryInput.totalFileSize || buffer.byteLength;
                                totalFileSizeKnown = retryInput.totalFileSizeKnown !== false;
                                rangeRepresentationComplete = retryInput.inputComplete !== false;
                                metadata = extractMetadata(buffer, { skipAnimated: skipAnimatedWebp,
                                    format: detectedFormat,
                                    inputComplete: rangeRepresentationComplete,
                                    debugAllDetections,
                                });
                            } else {
                                const retryFailure = createResponseStatusError(retryResponse, `HTTP ${retryResponse.status}`);
                                logRangeRequestFailure({
                                    phase: 'retry',
                                    domain,
                                    url: activeUrl,
                                    status: retryResponse.status,
                                    error: retryFailure
                                });
                                debugLog('[AI Meta Viewer] ⚠ Retry Range failed; using full fetch fallback if available.', {
                                    domain: domain || '(unknown)',
                                    status: retryResponse.status
                                });
                                throw retryFailure;
                            }
                        } finally {
                            clearTimeout(timeoutId);
                            if (analysisSignal) {
                                analysisSignal.removeEventListener('abort', abortFromAnalysis);
                            }
                        }
                        isRangeRequest = false;
                    } catch (retryError) {
                        logRangeRequestFailure({
                            phase: 'retry',
                            domain,
                            url: activeUrl,
                            status: retryResponse?.status,
                            error: retryError
                        });
                        if (retryError.status === 403 || retryError.status === 429) throw retryError;
                        debugLog('[AI Meta Viewer] ⚠ Range retry failed, final attempt with safe full fetch:', retryError.message);
                        if (fullFetchFallbackAttempted) throw retryError;
                        await fetchFullAndParse();
                    }
                } // if (metadata.isIncomplete) の終わり
            }
        } catch (e) {
            if (e.status === 403 || e.status === 429) throw e;
            debugLog('[AI Meta Viewer] Parse failed, trying safe full fetch fallback:', e.message);
            if (isRangeRequest && !fullFetchFallbackAttempted) {
                await fetchFullAndParse();
            } else {
                throw e;
            }
        }

        if (debugForceFullFetch && !isFileScheme && metadata && typeof metadata === 'object' &&
            metadata.__debugDetection && typeof metadata.__debugDetection === 'object') {
            metadata.__debugDetection.forcedFullFetch = true;
            if ((!rangeRepresentationComplete || metadata.metadataPartial === true) &&
                !metadata.__debugDetection.limited) {
                metadata.__debugDetection.limited = 'full-fetch-incomplete';
            }
        }
        const metadataState = getMetadataState(metadata);
        const analysisOutcome = metadataState === 'resolved'
            ? 'resolved'
            : metadataState === 'empty-confirmed' || metadataState === 'unsupported-format'
                ? 'confirmed-empty'
                : metadataState === 'resource-limit'
                    ? 'resource-limit'
                    : metadataState === 'unresolved' ? 'unresolved' : 'failure';
        debugLog({ category: 'parser', phase: 'background', event: 'parse-result', analysisOutcome, urlId });
        if (metadataState === 'invalid') {
            const parserReason = metadata.parserReason || 'invalid-metadata';
            if (isFileScheme) {
                const error = new Error('Metadata parser reported structurally invalid input.');
                error.name = 'MetadataInvalidError';
                error.format = detectedFormat;
                error.parserState = metadataState;
                error.parserReason = parserReason;
                return createFileFailureResult(error, {
                    format: detectedFormat,
                    parserState: metadataState,
                    parserReason,
                    reason: parserReason,
                });
            }
            return {
                success: false,
                analysisState: 'failure',
                parserState: metadataState,
                parserReason,
                error: 'Metadata parser reported structurally invalid input.',
            };
        }
        if (isFileScheme) {
            filePhase = 'parser';
            fileFormat = detectedFormat;
            const parserReason = metadata.parserReason;
            if (metadataState === 'resource-limit') {
                const error = new Error('Metadata parsing exceeded the resource limit.');
                error.name = 'MetadataResourceLimitError';
                error.format = detectedFormat;
                error.parserState = metadataState;
                error.parserReason = parserReason || 'resource-limit';
                error.reason = 'resource-limit';
                return createFileFailureResult(error, {
                    format: detectedFormat,
                    parserState: metadataState,
                    parserReason: parserReason || 'resource-limit',
                    reason: 'resource-limit',
                });
            }
            if (metadataState === 'unresolved') {
                const error = new Error('Metadata parsing did not produce a complete representation.');
                error.name = 'MetadataUnresolvedError';
                error.format = detectedFormat;
                error.parserState = metadataState;
                error.parserReason = parserReason || 'metadata-unresolved';
                error.reason = 'metadata-unresolved';
                const failure = createFileFailureResult(error, {
                    format: detectedFormat,
                    parserState: metadataState,
                    parserReason: parserReason || 'metadata-unresolved',
                    reason: 'metadata-unresolved',
                    analysisState: 'unresolved',
                });
                // ページ側のコンソールで読めるよう、原因を応答に載せる（デバッグ時のみ表示）。
                failure.debugUnresolved = {
                    format: detectedFormat,
                    parserReason: parserReason || null,
                    bufferBytes: buffer ? buffer.byteLength : 0,
                    totalFileSize: totalFileSize ?? null,
                    status: fileResponseStatus ?? null,
                    bodyPresent: fileBodyPresent === true,
                    webpStream: webpStreamResult
                        ? {
                            state: webpStreamResult.state,
                            complete: webpStreamResult.complete === true,
                            keys: Object.keys(webpStreamResult.metadata || {}),
                        }
                        : null,
                };
                return failure;
            }
            if (metadataState === 'empty-confirmed' || metadataState === 'unsupported-format') {
                // ローカルファイルの「空」は後から変わり得るので保存しない。
                return createFileResult({
                    state: metadataState,
                    format: detectedFormat,
                    parserState: metadataState,
                    parserReason,
                    reason: parserReason || 'unsupported-format',
                });
            }
            if (metadataState === 'resolved') {
                if (metadata.metadataPartial !== true) {
                    await metadataCache.set(imageUrl, metadata, {
                        parserVersion: PARSER_CACHE_VERSION,
                        animatedWebp: metadata.webpAnimated === true,
                    });
                }
                return createFileResult({
                    state: 'resolved',
                    format: detectedFormat,
                    metadata,
                    parserState: metadataState,
                    parserReason,
                    metadataPartial: metadata.metadataPartial === true,
                    debug: metadata.__debugDetection || null,
                    reason: 'found',
                });
            }
            return createFileFailureResult(new Error('Metadata parser failed.'), {
                format: detectedFormat,
                parserState: metadataState,
                reason: 'parser-failure',
            });
        }
        if (metadataState === 'resource-limit') {
            const error = new Error('Metadata parsing exceeded the resource limit.');
            error.name = 'MetadataResourceLimitError';
            error.diagnostics = [{
                category: 'resource-limit',
                phase: 'parser',
                reason: metadata.parserReason || 'resource-limit',
            }];
            throw error;
        }
        if (metadataState === 'unresolved') {
            throw new Error('Metadata parsing did not produce a complete representation.');
        }
        const animatedWebp = metadata.webpAnimated === true || metadata.parserReason === 'animated-webp-skipped';
        if (metadataState === 'empty-confirmed' || metadataState === 'unsupported-format') {
            // ローカルファイルの「空」は後から変わり得るので残さない。
            if (!isFileScheme) {
                await metadataCache.set(imageUrl, {}, {
                    parserVersion: PARSER_CACHE_VERSION,
                    parserState: metadataState,
                    parserReason: metadata.parserReason,
                    animatedWebp,
                });
            }
        } else if (Object.keys(metadata).length > 0) {
            // 表示ゲートで空に落ちる結果（Software だけ等）は正キャッシュに
            // しない。URL だけをキーにしているため、後から中身が変わった
            // 画像で古い結果が返り続けてしまう。
            if (metadata.metadataPartial !== true && hasDisplayableMetadata(metadata)) {
                await metadataCache.set(imageUrl, metadata, {
                    parserVersion: PARSER_CACHE_VERSION,
                    animatedWebp,
                });
            }
        }
        return buildImageMetadataSuccessResult(metadata, metadataState);

    } catch (error) {
        if (error?.pacingWait === true) {
            return {
                success: false,
                analysisState: 'cancelled',
                pacingWait: true,
                diagnostics: { category: 'cancelled', phase: 'background', errorType: 'abort', retryable: true },
            };
        }
        const status = Number.isInteger(error?.status) ? error.status : undefined;
        debugLog({
            category: 'acquisition',
            phase: 'background',
            event: 'request-failure',
            errorType: status ? 'invalid-response' : inferSafeErrorType(error?.name || error?.message),
            status,
            urlId,
        });
        if (isFileScheme) return createFileFailureResult(error);
        debugLog('[AI Meta Viewer] handleFetchImageMetadata error:', error.message);
        return createAcquisitionFailureResult(error, { debugForceFullFetch });
    }
}

/**
 * Level 2 で上限に当たった失敗を、理由つきで記録するための名前。
 * @param {Error} error
 * @returns {string} 理由。上限以外は空文字
 */
function level2LimitReason(error) {
    const name = error && typeof error.name === 'string' ? error.name : '';
    if (name === METADATA_SIZE_LIMIT_ERROR_NAME) return 'level2-size-limit';
    if (name === METADATA_HEAD_BUDGET_ERROR_NAME) return 'level2-head-budget';
    if (name === 'MetadataResourceLimitError') return 'level2-resource-limit';
    return '';
}

// Service Worker起動時にライブラリを読み込む
debugLog('[AI Meta Viewer] Background service worker loaded with imports');

// Brave ブラウザ対応: Service Worker の keep-alive メカニズム
let keepAliveInterval;

function startKeepAlive() {
    // 25秒ごとにダミーの処理を実行してService Workerを維持
    keepAliveInterval = setInterval(() => {
        debugLog('[AI Meta Viewer] Keep-alive ping');
    }, 25000);
}

function stopKeepAlive() {
    if (keepAliveInterval) {
        clearInterval(keepAliveInterval);
        keepAliveInterval = null;
    }
}

// Service Worker の起動時にkeep-aliveを開始
startKeepAlive();

// Service Worker 停止時にキャッシュインデックスを即時保存
chrome.runtime.onSuspend.addListener(async () => {
    if (metadataCache.saveTimer) {
        clearTimeout(metadataCache.saveTimer);
        metadataCache.saveTimer = null;
    }
    // デバウンス待ちの保存を即時実行（ベストエフォート: onSuspend内の非同期完了は仕様上保証されない）
    try {
        await metadataCache.storage.set({
            [metadataCache.metaKey]: Array.from(metadataCache.index.entries())
        });
    } catch (e) {
        debugLog('[AI Meta Viewer] Failed to save cache index on suspend', e);
    }
    try {
        hostCooldownNeedsSave = true;
        await flushHostCooldownStates();
    } catch (e) {
        debugLog('[AI Meta Viewer] Failed to save host cooldown on suspend', e);
    }
});

// Service Worker の動作確認用
loadSettings().then(() => {
    debugLog('[AI Meta Viewer] Chrome APIs available:', {
        runtime: !!chrome.runtime,
        storage: !!chrome.storage,
        tabs: !!chrome.tabs,
        downloads: !!chrome.downloads,
        action: !!chrome.action
    });
    debugLog('[AI Meta Viewer] Background script initialization complete');
});

