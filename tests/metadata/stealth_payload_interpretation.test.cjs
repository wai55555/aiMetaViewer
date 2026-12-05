/*
 * 画素 LSB の Stealth ペイロードの解釈と、Level 2 のバッジ判定。
 *
 * テキストチャンクが来歴だけ（Software／Comment）で、Stealth が完全復号でき、
 * 中身が A1111 形式の完全な記録、という画像がある。本文が読めている以上、
 * 表示シグナルあり（View Metadata）として扱い、セクションも通常の担体と同じに
 * 組む必要がある。部分復号・復号不能・署名だけの候補は従来どおり DEBUG。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const {
    loadScannerContext,
    exactArrayBuffer,
    makePng,
    textChunk,
} = require('./phase3_helpers.cjs');

const REPO = path.resolve(__dirname, '../..');
const ComfyUIParser = require('../../extension/comfyui_parser.js');
const MetadataClassifier = require('../../extension/metadata_classifier.js');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
const badgeSource = fs.readFileSync(path.join(REPO, 'extension/badge_controller.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(REPO, 'extension/content.js'), 'utf8');

const A1111 = [
    'a fox under snow, cinematic',
    'Negative prompt: lowres, blurry',
    'Steps: 28, Sampler: Euler a, CFG scale: 6, Seed: 1234, Size: 832x1216, Model: animagineXL',
].join('\n');
const NOVELAI = JSON.stringify({
    model_name: 'NovelAI Diffusion V5',
    signed_hash: 'ngqCWNg1sZTAqv5Dyrrb0udDy/zErfXFedMRmLJPqMjmvL/vv2P3cSrHHjz0GTDsoH0N4tQuLjWvFjUZqMtTBg==',
    prompt: 'template positive',
    uc: 'template negative',
    steps: 28,
    seed: 1340544725,
    scale: 6,
    v4_prompt: { caption: { base_caption: 'v4 positive', char_captions: [] } },
    v4_negative_prompt: { caption: { base_caption: 'v4 negative' } },
});
const COMFY = JSON.stringify({
    '1': { class_type: 'CLIPTextEncode', inputs: { text: 'graph positive' } },
    '2': { class_type: 'KSampler', inputs: { seed: 1, steps: 20, cfg: 7, positive: ['1', 0] } },
    '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
});

/** セクション ID の並び。出所の注記と実チャンクの生ダンプは比較から外す。 */
function sectionIds(sections) {
    return Array.from(sections, section => section.id)
        .filter(id => id !== 'stealthOrigin' && id !== 'textChunks');
}

function loadUi() {
    const context = { window: { ComfyUIParser, MetadataClassifier }, console };
    vm.runInNewContext(uiSource, context);
    return context.window;
}

function loadBadge(settings) {
    const context = {
        console,
        Map, Set, WeakMap, WeakSet, Promise, JSON, Math, Object, Array,
        String, Number, Boolean, RegExp, Error, Date, Uint8Array, ArrayBuffer,
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        IntersectionObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
        chrome: {
            runtime: { onMessage: { addListener: () => {} }, sendMessage: () => {}, lastError: null },
            storage: {
                local: { get: () => {}, set: () => {} },
                sync: { get: () => {}, set: () => {} },
                onChanged: { addListener: () => {} },
            },
        },
        document: {
            body: { appendChild() {}, removeChild() {} },
            addEventListener: () => {},
            removeEventListener: () => {},
            createElement: () => ({
                classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
                style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, appendChild() {},
            }),
            documentElement: { style: {} },
        },
        MetadataClassifier,
        navigator: { userAgent: 'node' },
        location: { hostname: 'chan.sankakucomplex.com' },
        settings,
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(badgeSource, context, { filename: 'badge_controller.js' });
    return context;
}

function badgeLabel(metadata) {
    const context = loadBadge({ debugForceFullFetch: true });
    const badge = { textContent: '', title: '', dataset: {}, _metadata: metadata };
    context.applyDebugBadgeLabel(badge);
    return badge.textContent;
}

/* ------------------------------------------------------ REQ-S1: 解釈 */

test('a fully decoded stealth payload is read like any other carrier', () => {
    const ui = loadUi();
    for (const [payload, generator] of [
        [A1111, 'Stable Diffusion WebUI'],
        [NOVELAI, 'NovelAI V5'],
        [COMFY, 'ComfyUI'],
    ]) {
        const viaCarrier = sectionIds(ui.buildSections({ parameters: payload }));
        const viaStealth = sectionIds(ui.buildSections({ 'Stealth PNG Info (Alpha)': payload }));
        assert.deepEqual(viaStealth, viaCarrier, `${generator}: same sections as the parameters carrier`);
        assert.equal(ui.detectGenerator({ 'Stealth PNG Info (Alpha)': payload }), generator);
    }

    // A1111 の本文は正・負・設定に分かれる。
    const sections = ui.buildSections({ 'Stealth PNG Info (Alpha)': A1111 });
    const positive = sections.find(section => section.id === 'positive');
    const negative = sections.find(section => section.id === 'negative');
    const settings = sections.find(section => section.id === 'genSettings');
    assert.equal(positive.text, 'a fox under snow, cinematic');
    assert.equal(negative.text, 'lowres, blurry');
    assert.match(settings.text, /Steps: 28/);
});

test('an uninterpretable stealth payload stays raw text', () => {
    const ui = loadUi();
    const sections = ui.buildSections({ 'Stealth PNG Info (Alpha)': 'not a record at all' });
    assert.equal(sections.some(section => section.id === 'positive'), false, 'no prompt is invented');
    assert.equal(sections.some(section => section.id === 'other'), true, 'shown as a raw section');
    assert.equal(ui.detectGenerator({ 'Stealth PNG Info (Alpha)': 'not a record at all' }), '');
});

test('partial and undecodable payloads are not treated as records', () => {
    const ui = loadUi();
    for (const key of ['Stealth PNG Info (Alpha) · partial', 'Stealth PNG Info (Alpha) · undecodable']) {
        const metadata = { Software: 'ezgif.com', Comment: 'edited', [key]: A1111 };
        assert.equal(MetadataClassifier.hasDisplaySignal(metadata), false, key);
        assert.equal(ui.buildSections(metadata).some(section => section.id === 'positive'), false, key);
        assert.equal(ui.detectGenerator(metadata), '');
    }
});

/* -------------------------------------- REQ-S2: Level 2 のバッジ判定 */

/** 来歴だけのテキストチャンク＋画素 LSB の Stealth（Alpha／gzip）。 */
function stealthImage({ payload = A1111, state = 'full' } = {}) {
    const context = loadScannerContext();
    const width = 64;
    const height = 64;
    const bytesPerPixel = 4;
    const rowBytes = width * bytesPerPixel;
    const raw = Buffer.alloc(height * (rowBytes + 1));
    const body = state === 'full'
        ? zlib.gzipSync(Buffer.from(payload, 'utf8'))
        // 途中で壊した圧縮データ（部分復号・復号不能の再現）。
        : Buffer.concat([zlib.gzipSync(Buffer.from(payload, 'utf8')).subarray(0, 10), Buffer.from([0xff, 0xff, 0xff, 0xff])]);
    const signature = Buffer.from('stealth_pngcomp', 'ascii');
    const header = Buffer.alloc(signature.length + 4);
    signature.copy(header, 0);
    header.writeUInt32BE(body.length * 8, signature.length);
    const full = Buffer.concat([header, body]);
    for (let bit = 0; bit < full.length * 8; bit += 1) {
        const value = (full[bit >>> 3] >>> (7 - (bit & 7))) & 1;
        const x = Math.floor(bit / height);
        const y = bit % height;
        if (x >= width) break;
        raw[y * (rowBytes + 1) + 1 + x * bytesPerPixel + (bytesPerPixel - 1)] |= value;
    }
    const png = makePng(context, {
        width,
        height,
        colorType: 6,
        idat: zlib.deflateSync(raw),
        beforeIdat: [
            textChunk(context, 'Software', 'ezgif.com'),
            textChunk(context, 'Comment', 'edited with an online tool'),
        ],
    });
    return { context, png };
}

test('a Level 2 scan of the reported shape produces a View Metadata badge', () => {
    const { context, png } = stealthImage();
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        debugAllDetections: true,
        salvage: true,
    });
    const metadata = result.metadata || {};
    const stealthKey = Object.keys(metadata).find(key => key.startsWith('Stealth PNG Info'));
    assert.ok(stealthKey, 'the decoded payload is part of the scan result');
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), true, 'it counts as a display signal');
    assert.equal(badgeLabel(metadata), 'View Metadata');
});

test('a signature-only candidate keeps the DEBUG label', () => {
    const metadata = { Software: 'ezgif.com', Comment: 'edited' };
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), false);
    assert.equal(badgeLabel(metadata), 'DEBUG');
});

test('a partial or undecodable payload keeps the DEBUG label', () => {
    const { context, png } = stealthImage({ state: 'broken' });
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        debugAllDetections: true,
        salvage: true,
    });
    const metadata = result.metadata || {};
    const stealthKey = Object.keys(metadata).find(key => key.startsWith('Stealth PNG Info'));
    assert.ok(stealthKey, 'the unreadable payload is still reported');
    assert.match(stealthKey, /partial|undecodable/);
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), false);
    assert.equal(badgeLabel(metadata), 'DEBUG');
});

test('the normal path keeps its baseline result', () => {
    const { context, png } = stealthImage();
    const result = context.scanPngMetadataBuffer(exactArrayBuffer(png), {});
    const metadata = result.metadata || {};
    assert.equal(Object.keys(metadata).some(key => key.startsWith('Stealth PNG Info')), false, 'no full decode without Level 2');
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), false);
});

/* --------------------------- 全文復号の結果がバッジの材料になっているか */

test('the decoded payload is part of the metadata the badge is judged on', () => {
    // バッジの表示可否は metadata の `Stealth PNG Info ...` を見て決まる。
    // 全文復号の結果は、Level 2 の走査ではスキャナがこのキーとして metadata に
    // 載せる（応答の `stealth` だけに入ることはない）。
    const { context, png } = stealthImage();
    const metadata = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        debugAllDetections: true,
        salvage: true,
    }).metadata || {};
    assert.equal(Object.keys(metadata).some(key => key.startsWith('Stealth PNG Info')), true);
    assert.equal(badgeLabel(metadata), 'View Metadata');
});

test('a ComfyUI graph carried only by stealth is not dumped twice', () => {
    const ui = loadUi();
    const sections = ui.buildSections({ 'Stealth PNG Info (Alpha)': COMFY, Software: 'ezgif.com' });
    const other = sections.find(section => section.id === 'other');
    assert.ok(other, 'the raw carrier section exists');
    // 注入した `parameters` は生ダンプに出さない（同じ本文の二重表示になる）。
    assert.equal(other.text.includes('"parameters"'), false);
    // 担体そのもの（Stealth の鍵）は 1 回だけ残る。
    assert.equal(other.text.includes('Stealth PNG Info'), true);
    assert.equal((other.text.match(/class_type/g) || []).length, 3, 'one copy of the three-node graph');

    // 元から `parameters` がある画像の表示は変えない。
    const withParameters = ui.buildSections({ parameters: 'a fox\nSteps: 20, Sampler: Euler a' });
    assert.deepEqual(Array.from(withParameters, section => section.id), ['positive', 'genSettings']);
    const comfyWithParameters = ui.buildSections({
        prompt: COMFY,
        parameters: 'legacy text',
    });
    const rawOther = comfyWithParameters.find(section => section.id === 'other');
    assert.ok(rawOther && rawOther.text.includes('"parameters"'), 'an existing parameters value is kept');
});

/* ------------------- REQ-S4: チャンク集合（値が文字列だけの JSON）の展開 */

const STEALTH_CHUNK_SET = (values) => JSON.stringify(values);

test('a chunk-set payload is expanded and interpreted like real text chunks', () => {
    const ui = loadUi();
    const novelAiSet = STEALTH_CHUNK_SET({
        Description: 'a cat on a windowsill',
        Software: 'NovelAI',
        Source: 'NovelAI Diffusion V5',
        'Generation time': '2024-01-01',
        Comment: NOVELAI,
    });
    const throughChunk = ui.buildSections({
        Software: 'ezgif.com',
        Comment: 'edited with an online tool',
        'Stealth PNG Info (Alpha)': novelAiSet,
    });
    // 通常の NovelAI チャンク（Comment 担体）と同じセクションになる。
    const throughComment = ui.buildSections({ Comment: NOVELAI, Description: 'a cat on a windowsill' });
    assert.deepEqual(sectionIds(throughChunk), sectionIds(throughComment));
    assert.equal(ui.detectGenerator({ 'Stealth PNG Info (Alpha)': novelAiSet }), 'NovelAI V5');
    // 本文も通常の NovelAI チャンク（Comment 担体）と一致する。
    const positive = throughChunk.find(section => section.id === 'positive');
    const expected = throughComment.find(section => section.id === 'positive');
    assert.equal(positive.text, expected.text);
    assert.equal(positive.text.length > 0, true);
});

test('a chunk-set payload carrying parameters is read as the A1111 carrier', () => {
    const ui = loadUi();
    const parametersSet = STEALTH_CHUNK_SET({
        parameters: A1111,
        Software: 'ezgif.com',
        Source: 'edited',
    });
    const throughChunk = ui.buildSections({ 'Stealth PNG Info (Alpha)': parametersSet });
    const throughCarrier = ui.buildSections({ parameters: A1111 });
    assert.deepEqual(sectionIds(throughChunk), sectionIds(throughCarrier));
    assert.equal(ui.detectGenerator({ 'Stealth PNG Info (Alpha)': parametersSet }), 'Stable Diffusion WebUI');
});

test('a provenance-only chunk set does not establish a display', () => {
    const metadata = {
        Software: 'ezgif.com',
        'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({
            Software: 'ezgif.com',
            Source: 'ezgif',
            Comment: 'edited with an online tool',
        }),
    };
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), false);
    assert.equal(badgeLabel(metadata), 'DEBUG');
    const ui = loadUi();
    assert.equal(ui.detectGenerator(metadata), '');
    // 従来どおり、生テキストのセクションだけ。
    assert.deepEqual(sectionIds(ui.buildSections(metadata)), ['other']);
});

test('a Level 2 scan of the chunk-set shape produces a View Metadata badge', () => {
    const chunkSet = STEALTH_CHUNK_SET({
        Description: 'a cat',
        Software: 'NovelAI',
        Comment: NOVELAI,
    });
    const { context, png } = stealthImage({ payload: chunkSet });
    const metadata = context.scanPngMetadataBuffer(exactArrayBuffer(png), {
        debugAllDetections: true,
        salvage: true,
    }).metadata || {};
    assert.equal(Object.keys(metadata).some(key => key.startsWith('Stealth PNG Info')), true);
    assert.equal(MetadataClassifier.hasDisplaySignal(metadata), true);
    assert.equal(badgeLabel(metadata), 'View Metadata');
});

test('other JSON shapes are left to their existing paths', () => {
    // グラフ（値がオブジェクト）はチャンク集合ではない。
    assert.equal(MetadataClassifier.hasDisplaySignal({ 'Stealth PNG Info (Alpha)': COMFY }), true);
    const ui = loadUi();
    assert.equal(ui.detectGenerator({ 'Stealth PNG Info (Alpha)': COMFY }), 'ComfyUI');
    // 展開は 1 段まで（集合の中にもう 1 段あっても追わない）。
    const nested = STEALTH_CHUNK_SET({ Comment: STEALTH_CHUNK_SET({ Comment: NOVELAI }) });
    assert.equal(MetadataClassifier.hasDisplaySignal({ 'Stealth PNG Info (Alpha)': nested }), false);
});

/* --------------------------- Stealth 由来であることが分かる表示 */

test('a record decoded from stealth is marked as such in the modal', () => {
    const ui = loadUi();
    // A1111 本文・NovelAI JSON・チャンク集合のいずれでも、出所の注記が付く。
    for (const payload of [A1111, NOVELAI, STEALTH_CHUNK_SET({ Comment: NOVELAI })]) {
        const sections = ui.buildSections({ 'Stealth PNG Info (Alpha)': payload });
        const note = sections.find(section => section.id === 'stealthOrigin');
        assert.ok(note, 'the origin note is present');
        assert.match(note.text, /Stealth PNG Info \(Alpha\)/);
        assert.equal(note.editable, false);
    }

    // 通常の担体（テキストチャンク）から組んだ場合は付かない。
    for (const metadata of [
        { parameters: A1111 },
        { Comment: NOVELAI },
        // parameters が本物の記録を持つ画像では、表示の出所は Stealth ではない。
        { parameters: A1111, 'Stealth PNG Info (Alpha)': A1111 },
        // 解釈できない本文は生テキストのまま（注記を付けない）。
        { 'Stealth PNG Info (Alpha)': 'not a record at all' },
    ]) {
        const sections = ui.buildSections(metadata);
        assert.equal(sections.some(section => section.id === 'stealthOrigin'), false, JSON.stringify(Object.keys(metadata)));
    }
});

test('the modal header carries a stealth marker only for stealth records', () => {
    assert.match(uiSource, /class="?ai-meta-stealth-chip"?|className = 'ai-meta-stealth-chip'/);
    assert.match(uiSource, /const stealthKeyForTitle = displayPlan && displayPlan\.origin !== 'real' \? displayPlan\.key : '';/);
    assert.match(uiSource, /chip\.title = `Decoded from the PNG pixel LSBs \(\$\{stealthKeyForTitle\}\)`;/);
    const css = fs.readFileSync(path.join(REPO, 'extension/ui.css'), 'utf8');
    assert.match(css, /\.ai-meta-stealth-chip \{/);
});

test('the stealth marker follows the source the modal actually displays', () => {
    const ui = loadUi();
    const marked = metadata => ui.buildSections(metadata).some(section => section.id === 'stealthOrigin');
    // 見出しのチップも同じ決定（displayPlan）だけを見る。
    assert.match(uiSource, /const stealthKeyForTitle = displayPlan && displayPlan\.origin !== 'real' \? displayPlan\.key : '';/);

    // 記録形の JSON でも、Comment／Description が表示に使われるなら Stealth 由来ではない。
    assert.equal(marked({ Comment: NOVELAI, 'Stealth PNG Info (Alpha)': NOVELAI }), false);
    assert.equal(marked({ Description: 'desc text', 'Stealth PNG Info (Alpha)': NOVELAI }), false);

    // Stealth だけで記録を組む場合は従来どおり。
    assert.equal(marked({ 'Stealth PNG Info (Alpha)': NOVELAI }), true);

    // A1111 本文は parameters 担体として最初に読まれるので Stealth 由来。
    assert.equal(marked({ Comment: 'edited online', 'Stealth PNG Info (Alpha)': A1111 }), true);
    // グラフは ComfyUI 経路へ回るので Stealth 由来。
    assert.equal(marked({ Comment: 'edited online', 'Stealth PNG Info (Alpha)': COMFY }), true);
    // チャンク集合の表示は変わらない。
    assert.equal(marked({ 'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({ Comment: NOVELAI }) }), true);
});

test('expanding a chunk set keeps the real text chunks visible', () => {
    const ui = loadUi();
    const set = STEALTH_CHUNK_SET({
        Description: 'a cat',
        Software: 'NovelAI',
        Source: 'NovelAI Diffusion V5',
        Comment: NOVELAI,
    });
    const metadata = {
        Software: 'ezgif.com',
        Comment: 'edited with an online tool',
        parameters: 'legacy text',
        'Stealth PNG Info (Alpha)': set,
    };
    const sections = ui.buildSections(metadata);
    // 展開した集合の記録は通常どおり組まれる。
    assert.equal(sectionIds(sections).includes('positive'), true);
    // 表示を担うのは実チャンクの `parameters` なので、帰属もそちらに合わせる
    // （集合の Comment で名乗らない）。
    assert.equal(ui.detectGenerator(metadata), '');
    // 実チャンクは生の内容として残る。
    const chunks = sections.find(section => section.id === 'textChunks');
    assert.ok(chunks, 'the real chunks are kept');
    assert.match(chunks.text, /ezgif\.com/);
    assert.match(chunks.text, /edited with an online tool/);
    assert.match(chunks.text, /legacy text/);
    // Stealth の鍵そのものは生ダンプに混ぜない。
    assert.equal(chunks.text.includes('Stealth PNG Info'), false);

    // 集合に無い実チャンクも解釈に参加する（グラフがあれば ComfyUI 経路）。
    const withGraph = { prompt: COMFY, 'Stealth PNG Info (Alpha)': set };
    assert.equal(ui.buildSections(withGraph).some(section => section.id === 'comfySummaryPositive'), true);
    assert.equal(ui.detectGenerator(withGraph), 'ComfyUI');

    // 実チャンクが無い画像は表示が変わらない。
    assert.equal(
        ui.buildSections({ 'Stealth PNG Info (Alpha)': set }).some(section => section.id === 'textChunks'),
        false
    );
    // 実チャンクと集合が同じ内容なら、重複するセクションは出さない。
    const same = { Software: 'NovelAI', 'Stealth PNG Info (Alpha)': set };
    assert.equal(ui.buildSections(same).some(section => section.id === 'textChunks'), false);
});

test('a real parameters carrier keeps the stealth marker off the chunk-set record', () => {
    const ui = loadUi();
    const marked = metadata => ui.buildSections(metadata).some(section => section.id === 'stealthOrigin');
    // 集合に parameters が無く、本物の parameters が表示を担う場合は印を出さない。
    const setWithoutParameters = STEALTH_CHUNK_SET({ Comment: NOVELAI });
    const withRealParameters = { parameters: A1111, 'Stealth PNG Info (Alpha)': setWithoutParameters };
    assert.equal(marked(withRealParameters), false);
    // 表示は本物の parameters 由来のまま。
    const sections = ui.buildSections(withRealParameters);
    assert.equal(sections.find(section => section.id === 'positive').text, 'a fox under snow, cinematic');
    assert.equal(ui.detectGenerator(withRealParameters), 'Stable Diffusion WebUI');

    // 本物のグラフが表示を担う場合も印を出さない。
    assert.equal(marked({ prompt: COMFY, 'Stealth PNG Info (Alpha)': setWithoutParameters }), false);
    assert.equal(ui.detectGenerator({ prompt: COMFY, 'Stealth PNG Info (Alpha)': setWithoutParameters }), 'ComfyUI');

    // 集合だけから表示を組む場合は従来どおり印を出す。
    assert.equal(marked({ 'Stealth PNG Info (Alpha)': setWithoutParameters }), true);
    // 集合が parameters を持ち、それが表示に使われる場合は印を出す。
    assert.equal(marked({ parameters: A1111, 'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({ parameters: A1111 }) }), true);
    assert.equal(marked({ 'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({ parameters: A1111 }) }), true);
});

test('real Comment or Description keeps the marker off a chunk-set payload', () => {
    const ui = loadUi();
    const marked = metadata => ui.buildSections(metadata).some(section => section.id === 'stealthOrigin');

    // 実 Comment が V5 記録（actual_prompts あり）で、集合が Comment を持たない。
    // 表示は実 Comment の actual_prompts が担うので、印は出さない。
    const v5 = JSON.stringify({
        model_name: 'NovelAI Diffusion V5',
        signed_hash: 'hash',
        prompt: 'template',
        uc: 'template negative',
        steps: 28,
        seed: 5,
        actual_prompts: { positive: 'used positive', negative: 'used negative' },
    });
    const setWithoutComment = STEALTH_CHUNK_SET({
        Software: 'NovelAI',
        Source: 'NovelAI Diffusion V5',
        prompt: A1111,
    });
    const realCommentRecord = { Comment: v5, 'Stealth PNG Info (Alpha)': setWithoutComment };
    assert.equal(marked(realCommentRecord), false);
    assert.equal(
        ui.buildSections(realCommentRecord).find(section => section.id === 'positive').text,
        'used positive'
    );

    // 実 Description が正文を持ち、集合の Comment が actual_prompts の無い V4 記録。
    // 表示は実 Description が担うので、印は出さない。
    const v4 = JSON.stringify({
        model_name: 'NovelAI Diffusion V4',
        prompt: 'template',
        uc: 'template negative',
        steps: 28,
        seed: 5,
        v4_prompt: { caption: { base_caption: 'v4 caption' } },
    });
    const setWithV4 = STEALTH_CHUNK_SET({ Software: 'NovelAI', Comment: v4 });
    const realDescription = { Description: 'description text', 'Stealth PNG Info (Alpha)': setWithV4 };
    assert.equal(marked(realDescription), false);
    assert.equal(
        ui.buildSections(realDescription).find(section => section.id === 'positive').text,
        'description text'
    );

    // 集合の Comment が actual_prompts を持つなら、表示は集合側なので印を出す。
    const setWithV5 = STEALTH_CHUNK_SET({ Comment: v5 });
    assert.equal(marked({ Description: 'description text', 'Stealth PNG Info (Alpha)': setWithV5 }), true);
});

test('graph carriers are weighed in the order the modal reads them', () => {
    const ui = loadUi();
    const marked = metadata => ui.buildSections(metadata).some(section => section.id === 'stealthOrigin');
    const apiGraph = JSON.stringify({
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'real positive' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'real negative' } },
        '3': { class_type: 'KSampler', inputs: { seed: 1, steps: 20, cfg: 7, positive: ['1', 0], negative: ['2', 0] } },
        '4': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    });
    const workflowGraph = JSON.stringify({ nodes: [{ id: 1, type: 'KSampler', widgets_values: [1, 20] }], links: [] });

    // 実 prompt のグラフが表示を担う（集合は workflow を持つ）→ 印を出さない。
    const realPrompt = { prompt: apiGraph, 'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({ workflow: workflowGraph, Software: 'NovelAI' }) };
    assert.equal(marked(realPrompt), false);
    assert.equal(ui.buildSections(realPrompt).some(section => section.id === 'comfySummaryPositive'), true);

    // 逆方向（実 workflow ＋ 集合 prompt）は集合のグラフが表示を担うので印を出す。
    const setPrompt = { workflow: workflowGraph, 'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({ prompt: apiGraph, Software: 'NovelAI' }) };
    assert.equal(marked(setPrompt), true);

    // 集合だけがグラフを持つ場合も従来どおり（プロンプトを持つグラフ）。
    assert.equal(marked({ 'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({ workflow: apiGraph }) }), true);
    // 実チャンクだけがグラフを持ち、集合が記録を持たない場合は展開されない（従来どおり）。
    assert.equal(marked({ prompt: apiGraph, 'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({ Software: 'NovelAI' }) }), false);
});

test('the marker follows the graph carrier the summary actually picked', () => {
    const ui = loadUi();
    const marked = metadata => ui.buildSections(metadata).some(section => section.id === 'stealthOrigin');
    const singleSide = JSON.stringify({
        '1': { class_type: 'CLIPTextEncode', inputs: { text: 'single positive' } },
        '2': { class_type: 'KSampler', inputs: { seed: 1, steps: 20, cfg: 7, positive: ['1', 0] } },
        '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
    });
    const pair = JSON.stringify({
        '10': { class_type: 'CLIPTextEncode', inputs: { text: 'set positive' } },
        '11': { class_type: 'CLIPTextEncode', inputs: { text: 'set negative' } },
        '12': { class_type: 'KSampler', inputs: { seed: 1, positive: ['10', 0], negative: ['11', 0] } },
    });

    // 先順位の実 prompt は片側だけ。ペアを持つ集合側の workflow が表示を担う。
    const metadata = { prompt: singleSide, 'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({ workflow: pair, Software: 'NovelAI' }) };
    assert.equal(marked(metadata), true);
    const positive = ui.buildSections(metadata).find(section => section.id === 'comfySummaryPositive');
    assert.equal(positive.children[0].text, 'set positive');

    // 逆に、実 prompt がペアを持てばそちらが表示を担い、印は出さない。
    const realPair = { prompt: pair, 'Stealth PNG Info (Alpha)': STEALTH_CHUNK_SET({ workflow: singleSide, Software: 'NovelAI' }) };
    assert.equal(marked(realPair), false);
    assert.equal(ui.buildSections(realPair).find(section => section.id === 'comfySummaryPositive').children[0].text, 'set positive');
});

test('the marker decision does not re-analyse graphs on ordinary images', () => {
    const ui = loadUi();
    let summarizeCalls = 0;
    const original = ComfyUIParser.summarize;
    const spyContext = { window: { ComfyUIParser, MetadataClassifier }, console };
    spyContext.window.ComfyUIParser = { ...ComfyUIParser, summarize: (...args) => { summarizeCalls += 1; return original(...args); } };
    vm.runInNewContext(uiSource, spyContext);
    const spied = spyContext.window;
    // Stealth の無い通常画像（A1111 と来歴のみ）ではグラフ解析を呼ばない。
    spied.buildSections({ parameters: 'a fox\nSteps: 20, Sampler: Euler a' });
    spied.buildSections({ Software: 'ezgif.com', Comment: 'edited' });
    assert.equal(summarizeCalls, 0);
});
