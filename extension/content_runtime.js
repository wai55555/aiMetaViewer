// content_runtime.js - shared runtime helpers for the resident content script.
// Classic script: exposes small factories used by content.js and unit tests.
(function installContentRuntime(globalObject) {
    'use strict';

    const SPA_URL_TRACKER_DEFAULTS = Object.freeze({
        debounceMs: 100,
        safetyIntervalMs: 800,
    });
    // 恒久的に失敗するページ（about:blank フレームやソフトナビゲーション直後など）で
    // バッジ操作のたびに注入を試み続けないための上限。
    // 同じ URL では maxConsecutiveFailures 回まで、その後は failureCooldownMs 経過で再開する。
    const LAZY_MODULE_RETRY_DEFAULTS = Object.freeze({
        maxConsecutiveFailures: 3,
        failureCooldownMs: 30000,
        // Service Worker が応答しない場合に永久待ちしないための上限。
        requestTimeoutMs: 8000,
    });

    function getHashlessUrl(value) {
        if (typeof value !== 'string') return '';
        const hashIndex = value.indexOf('#');
        return hashIndex === -1 ? value : value.slice(0, hashIndex);
    }

    function matchesExcludedSitePattern(pattern, hostname, url) {
        if (typeof pattern !== 'string' || pattern.length === 0) return false;
        try {
            const patternRegex = pattern
                .replace(/[.+^${}()|[\]\\]/g, '\\$&')
                .replace(/\*/g, '.*')
                .replace(/\?/g, '.');
            const regex = new RegExp(`^${patternRegex}$`, 'i');
            return regex.test(hostname) || regex.test(url);
        } catch (_) {
            return false;
        }
    }

    function createSpaUrlTracker(options = {}) {
        const getUrl = typeof options.getUrl === 'function' ? options.getUrl : () => globalObject.location.href;
        const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
        const setTimeoutFn = typeof options.setTimeout === 'function' ? options.setTimeout : globalObject.setTimeout.bind(globalObject);
        const clearTimeoutFn = typeof options.clearTimeout === 'function' ? options.clearTimeout : globalObject.clearTimeout.bind(globalObject);
        const setIntervalFn = typeof options.setInterval === 'function' ? options.setInterval : globalObject.setInterval.bind(globalObject);
        const clearIntervalFn = typeof options.clearInterval === 'function' ? options.clearInterval : globalObject.clearInterval.bind(globalObject);
        const debounceMs = Number.isFinite(options.debounceMs) ? options.debounceMs : SPA_URL_TRACKER_DEFAULTS.debounceMs;
        const safetyIntervalMs = Number.isFinite(options.safetyIntervalMs)
            ? options.safetyIntervalMs
            : SPA_URL_TRACKER_DEFAULTS.safetyIntervalMs;

        let lastUrl = getUrl();
        let debounceTimer = null;
        let safetyTimer = null;
        let stopped = false;

        function check() {
            if (stopped) return false;
            const currentUrl = getUrl();
            if (currentUrl === lastUrl) return false;
            const previousUrl = lastUrl;
            lastUrl = currentUrl;
            onChange(currentUrl, previousUrl);
            return true;
        }

        function schedule() {
            if (stopped) return;
            if (debounceTimer !== null) clearTimeoutFn(debounceTimer);
            debounceTimer = setTimeoutFn(() => {
                debounceTimer = null;
                check();
            }, debounceMs);
        }

        function start() {
            if (stopped || safetyTimer !== null) return api;
            safetyTimer = setIntervalFn(check, safetyIntervalMs);
            return api;
        }

        function stop() {
            stopped = true;
            if (debounceTimer !== null) {
                clearTimeoutFn(debounceTimer);
                debounceTimer = null;
            }
            if (safetyTimer !== null) {
                clearIntervalFn(safetyTimer);
                safetyTimer = null;
            }
        }

        const api = {
            start,
            stop,
            schedule,
            check,
            getLastUrl: () => lastUrl,
        };
        return api;
    }

    function createLazyModuleClient(options = {}) {
        const moduleName = typeof options.moduleName === 'string' ? options.moduleName : 'ui';
        const sendMessage = typeof options.sendMessage === 'function' ? options.sendMessage : async () => ({ success: false });
        const isReady = typeof options.isReady === 'function' ? options.isReady : () => false;
        const now = typeof options.now === 'function' ? options.now : () => Date.now();
        const getUrl = typeof options.getUrl === 'function'
            ? options.getUrl
            : () => (typeof globalObject.location?.href === 'string' ? globalObject.location.href : '');
        const maxConsecutiveFailures = Number.isFinite(options.maxConsecutiveFailures)
            ? Math.max(1, options.maxConsecutiveFailures)
            : LAZY_MODULE_RETRY_DEFAULTS.maxConsecutiveFailures;
        const failureCooldownMs = Number.isFinite(options.failureCooldownMs)
            ? Math.max(0, options.failureCooldownMs)
            : LAZY_MODULE_RETRY_DEFAULTS.failureCooldownMs;
        const requestTimeoutMs = Number.isFinite(options.requestTimeoutMs)
            ? Math.max(0, options.requestTimeoutMs)
            : LAZY_MODULE_RETRY_DEFAULTS.requestTimeoutMs;
        let loaded = false;
        let inFlight = null;
        let inFlightUrl = '';
        let failures = 0;
        let lastFailureAt = 0;
        let failureUrl = getUrl();

        function injectionFailedError() {
            const error = new Error('Lazy module injection failed');
            error.code = 'lazy-module-injection-failed';
            return error;
        }

        // URL が変われば失敗回数を数え直す。同じ URL で上限に達したら
        // クールダウンが明けるまで注入要求を送らない。
        function retryAllowed() {
            const url = getUrl();
            if (url !== failureUrl) {
                failureUrl = url;
                failures = 0;
                lastFailureAt = 0;
            }
            if (failures < maxConsecutiveFailures) return true;
            return (now() - lastFailureAt) >= failureCooldownMs;
        }

        function ensure() {
            if (loaded || isReady()) {
                loaded = true;
                return Promise.resolve({ success: true, cached: true });
            }
            // 進行中の要求は、同じ URL のためのものだけを共有する。SPA 遷移後は
            // 旧 URL の要求が navigation-mismatch で失敗するため、新しい URL の
            // 呼び出しにその失敗を引き継がない。
            const currentUrl = getUrl();
            if (inFlight && inFlightUrl === currentUrl) return inFlight;
            if (!retryAllowed()) {
                const suppressed = injectionFailedError();
                suppressed.suppressed = true;
                return Promise.reject(suppressed);
            }
            // 失敗回数は「要求を始めたときの URL」に紐づける。ナビゲーション後に
            // 旧 URL の要求が失敗しても、新 URL の失敗回数へは引き継がれない。
            const requestUrl = currentUrl;
            let timeoutId = null;
            let request = null;
            request = Promise.resolve()
                .then(() => Promise.race([
                    sendMessage({ action: 'ensureModule', module: moduleName }),
                    new Promise((resolve, reject) => {
                        timeoutId = setTimeout(
                            () => reject(injectionFailedError()),
                            requestTimeoutMs
                        );
                    }),
                ]))
                .then((response) => {
                    if (!response || response.success !== true) {
                        throw injectionFailedError();
                    }
                    loaded = true;
                    failures = 0;
                    lastFailureAt = 0;
                    return response;
                })
                .catch((error) => {
                    // タイムアウトと sendMessage 自体の reject も失敗として数える。
                    // 数えないとクールダウンに到達せず、応答しない Service Worker
                    // に対して毎回タイムアウト分待ち続けることになる。
                    failures += 1;
                    lastFailureAt = now();
                    failureUrl = requestUrl;
                    throw error instanceof Error ? error : injectionFailedError();
                })
                .finally(() => {
                    if (timeoutId != null) clearTimeout(timeoutId);
                    timeoutId = null;
                    // 追い越された要求が、後から始まった要求の記録を消さない。
                    if (inFlight === request) {
                        inFlight = null;
                        inFlightUrl = '';
                    }
                });
            inFlight = request;
            inFlightUrl = requestUrl;
            return request;
        }

        return {
            ensure,
            isLoaded: () => loaded || isReady(),
            failureCount: () => failures,
        };
    }

    globalObject.SPA_URL_TRACKER_DEFAULTS = SPA_URL_TRACKER_DEFAULTS;
    globalObject.LAZY_MODULE_RETRY_DEFAULTS = LAZY_MODULE_RETRY_DEFAULTS;
    globalObject.getHashlessUrl = getHashlessUrl;
    globalObject.matchesExcludedSitePattern = matchesExcludedSitePattern;
    globalObject.createSpaUrlTracker = createSpaUrlTracker;
    globalObject.createLazyModuleClient = createLazyModuleClient;
})(typeof window !== 'undefined' ? window : globalThis);
