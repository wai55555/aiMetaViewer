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
        // 上限判定に数える失敗の有効期間。クールダウン（30 秒）より十分長く、
        // 通常の操作間隔（数分〜数時間）では「短時間の連続失敗」だけが上限に
        // 届く 5 分にする。古い失敗は数え直す。
        failureDecayMs: 5 * 60 * 1000,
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
        const failureDecayMs = Number.isFinite(options.failureDecayMs)
            ? Math.max(0, options.failureDecayMs)
            : LAZY_MODULE_RETRY_DEFAULTS.failureDecayMs;
        // ready フラグが立っているのに実体が無い状態を検出するための任意の判定。
        const isModuleUsable = typeof options.isModuleUsable === 'function'
            ? options.isModuleUsable
            : () => true;
        // 未ロード扱いに戻すとき、ページ側の状態も戻してもらう。
        const markNotReady = typeof options.markNotReady === 'function' ? options.markNotReady : null;
        let loaded = false;
        let inFlight = null;
        let inFlightUrl = '';
        let inFlightStartedAt = -1;
        let currentRequest = null;
        let requestSequence = 0;
        let failures = 0;
        let lastFailureAt = 0;
        let failureUrl = getUrl();

        function readyNow() {
            try {
                return isReady() === true;
            } catch (error) {
                return false;
            }
        }

        function usableNow() {
            try {
                return isModuleUsable() !== false;
            } catch (error) {
                return true;
            }
        }

        /** 期限切れの要求を、タイマーの発火を待たずに切り離す。 */
        function abandonInFlight() {
            if (currentRequest) currentRequest.abandoned = true;
            if (inFlight && typeof inFlight.catch === 'function') {
                // 遅れて届く失敗が未処理のままにならないようにする。
                inFlight.catch(() => {});
            }
            inFlight = null;
            inFlightUrl = '';
            inFlightStartedAt = -1;
            currentRequest = null;
        }

        /** 古い失敗は上限判定に数えない（時間減衰）。 */
        function pruneFailures() {
            if (failures <= 0) return;
            if ((now() - lastFailureAt) < failureDecayMs) return;
            failures = 0;
            lastFailureAt = 0;
        }

        function injectionFailedError(reason) {
            const error = new Error('Lazy module injection failed');
            error.code = 'lazy-module-injection-failed';
            // background が返した失敗理由（navigation-mismatch 等）を保持する。
            if (typeof reason === 'string' && reason) error.reason = reason;
            return error;
        }

        function injectionTimeoutError() {
            // 文面は従来と同じ（呼び出し側の表示はコードで切り分ける）。
            const error = new Error('Lazy module injection failed');
            error.code = 'lazy-module-injection-timeout';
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
            pruneFailures();
            if (failures < maxConsecutiveFailures) return true;
            return (now() - lastFailureAt) >= failureCooldownMs;
        }

        /**
         * モジュールの注入を確実にする。
         *
         * `userInitiated: true` はユーザーの明示操作（バッジのクリック）から呼ばれ、
         * 失敗回数やクールダウンで抑制しない（試行回数を自動呼び出しと共有しない）。
         * @param {{userInitiated?: boolean}} [ensureOptions]
         * @returns {Promise<Object>}
         */
        function ensure(ensureOptions = {}) {
            const userInitiated = Boolean(ensureOptions && ensureOptions.userInitiated === true);
            return runEnsure(userInitiated, userInitiated);
        }

        /**
         * ユーザー起点の要求がタイムアウトした場合だけ 1 回再試行する。
         * 自動呼び出しと、再試行の内部呼び出しでは再試行しない。
         * @param {Promise} promise
         * @param {boolean} userInitiated
         * @param {boolean} allowRetry
         * @returns {Promise}
         */
        function withUserRetry(promise, userInitiated, allowRetry) {
            if (!userInitiated || !allowRetry) return promise;
            return promise.catch((error) => {
                if (error && error.code === 'lazy-module-injection-timeout') {
                    return runEnsure(true, false);
                }
                throw error;
            });
        }

        function runEnsure(userInitiated, allowRetry) {
            // 成功判定には実体（createModal 等）の有無も含める。ready フラグだけ
            // 立って初期化が途中で止まった状態を「ロード済み」と見なさない。
            if ((loaded || readyNow()) && usableNow()) {
                loaded = true;
                return Promise.resolve({ success: true, cached: true });
            }
            if (readyNow() && !usableNow()) {
                loaded = false;
                if (markNotReady) {
                    try { markNotReady('unusable'); } catch (error) { /* ignore */ }
                }
            }
            // 進行中の要求は、同じ URL のためのものだけを共有する。SPA 遷移後は
            // 旧 URL の要求が navigation-mismatch で失敗するため、新しい URL の
            // 呼び出しにその失敗を引き継がない。
            const currentUrl = getUrl();
            if (inFlight && inFlightUrl === currentUrl) {
                // タイマーの発火を待たず、期限切れの要求はここで切り離す。
                if (inFlightStartedAt >= 0 && (now() - inFlightStartedAt) < requestTimeoutMs) {
                    // 自動要求に相乗りしたユーザー操作も、タイムアウト時は 1 回
                    // 再試行できるようにする。相乗りは「ユーザー関与」なので、
                    // この要求の失敗を自動側の失敗回数には数えない。
                    if (userInitiated && currentRequest) currentRequest.userJoined = true;
                    return withUserRetry(inFlight, userInitiated, allowRetry);
                }
                abandonInFlight();
            }
            // 自動呼び出しだけを抑制する（ユーザーの操作は必ず試す）。
            if (!userInitiated && !retryAllowed()) {
                const suppressed = injectionFailedError();
                suppressed.suppressed = true;
                return Promise.reject(suppressed);
            }
            // 失敗回数は「要求を始めたときの URL」に紐づける。ナビゲーション後に
            // 旧 URL の要求が失敗しても、新 URL の失敗回数へは引き継がない。
            const requestUrl = currentUrl;
            const requestState = { url: requestUrl, startedAt: now(), abandoned: false, sequence: ++requestSequence };
            let timeoutId = null;
            let request = null;
            request = Promise.resolve()
                .then(() => Promise.race([
                    sendMessage({ action: 'ensureModule', module: moduleName }),
                    new Promise((resolve, reject) => {
                        timeoutId = setTimeout(
                            () => reject(injectionTimeoutError()),
                            requestTimeoutMs
                        );
                    }),
                ]))
                .then((response) => {
                    if (!response || response.success !== true) {
                        throw injectionFailedError(response && typeof response.error === 'string' ? response.error : '');
                    }
                    // 応答が成功でも実体が無ければロード済みとは見なさない。
                    if (!usableNow()) {
                        loaded = false;
                        if (markNotReady) {
                            try { markNotReady('unusable'); } catch (error) { /* ignore */ }
                        }
                        throw injectionFailedError('not-usable');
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
                    // 見切られた要求（abandoned）と、ユーザー起点の失敗は数えない。
                    if (!requestState.abandoned && !userInitiated && !requestState.userJoined &&
                        requestState.sequence === requestSequence) {
                        failures += 1;
                        lastFailureAt = now();
                        failureUrl = requestUrl;
                    }
                    throw error instanceof Error ? error : injectionFailedError();
                })
                .finally(() => {
                    if (timeoutId != null) clearTimeout(timeoutId);
                    timeoutId = null;
                    // 追い越された要求が、後から始まった要求の記録を消さない。
                    if (inFlight === request) {
                        inFlight = null;
                        inFlightUrl = '';
                        inFlightStartedAt = -1;
                        currentRequest = null;
                    }
                });
            inFlight = request;
            inFlightUrl = requestUrl;
            inFlightStartedAt = requestState.startedAt;
            currentRequest = requestState;
            // ユーザー起点の注入要求がタイムアウトした場合は 1 回だけ自動再試行する
            // （Service Worker の冷間起動が 8 秒を超えることがあるため）。
            return withUserRetry(request, userInitiated, allowRetry);
        }

        /**
         * 遅延注入クライアントの棚卸し（pageshow・可視化の契機で呼ぶ）。
         *
         * - 期限切れの進行中要求を破棄して、次の ensure が新しい要求を始められるようにする
         * - 古い失敗を数え直す（時間減衰）
         * - ready フラグと実体（createModal 等）が食い違う場合は未ロード扱いへ戻す
         * @param {string} [reason]
         * @returns {{discardedRequest: boolean, clearedFailures: boolean, markedUnready: boolean}}
         */
        function healthCheck(reason = 'lifecycle') {
            const before = failures;
            const hadStaleRequest = Boolean(inFlight && inFlightStartedAt >= 0 &&
                (now() - inFlightStartedAt) >= requestTimeoutMs);
            if (hadStaleRequest) abandonInFlight();
            pruneFailures();
            let markedUnready = false;
            if (readyNow() && !usableNow()) {
                // フラグだけ立って実体が無い（初期化が途中で止まった）状態。
                loaded = false;
                markedUnready = true;
                if (markNotReady) {
                    try { markNotReady(reason); } catch (error) { /* ignore */ }
                }
            } else if (loaded && !readyNow()) {
                loaded = false;
            }
            return {
                discardedRequest: hadStaleRequest,
                clearedFailures: failures !== before,
                markedUnready,
            };
        }

        /** 失敗の記録を明示的に捨てる（回復用）。 */
        function resetFailures() {
            failures = 0;
            lastFailureAt = 0;
            failureUrl = getUrl();
        }

        return {
            ensure,
            healthCheck,
            resetFailures,
            isLoaded: () => (loaded || readyNow()) && usableNow(),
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
