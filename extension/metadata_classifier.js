/*
 * Pure metadata classifier shared by every "is there something to show?" decision.
 *
 * Why this file exists
 * --------------------
 * The badge gate, the page-scan list, the video path, the Stealth suppression
 * rule and the modal copy each used to decide on their own whether extracted
 * metadata is worth showing. They drifted: a container tag, a capture date or
 * a natural-language caption could each make a video or an image look like it
 * carried a generation record. This module is the single place that answers
 * that question, and every caller asks it here.
 *
 * The four classes (spec §1 原則2):
 *
 *   generation   a generation record (prompt, sampler settings, platform record)
 *   workflow     a structured graph (ComfyUI API prompt / UI workflow, ...)
 *   provenance   encoder / muxer, conversion tool, dates, signatures, container
 *                structure fields, uninterpreted leftovers. Kept for the "Other
 *                Settings" section, but never a reason to show anything.
 *   descriptive  Description / Comment prose. Promoted to `generation` only when
 *                its content matches a known generation pattern.
 *
 * Design constraints
 * ------------------
 * - Pure: no DOM, no chrome API, no clock, no randomness.
 * - Linear in the number of entries, and no JSON.parse: each value is inspected
 *   by shape only (first non-space character, line markers). Most images and
 *   videos carry no metadata at all, and the gate must not add real work to
 *   that path (spec §1 原則4).
 * - Never drops anything: classification is a view over the extracted entries,
 *   the extraction layer keeps its keys.
 */
(function (root) {
    'use strict';

    // Injected twice (content script + lazy module) is harmless.
    if (root.MetadataClassifier) return;

    const CATEGORY = Object.freeze({
        GENERATION: 'generation',
        WORKFLOW: 'workflow',
        PROVENANCE: 'provenance',
        DESCRIPTIVE: 'descriptive',
    });

    /** Keys that mean "this entry is metadata from the extraction layer, not data". */
    const NON_DATA_KEYS = new Set([
        'isincomplete',
        'requirestailfetch',
        'metadatapartial',
        'parserstate',
        'parserreason',
        'debug',
        'debugdetection',
        'format',
        'reason',
    ]);

    //
    // Key tables. Keys are normalised with normalizeKey() (lowercase, ASCII
    // alphanumerics only), so "date:create", "DateCreate" and "date_create"
    // collapse to one entry each.
    //

    // Carriers that hold a graph verbatim (ComfyUI API prompt / UI workflow) or
    // an A1111 `parameters` text. Either way a generation record.
    const GRAPH_CARRIER_KEYS = new Set([
        'prompt', 'mdtaprompt', 'workflow', 'mdtaworkflow', 'generationdata',
        'parameters', 'generationparameters', 'extrametadata',
    ]);

    // Prompt-only carriers.
    const PROMPT_CARRIER_KEYS = new Set([
        'negativeprompt', 'uc', 'positiveprompt', 'enhanceprompt',
    ]);

    // Platform records interpreted field by field (extraMetadata family).
    const PLATFORM_RECORD_KEYS = new Set([
        'invokeaimetadata', 'suiimageparams', 'sdmetadata', 'generationmetadata',
        // 旧 InvokeAI は `Dream` キーに記録を書く（zTXt でも運ばれる）。
        'dream',
    ]);

    // Prose carriers: promoted only when the text looks like a generation record.
    const PROSE_KEYS = new Set(['description', 'comment', 'cmt', 'desc']);

    // Generation parameters recorded as their own key (PNG tEXt, video tags).
    const GENERATION_PARAMETER_KEYS = new Set([
        'seed', 'steps', 'sampler', 'samplername', 'scheduler', 'cfg', 'cfgscale',
        'guidance', 'denoise', 'denoisingstrength', 'lora', 'loras', 'lorahashes',
        'vae', 'vaename', 'clipskip', 'strength', 'adetailer',
        // `model` / `model_name` は入れない。カメラ EXIF の Model と区別できず、
        // 帰属（モデル名）単独は生成記録ではない（追補4）。
    ]);

    // Provenance: encoder / muxer / converter / container structure / tooling.
    const PROVENANCE_KEYS = new Set([
        'software', 'encoder', 'encodedby', 'encodedby2', 'too', 'lavf', 'muxer',
        'majorbrand', 'minorbrand', 'majorbrandminorversion', 'compatiblebrands',
        'compatiblebrand', 'minorversion', 'brand', 'ftyp', 'handler', 'handlername',
        'handlerdescription', 'codec', 'codecid', 'profile', 'level', 'bitrate',
        'maxrate', 'bufsize', 'duration', 'timescale', 'creationtime', 'modifytime',
        'creationdate', 'modifydate', 'source', 'framerate', 'frame_rate',
        'xmlcomadobexmp', 'xmp', 'xmpmetadata', 'application', 'writer', 'producer',
        'colortype', 'bitdepth', 'resolution', 'dpi', 'track', 'tracks', 'stream',
        'streams', 'moov', 'mdat', 'uuid', 'keys', 'ilst', 'mdta', 'ilstdata',
    ]);

    /** Keys whose values are date/time stamps (REQ-G4). */
    const DATE_KEY_EXACT = new Set([
        'date', 'time', 'timestamp', 'datetime', 'created', 'modified',
        'creation', 'modification', 'lastmodified', 'lastwrite', 'lastwritetime',
        'datetimeoriginal', 'datetimedigitized', 'datetimemetadata',
        'creationtime', 'createtime', 'createdate', 'creationdate',
        'modifydate', 'modifieddate', 'modifytime', 'updated', 'updatedat',
        'datecreate', 'datemodify', 'gpsdate', 'gpstimestamp', 'originaldate',
    ]);

    const DATE_KEY_SUFFIX = /(?:date|time|timestamp)$/;
    const DATE_KEY_PREFIX = /^(?:date|time|creation|created|modify|modified|update|updated|original|capture|captured)/;

    const DATE_VALUE = new RegExp([
        '^\\d{4}[-:/]\\d{1,2}[-:/]\\d{1,2}',                       // 2024-05-06, 2024/5/6
        '(?:[ T]\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?)?',        // optional time
        '(?:Z|[+-]\\d{2}:?\\d{2})?$',                              // optional zone
    ].join(''), 'i');

    /** `Signature: ...` / `Hash: ...` and friends (REQ-G7). */
    const AUTHENTICITY_LABEL = /^(?:signature|hash|checksum|md5|sha-?1|sha-?256|certificate|cert|pgp|gpg|signed)\s*[:=]/i;

    /** A long run without a single space, e.g. an embedded Base64 image (REQ-G7). */
    const OPAQUE_CHARSET = /^[A-Za-z0-9+/=_\-.~]+$/;
    const OPAQUE_MIN_LENGTH = 96;

    /** Content patterns that promote a prose carrier to a generation record. */
    const A1111_TEXT = /(?:^|\n)[ \t]*(?:Negative prompt:|Steps:[ \t]*\d)/i;
    const MIDJOURNEY_TEXT = /Job ID:|\s--(?:ar|v|seed|stylize|chaos|quality|no|sref|cref|profile|style|weird|tile)\b/i;

    // JSON の生成記録形。強い固有キーは単独で昇格させる。弱いキー（seed／steps／
    // 汎用 prompt 等）は単独では昇格させず、2 つ以上の一致を要求する（D3）。
    // 例: `{"prompt":"a cat"}` だけの散文はキャプションであって記録ではない。
    const STRONG_JSON_SPELLINGS = [
        'class_type', 'widgets_values', 'nodes', 'links',
        'v4_prompt', 'v4_negative_prompt', 'uc',
        'sui_image_params', 'invokeai_metadata', 'sd-metadata', 'sd_metadata',
        'generation_data', 'generationData', 'Dream',
    ];
    const WEAK_JSON_SPELLINGS = [
        'prompt', 'negativePrompt', 'negative_prompt', 'seed', 'steps',
        'sampler', 'samplerName', 'sampler_name', 'cfg', 'cfgScale', 'cfg_scale',
        'model', 'scheduler', 'guidance',
    ];
    /**
     * Key normaliser: lowercase, ASCII alphanumerics only.
     * The `©` of QuickTime atoms and the separators of `Video Tag:` names all
     * disappear, so the tables above can stay short.
     * @param {*} key
     * @returns {string}
     */
    function normalizeKey(key) {
        return String(key == null ? '' : key).toLowerCase().replace(/[^a-z0-9]+/g, '');
    }

    /**
     * 値が JSON 等の構造物として始まっているか（パースはしない）。
     * 巨大な workflow を抱えたまま判定するため、先頭文字だけを見る。
     * @param {*} value
     * @returns {boolean}
     */
    function looksStructured(value) {
        if (value && typeof value === 'object') return true;
        if (typeof value !== 'string') return false;
        const head = value.trimStart()[0];
        return head === '{' || head === '[';
    }

    const STRONG_JSON_KEYS = new Set(STRONG_JSON_SPELLINGS.map(normalizeKey));
    const WEAK_JSON_KEYS = new Set(WEAK_JSON_SPELLINGS.map(normalizeKey));
    const escapeRegExp = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const STRONG_JSON_TEXT = new RegExp(`"(?:${STRONG_JSON_SPELLINGS.map(escapeRegExp).join('|')})"\\s*:`);
    const WEAK_JSON_TEXT = WEAK_JSON_SPELLINGS.map(spelling => new RegExp(`"${escapeRegExp(spelling)}"\\s*:`));

    /**
     * JSON の生成記録形か（D3）。
     * 強い固有キーは単独で昇格、弱いキーは 2 つ以上の一致を要求する。
     * パース済みの値も同じ規則で見る（形だけで無条件に生成扱いにしない）。
     * @param {*} value - 文字列（JSON テキスト）またはオブジェクト
     * @returns {boolean}
     */
    function hasJsonGenerationShape(value) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            const keys = Object.keys(value).map(normalizeKey);
            if (keys.length === 0) return false;
            if (keys.some(key => STRONG_JSON_KEYS.has(key))) return true;
            return keys.filter(key => WEAK_JSON_KEYS.has(key)).length >= 2;
        }
        if (typeof value !== 'string') return false;
        const text = value.trim();
        if (!looksStructured(text)) return false;
        // 強い固有キーは単独で昇格。
        if (STRONG_JSON_TEXT.test(text)) return true;
        // 弱いキーは 2 つ以上そろったときだけ昇格。
        let weakMatches = 0;
        for (const pattern of WEAK_JSON_TEXT) {
            if (!pattern.test(text)) continue;
            weakMatches += 1;
            if (weakMatches >= 2) return true;
        }
        return false;
    }

    /**
     * 日時キーか（REQ-G4）。
     * @param {*} key
     * @returns {boolean}
     */
    function isDateKey(key) {
        const normalized = normalizeKey(key);
        if (!normalized) return false;
        if (DATE_KEY_EXACT.has(normalized)) return true;
        if (DATE_KEY_SUFFIX.test(normalized) && normalized.length > 4) return true;
        return DATE_KEY_PREFIX.test(normalized) && DATE_KEY_SUFFIX.test(normalized);
    }

    /**
     * 値が日時形式か（REQ-G4）。
     * @param {*} value
     * @returns {boolean}
     */
    function isDateValue(value) {
        if (typeof value !== 'string') return false;
        return DATE_VALUE.test(value.trim());
    }

    /**
     * 空白なしの長大な不透明トークンか（REQ-G7）。
     * Base64 の埋め込み画像や署名ブロックが該当する。
     * @param {*} value
     * @returns {boolean}
     */
    function isOpaqueToken(value) {
        if (typeof value !== 'string') return false;
        if (value.length < OPAQUE_MIN_LENGTH) return false;
        if (/\s/.test(value)) return false;
        return OPAQUE_CHARSET.test(value);
    }

    /**
     * 真正性主張のラベル付きか（REQ-G7）。
     * @param {*} value
     * @returns {string} - 見つかったラベル。無ければ空文字
     */
    function authenticityLabel(value) {
        if (typeof value !== 'string') return '';
        const match = value.trim().match(AUTHENTICITY_LABEL);
        return match ? match[0].replace(/\s*[:=]$/, '').toLowerCase() : '';
    }

    // グラフ内のサンプラー（名前で分かるもの）と、抽出できるパラメータ。
    const SAMPLER_NAME = /(?:KSampler|SamplerCustom)/i;
    // 名前が近いだけで実際にはサンプリングしないノード（サンプラー選択）。
    const NOT_SAMPLER_NAME = /^KSamplerSelect$/i;
    const GRAPH_PARAM_KEYS = ['seed', 'noise_seed', 'steps', 'cfg'];

    function hasScalarValue(value) {
        if (value == null || Array.isArray(value)) return false;
        return String(value).trim() !== '';
    }

    function parseStructured(value) {
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
        if (typeof value !== 'string') return null;
        const text = value.trim();
        if (!text || (text[0] !== '{' && text[0] !== '[')) return null;
        try {
            return JSON.parse(text);
        } catch (_) {
            return null;
        }
    }

    function graphNodesOf(parsed) {
        if (!parsed || typeof parsed !== 'object') return null;
        if (Array.isArray(parsed.nodes)) return parsed.nodes;
        const nodes = [];
        for (const key of Object.keys(parsed)) {
            const value = parsed[key];
            if (value && typeof value === 'object' && !Array.isArray(value) &&
                (value.class_type || value.inputs)) nodes.push(value);
        }
        return nodes.length > 0 ? nodes : null;
    }

    /**
     * グラフにサンプラー（正負の両方にリンクが入り seed / steps を持つノードを
     * 含む）が在り、seed / steps / cfg のいずれかが抽出できるか。
     * プロンプト本文を持たない条件付けでも、これが揃えば生成記録として扱う。
     * @param {*} value - graph carrier (object or JSON string)
     * @returns {boolean}
     */
    function hasGraphGenerationSignal(value) {
        const nodes = graphNodesOf(parseStructured(value));
        if (!nodes) return false;
        for (const node of nodes) {
            if (!node || typeof node !== 'object') continue;
            const type = String(node.class_type || node.type || '');
            const objectInputs = node.inputs && typeof node.inputs === 'object' && !Array.isArray(node.inputs)
                ? node.inputs
                : {};
            // UI 形式は接続も値も配列（{name, link} / {name, value}）で来る。
            const arrayInputs = Array.isArray(node.inputs) ? node.inputs.filter(Boolean) : [];
            const hasNamedPort = name => arrayInputs.some(input =>
                String(input.name || '').toLowerCase() === name && input.link != null);
            const hasPorts = (Array.isArray(objectInputs.positive) && Array.isArray(objectInputs.negative)) ||
                (hasNamedPort('positive') && hasNamedPort('negative'));
            // 抽出できるパラメータは名前で分かるものだけ。widget の並びは型ごとに
            // 違うため、位置から seed / steps を推測しない。
            const hasParam = GRAPH_PARAM_KEYS.some(key =>
                hasScalarValue(objectInputs[key]) ||
                arrayInputs.some(input => String(input.name || '').toLowerCase() === key && hasScalarValue(input.value)));
            if (!hasParam) continue;
            if (SAMPLER_NAME.test(type) && !NOT_SAMPLER_NAME.test(type)) return true;
            if (hasPorts) return true;
        }
        return false;
    }

    /**
     * テキストチャンク集合の形か（値がすべて文字列の JSON オブジェクト）。
     * NovelAI の PNG はチャンク集合をまとめて JSON にした形で Stealth に埋まる
     * ことがある。中身の解釈は 1 段だけ展開して既存の規則に任せる。
     * @param {*} value
     * @returns {Object|null}
     */
    function chunkSetOf(value) {
        const parsed = parseStructured(value);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const entries = Object.entries(parsed);
        if (entries.length === 0) return null;
        if (!entries.every(entry => typeof entry[1] === 'string')) return null;
        return parsed;
    }

    /**
     * 散文が生成記録の様式に一致するか（REQ-G5 / D3）。
     * 言語や文面のブラックリストは作らない。既知の生成様式に当たるかだけを見る。
     * @param {*} value
     * @returns {boolean}
     */
    function hasGenerationText(value) {
        if (value == null) return false;
        if (typeof value === 'object') return hasJsonGenerationShape(value);
        if (typeof value !== 'string') return false;
        const text = value.trim();
        if (!text) return false;
        if (A1111_TEXT.test(text)) return true;
        if (MIDJOURNEY_TEXT.test(text)) return true;
        return hasJsonGenerationShape(text);
    }

    /**
     * Software の値を解釈する（REQ-G3）。
     * 名前を持つ値だけを来歴として能動化する。UUID や版番号のみの値は不活性。
     * @param {*} value
     * @returns {{active:boolean, toolName:string, reason:string}}
     */
    function classifySoftware(value) {
        if (value == null) return { active: false, toolName: '', reason: 'software-empty' };
        const text = typeof value === 'string' ? value.trim() : '';
        if (!text) return { active: false, toolName: '', reason: 'software-empty' };
        const letters = (text.match(/[A-Za-z]/g) || []).length;
        if (letters < 3) return { active: false, toolName: '', reason: 'software-version-only' };
        if (/^[{[]/.test(text)) return { active: false, toolName: '', reason: 'software-structured' };
        // 英字をほとんど含まない UUID／ハッシュ。
        const compact = text.replace(/[{}\s,"']/g, '');
        if (/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i.test(compact)) {
            return { active: false, toolName: '', reason: 'software-opaque-id' };
        }
        return { active: true, toolName: text, reason: 'software-named' };
    }

    /**
     * 値が実質的に空か（空白のみの文字列、空配列、空オブジェクト）。
     * @param {*} value
     * @returns {boolean}
     */
    function isBlankValue(value) {
        if (value == null) return true;
        if (typeof value === 'string') return value.trim() === '';
        if (Array.isArray(value)) return value.length === 0;
        if (typeof value === 'object') return Object.keys(value).length === 0;
        return false;
    }

    /**
     * 1件のエントリを分類する（純関数）。
     * @param {string} key - 抽出キー（`Video Tag: ...` を含む）
     * @param {*} value - 抽出値
     * @returns {{key:string, category:string, reason:string, active:boolean, toolName:string}}
     */
    function classifyEntry(key, value) {
        const rawKey = String(key == null ? '' : key);
        const normalized = normalizeKey(rawKey);
        const entry = (category, reason, extra) => ({
            key: rawKey,
            category,
            reason,
            active: true,
            toolName: '',
            ...(extra || {}),
        });

        // REQ-G2: the `Video Tag:` bucket holds whatever the video parser could
        // not interpret. It never establishes a display, whatever the key says.
        if (/^video\s*tag\s*:/i.test(rawKey)) {
            return entry(CATEGORY.PROVENANCE, 'uninterpreted-video-tag');
        }
        if (NON_DATA_KEYS.has(normalized)) return entry(CATEGORY.PROVENANCE, 'extraction-bookkeeping');
        // 空のエントリは記録ではない（空の parameters でバッジを出さず、
        // 画素 LSB の走査も止めない）。空白だけの文字列と空配列も空として扱う。
        if (isBlankValue(value)) {
            return entry(CATEGORY.PROVENANCE, 'empty');
        }

        // 生成元の帰属（`generator`／`Generator`）は来歴。単独では生成記録ではなく、
        // 実際のシグナルは prompt／workflow 側が持つ（D3）。
        if (normalized === 'generator') return entry(CATEGORY.PROVENANCE, 'generator-attribution');

        // Stealth payloads are generation records only when the payload itself is
        // one: a partial or undecodable decode has no body to show, and a payload
        // that is not a record shape stays a provenance note.
        if (/^stealth\s*png\s*info/i.test(rawKey)) {
            if (/·\s*(?:partial|undecodable)\b/i.test(rawKey)) {
                return entry(CATEGORY.PROVENANCE, 'stealth-payload-unreadable');
            }
            if (hasGenerationText(value)) return entry(CATEGORY.GENERATION, 'stealth-payload');
            // テキストチャンク集合の形なら、1 段展開した中身で判定する。
            const chunkSet = chunkSetOf(value);
            if (chunkSet && Object.values(chunkSet).some(text => hasGenerationText(text))) {
                return entry(CATEGORY.GENERATION, 'stealth-payload-chunk-set');
            }
            return entry(CATEGORY.PROVENANCE, 'stealth-payload-uninterpreted');
        }

        // REQ-G3: Software is provenance, never a generation signal.
        if (normalized === 'software') {
            const software = classifySoftware(value);
            return entry(CATEGORY.PROVENANCE, software.reason, {
                active: software.active,
                toolName: software.toolName,
            });
        }

        // REQ-G4: dates are provenance, and are not "metadata" for Stealth.
        if (isDateKey(rawKey) && (isDateValue(value) || typeof value === 'number')) {
            return entry(CATEGORY.PROVENANCE, 'date');
        }

        if (GRAPH_CARRIER_KEYS.has(normalized)) {
            if (normalized === 'parameters') {
                // REQ-C1: a graph embedded in `parameters` is a workflow, not prose.
                if (!looksStructured(value)) return entry(CATEGORY.GENERATION, 'parameters');
                // サンプラーとパラメータが揃ったグラフは生成記録として扱う
                // （プロンプト本文を持たない条件付けでも表示の根拠になる）。
                return hasGraphGenerationSignal(value)
                    ? entry(CATEGORY.GENERATION, 'graph-generation-signal')
                    : entry(CATEGORY.WORKFLOW, 'graph-in-parameters');
            }
            if (!looksStructured(value)) return entry(CATEGORY.GENERATION, 'prompt-carrier');
            return hasGraphGenerationSignal(value)
                ? entry(CATEGORY.GENERATION, 'graph-generation-signal')
                : entry(CATEGORY.WORKFLOW, 'graph');
        }
        if (PROMPT_CARRIER_KEYS.has(normalized)) {
            return looksStructured(value)
                ? entry(CATEGORY.WORKFLOW, 'graph')
                : entry(CATEGORY.GENERATION, 'prompt-carrier');
        }
        if (PLATFORM_RECORD_KEYS.has(normalized)) {
            return entry(CATEGORY.GENERATION, 'platform-record');
        }

        // REQ-G7: 真正性主張・読み解けない不透明レコードは来歴。
        // 担体キー（prompt／uc／記録）の**後**で見る。順序を逆にすると、本物の
        // プロンプトが空白なしの長い1トークンや `Hash:` 始まりのときに落ちる。
        const label = authenticityLabel(value);
        if (label) return entry(CATEGORY.PROVENANCE, `signature:${label}`);
        if (isOpaqueToken(value)) return entry(CATEGORY.PROVENANCE, 'opaque-token');

        // REQ-G5: prose is promoted only by its content.
        if (PROSE_KEYS.has(normalized)) {
            return hasGenerationText(value)
                ? entry(CATEGORY.GENERATION, 'generation-text')
                : entry(CATEGORY.DESCRIPTIVE, 'prose');
        }

        if (GENERATION_PARAMETER_KEYS.has(normalized)) {
            const text = typeof value === 'string' ? value.trim() : '';
            if (!text && typeof value !== 'number') return entry(CATEGORY.PROVENANCE, 'empty');
            // `width` / `height` / `size` are also container facts, but when a
            // generator writes them as its own key they describe the generation.
            return entry(CATEGORY.GENERATION, 'generation-parameter');
        }

        if (PROVENANCE_KEYS.has(normalized)) {
            return entry(CATEGORY.PROVENANCE, 'provenance-key');
        }

        // REQ-G7 / 原則3: anything the tables do not know is kept, but it is
        // never a reason to show a badge. (U-1: a key name alone is not a signal.)
        return entry(CATEGORY.PROVENANCE, 'unclassified');
    }

    /**
     * WebM の Tags 配列を1件ずつ分類する。
     * @param {Array} tags
     * @returns {Array<Object>}
     */
    function classifyWebmTags(tags) {
        if (!Array.isArray(tags)) return [];
        const entries = [];
        for (const tag of tags) {
            if (!tag || typeof tag !== 'object') continue;
            const name = typeof tag.name === 'string' ? tag.name : '';
            if (!name) continue;
            const classified = classifyEntry(name, tag.value == null ? '' : tag.value);
            entries.push({ ...classified, key: `WebM Tag: ${name}` });
        }
        return entries;
    }

    /**
     * メタデータ全体を分類する。
     * @param {Object|null} metadata
     * @returns {{entries:Array<Object>, hasGeneration:boolean, hasWorkflow:boolean,
     *   hasDisplaySignal:boolean, hasGenerationCarrier:boolean, toolNames:Array<string>}}
     */
    function classifyMetadata(metadata) {
        const entries = [];
        const toolNames = [];
        if (metadata && typeof metadata === 'object') {
            for (const key of Object.keys(metadata)) {
                const value = metadata[key];
                if (normalizeKey(key) === 'webmtags') {
                    const tagEntries = classifyWebmTags(value);
                    if (tagEntries.length > 0) {
                        entries.push(...tagEntries);
                        continue;
                    }
                }
                const classified = classifyEntry(key, value);
                entries.push(classified);
                if (classified.toolName) toolNames.push(classified.toolName);
            }
        }
        const hasGeneration = entries.some(entry => entry.category === CATEGORY.GENERATION);
        const hasWorkflow = entries.some(entry => entry.category === CATEGORY.WORKFLOW);
        return {
            entries,
            hasGeneration,
            hasWorkflow,
            hasDisplaySignal: hasGeneration || hasWorkflow,
            // U-5 (Stealth suppression) works on the carrier keys themselves:
            // an A1111 `parameters` block suppresses the pixel scan even when it
            // is only `Version: ComfyUI`, and a `Description`/`Comment` counts
            // because the decided rule lists it. Dates, Software, encoder tags
            // and container structure do not (REQ-G4).
            // 空の値は担体ではない（`{parameters: ''}` で画素走査を止めない）。
            hasGenerationCarrier: entries.some(entry => entry.reason !== 'empty' && isStealthCarrierKey(entry.key)),
            toolNames,
        };
    }

    /**
     * Stealth 抑制の対象キーか（U-5 の列挙）。
     * @param {string} key
     * @returns {boolean}
     */
    function isStealthCarrierKey(key) {
        const raw = String(key == null ? '' : key);
        if (/^stealth\s*png\s*info/i.test(raw)) return false;
        const normalized = normalizeKey(raw);
        if (PROSE_KEYS.has(normalized)) return true;
        return GRAPH_CARRIER_KEYS.has(normalized) ||
            PROMPT_CARRIER_KEYS.has(normalized) ||
            PLATFORM_RECORD_KEYS.has(normalized);
    }

    /**
     * 表示（バッジ／一覧／モーダル）を成立させるシグナルがあるか。
     * 原則1: 生成シグナルか workflow シグナルのどちらかがある場合に限る。
     * @param {Object|null} metadata
     * @returns {boolean}
     */
    function hasDisplaySignal(metadata) {
        if (!metadata || typeof metadata !== 'object') return false;
        // デバッグ全検出では、抽出結果そのものを見せるのが目的なので常に通す。
        if (metadata.__debugDetection) return true;
        return classifyMetadata(metadata).hasDisplaySignal;
    }

    /**
     * Stealth を抑制してよいか（U-5 / REQ-G6）。
     * @param {Object|null} metadata
     * @returns {boolean}
     */
    function hasStealthGenerationCarrier(metadata) {
        if (!metadata || typeof metadata !== 'object') return false;
        return classifyMetadata(metadata).hasGenerationCarrier;
    }

    const api = {
        CATEGORY,
        normalizeKey,
        classifyEntry,
        classifyMetadata,
        classifySoftware,
        classifyWebmTags,
        hasDisplaySignal,
        hasStealthGenerationCarrier,
        hasGenerationText,
        hasJsonGenerationShape,
        isDateKey,
        isDateValue,
        isOpaqueToken,
        authenticityLabel,
        isStealthCarrierKey,
        hasGraphGenerationSignal,
    };

    root.MetadataClassifier = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
