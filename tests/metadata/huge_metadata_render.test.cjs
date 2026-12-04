/*
 * 巨大メタデータの描画上限（文書2）の回帰テスト。
 *
 * 対象:
 *   3.1 セクション描画の上限（65,536 文字）と注記
 *   3.2 空白なし長大トークンの表示省略（2,000 文字）
 *   3.3 コピー／保存が描画済み DOM ではなく元データを使うこと
 *   3.4 raw 系セクションの折り返し（white-space: pre）
 *   3.5 上限未満は描画結果が変わらないこと
 *
 * 実サンプル相当（テキスト総量 約 842KB / workflow 777,873 文字 /
 * 87,739 文字の Base64 トークン）を組み立てて検証する。
 * jsdom は使わない（このリポジトリのファイルシステムでは読み込みが重い）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
const uiCss = fs.readFileSync(path.join(REPO, 'extension/ui.css'), 'utf8');
const MetadataClassifier = require('../../extension/metadata_classifier.js');
const ComfyUIParser = require('../../extension/comfyui_parser.js');

// ---------------------------------------------------------------------------
// 最小 DOM スタブ
// ---------------------------------------------------------------------------

class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...names) { names.forEach(name => name && this.set.add(name)); }
    remove(...names) { names.forEach(name => this.set.delete(name)); }
    contains(name) { return this.set.has(name); }
    toggle(name) {
        if (this.set.has(name)) { this.set.delete(name); return false; }
        this.set.add(name);
        return true;
    }
}

class FakeNode {
    constructor(tag) {
        this.tagName = String(tag).toUpperCase();
        this.nodeType = 1;
        this.children = [];
        this.classList = new FakeClassList();
        this.style = {};
        this.dataset = {};
        this.attributes = {};
        this.parentNode = null;
        this.listeners = new Map();
        this._text = '';
        this._className = '';
        this.disabled = false;
        this.onclick = null;
        this.contentEditable = 'inherit';
        this.scrollTop = 0;
        this._scrollHeight = 0;
        this._clientHeight = 0;
    }
    set className(value) {
        this._className = String(value);
        this.classList = new FakeClassList();
        this.classList.add(...String(value).split(/\s+/));
    }
    get className() { return this._className; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    get innerText() { return this.textContent; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; }
    hasAttribute(name) { return name in this.attributes; }
    addEventListener(type, handler) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(handler);
    }
    removeEventListener(type, handler) {
        const list = this.listeners.get(type) || [];
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
    }
    dispatch(type, event = {}) {
        for (const handler of this.listeners.get(type) || []) handler(event);
    }
    get firstChild() { return this.children.length > 0 ? this.children[0] : null; }
    get isConnected() { return this._connected === true || Boolean(this.parentNode); }
    get scrollHeight() { return this._scrollHeight; }
    get clientHeight() { return this._clientHeight; }
    _detach(node) {
        if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
            node.parentNode.removeChild(node);
        }
        return node;
    }
    appendChild(node) { this._detach(node); node.parentNode = this; this.children.push(node); return node; }
    insertBefore(node, reference) {
        this._detach(node);
        const index = this.children.indexOf(reference);
        node.parentNode = this;
        this.children.splice(index < 0 ? this.children.length : index, 0, node);
        return node;
    }
    removeChild(node) {
        const index = this.children.indexOf(node);
        if (index >= 0) this.children.splice(index, 1);
        node.parentNode = null;
        return node;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    click() {
        const event = { stopPropagation() {}, preventDefault() {} };
        if (typeof this.onclick === 'function') this.onclick(event);
        this.dispatch('click', event);
    }
    _walk(out = []) {
        out.push(this);
        this.children.forEach(child => child._walk(out));
        return out;
    }
    _matchesSimple(part) {
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        if (part.startsWith('[')) return this.hasAttribute(part.slice(1, -1));
        return this.tagName === part.toUpperCase();
    }
    _matches(selector) {
        // `.class` / `TAG` / `[attr]` と、1段の `:not(...)` だけを解釈する。
        const notMatch = selector.match(/:not\(([^)]*)\)/);
        if (notMatch && this._matchesSimple(notMatch[1].trim())) return false;
        const base = selector.replace(/:not\([^)]*\)/, '').trim();
        if (!base) return true;
        return base.split(/\s+/).every(part => this._matchesSimple(part));
    }
    querySelector(selector) {
        return this._walk().slice(1).find(node => node._matches(selector)) || null;
    }
    querySelectorAll(selector) {
        return this._walk().slice(1).filter(node => node._matches(selector));
    }
    closest() { return this.parentNode; }
}

function createDocument() {
    const body = new FakeNode('body');
    body._connected = true;
    const appended = [];
    const document = {
        body,
        documentElement: body,
        readyState: 'complete',
        createElement: tag => new FakeNode(tag),
        createElementNS: (namespace, tag) => new FakeNode(tag),
        createTextNode: text => {
            const node = new FakeNode('#text');
            node.nodeType = 3;
            node.textContent = String(text);
            return node;
        },
        getElementById: id => appended.find(node => node.id === id) || null,
        querySelector: selector => body.querySelector(selector),
        addEventListener: () => {},
        removeEventListener: () => {},
    };
    const originalAppend = body.appendChild.bind(body);
    body.appendChild = node => {
        const result = originalAppend(node);
        if (node.id) appended.push(node);
        return result;
    };
    return document;
}

/**
 * ui.js をスタブ上で読み込み、クリップボードへ渡された文字列を記録する。
 */
function loadUi(handlers = {}, { settings = {}, writes = [] } = {}) {
    const clipboard = [];
    const dispatch = [];
    const document = createDocument();
    const context = {
        console,
        setTimeout,
        clearTimeout,
        Promise,
        Map,
        Set,
        Object,
        Array,
        String,
        Number,
        Boolean,
        JSON,
        RegExp,
        Error,
        Date,
        Math,
        parseInt,
        parseFloat,
        document,
        navigator: { clipboard: { writeText: async text => { clipboard.push(text); } } },
        chrome: {
            runtime: {
                lastError: undefined,
                sendMessage(message, callback) {
                    dispatch.push(message);
                    const handler = handlers[message.action];
                    const response = handler ? handler(message) : { success: false };
                    if (typeof callback === 'function') setTimeout(() => callback(response), 0);
                },
            },
        },
    };
    context.window = context;
    context.MetadataClassifier = MetadataClassifier;
    context.ComfyUIParser = ComfyUIParser;
    context.settings = settings;
    // メタデータ書き戻し（Update & Download）の送信先。
    context.browserAPI = {
        runtime: {
            sendMessage: async message => {
                writes.push(message);
                return { success: true };
            },
        },
    };
    context.window.confirm = () => true;
    vm.createContext(context);
    vm.runInContext(uiSource, context, { filename: 'ui.js' });
    return { context, document, clipboard, dispatch, writes, body: document.body };
}

// ---------------------------------------------------------------------------
// フィクスチャ（実サンプル相当）
// ---------------------------------------------------------------------------

/** 空白のない Base64 風トークン（埋め込み JPEG）。 */
function base64Token(length) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let value = '/9j/4AAQSkZJRgABAQAAAQABAAD';
    for (let index = value.length; index < length; index += 1) {
        value += alphabet[(index * 7 + 11) % alphabet.length];
    }
    return value.slice(0, length);
}

/** 約 800KB の workflow（1行 87,739 文字の Base64 を含む）。 */
function hugeWorkflowText() {
    const nodes = [];
    // 1ノードあたり約 2KB の詰め物を入れ、テキスト総量を実サンプル相当
    // （約 800KB）まで増やす。ノード数は抑えてテストを軽く保つ。
    const filler = 'node payload '.repeat(160);
    for (let index = 0; index < 380; index += 1) {
        const values = index === 7
            ? [`${base64Token(1000)}`, base64Token(87739)]
            : [`prompt-${index}`, index, `value-${index}`, { nested: `node-${index}` }, filler];
        nodes.push({
            id: index,
            type: index % 13 === 0 ? 'KSampler' : 'CLIPTextEncode',
            widgets_values: values,
        });
    }
    const workflow = {
        last_node_id: nodes.length - 1,
        last_link_id: 0,
        nodes,
        links: [],
        version: 0.4,
    };
    return JSON.stringify(workflow, null, 1);
}

function hugeMetadata() {
    const workflow = hugeWorkflowText();
    return {
        generator: 'ComfyUI',
        workflow,
        prompt: {
            '1': { class_type: 'CLIPTextEncode', inputs: { text: 'a fox under snow' } },
            '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], steps: 20 } },
            '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
    };
}

/**
 * createModal は overlay を返すだけで body へは挿さない（呼び出し側の責務）。
 * テストでも実際の呼び出しと同じ順序で挿す。
 */
async function openModal(context, document, metadata, imageUrl = null) {
    const overlay = await context.createModal(metadata, imageUrl, {});
    document.body.appendChild(overlay);
    return overlay;
}

function sectionNode(content, id) {
    return content.querySelectorAll('.ai-meta-section')
        .find(node => node.dataset.sectionId === id) || null;
}

// ---------------------------------------------------------------------------
// 3.1 / 3.2: 描画上限と長大トークンの省略
// ---------------------------------------------------------------------------

test('the render limit is one constant pair the tests can read', () => {
    const { context } = loadUi();
    assert.equal(context.AI_META_RENDER_LIMITS.sectionText, 65536);
    assert.equal(context.AI_META_RENDER_LIMITS.longToken, 2000);
});

test('an ~800KB workflow renders limited text with a usable note', async () => {
    const { context, document } = loadUi();
    const metadata = hugeMetadata();
    assert.ok(metadata.workflow.length > 600 * 1024, 'the fixture is in the resolved size range');
    const overlay = await openModal(context, document, metadata);
    const content = overlay.querySelector('.ai-meta-modal-content');
    const rawSection = sectionNode(content, 'workflow');
    assert.ok(rawSection, 'the raw workflow section exists');
    const area = rawSection.querySelector('.ai-meta-text-area');
    assert.ok(area);
    const rendered = area.textContent;
    const limit = context.AI_META_RENDER_LIMITS.sectionText;
    assert.ok(rendered.length <= limit + 512, `rendered length ${rendered.length} stays bounded`);
    assert.match(rendered, /display limited: only the first 65536 characters are rendered/);
    assert.match(rendered, /\(source: \d+ characters\)/);
    assert.match(rendered, /Copy or Save to get the full text/);
    // 87,739 文字の1行がそのまま DOM に入らない（上限で切った上で省略する）。
    assert.equal(/[^\s]{2001,}/.test(rendered), false);
    assert.match(rendered, /\[\d+ characters\]/);
    // 元データは保持されている。
    assert.equal(area.aiMetaSourceText, metadata.workflow);
});

test('long tokens are shortened only for display', () => {
    const { context } = loadUi();
    const token = base64Token(9000);
    const text = `before\n${token}\nafter`;
    const rendered = context.buildSectionDisplayText(text);
    assert.match(rendered, /before/);
    assert.match(rendered, /after/);
    assert.match(rendered, /\[9000 characters\]/);
    assert.equal(rendered.includes(token), false);
    assert.match(rendered, /1 long token\(s\) over 2000 characters/);
    // 表示専用の変換で、入力は変わらない。
    assert.equal(text.includes(token), true);
});

test('text under both limits renders exactly as before', () => {
    const { context } = loadUi();
    const text = 'a fox under snow\nNegative prompt: blurry\n\nSteps: 20, Sampler: Euler a';
    assert.equal(context.buildSectionDisplayText(text), text);
    // 長さは上限未満でも、2,000 文字を超える連続トークンは表示上だけ省略する。
    const medium = `${'x'.repeat(1999)}\n${'y'.repeat(1999)}`;
    assert.equal(context.buildSectionDisplayText(medium), medium);
    const longTokens = `${'x'.repeat(4000)}\n${'y'.repeat(4000)}`;
    assert.notEqual(context.buildSectionDisplayText(longTokens), longTokens);
    assert.match(context.buildSectionDisplayText(longTokens), /\[4000 characters\]/);
    assert.equal(context.buildSectionDisplayText(''), '');
});

test('the limit applies to summary sections through the same path', async () => {
    const { context, document } = loadUi();
    const longPositive = 'a'.repeat(70000);
    const overlay = await openModal(context, document, {
        generator: 'ComfyUI',
        prompt: {
            '1': { class_type: 'CLIPTextEncode', inputs: { text: longPositive } },
            '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], steps: 20 } },
            '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
    });
    const content = overlay.querySelector('.ai-meta-modal-content');
    const summarySection = sectionNode(content, 'comfySummaryPositive');
    assert.ok(summarySection);
    const area = summarySection.querySelector('.ai-meta-text-area');
    assert.ok(area.textContent.length <= context.AI_META_RENDER_LIMITS.sectionText + 512);
    // 空白なしの 1 トークンは省略段で処理される（どちらの注記でも「上限が効いた」）。
    assert.match(area.textContent, /display (?:limited|shortened)/);
    // 要約系セクションは raw 用の折り返しクラスを持たない。
    assert.equal(area.classList.contains('ai-meta-text-area-raw'), false);
});

// ---------------------------------------------------------------------------
// 3.3: コピー／保存は元データを正とする
// ---------------------------------------------------------------------------

test('Copy on a raw section yields the complete original text', async () => {
    const { context, document, clipboard } = loadUi();
    const metadata = hugeMetadata();
    const overlay = await openModal(context, document, metadata);
    const content = overlay.querySelector('.ai-meta-modal-content');
    const rawSection = sectionNode(content, 'workflow');
    const copyBtn = rawSection.querySelectorAll('.ai-meta-copy-btn')
        .find(node => node.textContent === 'Copy');
    assert.ok(copyBtn, 'the section copy button exists');
    copyBtn.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(clipboard.length, 1);
    assert.equal(clipboard[0], metadata.workflow);
    assert.equal(clipboard[0].length, metadata.workflow.length);
});

test('Copy All Data yields the complete original text too', async () => {
    const { context, document, clipboard } = loadUi();
    const metadata = hugeMetadata();
    const overlay = await openModal(context, document, metadata);
    const copyAll = overlay.querySelectorAll('.ai-meta-copy-all-btn')
        .find(node => node.textContent === 'Copy All Data');
    assert.ok(copyAll);
    copyAll.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(clipboard.length, 1);
    assert.ok(clipboard[0].includes(metadata.workflow), 'the full workflow is in the clipboard payload');
    assert.ok(clipboard[0].length > metadata.workflow.length);
});

test('the graph JSON export carries the full source text', () => {
    const { context } = loadUi();
    const metadata = hugeMetadata();
    const descriptors = context.buildComfyJsonExports(metadata, null);
    assert.ok(descriptors.length > 0);
    const workflowExport = descriptors.find(descriptor => descriptor.text === metadata.workflow);
    assert.ok(workflowExport, 'the saved JSON is the untouched source string');
});

// ---------------------------------------------------------------------------
// 3.4: raw セクションの折り返し
// ---------------------------------------------------------------------------

test('raw sections keep their line breaks but wrap long lines', async () => {
    const { context, document } = loadUi();
    const overlay = await openModal(context, document, hugeMetadata());
    const content = overlay.querySelector('.ai-meta-modal-content');
    for (const id of ['workflow', 'rawApiPrompt']) {
        const area = sectionNode(content, id).querySelector('.ai-meta-text-area');
        assert.equal(area.classList.contains('ai-meta-text-area-raw'), true, `${id} is a raw section`);
    }
    const summaryArea = sectionNode(content, 'comfySummaryPositive').querySelector('.ai-meta-text-area');
    assert.equal(summaryArea.classList.contains('ai-meta-text-area-raw'), false);

    // 折り返しは CSS 側で固定する。改行・インデントは保ち（pre-wrap）、
    // 長い行は画面幅で折り、空白のない巨大トークンだけ必要に応じて折る。
    assert.match(uiCss, /\.ai-meta-text-area\.ai-meta-text-area-raw\s*\{[^}]*white-space:\s*pre-wrap;/);
    assert.match(uiCss, /\.ai-meta-text-area\.ai-meta-text-area-raw\s*\{[^}]*overflow-wrap:\s*anywhere;/);
    assert.match(uiCss, /\.ai-meta-text-area\.ai-meta-text-area-raw\s*\{[^}]*word-break:\s*normal;/);
    // 横スクロールは残さない（折り返して読む）。
    assert.equal(/\.ai-meta-text-area\.ai-meta-text-area-raw\s*\{[^}]*overflow-x:\s*auto/.test(uiCss), false);
    assert.equal(/\.ai-meta-text-area\.ai-meta-text-area-raw\s*\{[^}]*break-all/.test(uiCss), false);
});

// ---------------------------------------------------------------------------
// PR前 項目3: 上限で切り詰めたセクションは編集させない（コピーの不整合解消）
// ---------------------------------------------------------------------------

test('項目3: a display-limited section is read-only and copies the full source', async () => {
    const { context, document, clipboard } = loadUi();
    const metadata = hugeMetadata();
    const overlay = await openModal(context, document, metadata);
    const content = overlay.querySelector('.ai-meta-modal-content');
    const rawSection = sectionNode(content, 'workflow');
    const area = rawSection.querySelector('.ai-meta-text-area');
    // 切り詰めているセクションは編集できない（編集すると保存文が欠ける）。
    assert.notEqual(area.contentEditable, 'true');
    assert.equal(area.dataset.displayLimited, 'true');
    const copyBtn = rawSection.querySelectorAll('.ai-meta-copy-btn').find(node => node.textContent === 'Copy');
    copyBtn.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(clipboard[0], metadata.workflow);
});

test('項目3: a normal section stays editable and copies the edited text', async () => {
    const { context, document, clipboard } = loadUi();
    // A1111 の positive は編集可能なセクション（ComfyUI の要約は読み取り専用）。
    const overlay = await openModal(context, document, {
        parameters: 'a fox under snow\nSteps: 20, Sampler: Euler a',
    });
    const content = overlay.querySelector('.ai-meta-modal-content');
    const section = sectionNode(content, 'positive');
    const area = section.querySelector('.ai-meta-text-area');
    assert.equal(area.contentEditable, 'true');
    // 利用者が書き換えたら、コピーも編集後の本文に従う（従来どおり）。
    area.textContent = 'edited prompt';
    area.dispatch('input');
    const copyBtn = section.querySelectorAll('.ai-meta-copy-btn').find(node => node.textContent === 'Copy');
    copyBtn.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(clipboard[0], 'edited prompt');
});

// ---------------------------------------------------------------------------
// PR前 項目5: Other Settings も raw 表示（pre ＋横スクロール）
// ---------------------------------------------------------------------------

test('項目5: Other Settings renders with the raw (non-wrapping) class', async () => {
    const { context, document } = loadUi();
    const overlay = await openModal(context, document, {
        generator: 'ComfyUI',
        workflow: { nodes: [{ id: 1, type: 'CLIPTextEncode', widgets_values: ['a fox'] }] },
        parameters: 'Version: ComfyUI',
    });
    const content = overlay.querySelector('.ai-meta-modal-content');
    const other = sectionNode(content, 'other');
    assert.ok(other, 'Other Settings section exists');
    const area = other.querySelector('.ai-meta-text-area');
    assert.equal(area.classList.contains('ai-meta-text-area-raw'), true);
});

// ---------------------------------------------------------------------------
// PR前 項目5b: Stealth 結果も上限つき描画経路を通る
// ---------------------------------------------------------------------------

test('項目5b: the stealth result is rendered through the bounded path', async () => {
    const hugePayload = '{"prompt":"' + 's'.repeat(90000) + '"}';
    const { context, document } = loadUi({
        probePngInfo: () => ({ success: true, format: 'png', colorType: 6, bitDepth: 8, stealthEligible: true }),
        scanStealthMetadata: () => ({
            success: true,
            stealth: { key: 'Stealth PNG Info (Alpha)', value: hugePayload, compressed: false },
        }),
    });
    const overlay = await openModal(context, document, {}, 'https://example.test/a.png');
    const content = overlay.querySelector('.ai-meta-modal-content');
    const stealth = sectionNode(content, 'stealth');
    assert.ok(stealth, 'the stealth section is offered');
    // PNG ヘッダの probe が返るまで待つ（トリガーは probe 後にマウントされる）。
    await new Promise(resolve => setTimeout(resolve, 20));
    const footer = overlay.querySelector('.ai-meta-modal-footer');
    const trigger = footer.querySelectorAll('.ai-meta-copy-all-btn')
        .find(node => node.textContent === 'Check stealth metadata');
    assert.ok(trigger, 'the scan trigger is available');
    trigger.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    const area = stealth.querySelector('.ai-meta-text-area');
    assert.ok(area, 'the payload is rendered');
    const limit = context.AI_META_RENDER_LIMITS.sectionText;
    assert.ok(area.textContent.length <= limit + 512,
        `stealth payload render is bounded (${area.textContent.length})`);
    // 90,000 文字の単一トークンは省略段で処理される（元の長さが注記に出る）。
    assert.match(area.textContent, /display (?:limited|shortened)/);
    // トークン全体（JSON ラッパー込み）の実長が出る。
    assert.match(area.textContent, /\[\d{5,} characters\]/);
    // 保持しているデータは全文のまま。
    assert.equal(area.aiMetaSourceText, hugePayload);
});

// ---------------------------------------------------------------------------
// 未決4: メタデータ書き戻しも上限つき表示に引きずられない
// ---------------------------------------------------------------------------

const WRITE_SETTINGS = { advancedModeEnabled: true, enableExperimentalWriting: true };

function clickUpdateAndDownload(overlay) {
    const button = overlay.querySelectorAll('.ai-meta-copy-all-btn')
        .find(node => node.textContent === 'Update & Download');
    assert.ok(button, 'the write button is offered in advanced mode');
    button.click();
}

test('未決4: a display-limited section is written back from the full source', async () => {
    const writes = [];
    const { context, document } = loadUi({}, { settings: WRITE_SETTINGS, writes });
    const longPositive = 'a'.repeat(70000);
    const overlay = await openModal(context, document, {
        parameters: `${longPositive}\nSteps: 20, Sampler: Euler a`,
    }, 'https://example.test/a.png');
    const content = overlay.querySelector('.ai-meta-modal-content');
    // 表示は上限で切り詰められている。
    const area = sectionNode(content, 'positive').querySelector('.ai-meta-text-area');
    assert.ok(area.textContent.length <= context.AI_META_RENDER_LIMITS.sectionText + 512);
    assert.equal(area.contentEditable, 'inherit', 'the section is read-only');
    clickUpdateAndDownload(overlay);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(writes.length, 1);
    // 書き戻しは元データ全文（切り詰め表示ではなく）。
    assert.equal(writes[0].metadata.positive, longPositive);
});

test('未決4: an edited section is written back with the edited text', async () => {
    const writes = [];
    const { context, document } = loadUi({}, { settings: WRITE_SETTINGS, writes });
    const overlay = await openModal(context, document, {
        parameters: 'a fox under snow\nSteps: 20, Sampler: Euler a',
    }, 'https://example.test/a.png');
    const content = overlay.querySelector('.ai-meta-modal-content');
    const area = sectionNode(content, 'positive').querySelector('.ai-meta-text-area');
    assert.equal(area.contentEditable, 'true');
    area.textContent = 'edited positive';
    area.dispatch('input');
    clickUpdateAndDownload(overlay);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(writes.length, 1);
    assert.equal(writes[0].metadata.positive, 'edited positive');
});

// ---------------------------------------------------------------------------
// R8 / R9 / R10: 残件（描画の細部）
// ---------------------------------------------------------------------------

test('R8: child blocks share one section budget', async () => {
    const { context, document } = loadUi();
    // 30,000 文字の正プロンプトを 4 本。合計 120,000 文字で 1 セクション上限を超える。
    const longPrompt = index => `${'word '.repeat(6000)}prompt-${index}`;
    const graph = {};
    for (let index = 0; index < 4; index += 1) {
        const encoder = `e${index}`;
        const sampler = `s${index}`;
        const save = `o${index}`;
        graph[encoder] = { class_type: 'CLIPTextEncode', inputs: { text: longPrompt(index) } };
        graph[sampler] = { class_type: 'KSampler', inputs: { positive: [encoder, 0], seed: index, steps: 20 } };
        graph[save] = { class_type: 'SaveImage', inputs: { images: [sampler, 0] } };
    }
    const overlay = await openModal(context, document, { generator: 'ComfyUI', prompt: graph });
    const content = overlay.querySelector('.ai-meta-modal-content');
    const section = sectionNode(content, 'comfySummaryPositive');
    assert.ok(section);
    const areas = section.querySelectorAll('.ai-meta-text-area');
    const total = areas.reduce((sum, area) => sum + area.textContent.length, 0);
    assert.ok(total <= context.AI_META_RENDER_LIMITS.sectionText + 600,
        `section total ${total} stays inside the section budget`);
    // 予算を使い切った後続ブロックは描画しない（その旨を注記する）。
    assert.match(section.textContent, /block\(s\) not rendered/);
});

test('R9: truncation never splits a surrogate pair', () => {
    const { context } = loadUi();
    const limit = context.AI_META_RENDER_LIMITS.sectionText;
    // 境界のちょうど 1 文字目が上位サロゲートになるように組む。
    const prefix = `${'a '.repeat((limit - 2) / 2)}a`;      // 長さ limit-1
    const text = `${prefix}😀${' b'.repeat(100)}`;
    assert.equal(text.length > limit, true);
    const rendered = context.buildSectionDisplayText(text);
    const body = rendered.split('\n\n[')[0];
    assert.equal(/[\uD800-\uDBFF]$/.test(body), false, 'no lone high surrogate at the cut');
    // 注記は付く（切り詰めたこと自体は伝える）。
    assert.match(rendered, /display limited/);
});

test('R10: the token note reports the original token length', () => {
    const { context } = loadUi();
    const token = 'x'.repeat(100000);
    const rendered = context.buildSectionDisplayText(token);
    // 切断後の長さ（65536）ではなく、元のトークン長が出る。
    assert.match(rendered, /\[100000 characters\]/);
    assert.equal(rendered.includes('[65536 characters]'), false);
});

test('未決4: section truncation (not token elision) makes a section read-only', async () => {
    const writes = [];
    const { context, document } = loadUi({}, { settings: WRITE_SETTINGS, writes });
    // 2,000 文字超のトークンを含めず、総量だけで上限を超える本文。
    // トークン省略ではなくセクション切り詰めが発火する。
    const longPositive = Array.from({ length: 12000 }, (_, index) => `tag${index}`).join(', ');
    assert.ok(longPositive.length > context.AI_META_RENDER_LIMITS.sectionText);
    assert.equal(Math.max(...longPositive.split(/[,\s]+/).map(part => part.length)) < 2000, true);

    const overlay = await openModal(context, document, {
        parameters: `${longPositive}\nSteps: 20, Sampler: Euler a`,
    }, 'https://example.test/b.png');
    const content = overlay.querySelector('.ai-meta-modal-content');
    const area = sectionNode(content, 'positive').querySelector('.ai-meta-text-area');
    assert.equal(area.dataset.displayLimited, 'true');
    assert.ok(area.textContent.length <= context.AI_META_RENDER_LIMITS.sectionText + 512);
    assert.equal(area.contentEditable, 'inherit', 'the section is read-only');

    clickUpdateAndDownload(overlay);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(writes[0].metadata.positive, longPositive);
});

test('長いトークンの省略境界（2000 / 2001 文字）', () => {
    const { context } = loadUi();
    const boundary = context.AI_META_RENDER_LIMITS;
    void boundary;
    const at2000 = 'x'.repeat(2000);
    const at2001 = 'x'.repeat(2001);
    assert.equal(context.buildSectionDisplayText(at2000), at2000);
    assert.notEqual(context.buildSectionDisplayText(at2001), at2001);
    assert.match(context.buildSectionDisplayText(at2001), /\[2001 characters\]/);
});

test('未決4: Copy and Copy All keep children that the render budget skipped', async () => {
    const { context, document, clipboard } = loadUi();
    // 1 セクションの子ブロック合計が 65,536 文字を超える（各 30,000 文字 × 4）。
    const texts = ['a', 'b', 'c', 'd'].map((letter, childIndex) =>
        Array.from({ length: 6000 }, (_, index) => `${letter}${childIndex}_${index}`).join(' '));
    const prompt = {};
    const outputs = [];
    texts.forEach((text, index) => {
        const encoderId = String(100 + index);
        const samplerId = String(200 + index);
        const saveId = String(300 + index);
        prompt[encoderId] = { class_type: 'CLIPTextEncode', inputs: { text: `${text}${index}` } };
        prompt[samplerId] = {
            class_type: 'KSampler',
            inputs: { seed: index + 1, positive: [encoderId, 0], steps: 20 },
        };
        prompt[saveId] = { class_type: 'SaveImage', inputs: { images: [samplerId, 0] } };
        outputs.push(`${text}${index}`);
    });

    const overlay = await openModal(context, document, { prompt }, 'https://example.test/c.png');
    const content = overlay.querySelector('.ai-meta-modal-content');
    const section = sectionNode(content, 'comfySummaryPositive');
    assert.ok(section);
    // 描画されていない子がある（注記だけのブロック）。
    assert.equal(section.textContent.includes('not rendered'), true);

    const copyButton = section.querySelector('.ai-meta-copy-btn');
    copyButton.click();
    const copied = clipboard[clipboard.length - 1];
    assert.ok(copied.length > 0, 'copy produced a payload');
    for (const [index, childText] of outputs.entries()) {
        assert.equal(copied.includes(childText), true, `child ${index} is copied in full`);
    }

    const copyAll = content.parentNode.querySelector('.ai-meta-copy-all-btn');
    copyAll.click();
    const all = clipboard[clipboard.length - 1];
    for (const [index, childText] of outputs.entries()) {
        assert.equal(all.includes(childText), true, `child ${index} is in Copy All Data`);
    }
});

test('未決4: a long literal from a direct encoder is copied in full', async () => {
    const { context, document, clipboard } = loadUi();
    // エンコーダー直書きの長い本文。表示は上限で切り詰めるが、コピーは全文。
    const literal = Array.from({ length: 14000 }, (_, index) => `tag${index}`).join(' ');
    assert.ok(literal.length > 70000);
    const overlay = await openModal(context, document, {
        prompt: {
            '1': { class_type: 'CLIPTextEncode', inputs: { text: literal } },
            '2': { class_type: 'KSampler', inputs: { seed: 1, positive: ['1', 0] } },
            '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        },
    }, 'https://example.test/literal.png');
    const content = overlay.querySelector('.ai-meta-modal-content');
    const section = sectionNode(content, 'comfySummaryPositive');
    assert.ok(section);
    const area = section.querySelector('.ai-meta-text-area');
    assert.ok(area.textContent.length <= context.AI_META_RENDER_LIMITS.sectionText + 512, 'display is bounded');
    section.querySelector('.ai-meta-copy-btn').click();
    const copied = clipboard[clipboard.length - 1];
    assert.equal(copied.length, literal.length);
    assert.equal(copied, literal);
});
