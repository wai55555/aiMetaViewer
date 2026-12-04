/*
 * ComfyUI graph JSON export.
 *
 * The modal saves the embedded ComfyUI graph as a JSON file. The file name
 * follows the original image/video file name, so the workflow can be dropped
 * back into ComfyUI without renaming it by hand. Sites whose media names are
 * meaningless hashes get a "site_postId" name instead, while board threads
 * keep the media name (there it is the post id).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ComfyUIParser = require('../../extension/comfyui_parser.js');
const MetadataClassifier = require('../../extension/metadata_classifier.js');

const REPO = path.resolve(__dirname, '../..');
const uiSource = fs.readFileSync(path.join(REPO, 'extension/ui.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(REPO, 'extension/background.js'), 'utf8');
const badgeControllerSource = fs.readFileSync(path.join(REPO, 'extension/badge_controller.js'), 'utf8');

const uiContext = { window: { ComfyUIParser, MetadataClassifier }, console, URL, JSON, String, Object, Array };
vm.runInNewContext(uiSource, uiContext);
const buildExports = uiContext.window.buildComfyJsonExports;
const exportFileStem = uiContext.window.exportFileStem;
const stemFor = (pageUrl, mediaUrl, domPostId = '') => exportFileStem(pageUrl, mediaUrl, domPostId);

const apiPrompt = {
    '1': { class_type: 'CLIPTextEncode', inputs: { text: 'positive prompt' } },
    '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], steps: 12 } },
    '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
};
const uiWorkflow = { nodes: [{ id: 1, type: 'KSampler', widgets_values: [12345] }], links: [] };

test('a workflow is exported next to the API prompt, both named after the media file', () => {
    const mediaUrl = 'https://example.com/gallery/posts/2024/foo%20bar.PNG?token=abc#frag';
    const entries = buildExports({ workflow: uiWorkflow, prompt: apiPrompt }, mediaUrl);

    assert.deepEqual(Array.from(entries, entry => entry.id), ['workflow', 'apiPrompt']);
    assert.deepEqual(Array.from(entries, entry => entry.filename), ['foo bar.json', 'foo bar.api-prompt.json']);
    assert.match(entries[0].label, /Workflow JSON/);
    assert.match(entries[1].label, /API Prompt JSON/);
    assert.match(entries[0].text, /"KSampler"/);
    assert.match(entries[1].text, /"class_type": "CLIPTextEncode"/);
    // The exported body must stay parseable JSON.
    assert.deepEqual(JSON.parse(entries[1].text), apiPrompt);
});

test('an API-only ComfyUI image still offers its graph as <media name>.json', () => {
    const entries = buildExports({ prompt: apiPrompt }, 'https://example.com/a/clip.mp4');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, 'apiPrompt');
    assert.equal(entries[0].filename, 'clip.json');
    assert.deepEqual(JSON.parse(entries[0].text), apiPrompt);
});

test('a raw workflow string is exported verbatim instead of being re-serialized', () => {
    const raw = '{ "nodes" : [ { "id" : 1 } ] }\n';
    const entries = buildExports({ workflow: raw }, 'https://example.com/b.png');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, raw);
    assert.equal(entries[0].filename, 'b.json');
});

test('non-JSON workflow carriers and non-ComfyUI metadata produce no download', () => {
    assert.equal(buildExports({ workflow: 'not json at all' }, 'https://example.com/c.png').length, 0);
    assert.equal(buildExports({ parameters: 'Steps: 20, Sampler: Euler a' }, 'https://example.com/c.png').length, 0);
    assert.equal(buildExports(null, null).length, 0);
});

test('the export name follows the original file name but stays filesystem-safe', () => {
    const names = url => buildExports({ workflow: uiWorkflow }, url)[0].filename;
    assert.equal(names('https://example.com/bad%3Fname%3A.png'), 'bad-name-.json');
    assert.equal(names('https://example.com/CON.png'), '_CON.json');
    assert.equal(names('https://example.com/trailing%20.%20.png'), 'trailing.json');
    assert.equal(names('https://example.com/'), 'metadata.json');
    assert.equal(names('blob:https://example.com/1f0c3e4a'), 'metadata.json');
    assert.equal(names('data:image/png;base64,AAAA'), 'metadata.json');
    // ComfyUI の /view エンドポイントは名前をクエリにだけ持つ。
    assert.equal(names('http://127.0.0.1:8188/view?filename=cu130_row2_00006_.png&type=output'), 'cu130_row2_00006_.json');
    assert.equal(names('http://127.0.0.1:8188/view?filename=sub%2Fclip.mp4&type=output'), 'clip.json');

    // Windows のパス長に余裕を持たせるため、バイト長で 200 までに収める。
    const longName = names(`https://example.com/${'あ'.repeat(400)}.png`);
    assert.ok(Buffer.byteLength(longName, 'utf8') <= 205, 'name stays within the byte budget');
    assert.equal(longName.slice(-5), '.json');
});

test('the export is handed to the browser download attribute with the media-derived name', async () => {
    // 疑似 DOM: <a> の download 属性とクリック、Blob の中身だけを見る。
    const created = [];
    class FakeLink {
        constructor() {
            this.style = {};
            this.attributes = {};
            this.clicked = 0;
            this.parent = null;
        }
        set download(value) { this.attributes.download = String(value); }
        get download() { return this.attributes.download; }
        set href(value) { this.attributes.href = String(value); }
        get href() { return this.attributes.href; }
        click() { this.clicked += 1; }
        remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); }
    }
    const body = {
        children: [],
        appendChild(node) { node.parent = this; this.children.push(node); return node; },
    };
    const revoked = [];
    const scheduled = [];
    let blobArgs = null;
    // URL のコンストラクタはそのまま（保存名の算出に使う）、静的メソッドだけ差し替える。
    class DownloadURL extends URL {}
    DownloadURL.createObjectURL = blob => { blobArgs = blob; return 'blob:https://example.com/fake'; };
    DownloadURL.revokeObjectURL = url => { revoked.push(url); };
    const context = {
        console,
        window: { ComfyUIParser, MetadataClassifier },
        URL: DownloadURL,
        Blob,
        setTimeout: (callback, delay) => { scheduled.push({ callback, delay }); return 0; },
        JSON,
        String,
        Object,
        Array,
        document: {
            body,
            documentElement: body,
            createElement(tag) { const link = new FakeLink(); link.tag = tag; created.push(link); return link; },
        },
    };
    vm.createContext(context);
    vm.runInContext(uiSource, context);

    const [entry] = context.window.buildComfyJsonExports({ workflow: uiWorkflow }, 'https://example.com/foo.png');
    const blobUrl = context.window.saveTextFileWithDownloadAttribute(entry.text, entry.filename);

    assert.equal(blobUrl, 'blob:https://example.com/fake');
    assert.equal(created.length, 1);
    const [anchor] = created;
    assert.equal(anchor.tag, 'a');
    // Chrome ignores `filename` for data: URLs in chrome.downloads.download(),
    // so the name must travel through the anchor's download attribute.
    assert.equal(anchor.download, 'foo.json');
    assert.equal(anchor.href, 'blob:https://example.com/fake');
    assert.equal(anchor.clicked, 1);
    assert.equal(anchor.style.display, 'none');
    assert.equal(body.children.length, 0, 'the temporary anchor is removed again');
    assert.equal(blobArgs.type, 'application/json');
    // 保存される中身そのものを読む（type だけの一致では中身の回帰を検出できない）。
    const savedText = await blobArgs.text();
    assert.equal(savedText, entry.text);
    const savedJson = JSON.parse(savedText);
    assert.deepEqual(savedJson, JSON.parse(entry.text));
    assert.equal(scheduled.length, 1, 'the blob URL is released later, not immediately');
    scheduled[0].callback();
    assert.deepEqual(revoked, ['blob:https://example.com/fake']);
});

test('the footer wiring names the button, the payload and the saved file', () => {
    assert.match(uiSource, /buildComfyJsonExports\(metadata, imageUrl, undefined, options\?\.postId\)/);
    assert.match(uiSource, /footer\.appendChild\(jsonBtn\)/);
    assert.match(uiSource, /jsonBtn\.dataset\.filename = descriptor\.filename/);
    // 一覧ページではバッジ対象の祖先から拾った投稿IDをバッジがモーダルへ渡す。
    assert.match(badgeControllerSource, /badge\._postId = \/\^\\d\+\$\//);
    assert.match(badgeControllerSource, /const postId = badge\._postId;/);
    assert.match(badgeControllerSource, /createModal\(currentMetadata, originalUrl, \{[\s\S]{0,80}\bpostId,?[\s\S]{0,20}\}\)/);
    assert.match(uiSource, /saveTextFileWithDownloadAttribute\(descriptor\.text, descriptor\.filename\)/);
    // data URL + downloads API の組み合わせは現行 Chrome で名前が捨てられるため使わない。
    assert.doesNotMatch(uiSource, /action: 'downloadMetadataJson'/);
    assert.doesNotMatch(backgroundSource, /downloadMetadataJson/);
});

test('board threads keep the media file name after site, board and thread id', () => {
    // ふたば: スレッドは /<board>/res/<thread>.htm、画像は /<board>/src/<timestamp>.jpg
    const page = 'https://may.2chan.net/b/res/1759999999000.htm';
    assert.equal(stemFor(page, 'https://may.2chan.net/b/src/1759999999123.jpg'), 'futaba_b_1759999999000_1759999999123');
    assert.equal(stemFor(page, 'https://may.2chan.net/b/src/1759999999123.webm'), 'futaba_b_1759999999000_1759999999123');
    // 板の一覧から開いた場合はスレッドIDが無いので、板名と元ファイル名だけ残す。
    assert.equal(stemFor('https://may.2chan.net/b/', 'https://may.2chan.net/b/src/1759999999123.jpg'), 'futaba_b_1759999999123');
    // 2chan 系でも板名が取れない URL ではサイト別ルールを適用しない。
    assert.equal(stemFor('https://2chan.net/', 'https://may.2chan.net/b/src/1759999999123.jpg'), '1759999999123');
});

test('hash-named media is replaced by site and post id', () => {
    const md5 = 'ab'.repeat(16);
    // Danbooru 系は共通URL。/posts/<id> とサイト名だけを残す。
    assert.equal(stemFor('https://danbooru.donmai.us/posts/123456?q=test',
        `https://cdn.donmai.us/original/ab/cd/${md5}.png`), 'danbooru_123456');
    assert.equal(stemFor('https://aibooru.online/posts/4242',
        `https://cdn.aibooru.online/original/ab/cd/${md5}.webp`), 'aibooru_4242');
    // Civitai の CDN 名は UUID なので投稿IDだけ。
    assert.equal(stemFor('https://civitai.com/images/1234567',
        'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/9daebb64-42ff-4292-9f25-6dfe8de3a665/width=450/image.jpeg'),
        'civitai_1234567');
    // 一覧ページなどで投稿IDが取れない場合は元ファイル名へフォールバック。
    assert.equal(stemFor('https://danbooru.donmai.us/posts?tags=test',
        `https://cdn.donmai.us/original/ab/cd/${md5}.png`), md5);
});

test('meaningful media names are kept and not duplicated', () => {
    // Pixiv の元ファイル名は <id>_p<i>。投稿IDの繰り返しは落とす。
    assert.equal(stemFor('https://www.pixiv.net/artworks/12345678',
        'https://i.pximg.net/img-original/img/2024/01/02/03/04/05/12345678_p0.png'), 'pixiv_12345678_p0');
    assert.equal(stemFor('https://www.pixiv.net/artworks/12345678',
        'https://i.pximg.net/img-original/img/2024/01/02/03/04/05/12345678.png'), 'pixiv_12345678');
    // クエリからも投稿IDを拾う。
    assert.equal(stemFor('https://www.pixiv.net/member_illust.php?illust_id=87654321',
        'https://i.pximg.net/img-original/img/2024/01/02/03/04/05/87654321_p2.jpg'), 'pixiv_87654321_p2');
    // Discord は投稿ID（メッセージID）＋元ファイル名。
    assert.equal(stemFor('https://discord.com/channels/1284860627151753359/1326573297953148968/1326573297953148969',
        'https://cdn.discordapp.com/attachments/1326573297953148968/1326573297953148969/00103-4200756156.png?ex=1'),
        'discord_1326573297953148969_00103-4200756156');
});

test('sites without a rule and 4chan keep the media name only', () => {
    assert.equal(stemFor('https://example.com/gallery/photo.PNG?w=832', 'https://example.com/gallery/photo.PNG?w=832'), 'photo');
    // 4chan は対象外（メタデータが無いため）。サイト名を付けない。
    assert.equal(stemFor('https://boards.4chan.org/g/thread/1759999999',
        'https://i.4cdn.org/g/1759999999123456.jpg'), '1759999999123456');
    // file:// のローカル画像も元ファイル名のまま。
    assert.equal(stemFor('file:///C:/Users/y/Pictures/asdf.png', 'file:///C:/Users/y/Pictures/asdf.png'), 'asdf');
});

test('the site rule composes with the workflow / API prompt suffixes', () => {
    const page = 'https://may.2chan.net/b/res/1759999999000.htm';
    const media = 'https://may.2chan.net/b/src/1759999999123.jpg';
    const entries = buildExports({ workflow: uiWorkflow, prompt: apiPrompt }, media, page);
    assert.deepEqual(Array.from(entries, entry => entry.filename), [
        'futaba_b_1759999999000_1759999999123.json',
        'futaba_b_1759999999000_1759999999123.api-prompt.json',
    ]);
});

test('search and listing pages take the post id from the thumbnail DOM', () => {
    const md5 = '28189c3405ddd256aa2ab5b298a40d8f';
    // aibooru の検索ページ: URL には投稿IDが無いので、祖先リンクから拾ったIDを使う。
    assert.equal(
        stemFor('https://aibooru.online/posts?tags=test_character', `https://cdn.aibooru.online/original/28/18/${md5}.png`, '4242'),
        'aibooru_4242'
    );
    // DOM からも取れない場合は従来どおり元ファイル名（ハッシュ）。
    assert.equal(
        stemFor('https://aibooru.online/posts?tags=test_character', `https://cdn.aibooru.online/original/28/18/${md5}.png`),
        md5
    );
    // 数字以外の値は投稿IDとして採用しない。
    assert.equal(
        stemFor('https://aibooru.online/posts?tags=test_character', `https://cdn.aibooru.online/original/28/18/${md5}.png`, 'post_4242'),
        md5
    );
    // URL に投稿IDがある場合はそちらを優先する。
    assert.equal(
        stemFor('https://aibooru.online/posts/111', `https://cdn.aibooru.online/original/28/18/${md5}.png`, '999'),
        'aibooru_111'
    );
});

test('the DOM post id keeps a meaningful media name on non-booru hosts', () => {
    // ハッシュ名ではないので元ファイル名を残す（/posts/<id> を持つ一般サイト）。
    assert.equal(
        stemFor('https://example.com/posts?page=2', 'https://example.com/files/photo.png', '123'),
        'example_123_photo'
    );
    // Pixiv の一覧から開いた場合も <id>_p<i> の重複を避ける。
    assert.equal(
        stemFor('https://www.pixiv.net/tags/test', 'https://i.pximg.net/img-original/img/2024/01/02/03/04/05/12345678_p1.png', '12345678'),
        'pixiv_12345678_p1'
    );
});

test('the badge derives the post id from listing markup', () => {
    // 実サイト（Danbooru 系）の一覧は、投稿IDを属性・祖先リンク・要素IDのいずれかに持つ。
    const source = fs.readFileSync(path.join(REPO, 'extension/badge_controller.js'), 'utf8');
    const start = source.indexOf('const POST_ID_LINK_PATTERN');
    assert.ok(start > 0, 'POST_ID_LINK_PATTERN exists');
    let depth = 0;
    let end = -1;
    let seen = false;
    for (let index = start; index < source.length; index++) {
        const character = source[index];
        if (character === '{') { depth += 1; seen = true; }
        else if (character === '}') { depth -= 1; if (seen && depth === 0) { end = index + 1; break; } }
    }
    assert.ok(end > start, 'function body is complete');
    const context = { String, RegExp };
    vm.createContext(context);
    const postIdFromElement = vm.runInContext(`${source.slice(start, end)}\npostIdFromElement`, context);

    const fake = ({ attributes = {}, id = '', href = '', tagName = 'DIV', parent = null } = {}) => ({
        tagName,
        id,
        href,
        attributes,
        parentElement: parent,
        closest(selector) {
            let node = this;
            while (node) {
                const wanted = selector.split(',').map(part => part.trim());
                const matches = wanted.some(part => {
                    if (part === '[data-post-id]') return Object.prototype.hasOwnProperty.call(node.attributes, 'data-post-id');
                    if (part === '[data-id]') return Object.prototype.hasOwnProperty.call(node.attributes, 'data-id');
                    if (part === '[id^="post_"]') return String(node.id || '').startsWith('post_');
                    return false;
                });
                if (matches) return node;
                node = node.parentElement;
            }
            return null;
        },
        getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
        },
    });

    const img = fake();
    // 1) data-id（<article data-id="4242"> など）
    const withDataId = fake({ attributes: { 'data-id': '4242' }, parent: img });
    assert.equal(postIdFromElement(fake({ parent: withDataId })), '4242');
    // 2) 祖先リンク（<a href="/posts/777"> でサムネイルを包む形）
    const link = fake({ tagName: 'A', href: 'https://aibooru.online/posts/777?q=x', parent: img });
    assert.equal(postIdFromElement(fake({ parent: link })), '777');
    // 3) 要素ID（<article id="post_888">）
    const article = fake({ id: 'post_888', parent: img });
    assert.equal(postIdFromElement(fake({ parent: article })), '888');
    // 4) 数字でない値は無視し、無関係なリンクは拾わない
    assert.equal(postIdFromElement(fake({ parent: fake({ attributes: { 'data-id': 'abc' }, parent: img }) })), '');
    assert.equal(postIdFromElement(fake({ parent: fake({ tagName: 'A', href: 'https://aibooru.online/users/777', parent: img }) })), '');
    // 5) 両方のバッジ生成経路が投稿IDを渡す（一覧の解析は addBadgeToImage 経由）
    assert.match(
        source,
        /addBadgeToImage[\s\S]{0,1200}createBadgeElement\(metadata, originalUrl, 'image', postIdFromElement\(img\), fullFetch\)/
    );
    assert.match(
        source,
        /addBadgeToElement[\s\S]{0,1200}createBadgeElement\(metadata, originalUrl, mediaType, postIdFromElement\(el\), fullFetch\)/
    );
});

test('the well-known booru URL shapes resolve to site_postId', () => {
    const md5 = '28189c3405ddd256aa2ab5b298a40d8f';
    const sha1 = 'f70536a5234203351f6c7d80e7dc61fa4bacf5f8';
    const cases = [
        // Danbooru 本体（CDN は /original/<xx>/<yy>/<md5>）
        ['https://danbooru.donmai.us/posts/12666176?q=test', `https://cdn.donmai.us/original/44/40/${md5}.jpg`, 'danbooru_12666176'],
        // e621 も /posts/<id>
        ['https://e621.net/posts/1234567', `https://static1.e621.net/data/4a/bc/${md5}.png`, 'e621_1234567'],
        // Moebooru（yande.re / konachan）は /post/show/<id>
        ['https://yande.re/post/show/123456', `https://files.yande.re/sample/${md5}.jpg`, 'yande_123456'],
        ['https://konachan.com/post/show/654321', `https://konachan.com/sample/sample-${md5}.jpg`, 'konachan_654321'],
        // Gelbooru 系は index.php?page=post&s=view&id=<id>
        ['https://gelbooru.com/index.php?page=post&s=view&id=15376525', `https://img4.gelbooru.com/images/ec/ea/${md5}.jpeg`, 'gelbooru_15376525'],
        ['https://safebooru.org/index.php?page=post&s=view&id=7366120', `https://safebooru.org/images/605/${sha1}.jpg`, 'safebooru_7366120'],
        ['https://rule34.xxx/index.php?page=post&s=view&id=98765', `https://img.rule34.xxx/images/aa/bb/${md5}.jpg`, 'rule34_98765'],
        ['https://xbooru.com/index.php?page=post&s=view&id=4242', `https://img.xbooru.com/images/aa/bb/${md5}.png`, 'xbooru_4242'],
        // Sankaku Complex は /post/show/<id>。ホスト先頭ラベル "chan" ではなく "sankaku" を使う。
        ['https://chan.sankakucomplex.com/post/show/3965316', `https://v.sankakucomplex.com/data/ab/cd/${md5}.png?e=1&m=1`, 'sankaku_3965316'],
        ['https://chan.sankakucomplex.com/post/show/3965316?tags=test', `https://v.sankakucomplex.com/data/ab/cd/${md5}.jpg?e=1&m=1`, 'sankaku_3965316'],
    ];
    for (const [page, media, expected] of cases) {
        assert.equal(stemFor(page, media), expected, page);
    }
});

test('booru listing pages fall back to the thumbnail post id', () => {
    const md5 = '28189c3405ddd256aa2ab5b298a40d8f';
    // Gelbooru の一覧は <a id="p15376525" href="...page=post&s=view&id=15376525">
    assert.equal(
        stemFor('https://gelbooru.com/index.php?page=post&s=list&tags=all', `https://img4.gelbooru.com/thumbnails/ec/ea/thumbnail_${md5}.jpg`, '15376525'),
        'gelbooru_15376525'
    );
    assert.equal(
        stemFor('https://danbooru.donmai.us/posts?tags=test', `https://cdn.donmai.us/180x180/44/40/${md5}.jpg`, '12666176'),
        'danbooru_12666176'
    );
    // 一覧でもIDが取れなければ元ファイル名（原本まで解決できていればその名前）。
    assert.equal(
        stemFor('https://gelbooru.com/index.php?page=post&s=list&tags=all', `https://img4.gelbooru.com/images/ec/ea/${md5}.jpeg`),
        md5
    );
});

test('Sankaku listing pages also fall back to the thumbnail post id', () => {
    const md5 = '28189c3405ddd256aa2ab5b298a40d8f';
    assert.equal(
        stemFor('https://chan.sankakucomplex.com/?tags=test', `https://v.sankakucomplex.com/data/ab/cd/${md5}.jpg?e=1&m=1`, '3965316'),
        'sankaku_3965316'
    );
});

test('the badge reads the post id from booru listing markup', () => {
    const source = fs.readFileSync(path.join(REPO, 'extension/badge_controller.js'), 'utf8');
    const start = source.indexOf('function postIdFromElement');
    let depth = 0;
    let end = -1;
    let seen = false;
    for (let index = start; index < source.length; index++) {
        const character = source[index];
        if (character === '{') { depth += 1; seen = true; }
        else if (character === '}') { depth -= 1; if (seen && depth === 0) { end = index + 1; break; } }
    }
    // パターン定義も同じスコープで評価する。
    const patternStart = source.indexOf('const POST_ID_LINK_PATTERN');
    const context = { String, RegExp };
    vm.createContext(context);
    const postIdFromElement = vm.runInContext(
        `${source.slice(patternStart, end)}\npostIdFromElement`, context
    );

    const fake = ({ attributes = {}, id = '', href = '', tagName = 'DIV', parent = null } = {}) => ({
        tagName, id, href, attributes, parentElement: parent,
        closest(selector) {
            const wanted = selector.split(',').map(part => part.trim());
            let node = this;
            while (node) {
                const matches = wanted.some(part => {
                    const attrs = node.attributes || {};
                    if (part === '[data-post-id]') return Object.prototype.hasOwnProperty.call(attrs, 'data-post-id');
                    if (part === '[data-id]') return Object.prototype.hasOwnProperty.call(attrs, 'data-id');
                    if (part === '[id^="post_"]') return String(node.id || '').startsWith('post_');
                    if (part === 'a[id]') return node.tagName === 'A' && Boolean(node.id);
                    return false;
                });
                if (matches) return node;
                node = node.parentElement;
            }
            return null;
        },
        getAttribute(name) {
            const attrs = this.attributes || {};
            return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
        },
    });

    const img = fake();
    // Gelbooru: <a id="p15376525" href="https://gelbooru.com/index.php?page=post&s=view&id=15376525">
    const gelbooruLink = fake({
        tagName: 'A',
        id: 'p15376525',
        href: 'https://gelbooru.com/index.php?page=post&s=view&id=15376525',
        parent: img,
    });
    assert.equal(postIdFromElement(fake({ parent: gelbooruLink })), '15376525');
    // link に id が無くても href の page=post&id= から拾う。
    assert.equal(postIdFromElement(fake({
        parent: fake({ tagName: 'A', href: 'https://safebooru.org/index.php?page=post&s=view&id=7366120', parent: img }),
    })), '7366120');
    // Moebooru の /post/show/<id>
    assert.equal(postIdFromElement(fake({
        parent: fake({ tagName: 'A', href: 'https://yande.re/post/show/123456', parent: img }),
    })), '123456');
    // 投稿ページ内の無関係な id= は拾わない。
    assert.equal(postIdFromElement(fake({
        parent: fake({ tagName: 'A', href: 'https://example.com/index.php?id=999', parent: img }),
    })), '');
});
