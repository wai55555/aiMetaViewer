/*
 * 残件（PR 本文の「既知の制限」に挙げた項目）の回帰テスト。
 *
 * バッチ1（純ロジック）: R1 分類器の判定順序 / R2 帰属の誤り / R4 REQ-C3 の留保 /
 * R5 WebM 同名判定 / R6・R7 S1 の到達可能性。
 * バッチ2（共有ファイル）: R3 帰属の限定接続 / R11 解析中バッジのタイマー /
 * R12 listing prime の整理 / R13 revealResult の範囲 / R14 直接表示の親要素 /
 * R16 分類器不在の診断。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const classifier = require('../../extension/metadata_classifier.js');
const ComfyUIParser = require('../../extension/comfyui_parser.js');
const { extractWebmVideoMetadata } = require('../../extension/video_parser.js');

const REPO = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
const adaptersSource = fs.readFileSync(path.join(REPO, 'extension/adapters.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');
const badgeSource = fs.readFileSync(path.join(REPO, 'extension/badge_controller.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');

function loadUiApi() {
    const context = { window: { ComfyUIParser, MetadataClassifier: classifier }, console };
    vm.runInNewContext(uiSource, context, { filename: 'ui.js' });
    return context.window;
}

// ---------------------------------------------------------------------------
// R1: 分類器の判定順序（担体キーが真正性・不透明トークンより先）
// ---------------------------------------------------------------------------

test('R1: a long whitespace-free prompt is still a prompt', () => {
    const token = 'A'.repeat(140);
    const promptEntry = classifier.classifyMetadata({ prompt: token }).entries[0];
    assert.equal(promptEntry.category, classifier.CATEGORY.GENERATION);
    assert.equal(promptEntry.reason, 'prompt-carrier');
    // uc（負のプロンプト担体）も同じ。
    const ucEntry = classifier.classifyMetadata({ uc: token }).entries[0];
    assert.equal(ucEntry.category, classifier.CATEGORY.GENERATION);
});

test('R1: a prompt carrier that starts with an authenticity label stays a prompt', () => {
    const metadata = { prompt: 'Hash: 9f2c1a\nNegative prompt: blurry\nSteps: 20' };
    assert.equal(classifier.hasDisplaySignal(metadata), true);
    assert.equal(classifier.classifyMetadata(metadata).entries[0].reason, 'prompt-carrier');
});

test('R1: prose and unknown keys still fall to provenance when they look like a signature', () => {
    // REQ-G7 は散文・未知キーに対して維持する。
    for (const value of ['Signature: MEUCIQD', 'Hash: 9f2c1a', 'A'.repeat(140)]) {
        const prose = classifier.classifyMetadata({ Description: value }).entries[0];
        assert.equal(prose.category, classifier.CATEGORY.PROVENANCE, value);
        assert.equal(classifier.hasDisplaySignal({ Description: value }), false, value);
    }
});

// ---------------------------------------------------------------------------
// R2: `"comfyui":` を含む担体を SwarmUI と誤帰属しない
// ---------------------------------------------------------------------------

test('R2: a carrier with a comfyui key is not attributed to SwarmUI', () => {
    const ui = loadUiApi();
    const carrier = JSON.stringify({ comfyui: { version: '0.3' }, prompt: 'a fox' });
    assert.notEqual(ui.detectGenerator({ Description: carrier }), 'SwarmUI');
    // SwarmUI の根拠（sui_image_params）は従来どおり帰属する。
    const swarm = JSON.stringify({ sui_image_params: { prompt: 'a fox' } });
    assert.equal(ui.detectGenerator({ Description: swarm }), 'SwarmUI');
});

// ---------------------------------------------------------------------------
// R4: REQ-C3 の留保（トップレベル記録キー / 記録内のグラフ形の値）
// ---------------------------------------------------------------------------

test('R4: top-level invokeai_metadata and sui_image_params are records', () => {
    const invoke = ComfyUIParser.parsePlatformRecord({ prompt: 'invoke prompt', steps: 28, seed: 3 });
    assert.ok(invoke);
    const fromKey = ComfyUIParser.summarize({
        invokeai_metadata: { prompt: 'invoke prompt', negativePrompt: 'invoke negative', steps: 28 },
    });
    assert.equal(fromKey.primary, 'record');
    assert.deepEqual(fromKey.positive.map(entry => entry.text), ['invoke prompt']);

    const swarm = ComfyUIParser.summarize({
        sui_image_params: { prompt: 'swarm prompt', negativeprompt: 'swarm negative', seed: 7 },
    });
    assert.equal(swarm.primary, 'record');
    assert.deepEqual(swarm.positive.map(entry => entry.text), ['swarm prompt']);
});

test('R4: one graph-shaped value inside a record does not discard the record', () => {
    const record = ComfyUIParser.parsePlatformRecord({
        prompt: 'top level prompt',
        negativePrompt: 'top level negative',
        strayNode: { class_type: 'SomeNode', inputs: {} },
    });
    assert.ok(record, 'the record is still interpreted');
    assert.equal(record.positive, 'top level prompt');
});

test('R4: an API prompt (all top-level values are nodes) is still a graph, not a record', () => {
    assert.equal(ComfyUIParser.parsePlatformRecord({
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'x' } },
        '2': { class_type: 'KSampler', inputs: {} },
    }), null);
});

// ---------------------------------------------------------------------------
// R5: WebM の同名判定は大文字小文字を区別しない
// ---------------------------------------------------------------------------

test('R5: PROMPT and prompt are deduplicated', () => {
    const metadata = extractWebmVideoMetadata(webmFile([
        ['PROMPT', 'a fox under snow'],
        ['prompt', 'a second prompt line with words'],
        ['ENCODER', 'Lavf60.16.100'],
    ]), { inputComplete: true });
    const names = metadata['WebM Tags'].map(tag => tag.name.toLowerCase());
    assert.equal(names.filter(name => name === 'prompt').length, 1);
    // バケットは先勝ち（最初に書かれた PROMPT の大きさだけを残す）。昇格した
    // タグは値を名前付きフィールドへ移すため、どちらが残ったかは length で見る。
    const promptTag = metadata['WebM Tags'].find(tag => tag.name.toLowerCase() === 'prompt');
    assert.equal(promptTag.promoted, true);
    assert.equal(promptTag.length, 'a fox under snow'.length, 'the first tag is the one kept');
    // 名前付きフィールドは走査順の最後で上書きされる（現行の挙動を固定する）。
    assert.equal(metadata.prompt, 'a second prompt line with words');
});

// ---------------------------------------------------------------------------
// R6 / R7: S1 の到達可能性
// ---------------------------------------------------------------------------

test('R6: a text encoder linked into a dead branch is still reported as Unconnected', () => {
    const graph = {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'wired prompt' } },
        '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], seed: 1, steps: 20 } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        // 出力に繋がらない枝（ConditioningCombine はどこにも出力しない）。
        '4': { class_type: 'ConditioningCombine', inputs: { conditioning_1: ['5', 0], conditioning_2: ['1', 0] } },
        '5': { class_type: 'CLIPTextEncode', inputs: { text: 'dead branch prompt' } },
    };
    const summary = ComfyUIParser.summarize({ prompt: graph });
    assert.deepEqual(summary.positive.map(entry => entry.text), ['wired prompt']);
    assert.deepEqual(summary.unconnected.map(entry => entry.text), ['dead branch prompt']);
});

test('R7: without an output node only verified text carriers are scanned', () => {
    // 出力（Save/Preview/Sampler）が無いグラフ。以前は全ノードを到達扱いにしていた。
    const graph = {
        '1': { class_type: 'SomeProcessorNode', inputs: { text: 'generic text that is not a carrier' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'real prompt node' } },
    };
    const summary = ComfyUIParser.summarize({ prompt: graph });
    assert.deepEqual(summary.unconnected.map(entry => entry.text), ['real prompt node']);
});

test('R7: generic text guessing stays limited to nodes upstream of an output', () => {
    // 出力の下流に付いた未知ノードの text は拾わない（上流のみ）。
    const graph = {
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'real prompt' } },
        '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], seed: 1, steps: 20 } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        '4': { class_type: 'MysteryPostNode', inputs: { images: ['3', 0], text: 'downstream generic text' } },
    };
    const summary = ComfyUIParser.summarize({ prompt: graph });
    assert.equal(summary.unconnected.some(entry => entry.text.includes('downstream generic')), false);
});

// ---------------------------------------------------------------------------
// バッチ2: R3 / R11 / R12 / R13 / R14 / R16
// ---------------------------------------------------------------------------

test('R3: Software names attribution only when there is no generator evidence', () => {
    const ui = loadUiApi();
    assert.equal(typeof ui.attributionLabel, 'function');
    // 生成元の根拠があれば従来どおり。
    assert.equal(ui.attributionLabel({ parameters: 'a fox\nSteps: 20, Sampler: Euler a' }), 'Stable Diffusion WebUI');
    // 根拠が無いときだけ、能動な Software 名を使う。
    assert.equal(ui.attributionLabel({ Software: 'GIMP 2.10' }), 'GIMP 2.10');
    // UUID や版番号だけの Software は名乗らない（不活性）。
    assert.equal(ui.attributionLabel({ Software: '26.4' }), '');
    assert.equal(ui.attributionLabel({}), '');
});

test('R11: an old pending timer cannot clear a newer badge', () => {
    // 保留表示の見張りは、状態を引き取った時点で止める。後から始まった解析の
    // バッジを、古いタイマーが消さないための仕組み。
    const keeperStart = contentSource.indexOf('function takePendingAnalyzingBadge(img)');
    assert.ok(keeperStart > 0, 'takePendingAnalyzingBadge is present');
    const take = contentSource.slice(keeperStart, contentSource.indexOf('function adapterAnalysisPending(', keeperStart));
    assert.match(take, /state\.keeper\.stop\(\{ hide: false \}\)/, 'the timer is disarmed');
    assert.match(take, /imageAnalyzingBadgeStates\.delete\(img\)/, 'the pending state is removed');
    // 片付けでは見張りを止めてからバッジを消す（消した後に再表示しない）。
    const clearStart = contentSource.indexOf('function clearImageAnalyzingBadge(img, expectedRunId = null)');
    const clear = contentSource.slice(clearStart, contentSource.indexOf('const PENDING_BADGE_RECHECK_MS', clearStart));
    assert.match(clear, /state\.keeper\.stop\(\{ hide: false \}\)/);
    assert.match(clear, /removeAnalyzingBadge\(state\.badge\)/);
});

test('R12: the listing prime asks the keyset endpoint only', () => {
    // ページ引数のフォールバック（200 で空配列を返すことがある）は残さない。
    const prime = adaptersSource.slice(
        adaptersSource.indexOf('function mediaBoardPrimeListing()'),
        adaptersSource.indexOf('function mediaBoardPrimeListing()') + 4000
    );
    assert.equal(prime.includes('kind: \'page\''), false);
    assert.equal(prime.includes('request.kind === \'page\''), false);
    assert.match(prime, /\/keyset\?\$\{keyset\.toString\(\)\}/);
});

test('R13: revealResult stops at the modal boundary', () => {
    const start = uiSource.indexOf('const revealResult = () => {');
    const end = uiSource.indexOf('const revealAtTop = () => {', start);
    const block = uiSource.slice(start, end);
    assert.match(block, /ai-meta-modal/);
    assert.equal(/node !== document\.body && node !== document\.documentElement/.test(block), false);
});

test('R14: the direct-image badge no longer rewrites the parent position', () => {
    const start = badgeSource.indexOf('function attachBadgeToDirectImage');
    const block = badgeSource.slice(start, start + 1200);
    assert.equal(block.includes("parent.style.position = 'relative'"), false);
    assert.match(block, /badge\.style\.position = 'fixed';/);
});

test('R16: a missing classifier is reported once by the service worker', () => {
    assert.match(backgroundSource, /classifier-missing/);
});

// ---------------------------------------------------------------------------
// フィクスチャ用ヘルパー（WebM）
// ---------------------------------------------------------------------------

const utf8 = value => Buffer.from(value, 'utf8');
function ebmlId(hex) { return Buffer.from(hex, 'hex'); }
function ebmlSize(size) {
    for (let length = 1; length <= 8; length++) {
        const maxValue = 2 ** (7 * length) - 1;
        if (size >= maxValue) continue;
        const bytes = Buffer.alloc(length);
        let value = size;
        for (let index = length - 1; index >= 0; index--) {
            bytes[index] = value & 0xFF;
            value = Math.floor(value / 256);
        }
        bytes[0] |= 1 << (8 - length);
        return bytes;
    }
    throw new RangeError('test EBML size is too large');
}
function ebmlElement(id, payload) {
    const body = Buffer.from(payload);
    return Buffer.concat([ebmlId(id), ebmlSize(body.length), body]);
}
function simpleTag(name, value) {
    return ebmlElement('67c8', Buffer.concat([
        ebmlElement('45a3', utf8(name)),
        ebmlElement('4487', utf8(value)),
    ]));
}
function webmFile(tagEntries) {
    const tags = ebmlElement('1254c367', Buffer.concat(
        tagEntries.map(([name, value]) => ebmlElement('7373', simpleTag(name, value)))
    ));
    const payload = Buffer.concat([ebmlElement('1549a966', Buffer.alloc(0)), tags]);
    return Buffer.concat([
        ebmlElement('1a45dfa3', ebmlElement('4282', utf8('webm'))),
        Buffer.concat([ebmlId('18538067'), ebmlSize(payload.length), payload]),
    ]);
}
