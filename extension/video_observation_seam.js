/*
 * 動画候補を監視へ載せる継ぎ目。
 *
 * Why this file exists
 * --------------------
 * 一覧ページでは、アダプターが API 照会で原本を解決したあとに初めて
 * 「そのサムネイルは動画」と決まる。動画の監視は ui.js 側にあり、ui.js は
 * 動画候補が見えた時点で遅延注入される。そのため解決完了の通知が
 * 「ui.js がまだ読まれていない」タイミングで届くと、通知先が無いまま捨てられ、
 * バッジが出ない。
 *
 * この継ぎ目は「候補の登録 → 読込の起動 → 監視開始 → 保留分の引き渡し」を
 * 一か所に閉じる。読込が先でも解決が先でも同じ結果になり、候補が無いページでは
 * 読込を起動しない。DOM にも特定サイトにも依存しないので、単体で検証できる。
 */
(function (root) {
    'use strict';

    // 二重注入（content script + 遅延モジュール）でも壊れない。
    if (root.VideoObservationSeam) return;

    /**
     * @param {Object} deps
     * @param {(element: Element) => boolean} deps.isCandidate - 動画候補か
     * @param {(element: Element) => boolean} [deps.isConnected] - 引き渡し時に生存しているか
     * @param {(element: Element) => void} deps.observeCandidate - 監視へ渡す（ui.js）
     * @param {() => void} [deps.activate] - ui.js の読込と監視開始を起動する
     */
    function createVideoCandidateSeam(deps = {}) {
        const pending = new Set();
        let started = false;

        const isCandidate = element => {
            if (!element) return false;
            if (typeof deps.isCandidate !== 'function') return false;
            try { return deps.isCandidate(element) === true; } catch (error) { return false; }
        };
        const isConnected = element => {
            if (typeof deps.isConnected === 'function') {
                try { return deps.isConnected(element) === true; } catch (error) { return false; }
            }
            return element?.isConnected === true;
        };
        const handOver = element => {
            if (typeof deps.observeCandidate !== 'function') return false;
            try { deps.observeCandidate(element); } catch (error) { /* 監視側の失敗は他へ広げない */ }
            return true;
        };
        const flush = () => {
            if (!started) return 0;
            let handed = 0;
            for (const element of Array.from(pending)) {
                pending.delete(element);
                // 引き渡しまでに消えた要素は捨てる（監視しても解析対象が無い）。
                if (!isConnected(element)) continue;
                if (handOver(element)) handed += 1;
            }
            return handed;
        };

        return {
            /**
             * 動画候補を監視へ載せる。監視がまだ動いていなければ、保留して
             * 読込の起動だけを行う。
             * @param {Element} element
             * @returns {boolean} その場で監視へ渡した場合 true
             */
            request(element) {
                if (!isCandidate(element)) return false;
                if (started) {
                    // 監視開始後の要求は即座に渡す（原本が変わった場合の更新も含む）。
                    return handOver(element);
                }
                pending.add(element);
                if (typeof deps.activate === 'function') {
                    try { deps.activate(); } catch (error) { /* 読込の失敗は保留を残す */ }
                }
                return false;
            },
            /**
             * ui.js の読込と監視開始が終わったことを伝え、保留分を引き渡す。
             * @returns {number} 引き渡した件数
             */
            markStarted() {
                started = true;
                return flush();
            },
            /** 要素が消えたときの後始末。 */
            forget(element) {
                pending.delete(element);
            },
            isStarted() {
                return started;
            },
            pendingCount() {
                return pending.size;
            },
        };
    }

    const api = { createVideoCandidateSeam };
    root.VideoObservationSeam = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
