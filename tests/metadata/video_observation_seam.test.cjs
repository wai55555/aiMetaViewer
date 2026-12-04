/*
 * 一覧ページの動画サムネイルは、アダプターが API 照会で原本を解決したあとに
 * 初めて「動画」と決まる。解決完了の通知は ui.js の読込より先に届くことがあり、
 * その場合に通知が捨てられてバッジが出なかった。
 *
 * ここでは継ぎ目（video_observation_seam.js）を単体で動かし、
 *  - 解決が先 / 読込が先 のどちらでも同じ結果になること
 *  - 候補が無いページでは ui.js の読込を起動しないこと
 *  - 引き渡しが重複しないこと
 * を固定する。修正前の配線（通知先が無ければ何もしない）が負例。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../..');
const { createVideoCandidateSeam } = require('../../extension/video_observation_seam.js');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'extension/manifest.json'), 'utf8'));

/** 監視側（ui.js）と読込（遅延注入）のスタブ。 */
function createHarness({ candidateUrls = new Set() } = {}) {
    const state = {
        uiLoaded: false,
        uiLoadRequests: 0,
        observed: [],
        observationLoops: 0,
    };
    const seam = createVideoCandidateSeam({
        isCandidate: element => element.tagName === 'VIDEO' ||
            (element.tagName === 'IMG' && candidateUrls.has(element)),
        isConnected: element => element.connected === true,
        observeCandidate: element => {
            if (!state.uiLoaded) throw new Error('ui.js must be loaded before handing an element over');
            state.observed.push(element);
        },
        // ui.js の遅延注入。候補が無ければ content.js 側で呼ばれない。
        activate: () => {
            state.uiLoadRequests += 1;
        },
    });
    /** 遅延注入が終わった合図（observeVideoMetadata → markStarted）。 */
    const finishLoading = () => {
        state.uiLoaded = true;
        state.observationLoops += 1;
        return seam.markStarted();
    };
    return { seam, state, finishLoading };
}

function makeImg(id, { connected = true } = {}) {
    return { id, tagName: 'IMG', connected };
}

test('a candidate resolved before ui.js loads is handed over when the module is ready', () => {
    const candidateUrls = new Set();
    const harness = createHarness({ candidateUrls });
    const img = makeImg(1);
    candidateUrls.add(img);

    // 解決完了: まだ ui.js は読まれていない。
    assert.equal(harness.seam.request(img), false);
    assert.equal(harness.state.uiLoadRequests, 1, 'the seam asks for ui.js');
    assert.deepEqual(harness.state.observed, [], 'nothing is observed before the module is ready');
    assert.equal(harness.seam.pendingCount(), 1);

    // 読込完了 → 保留分が監視へ渡る。
    assert.equal(harness.finishLoading(), 1);
    assert.deepEqual(harness.state.observed, [img]);
    assert.equal(harness.seam.pendingCount(), 0);
});

test('the old wiring dropped the notification when ui.js was not loaded', () => {
    // 修正前: window.observeVideoCandidate があれば呼ぶ、無ければ何もしない。
    const observed = [];
    const preFixReanalyze = element => {
        if (typeof observed.observeVideoCandidate === 'function') observed.observeVideoCandidate(element);
    };
    const img = makeImg(1);
    preFixReanalyze(img);
    assert.deepEqual(observed, [], 'the notification is lost, and no module load is requested');
});

test('loading first and resolving later ends in the same place', () => {
    const candidateUrls = new Set();
    const harness = createHarness({ candidateUrls });
    // ui.js が先に読まれ、動画監視が動いている。
    harness.finishLoading();
    assert.equal(harness.state.uiLoadRequests, 0);

    const img = makeImg(2);
    candidateUrls.add(img);
    assert.equal(harness.seam.request(img), true);
    assert.deepEqual(harness.state.observed, [img]);
    assert.equal(harness.state.uiLoadRequests, 0, 'no extra module load');
});

test('a page without a video candidate never loads ui.js', () => {
    const harness = createHarness();
    const img = makeImg(3); // 動画候補ではないサムネイル
    assert.equal(harness.seam.request(img), false);
    assert.equal(harness.state.uiLoadRequests, 0, 'lazy loading stays lazy');
    assert.equal(harness.seam.pendingCount(), 0);
    // <video> も候補ではない（このページには無い）。
    assert.equal(harness.seam.request({ tagName: 'DIV', connected: true }), false);
    assert.equal(harness.state.uiLoadRequests, 0);
});

test('the same element resolved twice before loading is handed over once', () => {
    const candidateUrls = new Set();
    const harness = createHarness({ candidateUrls });
    const img = makeImg(4);
    candidateUrls.add(img);
    harness.seam.request(img);
    harness.seam.request(img);
    assert.equal(harness.seam.pendingCount(), 1, 'the pending entry is keyed by the element');
    assert.equal(harness.finishLoading(), 1);
    assert.deepEqual(harness.state.observed, [img]);
});

test('an element that leaves the DOM before the module is ready is not handed over', () => {
    const candidateUrls = new Set();
    const harness = createHarness({ candidateUrls });
    const img = makeImg(5, { connected: false });
    candidateUrls.add(img);
    harness.seam.request(img);
    assert.equal(harness.finishLoading(), 0);
    assert.deepEqual(harness.state.observed, []);
});

test('an element removed from the scan is forgotten', () => {
    const candidateUrls = new Set();
    const harness = createHarness({ candidateUrls });
    const img = makeImg(6);
    candidateUrls.add(img);
    harness.seam.request(img);
    harness.seam.forget(img);
    assert.equal(harness.seam.pendingCount(), 0);
    assert.equal(harness.finishLoading(), 0);
});

test('a later resolution is handed over even after the module is ready', () => {
    const candidateUrls = new Set();
    const harness = createHarness({ candidateUrls });
    harness.finishLoading();
    const first = makeImg(7);
    candidateUrls.add(first);
    harness.seam.request(first);
    // 同じ要素の原本が解決し直された場合も、そのまま監視へ渡す。
    assert.equal(harness.seam.request(first), true);
    assert.deepEqual(harness.state.observed, [first, first]);
});

test('content.js wires the seam into re-analysis, activation and cleanup', () => {
    // 解決完了の通知は継ぎ目を通る（通知先が無いときに空振りしない）。
    assert.match(contentSource, /videoCandidateSeam\.request\(element\);/);
    assert.doesNotMatch(contentSource, /if \(typeof window\.observeVideoCandidate === 'function'\) \{\s*try \{ window\.observeVideoCandidate\(element\); \}/);
    // 監視開始の完了で保留分を引き渡す。
    assert.match(contentSource, /observeVideoMetadata\(\);\n\s*\/\/ 読込前に成立した候補を、監視が動き出したここでまとめて引き渡す。\n\s*videoCandidateSeam\.markStarted\(\);/);
    // 候補が無いページでは読込を起動しない（従来の判定に保留分を足すだけ）。
    assert.match(contentSource, /if \(!hasVideoCandidate\(\) && videoCandidateSeam\.pendingCount\(\) === 0\) return false;/);
    // 要素が消えたら保留も落とす。
    assert.match(contentSource, /videoCandidateSeam\.forget\(element\);/);
    // 継ぎ目は content.js より先に読み込まれる。
    const scripts = manifest.content_scripts
        .flatMap(entry => entry.js || [])
        ;
    const seamIndex = scripts.indexOf('video_observation_seam.js');
    const contentIndex = scripts.indexOf('content.js');
    assert.ok(seamIndex >= 0, 'the seam is injected');
    assert.ok(seamIndex < contentIndex, 'the seam is loaded before content.js');
});
