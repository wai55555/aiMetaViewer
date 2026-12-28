/*
 * バッジの表示タイミング。
 *
 * モーダルを閉じるとポインタが画像の上に戻るため、バッジの「表示遅延」が
 * そのまま再表示までの待ち時間になる。以前は 300ms で、閉じたあとの戻りが
 * もたついて見えた。画像バッジは 50ms に短縮し、Discord / Pixiv の常時表示は
 * 従来どおり 0ms のままにする。
 *
 * あわせて、モーダルの終了処理が storage の往復を待ってから overlay を消していたのを、
 * 先に消して保存を後追いにする（閉じる操作を待たせない）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const badgeSource = fs.readFileSync(path.join(REPO, 'extension/badge_controller.js'), 'utf8');
const MetadataClassifier = require('../../extension/metadata_classifier.js');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');

function fakeClassList() {
    const set = new Set();
    return {
        add: (...names) => names.forEach(name => set.add(name)),
        remove: (...names) => names.forEach(name => set.delete(name)),
        contains: name => set.has(name),
        toggle: name => (set.has(name) ? (set.delete(name), false) : (set.add(name), true)),
    };
}

function loadBadgeController() {
    const timers = [];
    const context = {
        console,
        Map,
        Set,
        WeakMap,
        WeakSet,
        Promise,
        JSON,
        Math,
        Object,
        Array,
        String,
        Number,
        Boolean,
        RegExp,
        Error,
        Date,
        setTimeout: (callback, delay) => {
            timers.push({ callback, delay });
            return timers.length;
        },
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
                classList: fakeClassList(),
                style: {},
                dataset: {},
                setAttribute() {},
                addEventListener() {},
                appendChild() {},
            }),
            documentElement: { style: {} },
        },
        MetadataClassifier,
        navigator: { userAgent: 'node' },
        location: { hostname: 'example.test' },
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(badgeSource, context, { filename: 'badge_controller.js' });
    return { context, timers };
}

test('image badges reveal in 50ms, and Discord/Pixiv stay instant', () => {
    const { context, timers } = loadBadgeController();
    assert.equal(
        vm.runInContext('IMAGE_BADGE_SHOW_DELAY_MS', context),
        50,
        'image reveal delay is 50ms'
    );
    assert.match(
        badgeSource,
        /const showDelay = \(isDiscord \|\| isPixiv\) \? 0 : IMAGE_BADGE_SHOW_DELAY_MS;/,
        'the image path uses the short delay and keeps Discord/Pixiv instant'
    );

    // 仕組みの確認: showDelay を渡した分だけ待ってから visible を付ける。
    const el = { addEventListener: () => {} };
    const badge = { classList: fakeClassList(), addEventListener: () => {} };
    const { showBadge } = context.createHoverController(el, badge, {
        updatePosition: () => {},
        showDelay: 50,
    });

    showBadge();
    assert.equal(badge.classList.contains('visible'), false, 'not shown synchronously');
    assert.equal(timers.at(-1).delay, 50, 'scheduled with the 50ms delay');
    assert.equal(badge.classList.contains('visible'), false);

    // 予約されたコールバックを実行すると表示される。
    timers.at(-1).callback();
    assert.equal(badge.classList.contains('visible'), true);
});

test('closing the modal removes the overlay before saving section state', () => {
    const closeIndex = uiSource.indexOf('overlay.remove();\n            document.removeEventListener(\'keydown\', handleEsc);');
    assert.ok(closeIndex > 0, 'overlay removal is immediate in closeModal');
    const saveIndex = uiSource.indexOf('await sectionStateStore.mergeAndSave(states);');
    assert.ok(saveIndex > 0, 'state is saved afterwards');
    assert.ok(closeIndex < saveIndex, 'the overlay goes away first');
    assert.match(uiSource, /states = collectSectionStates\(\);/, 'state is snapshotted before removal');
});

test('the site status shows a countdown and clears itself', async () => {
    const { context, timers } = loadBadgeController();
    // document.body を持たせて要素を作れるようにする。
    const body = {
        children: [],
        appendChild(node) { this.children.push(node); node.isConnected = true; node.parentNode = this; return node; },
        removeChild(node) {
            const index = this.children.indexOf(node);
            if (index >= 0) this.children.splice(index, 1);
            node.isConnected = false;
            return node;
        },
    };
    context.document.body = body;
    const created = [];
    context.document.createElement = () => {
        const node = {
            style: {},
            children: [],
            attributes: {},
            isConnected: false,
            parentNode: null,
            textContent: '',
            setAttribute(name, value) { this.attributes[name] = value; },
            remove() { if (this.parentNode) this.parentNode.removeChild(this); },
        };
        created.push(node);
        return node;
    };

    context.__aiMetaViewerSiteStatus.waiting(Date.now() + 90000, 'post pages');
    assert.equal(body.children.length, 1, 'the indicator is added once');
    const element = body.children[0];
    assert.match(element.textContent, /AI Meta Viewer · analysis paused \(post pages\) · retrying in/);
    // 秒の切り捨てで 1:29〜1:30 になるため、書式だけを固定する。
    assert.match(element.textContent, /retrying in 1:\d\d$/, 'the remaining time is shown');

    // 終了時刻を過ぎたら消える。
    context.__aiMetaViewerSiteStatus.waiting(Date.now() - 1, 'post pages');
    assert.equal(body.children.length, 0, 'it disappears when the wait ends');
    void timers;
});

test('a direct-image badge is pinned to the viewport corner and visible', () => {
    const { context } = loadBadgeController();
    const body = {
        children: [],
        style: {},
        appendChild(node) { this.children.push(node); node.parentNode = this; node.isConnected = true; return node; },
        removeChild(node) { const i = this.children.indexOf(node); if (i >= 0) this.children.splice(i, 1); node.parentNode = null; return node; },
    };
    context.document.body = body;
    context.getComputedStyle = () => ({ position: 'static' });
    context.addEventListener = () => {};
    context.removeEventListener = () => {};

    const img = {
        parentElement: body,
        complete: true,
        offsetLeft: 320,
        offsetTop: -120, // 画面より高い画像では画像基準の座標が負になる
        addEventListener() {},
        removeEventListener() {},
    };
    const badge = {
        style: {},
        dataset: {},
        classList: fakeClassList(),
        addEventListener() {},
        setAttribute() {},
        appendChild() {},
    };
    context.attachBadgeToDirectImage(img, badge);

    assert.equal(badge.style.position, 'fixed');
    assert.equal(badge.style.left, '12px');
    assert.equal(badge.style.top, '12px');
    assert.equal(badge.classList.contains('visible'), true, 'the badge must not wait for a hover');
    assert.equal(body.children.includes(badge), true);
});

test('a Level 2 badge is marked so its colour differs from a normal detection', () => {
    const { context } = loadBadgeController();
    const metadata = { Comment: '{"prompt":"x"}' };
    const marked = context.createBadgeElement(metadata, 'https://example.test/a.png', 'image', '', true);
    assert.equal(marked.dataset.fullFetch, 'true', 'the full-fetch badge carries the marker');

    // 通常解析で同じ要素を作り直したら、印は外れる。
    context.updateBadgeInPlace(marked, metadata, 'https://example.test/a.png', 'image', '', false);
    assert.equal(marked.dataset.fullFetch, undefined, 'the marker is cleared on a normal result');

    const normal = context.createBadgeElement(metadata, 'https://example.test/b.png');
    assert.equal(normal.dataset.fullFetch, undefined, 'a normal badge has no marker');

    // 色は CSS 側で当てる（Level 2 のバッジだけ背景色を変える）。
    const styles = fs.readFileSync(path.join(REPO, 'extension/styles.css'), 'utf8');
    assert.match(styles, /\.ai-meta-badge\[data-full-fetch="true"\]\s*\{[^}]*background-color:/);
});

test('Level 2 keeps the normal badge label for results the gate would show', () => {
    const { context } = loadBadgeController();
    const debugInfo = { enabled: true, carriers: [] };
    // Level 2（全検知は無効）で、通常なら表示されるメタデータ。
    context.settings = { debugAllDetections: false, debugForceFullFetch: true };
    const displayable = context.createBadgeElement(
        { parameters: 'a prompt\nSteps: 20, Sampler: Euler a', __debugDetection: debugInfo },
        'https://example.test/a.png',
        'image',
        '',
        true
    );
    assert.equal(displayable.textContent, 'View Metadata', 'a normally displayable result keeps the normal label');
    assert.equal(displayable.dataset.debug, undefined);
    assert.equal(displayable.dataset.fullFetch, 'true', 'the full fetch is still marked by colour');

    // 通常なら抑止される結果（表示シグナルなし）は DEBUG のまま。
    // デバッグ時は __debugDetection が付くが、それは表示の根拠に数えない。
    const suppressed = context.createBadgeElement(
        { Software: 'GIMP', __debugDetection: debugInfo },
        'https://example.test/b.png',
        'image',
        '',
        true
    );
    assert.equal(suppressed.textContent, 'DEBUG');
    assert.equal(suppressed.dataset.debug, 'true');

    // Level 1（全検知）は従来どおりすべて DEBUG。
    context.settings = { debugAllDetections: true, debugForceFullFetch: false };
    const level1 = context.createBadgeElement(
        { parameters: 'a prompt\nSteps: 20', __debugDetection: debugInfo },
        'https://example.test/c.png',
        'image',
        '',
        false
    );
    assert.equal(level1.textContent, 'DEBUG');

    // 通常モードでは何も変えない。
    context.settings = { debugAllDetections: false, debugForceFullFetch: false };
    const normal = context.createBadgeElement({ parameters: 'a prompt\nSteps: 20' }, 'https://example.test/d.png');
    assert.equal(normal.textContent, 'View Metadata');
    assert.equal(normal.dataset.debug, undefined);

    // デバッグ専用のバッジは色でも区別する。
    const styles = fs.readFileSync(path.join(REPO, 'extension/styles.css'), 'utf8');
    assert.match(styles, /\.ai-meta-badge\[data-debug="true"\]\s*\{[^}]*background-color:/);
});

/* ---------------------------------------------- ツールチップの見切れ */

test('the tooltip shifts to the side that has room', () => {
    const { context } = loadBadgeController();
    // 画像がページ左端: バッジの左端に揃えて右へ伸ばす。
    assert.equal(context.tooltipAlignment(0, 90, 1280), 'left');
    assert.equal(context.tooltipAlignment(20, 90, 1280), 'left');
    // 右端: 右端に揃えて左へ伸ばす。
    assert.equal(context.tooltipAlignment(1180, 90, 1280), 'right');
    // 中央: 従来どおり中央寄せ。
    assert.equal(context.tooltipAlignment(600, 90, 1280), 'center');
    // 幅が分からない場合も落ちない。
    assert.equal(typeof context.tooltipAlignment(undefined, undefined, 1280), 'string');
});

test('the tooltip flips below the badge near the top of the viewport', () => {
    const { context } = loadBadgeController();
    assert.equal(context.tooltipPlacement(0), 'below');
    assert.equal(context.tooltipPlacement(30), 'below');
    assert.equal(context.tooltipPlacement(400), 'above');
});

test('the position updater records the tooltip placement on the badge', () => {
    const { context } = loadBadgeController();
    const body = { children: [], appendChild(node) { this.children.push(node); node.isConnected = true; return node; }, removeChild() {} };
    context.document.body = body;
    context.innerWidth = 1280;
    context.innerHeight = 800;

    const badge = {
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, contains: () => false },
        addEventListener() {},
        removeAttribute() {},
        setAttribute() {},
    };
    const el = {
        isConnected: true,
        getBoundingClientRect: () => ({ left: 0, top: 200, width: 90, height: 120, right: 90, bottom: 320 }),
    };
    context.getComputedStyle = () => ({ display: 'block' });
    const { updatePosition } = context.createPositionUpdater(el, badge, {});
    updatePosition();

    assert.equal(badge.dataset.tooltipAlign, 'left');
    assert.equal(badge.dataset.tooltipPlacement, 'above');
    assert.equal(badge.style.left, '0px');
});

test('the tooltip wraps instead of being clipped by the viewport', () => {
    const css = fs.readFileSync(path.join(REPO, 'extension/styles.css'), 'utf8');
    const rule = css.slice(css.indexOf('[data-tooltip]:hover::after {'), css.indexOf('/* 左端の画像'));
    assert.match(rule, /white-space: pre-line;/);
    assert.match(rule, /overflow-wrap: anywhere;/);
    assert.match(rule, /max-width: min\(320px, calc\(100vw - 24px\)\);/);
    assert.match(css, /\[data-tooltip\]\[data-tooltip-align="left"\]:hover::after \{\s*left: 0;\s*transform: none;\s*\}/);
    assert.match(css, /\[data-tooltip\]\[data-tooltip-align="right"\]:hover::after \{\s*left: auto;\s*right: 0;\s*transform: none;\s*\}/);
    assert.match(css, /\[data-tooltip\]\[data-tooltip-placement="below"\]:hover::after \{/);
});
