/* Pure ComfyUI graph normalizer shared by metadata rendering and tests. */
(function (root) {
    'use strict';

    // Abort silently: this file is injected by the service worker, and a throw
    // from an injected file cannot be caught by the extension — it always lands
    // in the page console as an uncaught error. Not defining ComfyUIParser is
    // the whole point of the guard, so returning is enough.
    if (root.__aiMetaViewerAbortUiModule === true) return;

    const MAX_NODES = 10000;
    const OUTPUT_TYPE = /^(?:SaveImage|PreviewImage|SaveAnimated|VideoCombine|VHS_VideoCombine|SaveVideo|SaveGif)/i;
    const TEXT_TYPE = /(?:CLIPTextEncode|TextEncode)/i;
    const SAMPLER_TYPE = /(?:KSampler|SamplerCustom)/i;
    const MODEL_TYPE = /(?:CheckpointLoader|UNETLoader|DiffusionModelLoader)/i;
    // ガイダー鎖を持つグラフか（D1 のゲート）。BasicGuider 等のコアノードを含む。
    const GUIDER_CHAIN_TYPE = /(?:Guider|MiniMaxH3Director)/i;
    const LORA_TYPE = /LoraLoader/i;
    const MAX_GRAPH_WORK = 100000;
    // 連結でコピーした文字数 1 作業単位あたりの目安。文字列の肥大そのものを
    // 予算で頭打ちにするための換算で、既存の作業量の粒度を変えない。
    const COPIED_CHARS_PER_WORK = 256;
    // 走査結果の併合（訪問済みノード id の複製）1 件あたりの換算文字数。
    const MERGE_ID_COST_CHARS = 64;
    // 件数上限に当たったときだけ作る、完全一致判定用の一覧索引。
    const CAP_INDEX = new WeakMap();
    // 満杯時の候補絞り込みキーに使う標本の文字数（前後それぞれ）。
    const CAP_SAMPLE_CHARS = 32;
    // 予測用の安いキー索引（一覧ごと）。
    const CHEAP_INDEX = new WeakMap();
    const MAX_GRAPH_LINKS = 20000;
    const MAX_SUMMARY_ITEMS = 200;
    const MAX_SUMMARY_OUTPUTS = 100;

    //
    // Text resolver table (skeleton).
    //
    // Only node semantics that have been verified are listed here. A node type
    // that is missing from the table produces no prompt text at all: the
    // resolver never guesses by position, so a half-understood custom node
    // cannot invent a prompt (or swap positive and negative).
    //
    // Entry shape:
    //   fields          ordered input names that carry prompt text (literal or link)
    //   join            separator used when more than one field resolves (default '\n')
    //   prefer          take the first non-empty field only (wildcards)
    //   role            'carrier' (default) or 'concat'
    //   parts           explicit concat inputs, or partsPattern + sort ('numeric'|'alpha')
    //   delimiterField  concat separator input name (default 'delimiter')
    //   delimiterMode   'named' maps none/space/comma/newline, otherwise literal
    //   defaultDelimiter used when the delimiter input is absent/empty
    //   widgets         optional widgets_values order for UI-format (workflow) graphs
    //   outputs / negativeFields  reserved for later stages
    //
    const TEXT_RESOLVERS = new Map();

    function normalizeResolverType(type) {
        return String(type == null ? '' : type).trim().toLowerCase();
    }

    function registerTextResolver(type, spec) {
        const key = normalizeResolverType(type);
        if (!key || !spec || typeof spec !== 'object') return false;
        const fields = Array.isArray(spec.fields)
            ? spec.fields.filter(field => typeof field === 'string' && field.trim())
            : [];
        const partsPattern = typeof spec.partsPattern === 'string' ? spec.partsPattern : '';
        const role = spec.role === 'concat' ? 'concat' : 'carrier';
        if (role === 'concat') {
            if (!Array.isArray(spec.parts) && !partsPattern) return false;
        } else if (fields.length === 0) {
            return false;
        }
        const entry = {
            role,
            fields: fields.slice(),
            join: typeof spec.join === 'string' ? spec.join : '\n',
        };
        if (Array.isArray(spec.parts) && spec.parts.length > 0) {
            entry.parts = spec.parts.filter(part => typeof part === 'string' && part.trim());
        }
        if (partsPattern) entry.partsPattern = partsPattern;
        if (spec.sort === 'numeric' || spec.sort === 'alpha') entry.sort = spec.sort;
        if (spec.prefer === true) entry.prefer = true;
        if (typeof spec.previewField === 'string' && spec.previewField.trim()) {
            entry.previewField = spec.previewField;
        }
        if (typeof spec.delimiterField === 'string' && spec.delimiterField.trim()) {
            entry.delimiterField = spec.delimiterField;
        }
        if (spec.delimiterMode === 'named') entry.delimiterMode = 'named';
        if (typeof spec.defaultDelimiter === 'string') entry.defaultDelimiter = spec.defaultDelimiter;
        if (Array.isArray(spec.widgets) && spec.widgets.length > 0) {
            entry.widgets = spec.widgets.filter(field => typeof field === 'string' && field.trim());
        }
        if (Array.isArray(spec.negativeFields) && spec.negativeFields.length > 0) {
            entry.negativeFields = spec.negativeFields.slice();
        }
        if (Array.isArray(spec.outputs) && spec.outputs.length > 0) {
            entry.outputs = spec.outputs.slice();
        }
        TEXT_RESOLVERS.set(key, entry);
        return true;
    }

    function textResolverFor(type) {
        return TEXT_RESOLVERS.get(normalizeResolverType(type)) || null;
    }

    function resetTextResolvers() {
        TEXT_RESOLVERS.clear();
        BUILTIN_TEXT_RESOLVERS.forEach(spec => registerTextResolver(spec.type, spec));
    }

    // Verified core text encoders. Custom-node packs are intentionally absent
    // until their semantics are confirmed against their source.
    const BUILTIN_TEXT_RESOLVERS = [
        // --- encoders (role comes from the consumer) -----------------------
        { type: 'CLIPTextEncode', fields: ['text'], widgets: ['text'] },
        { type: 'CLIPTextEncodeSDXL', fields: ['text_g', 'text_l'], widgets: ['width', 'height', 'crop_w', 'crop_h', 'target_width', 'target_height', 'text_g', 'text_l'] },
        { type: 'CLIPTextEncodeSDXLRefiner', fields: ['text'], widgets: ['ascore', 'width', 'height', 'text'] },
        { type: 'CLIPTextEncodeFlux', fields: ['clip_l', 't5xxl'], widgets: ['clip_l', 't5xxl', 'guidance'] },
        { type: 'CLIPTextEncodeSD3', fields: ['clip_l', 'clip_g', 't5xxl'], widgets: ['clip_l', 'clip_g', 't5xxl', 'empty_padding'] },
        { type: 'CLIPTextEncodePixArtAlpha', fields: ['text'] },
        { type: 'CLIPTextEncodeHunyuanDiT', fields: ['bert', 'mt5xl'], widgets: ['bert', 'mt5xl'] },
        // class_type strings, not Python class names: Inspire appends
        // " //Inspire" and essentials registers the SDXL encoder as
        // "CLIPTextEncodeSDXL+".
        { type: 'CLIPTextEncodeWithWeight //Inspire', fields: ['text'] },
        { type: 'CLIPTextEncodeSDXL+', fields: ['text'] },
        { type: 'smZ CLIPTextEncode', fields: ['text', 'text_g', 'text_l'] },
        { type: 'Text to Conditioning', fields: ['text'] },
        { type: 'CLIPTextEncode (NSP)', fields: ['text'] },

        // --- plain STRING holders -----------------------------------------
        { type: 'PrimitiveString', fields: ['value'], widgets: ['value'] },
        { type: 'PrimitiveStringMultiline', fields: ['value'], widgets: ['value'] },
        { type: 'Text Prompt (JPS)', fields: ['text'] },
        { type: 'Text Multiline', fields: ['text'] },
        { type: 'StringConstant', fields: ['string'] },
        { type: 'StringConstantMultiline', fields: ['string'] },
        { type: 'DF_Text', fields: ['Text'] },
        { type: 'DF_Text_Box', fields: ['Text'] },
        { type: 'Power Prompt (rgthree)', fields: ['prompt'] },
        { type: 'Power Prompt - Simple (rgthree)', fields: ['prompt'] },
        { type: 'SDXL Power Prompt - Positive (rgthree)', fields: ['prompt_g', 'prompt_l'] },
        { type: 'SDXL Power Prompt - Simple / Negative (rgthree)', fields: ['prompt_g', 'prompt_l'] },
        { type: 'PromptBuilder //Inspire', fields: ['text'] },
        { type: 'TextEncodeForSamplerParams', fields: ['text'] },

        // --- prompt compositors: show the field texts, or the recorded
        // preview when the node saved one (the node's own tag selection is not
        // reproduced here). ---
        {
            type: 'DanbooruPositivePromptEncode',
            fields: ['quality_and_style', 'danbooru_tags'],
            previewField: 'converted_prompt_preview',
        },

        // --- wildcard: the expanded text is what actually got encoded ----
        { type: 'ImpactWildcardProcessor', fields: ['populated_text', 'wildcard_text'], prefer: true },
        { type: 'ImpactWildcardEncode', fields: ['populated_text', 'wildcard_text'], prefer: true },
        { type: 'WildcardEncode //Inspire', fields: ['populated_text', 'wildcard_text'], prefer: true },

        // --- concatenation (deterministic, declaration order) ------------
        { type: 'Text Concatenate (JPS)', role: 'concat', parts: ['text1', 'text2', 'text3', 'text4', 'text5'], delimiterField: 'delimiter', delimiterMode: 'named' },
        { type: 'StringConcatenate', role: 'concat', parts: ['string_a', 'string_b'], delimiterField: 'delimiter', defaultDelimiter: '' },
        { type: 'JoinStrings', role: 'concat', parts: ['string1', 'string2'], delimiterField: 'delimiter', defaultDelimiter: ' ' },
        { type: 'JoinStringMulti', role: 'concat', partsPattern: '^string_\\d+$', sort: 'numeric', delimiterField: 'delimiter', defaultDelimiter: ' ' },
        { type: 'Text Concatenate', role: 'concat', partsPattern: '^text_[a-z]$', sort: 'alpha', delimiterField: 'delimiter', defaultDelimiter: ', ' },
        { type: 'SDPromptMerger', fields: ['text_g', 'text_l'], join: '\n' },
        // Comfyroll (verified in nodes/nodes_core.py and nodes/nodes_utils_text.py):
        // CR Combine Prompt joins part1..part4 with `separator` (default ','),
        // CR Text Concatenate returns text1 + separator + text2 (text1/text2 are
        // forceInput, so only the separator is a widget).
        {
            type: 'CR Combine Prompt',
            role: 'concat',
            parts: ['part1', 'part2', 'part3', 'part4'],
            delimiterField: 'separator',
            defaultDelimiter: ',',
            widgets: ['part1', 'part2', 'part3', 'part4', 'separator'],
        },
        {
            type: 'CR Text Concatenate',
            role: 'concat',
            parts: ['text1', 'text2'],
            delimiterField: 'separator',
            defaultDelimiter: '',
            widgets: ['separator'],
        },

        // --- director (MiniMaxH3) ----------------------------------------
        // プロンプトは Director ノードが持ち、Guide → BasicGuider →
        // SamplerCustomAdvanced の条件付け鎖でサンプラーへ届く（D1）。
        { type: 'MiniMaxH3Director', fields: ['prompt'], widgets: ['prompt'] },
        { type: 'MiniMaxH3DirectorGuide', fields: ['prompt'], widgets: ['prompt'] },
    ];
    BUILTIN_TEXT_RESOLVERS.forEach(spec => registerTextResolver(spec.type, spec));

    // Python's json.dumps writes bare NaN/Infinity, which JSON.parse rejects.
    // ComfyUI API prompts contain them whenever a widget evaluates to NaN
    // (MathExpression, Random Number, ...), so the whole graph would otherwise
    // be dropped. Replace those tokens with null, but only outside strings.
    const NON_FINITE_TOKEN = /^(?:-?Infinity|NaN)/;
    const IDENT_CHAR = /[\w$.]/;

    function relaxNonFiniteJson(text) {
        if (!text.includes('NaN') && !text.includes('Infinity')) return text;
        let out = '';
        let inString = false;
        let escaped = false;
        let index = 0;
        while (index < text.length) {
            const char = text[index];
            if (inString) {
                out += char;
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') inString = false;
                index += 1;
                continue;
            }
            if (char === '"') {
                inString = true;
                out += char;
                index += 1;
                continue;
            }
            const token = NON_FINITE_TOKEN.exec(text.slice(index, index + 10));
            const previous = index > 0 ? text[index - 1] : '';
            const next = text[index + (token ? token[0].length : 0)] || '';
            if (token && !IDENT_CHAR.test(previous) && !IDENT_CHAR.test(next)) {
                out += 'null';
                index += token[0].length;
                continue;
            }
            out += char;
            index += 1;
        }
        return out;
    }

    function parseJson(value) {
        if (typeof value !== 'string') return value;
        const text = value.trim();
        if (!text || (text[0] !== '{' && text[0] !== '[')) return null;
        try { return JSON.parse(quoteUnsafeIntegers(relaxNonFiniteJson(text))); } catch (_) { /* fall through */ }
        try { return JSON.parse(text); } catch (_) { return null; }
    }

    // Seed などの 64bit 整数は JSON.parse の Number 変換で精度を落とす
    // （9007199254740993 -> 9007199254740992）。文字列内を避けて安全整数を
    // 超える整数リテラルだけを引用符で包み、値の桁をそのまま残す。
    const NUMBER_TOKEN = /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/;

    function quoteUnsafeIntegers(text) {
        if (!/\d{16}/.test(text)) return text;
        let out = '';
        let inString = false;
        let escaped = false;
        let index = 0;
        while (index < text.length) {
            const char = text[index];
            if (inString) {
                out += char;
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') inString = false;
                index += 1;
                continue;
            }
            if (char === '"') {
                inString = true;
                out += char;
                index += 1;
                continue;
            }
            if (char === '-' || (char >= '0' && char <= '9')) {
                // 小数部・指数部まで含めて 1 つの数値として読む。整数部だけを
                // 見て引用符を挿すと、長い小数部を持つ値を壊して JSON 全体が
                // 解析できなくなる。
                const token = NUMBER_TOKEN.exec(text.slice(index));
                if (token) {
                    const literal = token[0];
                    const isInteger = !/[.eE]/.test(literal);
                    if (isInteger && !Number.isSafeInteger(Number(literal))) {
                        out += `"${literal}"`;
                    } else {
                        out += literal;
                    }
                    index += literal.length;
                    continue;
                }
            }
            out += char;
            index += 1;
        }
        return out;
    }

    function display(value) {
        if (value == null) return '';
        if (typeof value === 'string') return value.trim();
        if (typeof value === 'number' || typeof value === 'boolean') return String(value);
        return '';
    }

    /**
     * 値が JSON 等の構造物として始まっているか（パースはしない）。
     * 巨大な workflow を抱えたまま形だけを見るための軽い判定。
     * @param {*} value
     * @returns {boolean}
     */
    function looksStructured(value) {
        if (value && typeof value === 'object') return true;
        if (typeof value !== 'string') return false;
        const head = value.trimStart()[0];
        return head === '{' || head === '[';
    }

    function nodeType(node) {
        return String(node?.class_type || node?.type || node?.title || 'Unknown');
    }

    function widgetValuesFor(node) {
        const values = Array.isArray(node?.widgets_values) ? node.widgets_values : [];
        const type = nodeType(node);
        let names = [];
        const resolver = textResolverFor(type);
        if (resolver && Array.isArray(resolver.widgets)) names = resolver.widgets;
        else if (/^CheckpointLoaderSimple$/i.test(type)) names = ['ckpt_name'];
        // Widget order as declared by the node packs (INPUT_TYPES order):
        // efficiency-nodes `TSC_EfficientLoader` and Easy-Use `fullLoader`.
        // UI workflows keep the literal positive/negative here, not in `inputs`.
        else if (/^Efficient Loader$/i.test(type)) names = [
            'ckpt_name', 'vae_name', 'clip_skip', 'lora_name', 'lora_model_strength',
            'lora_clip_strength', 'positive', 'negative', 'token_normalization',
            'weight_interpretation', 'empty_latent_width', 'empty_latent_height', 'batch_size',
        ];
        else if (/^easy fullLoader$/i.test(type)) names = [
            'ckpt_name', 'config_name', 'vae_name', 'clip_skip', 'lora_name',
            'lora_model_strength', 'lora_clip_strength', 'resolution', 'empty_latent_width',
            'empty_latent_height', 'positive', 'positive_token_normalization',
            'positive_weight_interpretation', 'negative', 'negative_token_normalization',
            'negative_weight_interpretation', 'batch_size', 'a1111_prompt_style',
        ];
        else if (/^(?:UNETLoader|DiffusionModelLoader)$/i.test(type)) names = ['unet_name'];
        else if (/LoraLoaderModelOnly/i.test(type)) names = ['lora_name', 'strength_model'];
        else if (/LoraLoader/i.test(type)) names = ['lora_name', 'strength_model', 'strength_clip'];
        else if (/KSamplerAdvanced/i.test(type)) names = ['add_noise', 'noise_seed', 'control_after_generate', 'steps', 'cfg', 'sampler_name', 'scheduler', 'start_at_step', 'end_at_step', 'return_with_leftover_noise'];
        else if (/KSampler/i.test(type)) names = ['seed', 'control_after_generate', 'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise'];
        else if (/CLIPTextEncodeSDXL/i.test(type)) names = ['width', 'height', 'crop_w', 'crop_h', 'target_width', 'target_height', 'text_g', 'text_l'];
        else if (TEXT_TYPE.test(type) && !LOADER_TYPE.test(type)) names = ['text'];
        else if (/VHS_VideoCombine|VideoCombine/i.test(type)) names = ['frame_rate', 'loop_count', 'filename_prefix', 'format', 'pingpong', 'save_output'];
        const result = {};
        names.forEach((name, index) => {
            if (index < values.length && values[index] !== undefined) result[name] = values[index];
        });
        return result;
    }

    function normalizeGraph(graphValue) {
        const graph = parseJson(graphValue);
        if (!graph || typeof graph !== 'object') return null;
        let sourceNodes;
        let sourceTruncated = false;
        if (Array.isArray(graph.nodes)) {
            sourceTruncated = graph.nodes.length > MAX_NODES;
            sourceNodes = graph.nodes.slice(0, MAX_NODES);
        } else {
            sourceNodes = [];
            for (const id in graph) {
                if (!Object.prototype.hasOwnProperty.call(graph, id)) continue;
                const value = graph[id];
                if (!value || typeof value !== 'object' || Array.isArray(value) || !(value.class_type || value.inputs)) continue;
                if (sourceNodes.length >= MAX_NODES) {
                    sourceTruncated = true;
                    break;
                }
                sourceNodes.push({ ...value, id });
            }
        }
        if (sourceNodes.length === 0) return null;

        const nodes = new Map();
        const inbound = new Map();
        let graphLinkCount = 0;
        for (const raw of sourceNodes) {
            if (!raw || typeof raw !== 'object') continue;
            // UI-format graphs mark muted (2) and bypassed (4) nodes. They did
            // not run, so their widgets must not supply prompts or LoRAs.
            const mode = Number(raw.mode);
            if (mode === 2 || mode === 4) continue;
            const id = String(raw.id ?? raw.node_id ?? '');
            if (!id || nodes.has(id)) continue;
            const rawInputs = Object.create(null);
            if (raw.inputs && typeof raw.inputs === 'object' && !Array.isArray(raw.inputs)) {
                Object.assign(rawInputs, raw.inputs);
            }
            const uiInputs = Array.isArray(raw.inputs) ? raw.inputs : [];
            for (const input of uiInputs) {
                if (input && typeof input.name === 'string' && Object.prototype.hasOwnProperty.call(input, 'value')) {
                    rawInputs[input.name] = input.value;
                }
            }
            Object.assign(rawInputs, widgetValuesFor(raw));
            const type = nodeType(raw);
            const node = {
                id,
                raw,
                type,
                title: String(raw.title || raw.properties?.['Node name'] || type),
                inputs: rawInputs,
                // Resolved once per node: the table is static for the duration
                // of a summarize() call, and this keeps the hot path off
                // repeated trim/lowercase work.
                resolver: TEXT_RESOLVERS.get(normalizeResolverType(type)) || null,
            };
            nodes.set(id, node);
            inbound.set(id, []);
        }

        const addLink = (targetId, inputName, originId, originSlot = null) => {
            const target = inbound.get(String(targetId));
            if (!target || !nodes.has(String(originId))) return;
            if (graphLinkCount >= MAX_GRAPH_LINKS) {
                sourceTruncated = true;
                return;
            }
            target.push({ name: String(inputName || ''), originId: String(originId), originSlot });
            graphLinkCount += 1;
        };

        // API prompt format stores each connected input as [nodeId, outputSlot].
        for (const node of nodes.values()) {
            if (Array.isArray(node.raw.inputs)) continue;
            for (const [name, value] of Object.entries(node.raw.inputs || {})) {
                if (Array.isArray(value) && value.length >= 1 && nodes.has(String(value[0]))) {
                    addLink(node.id, name, value[0], value[1]);
                }
            }
        }

        // UI workflow links are [linkId, originNode, originSlot, targetNode, targetSlot, type].
        const workflowLinks = Array.isArray(graph.links) ? graph.links : [];
        const linksById = new Map();
        let workflowLinkCount = 0;
        for (const link of workflowLinks) {
            if (++workflowLinkCount > MAX_GRAPH_LINKS) {
                sourceTruncated = true;
                break;
            }
            if (Array.isArray(link) && link.length >= 5) linksById.set(String(link[0]), link);
            else if (link && typeof link === 'object') linksById.set(String(link.id), link);
        }
        for (const node of nodes.values()) {
            if (!Array.isArray(node.raw.inputs)) continue;
            node.raw.inputs.forEach((input, targetSlot) => {
                if (!input || input.link == null) return;
                const link = linksById.get(String(input.link));
                if (!link) return;
                const originId = Array.isArray(link) ? link[1] : link.origin_id ?? link.originId;
                const originSlot = Array.isArray(link) ? link[2] : link.origin_slot ?? link.originSlot;
                addLink(node.id, input.name, originId, originSlot);
                void targetSlot;
            });
        }

        return { nodes, inbound, limited: sourceTruncated };
    }

    function inputValue(node, ...names) {
        const keys = Object.keys(node.inputs || {});
        for (const name of names) {
            if (Object.prototype.hasOwnProperty.call(node.inputs, name)) {
                const value = node.inputs[name];
                if (!(Array.isArray(value) && value.length >= 1)) {
                    const text = display(value);
                    if (text) return text;
                }
            }
            const key = keys.find(candidate => candidate.toLowerCase() === name.toLowerCase());
            if (key && !(Array.isArray(node.inputs[key]) && node.inputs[key].length >= 1)) {
                const text = display(node.inputs[key]);
                if (text) return text;
            }
        }
        return '';
    }

    // Primitive value nodes (PrimitiveInt/Float/String, ...) keep their payload
    // in widgets_values or in a plain scalar input. Reading it is what makes a
    // linked seed/steps value visible instead of vanishing with the link.
    const SCALAR_INPUT_KEYS = ['value', 'seed', 'int', 'number', 'noise_seed'];
    const MAX_SCALAR_LINK_DEPTH = 8;

    function scalarFromInputs(inputs) {
        if (!inputs || typeof inputs !== 'object') return '';
        for (const key of SCALAR_INPUT_KEYS) {
            if (!Object.prototype.hasOwnProperty.call(inputs, key)) continue;
            const raw = inputs[key];
            if (Array.isArray(raw)) continue;
            const text = display(raw);
            if (text) return text;
        }
        return '';
    }

    // 値ノードの探索は、合流の多いグラフで経路ごとに繰り返され得る。
    // 共有の作業予算とメモ（出力スロット・残り深さ単位）で頭打ちにする。
    const MAX_SCALAR_WORK = 2000;

    function createScalarState() {
        return { memo: new Map(), work: { remaining: MAX_SCALAR_WORK } };
    }

    function scalarStateFor(graph) {
        if (!graph.__aiMetaScalarState) {
            Object.defineProperty(graph, '__aiMetaScalarState', {
                value: createScalarState(),
                enumerable: false,
                configurable: true,
            });
        }
        return graph.__aiMetaScalarState;
    }

    function scalarFromNode(graph, originId, outputSlot, depth, state) {
        if (!graph || depth >= MAX_SCALAR_LINK_DEPTH) return '';
        if (state.work.remaining <= 0) return '';
        const node = graph.nodes.get(String(originId));
        if (!node) return '';
        // 出力スロットと残り深さが違えば探索範囲も違う。同じ条件の結果だけ再利用する。
        const memoKey = `${node.id}\0${outputSlot == null ? '*' : String(outputSlot)}\0${MAX_SCALAR_LINK_DEPTH - depth}`;
        if (state.memo.has(memoKey)) return state.memo.get(memoKey);
        state.work.remaining -= 1;
        let text = '';
        const direct = scalarFromInputs(node.inputs);
        if (direct) {
            text = direct;
        } else if (Array.isArray(node.raw?.widgets_values)) {
            for (const value of node.raw.widgets_values.slice(0, 8)) {
                const candidate = display(value);
                if (candidate) { text = candidate; break; }
            }
        }
        if (!text) {
            // UI 形式ではリンクが graph.inbound にあり、inputs には無い。
            for (const link of graph.inbound.get(String(node.id)) || []) {
                text = scalarFromNode(graph, link.originId, link.originSlot, depth + 1, state);
                if (text) break;
            }
        }
        if (!text) {
            for (const value of Object.values(node.inputs || {})) {
                if (!Array.isArray(value) || value.length < 1) continue;
                text = scalarFromNode(graph, value[0], value[1], depth + 1, state);
                if (text) break;
            }
        }
        state.memo.set(memoKey, text);
        return text;
    }

    // graph ごとの inbound 索引（リンク名の大小を無視）。入力ごとの線形走査を
    // 繰り返さないための索引で、graph は summarize の呼び出しごとに使い捨て。
    const INBOUND_INDEX = new WeakMap();

    function inboundIndexFor(graph) {
        if (!graph || !graph.inbound) return null;
        const cached = INBOUND_INDEX.get(graph);
        if (cached) return cached;
        const index = new Map();
        for (const [nodeId, links] of graph.inbound) {
            const byName = new Map();
            for (const link of links || []) {
                const key = String(link.name || '').toLowerCase();
                // 同じ名前が複数ある場合は先勝ち（正規化後の既存挙動）。
                if (!byName.has(key)) byName.set(key, link);
            }
            index.set(String(nodeId), byName);
        }
        INBOUND_INDEX.set(graph, index);
        return index;
    }

    function inboundLinkFor(graph, node, name) {
        const index = inboundIndexFor(graph);
        if (!index || !node) return null;
        const byName = index.get(String(node.id));
        if (!byName) return null;
        return byName.get(String(name || '').toLowerCase()) || null;
    }

    /**
     * `inputValue` のリンク解決版。API／UI 形式のリンクを上流の値ノードまで
     * 辿る（REQ: リンク経由の数値も Grid に出す）。
     *
     * UI 形式のウィジェット値はリンク作成時の控えなので、リンクがある入力では
     * リンク先の値を優先する。
     * @param {{nodes: Map}} graph
     * @param {object} node
     * @param {...string} names
     * @returns {string}
     */
    function inputValueFrom(graph, node, ...names) {
        const state = graph ? scalarStateFor(graph) : createScalarState();
        for (const name of names) {
            const link = graph ? inboundLinkFor(graph, node, name) : null;
            if (link) {
                const text = scalarFromNode(graph, link.originId, link.originSlot, 0, state);
                if (text) return text;
                // リンク先が解決できない（ノードが無い・bypass 済み・深さ超過・
                // 予算切れ）ときは、控えのウィジェット値を使って値の欠落を防ぐ。
            }
            const raw = node.inputs?.[name];
            if (Array.isArray(raw) && raw.length >= 1) {
                const text = scalarFromNode(graph, raw[0], raw[1], 0, state);
                if (text) return text;
            }
            const direct = inputValue(node, name);
            if (direct) return direct;
        }
        return '';
    }

    function consumeGraphWork(budget) {
        if (budget.remaining <= 0) {
            budget.exhausted = true;
            return false;
        }
        budget.remaining -= 1;
        return true;
    }

    /**
     * 作業量が尽きたか（一覧の件数上限 `capped`・ノード上限 `truncated` とは
     * 別の信号）。ループを打ち切る判定はここに一本化する。ノード上限は「その
     * 範囲の走査が途中で切れた」の意味なので、後続ポートの処理は止めない。
     * @param {{remaining: number, exhausted?: boolean}} budget
     * @returns {boolean}
     */
    function workSpent(budget) {
        return budget.remaining <= 0 || budget.exhausted === true;
    }

    /**
     * 文字列のコピー量を作業予算に計上する。共有部品を倍々に連結する形でも、
     * コピーの総量が予算の範囲に収まる。
     * @param {{remaining: number, exhausted: boolean}} budget
     * @param {number} length
     * @returns {boolean} 予算が残っているか
     */
    function chargeCopyWork(budget, length) {
        if (!budget || !(length > 0)) return true;
        budget.remaining -= Math.ceil(length / COPIED_CHARS_PER_WORK);
        if (budget.remaining <= 0) {
            budget.exhausted = true;
            return false;
        }
        return true;
    }

    /**
     * 一覧が満杯のときの候補絞り込みキー。ラベル・種別・本文長・先頭/末尾の
     * 標本だけで作り、本文全体の連結やハッシュはしない（費用は定数）。一致した
     * 候補は実長を計上したうえで本文まで完全一致で確認する（衝突しても取りこぼさない）。
     * @param {{label: string, text: string, zeroed?: boolean}} item
     * @returns {string}
     */
    function capKeyOf(item) {
        const text = String(item.text == null ? '' : item.text);
        const head = text.slice(0, CAP_SAMPLE_CHARS);
        const tail = text.length > CAP_SAMPLE_CHARS * 2 ? text.slice(-CAP_SAMPLE_CHARS) : '';
        return `${item.label}\0${item.zeroed === true ? 1 : 0}\0${text.length}\0${head}\0${tail}`;
    }

    /**
     * 一覧の「安いキー」索引（予測用）。追加時に同じキーを記録するので、予測側で
     * 全文トークンを組み立てなくても既出かどうかを判定できる。
     * @param {Set<string>} seen
     * @returns {Set<string>}
     */
    function cheapIndexFor(seen) {
        let index = CHEAP_INDEX.get(seen);
        if (!index) {
            index = new Set();
            CHEAP_INDEX.set(seen, index);
        }
        return index;
    }

    /**
     * 予測用の安いキー（ラベル・種別・長さ・前後の標本）。本文全体は連結しない。
     * @param {{label: string, text: string, zeroed?: boolean}} item
     * @returns {string}
     */
    function cheapKeyOf(item) {
        const text = String(item.text == null ? '' : item.text);
        const head = text.slice(0, CAP_SAMPLE_CHARS);
        const tail = text.length > CAP_SAMPLE_CHARS * 2 ? text.slice(-CAP_SAMPLE_CHARS) : '';
        return `${item.label}\0${item.zeroed === true ? 1 : 0}\0${text.length}\0${head}\0${tail}`;
    }

    function addUniqueBounded(items, seen, item, budget) {
        // 件数上限は「その一覧が満杯」の意味だけ。作業量の枯渇とは分け、
        // 後続のポート・サンプラー・出力の処理は止めない。判定は重複キーの
        // 組み立てより先に行う（大きな本文で無駄に文字列を作らない。共有部品を
        // 何百もの親が繰り返すグラフでは、この順序で数倍の差が出る）。
        if (items.length >= MAX_SUMMARY_ITEMS) {
            // 満杯でも「既にある項目」を足そうとしただけなら欠落ではない。
            // 代理キーは候補の絞り込みにだけ使い、一致したら本文まで完全一致で
            // 確認する（代理キーの衝突で欠落を隠さない）。
            // 完全一致の確認は本文長に比例するので、比較の費用も計上する。
            // 予算が尽きたら確認を打ち切り、打ち切りを limited に反映する
            // （黙って重複扱いにして欠落を隠さない）。
            const candidates = capIndexFor(items, budget).get(capKeyOf(item));
            let confirmed = false;
            for (const existing of candidates || []) {
                // 完全一致の確認は実長に比例するので、実長で計上する。予算が
                // 尽きたら確認を打ち切って limited に反映する（黙って重複扱いに
                // もせず、計上せずに作業を続けもしない）。
                const compared = Math.min(
                    String(item.text == null ? '' : item.text).length,
                    String(existing.text == null ? '' : existing.text).length,
                ) + MERGE_ID_COST_CHARS;
                if (!chargeCopyWork(budget, compared)) {
                    budget.exhausted = true;
                    return false;
                }
                if (sameItem(existing, item)) {
                    confirmed = true;
                    break;
                }
            }
            if (confirmed) return true;
            budget.capped = true;
            return false;
        }
        // ゼロ化された条件付けと有効なプロンプトは別物として扱う。同じ本文でも
        // 片方が他方を打ち消してはいけない。
        const token = `${item.label}\0${item.text}\0${item.zeroed === true ? 1 : 0}`;
        if (seen.has(token)) return true;
        seen.add(token);
        cheapIndexFor(seen).add(cheapKeyOf(item));
        items.push(item);
        // 満杯判定用の索引は、必要になったときだけ作る（大きな本文での
        // 費用を通常経路に持ち込まない）。
        const index = CAP_INDEX.get(items);
        if (index) {
            const key = capKeyOf(item);
            if (!index.has(key)) index.set(key, []);
            index.get(key).push(item);
        }
        return true;
    }

    /** 2 つの項目が同じ表示項目か（完全一致）。 */
    function sameItem(left, right) {
        return String(left.label) === String(right.label) &&
            String(left.text) === String(right.text) &&
            (left.zeroed === true) === (right.zeroed === true);
    }

    /**
     * 満杯判定用の索引（一覧ごと）。件数上限に当たったときだけ作る。
     * @param {Array} items
     * @returns {Map<string, Array>}
     */
    function capIndexFor(items, budget) {
        let index = CAP_INDEX.get(items);
        if (index) return index;
        index = new Map();
        // 索引の構築費用（標本のみ）を一覧ごとに 1 回計上する。
        if (budget) chargeCopyWork(budget, items.length * CAP_SAMPLE_CHARS * 2);
        for (const item of items) {
            const key = capKeyOf(item);
            if (!index.has(key)) index.set(key, []);
            index.get(key).push(item);
        }
        CAP_INDEX.set(items, index);
        return index;
    }

    function ancestors(graph, startId, budget) {
        const seen = new Set();
        const stack = [String(startId)];
        while (stack.length && seen.size < MAX_NODES && consumeGraphWork(budget)) {
            const id = stack.pop();
            if (seen.has(id) || !graph.nodes.has(id)) continue;
            seen.add(id);
            for (const link of graph.inbound.get(id) || []) {
                if (!consumeGraphWork(budget)) break;
                stack.push(link.originId);
            }
        }
        // ノード上限は「走査範囲が途中で切れた」の印。作業量とは分ける。
        if (stack.length && seen.size >= MAX_NODES) budget.truncated = true;
        return seen;
    }

    // Compatibility shim for encoder variants that follow the ComfyUI naming
    // convention but are not table entries yet ("smZ CLIPTextEncode",
    // "CLIPTextEncode (NSP)", ...). It reproduces the previous behaviour for
    // those names only; anything else stays unresolved.
    const LEGACY_ENCODER_FIELDS = ['text', 'prompt', 'text_g', 'clip_g', 'text_l', 'clip_l', 't5xxl'];

    // Loader 系（text_encoder の読み込み等）は名前が TextEncode を含んでも
    // プロンプト担体ではない。互換読み取りの対象から外す。
    const LOADER_TYPE = /Loader/i;
    // モデルファイル名をプロンプトとして採用しない（互換読み取り側のガード）。
    const MODEL_FILE_VALUE = /^[^\n]+\.(?:safetensors|ckpt|pt|pth|bin|gguf|onnx|sft)$/i;

    function legacyEncoderFields(node) {
        if (!TEXT_TYPE.test(node.type) || LOADER_TYPE.test(node.type)) return null;
        return LEGACY_ENCODER_FIELDS;
    }

    function isTextCarrier(node) {
        return Boolean(node.resolver || legacyEncoderFields(node));
    }

    //
    // Composed text resolution.
    //
    // A carrier may hold its text as a link instead of a literal (CLIPTextEncode
    // wired to a concat chain, Efficient Loader wired to JPS prompts, ...).
    // Resolving such a link keeps the declaration order and the node's own
    // delimiter, which is what makes a concatenation chain come out as one
    // prompt instead of several fragments.
    //
    const MAX_TEXT_DEPTH = 16;
    // 結合（ConditioningConcat 等）の入れ子段数の上限。循環は経路の集合で先に
    // 切るため、ここは病的に深い鎖だけを止める保険。超えたら部分結果＋limited.
    const MAX_TEXT_NESTING = 32;
    // 連結を繰り返すグラフでは同じ部分木が何度も評価される。結果を経路を
    // またいで再利用し、合成文字列の長さと評価回数にも上限を置く。
    const MAX_TEXT_WORK = 20000;
    const MAX_RESOLVED_TEXT_LENGTH = 65536;

    //
    // LoRA tables (catalogue §3.10). Same rule as text: only verified
    // class_type strings are listed, and nothing is guessed.
    //
    const LORA_RESOLVERS = new Map();

    function loraResolverFor(type) {
        return LORA_RESOLVERS.get(normalizeResolverType(type)) || null;
    }

    function registerLoraResolver(type, spec) {
        const key = normalizeResolverType(type);
        if (!key || !spec || typeof spec.kind !== 'string') return false;
        LORA_RESOLVERS.set(key, { kind: spec.kind });
        return true;
    }

    const BUILTIN_LORA_RESOLVERS = [
        // {on, lora, strength, strengthTwo} under lora_1..N (unbounded)
        { type: 'Power Lora Loader (rgthree)', kind: 'power' },
        // lora_01/strength_01 .. lora_04/strength_04
        { type: 'Lora Loader Stack (rgthree)', kind: 'pairs' },
        // lora_count + lora_name_i/lora_wt_i/model_str_i/clip_str_i (1..50)
        { type: 'LoRA Stacker', kind: 'efficiency' },
    ];
    BUILTIN_LORA_RESOLVERS.forEach(spec => registerLoraResolver(spec.type, spec));

    function resetLoraResolvers() {
        LORA_RESOLVERS.clear();
        BUILTIN_LORA_RESOLVERS.forEach(spec => registerLoraResolver(spec.type, spec));
    }

    function numericSuffix(key) {
        const match = String(key).match(/(\d+)$/);
        return match ? Number(match[1]) : 0;
    }

    function formatLora(name, modelStrength, clipStrength) {
        const clip = clipStrength == null ? '' : String(clipStrength);
        const model = modelStrength == null ? '' : String(modelStrength);
        if (!model) return name;
        if (clip && clip !== model) return `${name} (model ${model}, clip ${clip})`;
        return `${name} (${model})`;
    }

    function definitionEntries(node) {
        // UI workflows keep the Power Lora Loader rows as a list of dicts in
        // widgets_values; API prompts keep them as lora_N inputs.
        const entries = [];
        const inputs = node.inputs || {};
        for (const key of Object.keys(inputs)) {
            if (/^lora_\d+$/.test(key) && inputs[key] && typeof inputs[key] === 'object') {
                entries.push([numericSuffix(key), inputs[key]]);
            }
        }
        if (entries.length === 0 && Array.isArray(node.raw?.widgets_values)) {
            for (const [index, value] of node.raw.widgets_values.entries()) {
                if (value && typeof value === 'object' && ('lora' in value || 'on' in value)) {
                    entries.push([index, value]);
                }
            }
        }
        return entries.sort((a, b) => a[0] - b[0]).map(entry => entry[1]);
    }

    function lorasFor(node) {
        const spec = loraResolverFor(node.type);
        const items = [];
        if (!spec) {
            const name = inputValue(node, 'lora_name', 'adapter_name', 'filename');
            if (!name) return items;
            const strength = inputValue(node, 'strength_model', 'strength');
            items.push({ name, text: formatLora(name, strength) });
            return items;
        }
        if (spec.kind === 'power') {
            for (const entry of definitionEntries(node)) {
                const name = display(entry.lora);
                if (!name || /^None$/i.test(name)) continue;
                if (entry.on === false) continue;
                const model = entry.strength;
                const clip = entry.strengthTwo == null ? entry.strength : entry.strengthTwo;
                if (Number(model) === 0 && Number(clip) === 0) continue;
                items.push({ name, text: formatLora(name, model, clip) });
            }
            return items;
        }
        if (spec.kind === 'pairs') {
            for (let index = 1; index <= 4; index += 1) {
                const suffix = String(index).padStart(2, '0');
                const name = display(node.inputs[`lora_${suffix}`]);
                if (!name || /^None$/i.test(name)) continue;
                const strength = display(node.inputs[`strength_${suffix}`]);
                if (Number(strength) === 0) continue;
                items.push({ name, text: formatLora(name, strength) });
            }
            return items;
        }
        // kind === 'efficiency': only the rows up to lora_count are real.
        const count = Math.min(Math.max(Number(inputValue(node, 'lora_count')) || 0, 0), 50);
        const mode = String(inputValue(node, 'input_mode') || 'simple').toLowerCase();
        for (let index = 1; index <= count; index += 1) {
            const name = display(node.inputs[`lora_name_${index}`]);
            if (!name || /^None$/i.test(name)) continue;
            const model = display(node.inputs[`model_str_${index}`]);
            const clip = display(node.inputs[`clip_str_${index}`]);
            const weight = display(node.inputs[`lora_wt_${index}`]);
            if (mode === 'simple') {
                const strength = weight || model;
                if (Number(strength) === 0) continue;
                items.push({ name, text: formatLora(name, strength) });
            } else {
                if (Number(model) === 0 && Number(clip) === 0) continue;
                items.push({ name, text: formatLora(name, model, clip) });
            }
        }
        return items;
    }
    const NAMED_DELIMITERS = Object.freeze({ none: '', space: ' ', comma: ', ', newline: '\n', 'new line': '\n' });

    // Keys an unknown node may use to hold prompt text (catalogue §4.1).
    // A bare `value` is deliberately absent: widget-value nodes (PrimitiveString,
    // PrimitiveInt, math helpers, ...) all carry their payload there, and reading
    // it as a prompt is what displayed a dimension formula as a prompt
    // (REQ-S1). Verified value nodes are resolved by TEXT_RESOLVERS instead.
    const GENERIC_TEXT_KEYS = new Set(['text', 'prompt', 'string']);

    // 数値リテラル（指数表記・先頭ドット・符号付きを含む）はプロンプトではない。
    const NON_TEXT_VALUE = /^(?:[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|true|false)$/i;

    function genericTextField(node) {
        const inputs = node.inputs || {};
        for (const key in inputs) {
            if (!GENERIC_TEXT_KEYS.has(key.toLowerCase())) continue;
            const raw = inputs[key];
            if (raw == null || Array.isArray(raw)) continue;
            const value = display(raw);
            if (value && !NON_TEXT_VALUE.test(value) && !MODEL_FILE_VALUE.test(value)) return value;
        }
        return '';
    }

    // D-A6: DPRandomGenerator holds a reusable template, not a generated prompt.
    // 型は完全一致のみ（派生型は実サンプルで確認できるまで対象にしない）。
    const TEMPLATE_NODE_TYPE = 'DPRandomGenerator';

    function isTemplateNode(node) {
        return Boolean(node) && node.type === TEMPLATE_NODE_TYPE;
    }

    /**
     * テンプレートノードの本文（text／prompt／string のリテラル）。
     * 本文取得のキーは裏取りできていないため、汎用テキストの語彙だけを使う。
     * @param {Object} node
     * @returns {string}
     */
    function templateTextOf(node) {
        return node ? genericTextField(node) : '';
    }

    /**
     * リテラルの本文。パーツ本文やリンク区切りは境界の空白を保つ（trim しない）。
     * @param {*} raw
     * @returns {string}
     */
    function literalFieldText(raw) {
        if (raw == null) return '';
        if (typeof raw === 'string') return raw;
        if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
        return '';
    }

    /** 入力キーの実表記（大小の違いを吸収して引く）。 */
    function inputKeyOf(node, name) {
        const inputs = (node && node.inputs) || {};
        if (Object.prototype.hasOwnProperty.call(inputs, name)) return name;
        const target = String(name || '').toLowerCase();
        for (const key of Object.keys(inputs)) {
            if (key.toLowerCase() === target) return key;
        }
        return '';
    }

    /** UI 形式（配列 inputs）の入力エントリ。link:null の未接続スロットも拾う。 */
    function rawInputEntry(node, name) {
        const list = node && node.raw && node.raw.inputs;
        if (!Array.isArray(list)) return null;
        const target = String(name || '').toLowerCase();
        for (const item of list) {
            if (item && String(item.name || '').toLowerCase() === target) return item;
        }
        return null;
    }

    /**
     * 入力スロットの状態。linked=接続あり、unconnected=スロットは在るが未接続、
     * absent=入力そのものが無い。UI 形式の link:null は unconnected とする。
     * @param {{nodes: Map, inbound: Map}} graph
     * @param {Object} node
     * @param {string} name
     * @returns {'linked'|'unconnected'|'absent'}
     */
    function inputSlotState(graph, node, name) {
        if (inboundLinkFor(graph, node, name)) return 'linked';
        const key = inputKeyOf(node, name);
        if (key) {
            const raw = node.inputs[key];
            if (Array.isArray(raw)) return raw.length >= 1 ? 'linked' : 'unconnected';
            return 'unconnected';
        }
        if (rawInputEntry(node, name)) return 'unconnected';
        return 'absent';
    }

    /**
     * リンク先1ホップの解決結果。解決不能（リンク先が無い・テンプレート）と
     * 解決済みの空文字を区別する。
     * @returns {{text: string, resolved: boolean}}
     */
    function linkedTextState(graph, originId, ctx) {
        const origin = graph.nodes.get(String(originId));
        if (!origin) return { text: '', resolved: false };
        if (isTemplateNode(origin)) {
            const id = String(origin.id);
            if (ctx) {
                if (ctx.notes) ctx.notes.add('template');
                if (ctx.consumed) ctx.consumed.add(id);
                if (Array.isArray(ctx.templates)) {
                    ctx.templates.push({
                        label: `${TEMPLATE_NODE_TYPE} (template)`,
                        text: templateTextOf(origin),
                    });
                }
            }
            return { text: '', resolved: false };
        }
        return { text: resolveNodeText(origin, ctx), resolved: true };
    }

    /**
     * 値ノード（PrimitiveString 等）のリテラル。パーツ本文・区切りの境界空白を
     * 保つため trim しない。
     * @param {Object} node
     * @returns {string|null}
     */
    function literalValueOf(node) {
        if (!node || isTemplateNode(node)) return null;
        const resolver = node.resolver;
        // 本文を持つノード（プロンプトエンコーダ・連結）はリンク解決に任せる。
        // 値ノード（PrimitiveString 等）だけリテラルを直接読む。
        if (resolver && (resolver.role === 'concat' || resolver.parts || resolver.partsPattern)) return null;
        const fields = (resolver && Array.isArray(resolver.fields) ? resolver.fields : (legacyEncoderFields(node) || []))
            .map(name => String(name).toLowerCase());
        if (fields.some(name => name.includes('text') || name.includes('prompt'))) return null;
        const key = inputKeyOf(node, 'value') ||
            inputKeyOf(node, 'string') ||
            inputKeyOf(node, 'text') ||
            inputKeyOf(node, 'prompt');
        if (!key) return null;
        const raw = node.inputs[key];
        // 型で判定する: 文字列リテラルだけを本文として扱い、数値・真偽値は
        // 本文ではない（"2024" のような文字列は本文として読む）。
        if (typeof raw !== 'string') return null;
        return raw || null;
    }

    /**
     * フィールド解決の三状態版。テンプレート経由の欠けは resolved=false。
     * @param {boolean} [untrimmed] リテラルの空白を保つ（パーツ本文・区切り用）
     * @returns {{text: string, resolved: boolean}}
     */
    /**
     * 値ノードのリテラルをリンク先として読む（trim しない）。組成に使った
     * ノードは消費済みとして扱い、未接続の重複表示を出さない。
     * @returns {{text: string, resolved: boolean}|null}
     */
    function literalLinkState(graph, originId, ctx) {
        const origin = graph.nodes.get(String(originId));
        const literal = literalValueOf(origin);
        if (literal == null) return null;
        if (ctx && ctx.consumed) ctx.consumed.add(String(origin.id));
        return { text: literal, resolved: true };
    }

    function resolveFieldState(graph, node, field, ctx, untrimmed = false) {
        const inboundLink = inboundLinkFor(graph, node, field);
        if (inboundLink) {
            if (untrimmed) {
                const literal = literalLinkState(graph, inboundLink.originId, ctx);
                if (literal) return literal;
            }
            return linkedTextState(graph, inboundLink.originId, ctx);
        }
        const key = inputKeyOf(node, field);
        if (!key) return { text: '', resolved: false };
        const raw = node.inputs[key];
        if (raw == null) return { text: '', resolved: false };
        if (Array.isArray(raw)) {
            if (raw.length < 1) return { text: '', resolved: false };
            if (untrimmed) {
                const literal = literalLinkState(graph, raw[0], ctx);
                if (literal) return literal;
            }
            return linkedTextState(graph, raw[0], ctx);
        }
        return { text: untrimmed ? literalFieldText(raw) : display(raw), resolved: true };
    }

    function resolveLinkedField(graph, node, field, ctx) {
        const raw = node.inputs[field];
        // UI 形式の接続は inbound にしか無い。接続があればリンク先を正とし、
        // widget リテラル（inputs の値）は読まない。
        const inboundLink = inboundLinkFor(graph, node, field);
        if (inboundLink) {
            const linkedNode = graph.nodes.get(String(inboundLink.originId));
            if (!linkedNode) return '';
            if (isTemplateNode(linkedNode)) {
                // テンプレートは本文にならないが、消費済みとして扱う（帰属不明に
                // 二重で出さないため）。注記と別エントリは残す（D-A6）。
                const id = String(linkedNode.id);
                if (ctx && ctx.consumed) ctx.consumed.add(id);
                if (ctx && ctx.notes) ctx.notes.add('template');
                if (ctx && Array.isArray(ctx.templates)) {
                    ctx.templates.push({
                        label: `${TEMPLATE_NODE_TYPE} (template)`,
                        text: templateTextOf(linkedNode),
                    });
                }
                return '';
            }
            return resolveNodeText(linkedNode, ctx);
        }
        if (raw == null) return '';
        if (Array.isArray(raw)) {
            if (raw.length < 1) return '';
            const originId = String(raw[0]);
            if (!graph.nodes.has(originId)) return '';
            const origin = graph.nodes.get(originId);
            // テンプレートは生成文ではない。パーツとしては欠けとして扱い、
            // テンプレートである旨を注記に残す（D-A6）。
            if (isTemplateNode(origin)) {
                const id = String(origin.id);
                if (ctx && ctx.consumed) ctx.consumed.add(id);
                if (ctx && ctx.notes) ctx.notes.add('template');
                if (ctx && Array.isArray(ctx.templates)) {
                    ctx.templates.push({
                        label: `${TEMPLATE_NODE_TYPE} (template)`,
                        text: templateTextOf(origin),
                    });
                }
                return '';
            }
            return resolveNodeText(origin, ctx);
        }
        return display(raw);
    }

    /**
     * 区切りの三状態解決（D-A1 追補）。
     *
     * - 入力が無い → ノード既定の区切り
     * - 空文字に解決 → 空区切り（欠けとして扱わない）
     * - 解決できない → 欠け（本文は区切りなしで連結し、(incomplete) を付ける）
     * @returns {{value: string, missing: boolean}}
     */
    function delimiterStateFor(node, resolver, ctx) {
        const field = resolver.delimiterField || 'delimiter';
        const fallback = resolver.defaultDelimiter == null ? '' : resolver.defaultDelimiter;
        const state = inputSlotState(ctx.graph, node, field);
        if (state === 'absent') return { value: fallback, missing: false };
        const resolved = resolveFieldState(ctx.graph, node, field, ctx, true);
        if (!resolved.resolved) return { value: '', missing: true };
        const text = resolved.text;
        if (resolver.delimiterMode === 'named') {
            const name = text.toLowerCase();
            const value = Object.prototype.hasOwnProperty.call(NAMED_DELIMITERS, name)
                ? NAMED_DELIMITERS[name]
                : text;
            return { value, missing: false };
        }
        return { value: text, missing: false };
    }

    function resolverParts(node, resolver) {
        if (Array.isArray(resolver.parts)) return resolver.parts;
        if (!resolver.partsPattern) return [];
        const pattern = new RegExp(resolver.partsPattern);
        // UI 形式では未接続・リンクのスロットが raw.inputs にしか無いため、
        // 実入力の名前も候補に含める（値の解決は shared の解決器が行う）。
        const names = new Set(Object.keys(node.inputs || {}));
        for (const entry of (Array.isArray(node.raw && node.raw.inputs) ? node.raw.inputs : [])) {
            if (entry && typeof entry.name === 'string') names.add(entry.name);
        }
        const keys = Array.from(names).filter(key => pattern.test(key));
        if (resolver.sort === 'numeric') {
            const number = key => {
                const match = key.match(/\d+/);
                return match ? Number(match[0]) : 0;
            };
            keys.sort((a, b) => number(a) - number(b));
        } else {
            keys.sort();
        }
        return keys;
    }

    /**
     * そのノードの本文解決が実際に読む入力名（直接消費の辺の判定用）。
     * clip 等の非テキスト入力は含めない。
     * @param {Object} node
     * @returns {string[]}
     */
    function textConsumptionFields(node) {
        const resolver = node ? node.resolver : null;
        if (resolver && resolver.role === 'concat') {
            const fields = [...resolverParts(node, resolver)];
            const delimiter = resolver.delimiterField || 'delimiter';
            if (!fields.includes(delimiter)) fields.push(delimiter);
            return fields;
        }
        if (resolver && Array.isArray(resolver.fields)) {
            const fields = [...resolver.fields];
            if (resolver.previewField && !fields.includes(resolver.previewField)) fields.push(resolver.previewField);
            return fields;
        }
        const legacy = node ? legacyEncoderFields(node) : null;
        return legacy ? [...legacy] : [];
    }

    function resolveNodeText(node, ctx) {
        // 深さ上限の効果は残り深さで決まるため、メモ鍵に含める（深い経路の
        // 部分結果が浅い経路の結果を上書きしない）。
        const memoKey = `${node.id}\u0000${MAX_TEXT_DEPTH - ctx.depth}`;
        if (ctx.memo && ctx.memo.has(memoKey)) {
            const cached = ctx.memo.get(memoKey);
            for (const id of cached.consumed) ctx.consumed.add(id);
            // 注記もメモに含める（メモ命中でも同じ注記が出る）。
            if (Array.isArray(cached.notes)) for (const note of cached.notes) ctx.notes.add(note);
            return cached.text;
        }
        const consumedBefore = new Set(ctx.consumed);
        const truncationsBefore = ctx.truncations || 0;
        const cutsBefore = ctx.cuts || 0;
        // メモには「そのノードの解決で付いた注記」だけを残す。解決中は専用の
        // 集合に書かせ、外側に既にある同種の注記と混ざらないようにする
        // （別経路で単体表示したときに注記が消えない）。
        const parentNotes = ctx.notes || null;
        const ownNotes = new Set();
        ctx.notes = ownNotes;
        let text;
        try {
            text = computeNodeText(node, ctx);
        } finally {
            ctx.notes = parentNotes || ownNotes;
        }
        if (parentNotes) {
            for (const note of ownNotes) parentNotes.add(note);
        }
        // 深さ上限・work 予算・経路内循環で打ち切られた結果は、別の経路では
        // 解決できることがある。メモ化すると取得できる文字列まで落ちる。
        // 長さ上限による切り詰めは経路に依存しないため、メモ化してよい
        // （共有部品の評価回数が指数的に増えるのを防ぐ）。
        const cut = (ctx.cuts || 0) !== cutsBefore;
        if (ctx.memo && !cut) {
            const consumed = [...ctx.consumed].filter(id => !consumedBefore.has(id));
            ctx.memo.set(memoKey, { text, consumed, notes: [...ownNotes] });
        }
        return text;
    }

    function noteTextTruncation(ctx) {
        ctx.truncations = (ctx.truncations || 0) + 1;
        if (ctx.shared) ctx.shared.truncations = (ctx.shared.truncations || 0) + 1;
    }

    /**
     * 経路に依存する打ち切り（深さ・作業量・経路内循環）。同じノードでも別の
     * 経路なら解決できることがあるため、この結果はメモ化しない。
     * 長さ上限による切り詰めは経路に依存しないので、こちらには数えない。
     */
    function noteTextCut(ctx) {
        noteTextTruncation(ctx);
        ctx.cuts = (ctx.cuts || 0) + 1;
        if (ctx.shared) ctx.shared.cuts = (ctx.shared.cuts || 0) + 1;
    }

    function computeNodeText(node, ctx) {
        const graph = ctx.graph;
        const resolver = node.resolver || null;
        const fields = resolver ? null : legacyEncoderFields(node);
        if (isTemplateNode(node)) {
            // テンプレートは生成文ではない（D-A6）。表示は帰属不明側の別エントリ。
            if (ctx.notes) ctx.notes.add('template');
            return '';
        }
        if (!resolver && !fields) return '';
        if (ctx.depth >= MAX_TEXT_DEPTH) {
            // 深さ上限は残り深さで決まる（メモ鍵に残り深さを含める）。
            noteTextTruncation(ctx);
            return '';
        }
        if (ctx.seen.has(node.id)) {
            // 経路内循環は経路依存。メモ化しない。
            noteTextCut(ctx);
            return '';
        }
        if (ctx.work && ctx.work.remaining <= 0) {
            noteTextCut(ctx);
            return '';
        }
        if (ctx.work) ctx.work.remaining -= 1;
        ctx.seen.add(node.id);
        ctx.depth += 1;
        try {
            if (resolver && resolver.role === 'concat') {
                const values = [];
                const delimiter = delimiterStateFor(node, resolver, ctx);
                const separator = delimiter.missing ? '' : delimiter.value;
                let length = 0;
                let missing = delimiter.missing;
                let truncated = false;
                for (const part of resolverParts(node, resolver)) {
                    const slot = inputSlotState(graph, node, part);
                    // キー自体が無い任意スロットは欠けに数えない（D-A1 追補）。
                    if (slot === 'absent') continue;
                    const resolved = resolveFieldState(graph, node, part, ctx, true);
                    if (!resolved.resolved) {
                        // 解決できないスロット（未接続・リンク先なし・テンプレート）は欠け。
                        missing = true;
                        continue;
                    }
                    const value = resolved.text;
                    // 空リテラル・空に解決したリンク・空白のみのパーツは欠け
                    // （D-A1 追補）。非空白パーツの境界空白は保持する。
                    if (!value.trim()) {
                        missing = true;
                        continue;
                    }
                    if (values.length > 0) {
                        if (length + separator.length + value.length > MAX_RESOLVED_TEXT_LENGTH) {
                            truncated = true;
                            break;
                        }
                        length += separator.length;
                    }
                    length += value.length;
                    values.push(value);
                }
                // 全パーツが欠けた場合も、欠けの事実は注記として外側へ伝える
                // （値を返す前に立てる。ここを落とすと親の連結結果から欠けが消える）。
                if (missing) ctx.notes.add('incomplete');
                if (values.length === 0) return '';
                ctx.consumed.add(node.id);
                let joined = values.join(separator);
                // 連結経路も非連結経路と同じ上限で切り詰める。切り詰めた場合と
                // 2 パーツ目以降が溢れた場合は、どちらも incomplete＋limited.
                if (joined.length > MAX_RESOLVED_TEXT_LENGTH) {
                    joined = joined.slice(0, MAX_RESOLVED_TEXT_LENGTH);
                    truncated = true;
                }
                if (truncated) {
                    missing = true;
                    noteTextTruncation(ctx);
                }
                if (missing) ctx.notes.add('incomplete');
                return joined;
            }
            const values = [];
            let hasLinkedValue = false;
            // 互換読み取り（名前に TextEncode を含むだけの型）では、モデルの
            // ファイル名をプロンプトとして扱わない。
            const shimRead = !resolver;
            for (const field of (resolver ? resolver.fields : fields)) {
                const raw = node.inputs?.[field];
                const value = resolveLinkedField(graph, node, field, ctx);
                if (!value || values.includes(value)) continue;
                if (shimRead && MODEL_FILE_VALUE.test(value)) continue;
                values.push(value);
                if (Array.isArray(raw) && raw.length >= 1) hasLinkedValue = true;
            }
            // 合成済みプレビューが記録されていれば、フィールドが空でもそちらを
            // 優先する（素材が空のまま本文を落とさない）。
            const previewText = resolver && resolver.previewField
                ? display(resolveLinkedField(graph, node, resolver.previewField, ctx))
                : '';
            if (values.length === 0 && !previewText) return '';
            ctx.consumed.add(node.id);
            if (previewText) return previewText;
            const joined = resolver && resolver.prefer
                ? values[0]
                : values.join(resolver ? resolver.join : '\n');
            // 直接書かれた本文は切り詰めない（表示側が上限を当て、コピーは全文を
            // 返す）。リンクを辿った合成結果だけを、作業量の上限として切り詰める。
            if (!hasLinkedValue) return joined;
            if (joined.length > MAX_RESOLVED_TEXT_LENGTH) {
                // 連結経路と同じ扱い: 切り詰めたら incomplete と limited.
                noteTextTruncation(ctx);
                ctx.notes.add('incomplete');
                return joined.slice(0, MAX_RESOLVED_TEXT_LENGTH);
            }
            return joined;
        } finally {
            ctx.depth -= 1;
            ctx.seen.delete(node.id);
        }
    }

    function createTextContext(graph, state) {
        const shared = state || { memo: new Map(), work: { remaining: MAX_TEXT_WORK } };
        return {
            graph,
            depth: 0,
            seen: new Set(),
            consumed: new Set(),
            memo: shared.memo,
            work: shared.work,
            shared,
            truncations: 0,
            // 経路依存の打ち切り回数（メモ化の可否を決める）。
            cuts: 0,
            // 解決結果に付ける注記（incomplete / parts / template）。
            notes: new Set(),
            // フィールドのリンク先がテンプレートだった場合の別エントリ。
            templates: [],
        };
    }

    const PORT_SEMANTICS = [
        ['positive', /^(?:positive|pos|conditioning\+|conditioning_positive|cond_?positive)$/],
        ['negative', /^(?:negative|neg|conditioning-|conditioning_negative|cond_?negative)$/],
    ];

    function portSemantic(name) {
        const normalized = String(name || '').trim().toLowerCase();
        if (!normalized) return '';
        for (const [semantic, pattern] of PORT_SEMANTICS) {
            if (pattern.test(normalized)) return semantic;
        }
        return '';
    }

    // A declared output that is clearly not conditioning (MODEL/VAE/CLIP/...)
    // means the port does not carry prompt text at all.
    const NON_PROMPT_OUTPUT = /^(?:model|clip|vae|latent|image|mask|sigmas|guider|sampler|lora_?stack|control_net|noise|audio|video)$/i;

    // API prompts carry no output metadata, so slot meaning comes from this
    // table ("class_type" is the key, slots are CONDITIONING+/- order). Only
    // verified schemas are listed: a missing entry falls back to the safe
    // rules below, and nothing is guessed from link order.
    const OUTPUT_SLOTS = new Map();

    function registerOutputSlots(type, slots) {
        const key = normalizeResolverType(type);
        if (!key || !Array.isArray(slots) || slots.length === 0) return false;
        OUTPUT_SLOTS.set(key, slots.map(slot => String(slot || 'other').toLowerCase()));
        return true;
    }

    const BUILTIN_OUTPUT_SLOTS = [
        // MODEL, CONDITIONING+, CONDITIONING-, LATENT, VAE, CLIP, DEPENDENCIES
        ['Efficient Loader', ['other', 'positive', 'negative', 'other', 'other', 'other', 'other']],
        // PIPE_LINE, MODEL, VAE, CLIP, positive, negative, LATENT
        ['easy fullLoader', ['other', 'other', 'other', 'other', 'positive', 'negative', 'other']],
        // CONDITIONING (positive), CONDITIONING (negative)
        ['ControlNetApplyAdvanced', ['positive', 'negative']],
        // CONDITIONING (positive), CONDITIONING (negative)
        ['LTXVConditioning', ['positive', 'negative']],
        // CONDITIONING (positive), CONDITIONING (negative), LATENT
        ['LTXVCropGuides', ['positive', 'negative', 'other']],
    ];
    BUILTIN_OUTPUT_SLOTS.forEach(([type, slots]) => registerOutputSlots(type, slots));

    function inboundForOutput(graph, nodeId, outputSlot, portName = '') {
        const links = graph.inbound.get(String(nodeId)) || [];
        const slot = outputSlot == null || outputSlot === '' ? null : Number(outputSlot);
        const hasSlot = Number.isSafeInteger(slot) && slot >= 0;

        const node = graph.nodes.get(String(nodeId));
        const outputs = Array.isArray(node?.raw?.outputs) ? node.raw.outputs : [];
        const conditioningLinks = links.filter(link => portSemantic(link.name));

        if (hasSlot && outputs.length > 0) {
            const output = outputs.find((item, index) => {
                const indexValue = Number(item?.slot_index ?? index);
                return Number.isSafeInteger(indexValue) && indexValue === slot;
            });
            const declared = String(output?.name || output?.label || '').trim();
            const semantic = portSemantic(declared);
            if (semantic) {
                return links.filter(link => portSemantic(link.name) === semantic);
            }
            if (declared && NON_PROMPT_OUTPUT.test(declared)) return [];
            // A generic "CONDITIONING" output can still be resolved when the
            // node's own schema is verified (ControlNetApplyAdvanced, the
            // efficiency loaders, ...). The slot table is what makes that
            // safe; a bare link position never is (catalogue §0.3).
            const declaredSlots = OUTPUT_SLOTS.get(normalizeResolverType(node?.type));
            if (declaredSlots && hasSlot &&
                (declaredSlots[slot] === 'positive' || declaredSlots[slot] === 'negative')) {
                return links.filter(link => portSemantic(link.name) === declaredSlots[slot]);
            }
            return links;
        }

        // Verified API-format schema: the slot index decides the role.
        const slots = OUTPUT_SLOTS.get(normalizeResolverType(node?.type));
        if (slots && hasSlot) {
            const semantic = slots[slot] || 'other';
            if (semantic === 'positive' || semantic === 'negative') {
                return links.filter(link => portSemantic(link.name) === semantic);
            }
            return [];
        }

        // Unknown schema: a single named conditioning port is still
        // unambiguous; anything else is left unresolved instead of being
        // guessed by link order (that guess is what swapped positive and
        // negative through loaders such as Efficiency Nodes' Efficient Loader).
        if (conditioningLinks.length === 1) {
            return portName && portSemantic(conditioningLinks[0].name) === portName
                ? [conditioningLinks[0]]
                : [];
        }
        if (conditioningLinks.length > 1) return [];
        if (links.length === 1) return links;
        if (!hasSlot || slot === 0) return links;
        return [];
    }

    // Loaders such as Efficiency Nodes' `Efficient Loader` / `easy fullLoader`
    // carry the conditioning text as a widget literal (`positive` /
    // `negative`) when no encoder is wired in. The literal is only read for
    // the port the consumer asked for, so the two sides never swap.
    function portLiteralText(node, portName) {
        if (portName !== 'positive' && portName !== 'negative') return '';
        const raw = node.inputs?.[portName];
        if (raw == null || Array.isArray(raw)) return '';
        return display(raw);
    }

    /**
     * 出力スロットの意味（検証済みの表がある場合だけ）。
     * @param {object} node
     * @param {number|string|null} outputSlot
     * @returns {'positive'|'negative'|''}
     */
    function outputSlotSemantic(node, outputSlot) {
        const slot = outputSlot == null || outputSlot === '' ? null : Number(outputSlot);
        if (!Number.isSafeInteger(slot) || slot < 0) return '';
        const slots = OUTPUT_SLOTS.get(normalizeResolverType(node?.type));
        if (!slots) return '';
        const semantic = slots[slot];
        return semantic === 'positive' || semantic === 'negative' ? semantic : '';
    }

    // D-A2: 条件付けの結合ノード（入力順に連結する）。入力名と順序は
    // ComfyUI core と Impact Pack の定義による。
    const CONDITIONING_COMBINE_PARTS = new Map([
        ['ConditioningConcat', ['conditioning_to', 'conditioning_from']],
        ['ConditioningCombine', ['conditioning_1', 'conditioning_2']],
        ['ImpactConcatConditionings', ['conditioning_1', 'conditioning_2']],
    ]);

    /**
     * 結合ノードなら入力名の順序を返す。
     *
     * 表に載っている型（一次資料で入力名と順序を確認できたもの）だけを対象に
     * する。未登録の条件付け中継は従来の汎用辿りを維持し、順序を推測しない。
     * @param {Object} node
     * @returns {string[]|null}
     */
    function conditioningCombineParts(node, graph) {
        if (!node) return null;
        const fixed = CONDITIONING_COMBINE_PARTS.get(node.type);
        if (!fixed) return null;
        // UI 形式の接続は inbound にしか無いため、キーの有無ではなくスロットの
        // 状態で判定する。どれも繋がっていなければ結合として扱わない。
        const slots = fixed.map(key => ({ key, state: inputSlotState(graph, node, key) }));
        return slots.some(slot => slot.state !== 'absent') ? slots : null;
    }

    /** 結合入力のリンク（UI 形式の inbound を優先し、API 形式は配列）。 */
    function conditioningInputLink(graph, node, name) {
        const inboundLink = inboundLinkFor(graph, node, name);
        if (inboundLink) {
            return { originId: String(inboundLink.originId), originSlot: inboundLink.originSlot };
        }
        const key = inputKeyOf(node, name);
        if (!key) return null;
        const raw = node.inputs[key];
        if (!Array.isArray(raw) || raw.length < 1) return null;
        return { originId: String(raw[0]), originSlot: raw[1] };
    }

    /**
     * 結合入力が「解決済みの空」かどうか（D-A2: 空エンコーダは空として連結）。
     * 空エンコーダ以外（未知ノード・リンクなし）は未解決として null を返す。
     * @returns {{missing: boolean}|null}
     */
    function combinePartEmptyState(graph, link, state) {
        const origin = graph.nodes.get(String(link.originId));
        if (!origin) return null;
        if (isTemplateNode(origin)) return null;
        if (!isTextCarrier(origin)) return null;
        const ctx = createTextContext(graph, state);
        const text = resolveNodeText(origin, ctx);
        if (text) return { missing: false, text };
        return { missing: true, notes: ctx.notes, templates: ctx.templates, consumed: ctx.consumed };
    }

    /**
     * 注記語を決められた順序で1つの括弧に合成する（incomplete, parts, template）。
     * @param {Iterable<string>} notes
     * @returns {string}
     */
    /**
     * ラベル末尾の注記を (base, notes) に分解する。外側の連結・部品列挙で
     * 内側の注記を落とさず、二重括弧にしないために使う。
     * @param {string} label
     * @returns {{base: string, notes: Set<string>}}
     */
    function splitLabelNote(label) {
        const text = String(label == null ? '' : label);
        const match = text.match(/ \(((?:incomplete|parts|template)(?:, (?:incomplete|parts|template))*)\)$/);
        if (!match) return { base: text, notes: new Set() };
        return { base: text.slice(0, match.index), notes: new Set(match[1].split(', ')) };
    }

    /**
     * ラベルの注記を合成する（既存の注記＋追加注記を1つの括弧にまとめる）。
     * @param {string} label
     * @param {Iterable<string>} [extraNotes]
     * @returns {string}
     */
    function composeLabel(label, extraNotes) {
        const split = splitLabelNote(label);
        for (const note of extraNotes || []) {
            if (note) split.notes.add(note);
        }
        return split.base + noteSuffix(split.notes);
    }

    function noteSuffix(notes) {
        const order = ['incomplete', 'parts', 'template'];
        const set = notes instanceof Set ? notes : new Set(notes || []);
        const words = order.filter(word => set.has(word));
        return words.length > 0 ? ` (${words.join(', ')})` : '';
    }

    function textNodesFrom(graph, startId, outputSlot, budget, portName = '', textState = null, options = null) {
        const found = [];
        // ゼロ化された条件付けは有効なプロンプトではない。同じ走査で後から出る
        // 有効な本文を件数上限で押し出さないよう、別の入れ物に集めて最後に回す。
        const zeroedFound = [];
        const zeroedSeen = new Set();
        const templates = [];
        const templateSeen = new Set();
        // 結合の入れ子段数と、その経路上の結合ノード（循環検出）。
        const nesting = options && Number.isInteger(options.nesting) ? options.nesting : 0;
        const chain = options && options.chain instanceof Set ? options.chain : new Set();
        // 予算切れ・循環で打ち切った結果は共有しない（部分結果の再利用を避ける）。
        // 入れ子上限だけで打ち切られた結果は残り段数で決まるため再利用してよいが、
        // 経路上の循環と予算切れに触れた結果は経路・時点に依存するので再利用しない。
        let cut = false;
        let nestingCut = false;
        let unsafeCut = false;
        // この走査が「解決済みの空」だったか（結合で包まれた空部品用）。
        // 1 回の走査で複数の結合ノードを辿るため、空と本文ありが混在したら
        // 空とは言わない（順序で結果が変わらないようにする）。
        let emptyKind = '';
        let emptyNotes = [];
        let emptyConflict = false;
        // 子孫の走査で見たノード（再利用ガードを推移的に効かせる）。
        const subtreeVisited = new Set();
        const seen = new Set();
        const foundSeen = new Set();
        const promptNodeIds = new Set();
        const state = textState || { memo: new Map(), work: { remaining: MAX_TEXT_WORK }, partMemo: new Map() };
        if (!state.partMemo) state.partMemo = new Map();
        // 件数上限で欠けた結果も打ち切りとして伝播させる（完全扱いで連結・
        // 再利用しない）。
        const markCut = () => { cut = true; unsafeCut = true; };
        const addFound = item => {
            // ゼロ化された条件付けは有効なプロンプトではない。どの経路（担体・
            // 部品列挙・連結結果・ポートリテラル）でも有効な本文の後ろに回し、
            // 件数上限で有効な本文を押し出さない。
            if (item.zeroed === true) {
                const ok = addUniqueBounded(zeroedFound, zeroedSeen, item, budget);
                if (!ok) markCut();
                // found の上限とは無関係なので、呼び出し側の走査は続ける。
                return true;
            }
            const ok = addUniqueBounded(found, foundSeen, item, budget);
            if (!ok) markCut();
            return ok;
        };
        const addTemplate = template => {
            const ok = addUniqueBounded(templates, templateSeen, template, budget);
            if (!ok) markCut();
            return ok;
        };
        // 子（テキスト解決側）の打ち切りも含めて検出する。
        const cutsAtEntry = state.cuts || 0;
        const stack = [{ id: String(startId), outputSlot, portName, zeroed: false }];
        while (stack.length && seen.size < MAX_NODES && consumeGraphWork(budget)) {
            const current = stack.pop();
            const id = current.id;
            const visitKey = `${id}\0${current.outputSlot == null ? '*' : String(current.outputSlot)}\0${current.zeroed ? 1 : 0}`;
            if (seen.has(visitKey) || !graph.nodes.has(id)) continue;
            seen.add(visitKey);
            const node = graph.nodes.get(id);
            let text = '';
            let notes = null;
            if (isTemplateNode(node)) {
                // テンプレートは生成文ではない（D-A6）。帰属不明側に注記付きで残す。
                if (emptyKind && emptyKind !== 'template') emptyKind = 'combine';
                else emptyKind = 'template';
                if (!emptyNotes.includes('template')) emptyNotes.push('template');
                const templateText = templateTextOf(node);
                addTemplate({
                    label: `${TEMPLATE_NODE_TYPE} (template)`,
                    text: templateText,
                });
                promptNodeIds.add(id);
                continue;
            }
            if (isTextCarrier(node)) {
                const ctx = createTextContext(graph, state);
                text = resolveNodeText(node, ctx);
                for (const consumedId of ctx.consumed) promptNodeIds.add(consumedId);
                if (ctx.notes && ctx.notes.size > 0) notes = ctx.notes;
                for (const template of ctx.templates || []) {
                    addTemplate(template);
                }
            } else {
                // Catalogue §4.1: an unknown node holding prompt text in a
                // known key is adopted only when it was reached through a
                // known consumer (that is how we got here).
                text = genericTextField(node);
            }
            if (text) {
                promptNodeIds.add(id);
                // 本文が出た走査は「解決済みの空」ではない。
                emptyConflict = true;
                const entry = { label: node.title + noteSuffix(notes), text };
                // ConditioningZeroOut discards the conditioning it receives:
                // the text stays visible, but not as an effective prompt.
                if (current.zeroed) entry.zeroed = true;
                if (!addFound(entry)) break;
                continue;
            }
            const zeroed = current.zeroed || /^ConditioningZeroOut$/i.test(node.type);
            // D-A2: 条件付けの結合。同一役割で全入力が解決できたら入力順に連結し、
            // 解決できない入力やゼロ化入りなら部品列挙＋(parts) に格下げする。
            const combineParts = conditioningCombineParts(node, graph);
            if (combineParts && combineParts.length > 0) {
                // 循環・深い入れ子は例外にせず、部分結果＋limited で返す。
                if (nesting >= MAX_TEXT_NESTING || chain.has(id)) {
                    // 予算は使わない。limited だけを立てる（後続ポートを止めない）。
                    noteTextTruncation({ shared: state, truncations: state.truncations || 0 });
                    cut = true;
                    if (chain.has(id)) unsafeCut = true; else nestingCut = true;
                    continue;
                }
                const texts = [];
                const partEntries = [];
                // 部品にテンプレートが混ざったことは、部品列挙のどの行でも分かる
                // ようにする（テンプレート自体は本文を持たないため）。
                const partsNotes = [];
                // 内側の注記（incomplete / parts / template）の持ち上げ先。
                const innerNotes = [];
                let partsMode = false;
                let truncated = false;
                let length = 0;
                const nestedOptions = { nesting: nesting + 1, chain: new Set(chain).add(id) };
                const foundAtCombineStart = found.length;
                let unresolvedPart = false;
                // 全部品が解決済み（空を含む）で本文が出なかった場合だけ「解決済みの
                // 空」として外側へ伝える。未解決部品や本文があれば空とは言わない
                // （どちらが先に来ても同じ判定になるよう、衝突は別に覚える）。
                const finishCombine = () => {
                    if (found.length !== foundAtCombineStart || unresolvedPart) {
                        emptyConflict = true;
                        return;
                    }
                    // テンプレート入りの結合は空として連結する（注記は引き継ぐ）。
                    emptyKind = 'combine';
                    for (const note of [...innerNotes, ...partsNotes]) {
                        if (!emptyNotes.includes(note)) emptyNotes.push(note);
                    }
                };
                for (const part of combineParts) {
                    if (!consumeGraphWork(budget)) { partsMode = true; unresolvedPart = true; markCut(); break; }
                    // 入力そのものが無い／未接続は未解決（片側欠けを連結しない）。
                    if (part.state !== 'linked') {
                        partsMode = true;
                        unresolvedPart = true;
                        continue;
                    }
                    const link = conditioningInputLink(graph, node, part.key);
                    if (!link) {
                        partsMode = true;
                        unresolvedPart = true;
                        continue;
                    }
                    // 同じ部品を何度も辿らない（共有部品の倍々を線形にする）。
                    // 入れ子上限の効果は残りの段数で決まるため、鍵に含める
                    // （深い経路の部分結果が浅い経路の結果を上書きしない）。
                    const remainingNesting = MAX_TEXT_NESTING - (nesting + 1);
                    const partKey = `${link.originId}\0${link.originSlot == null ? '*' : link.originSlot}\0${current.portName}\0n${remainingNesting}`;
                    let cachedPart = state.partMemo ? state.partMemo.get(partKey) : null;
                    // 経路上の祖先（この結合ノード自身を含む）がキャッシュ済み走査に
                    // 含まれている場合は再利用しない（本来循環で切れる祖先の本文が
                    // 復活するのを防ぐ）。ガードは推移的に効かせる。
                    if (cachedPart && cachedPart.visitedIds) {
                        let blocked = cachedPart.visitedIds.has(id);
                        if (!blocked) {
                            for (const ancestorId of chain) {
                                if (cachedPart.visitedIds.has(ancestorId)) {
                                    blocked = true;
                                    break;
                                }
                            }
                        }
                        if (blocked) cachedPart = null;
                    }
                    const nested = cachedPart || textNodesFrom(
                        graph,
                        link.originId,
                        link.originSlot,
                        budget,
                        current.portName,
                        state,
                        nestedOptions,
                    );
                    // メモ命中は走査・重複排除・結合のすべてを予算に計上する。
                    // 計上はマージより前に行う（テンプレート・ゼロ化・空の分岐も
                    // 同じだけ費用がかかる）。
                    if (cachedPart) {
                        let size = 0;
                        for (const entry of nested.entries) {
                            size += entry.text.length;
                            if (size >= MAX_RESOLVED_TEXT_LENGTH) { size = MAX_RESOLVED_TEXT_LENGTH; break; }
                        }
                        // テンプレート本文の複製も同じだけ費用がかかる。
                        for (const template of nested.templates || []) {
                            if (size >= MAX_RESOLVED_TEXT_LENGTH) break;
                            size += String(template.text || '').length;
                        }
                        const overhead = (nested.promptNodeIds.size + (nested.templates || []).length + nested.entries.length) * 32;
                        if (!chargeCopyWork(budget, size + overhead)) {
                            // 予算が足りない場合は部品列挙へ落とす（マージしない）。
                            // テンプレート本文と注記は部品列挙側でも落とさない。
                            // 保持する項目には欠落として注記する。
                            markCut();
                            partsMode = true;
                            for (const template of nested.templates || []) addTemplate(template);
                            partEntries.push({
                                entries: nested.entries,
                                notes: (nested.templates || []).length > 0 ? ['template'] : [],
                            });
                            continue;
                        }
                    }
                    // 子が打ち切られていたら、この結果も部分結果。入れ子上限だけで
                    // 打ち切られた子は鍵（残り段数付き）の範囲で再利用しても結果が
                    // 変わらないため共有し、それ以外は再利用しない。
                    if (nested.cut) {
                        cut = true;
                        if (nested.cacheableCut) nestingCut = true; else unsafeCut = true;
                        // 欠けた部品は連結結果にも incomplete として残す。
                        if (!innerNotes.includes('incomplete')) innerNotes.push('incomplete');
                    }
                    if (!cachedPart && state.partMemo && (!nested.cut || nested.cacheableCut)) {
                        state.partMemo.set(partKey, nested);
                    }
                    // 併合・複製の量も作業量として計上する（大きな部品を多数の
                    // 親が共有する構成で、実作業量と limited の申告を一致させる）。
                    // 併合・複製の費用を計上し、予算が尽きたら大きな複製を続けない
                    // （ゼロ化・有効本文の振り分けは後段で行う）。
                    const nestedVisitedIds = nested.visitedIds;
                    if (nestedVisitedIds && nestedVisitedIds.size > 0 &&
                        !chargeCopyWork(budget, nestedVisitedIds.size * MERGE_ID_COST_CHARS)) {
                        markCut();
                    } else if (nestedVisitedIds) {
                        for (const nestedId of nestedVisitedIds) subtreeVisited.add(nestedId);
                    }
                    for (const nestedId of nested.promptNodeIds) promptNodeIds.add(nestedId);
                    for (const template of nested.templates) {
                        if (!chargeCopyWork(budget, String(template.text || '').length)) {
                            markCut();
                            break;
                        }
                        addTemplate(template);
                    }
                    // テンプレートが部品に混ざった場合は注記として残す。
                    const partNotes = nested.templates.length > 0 ? ['template'] : [];
                    if (partNotes.length > 0 && !partsNotes.includes('template')) partsNotes.push('template');
                    if (nested.entries.some(entry => entry.zeroed)) {
                        partsMode = true;
                        if (nested.entries.length > 0) partEntries.push({ entries: nested.entries, notes: partNotes });
                        continue;
                    }
                    if (nested.entries.length === 0) {
                        // 結合で包まれた解決済みの空（空エンコーダ同士の結合や
                        // テンプレート入りの結合）は空として連結し、注記を引き継ぐ。
                        if (nested.emptyKind === 'combine' && nested.emptyResolved) {
                            for (const note of nested.emptyNotes) {
                                if (!innerNotes.includes(note)) innerNotes.push(note);
                            }
                            if (nested.emptyNotes.includes('template') && !partsNotes.includes('template')) partsNotes.push('template');
                            partEntries.push({ entries: [], notes: nested.emptyNotes });
                            continue;
                        }
                        // 空エンコーダは空として連結する（D-A2）。未知の空は未解決。
                        const empty = combinePartEmptyState(graph, link, state);
                        if (empty && empty.missing) {
                            for (const template of empty.templates || []) {
                                addTemplate(template);
                            }
                            // 空部品に付いた注記（incomplete / template 等）も落とさず、
                            // 連結結果側にも引き継ぐ。テンプレート本文は帰属不明側に残す。
                            const emptyNotes = [...new Set([
                                ...(empty.notes || []),
                                ...((empty.templates || []).length > 0 ? ['template'] : []),
                            ])];
                            for (const note of emptyNotes) {
                                if (!innerNotes.includes(note)) innerNotes.push(note);
                            }
                            if (emptyNotes.includes('template') && !partsNotes.includes('template')) partsNotes.push('template');
                            partEntries.push({ entries: [], notes: emptyNotes });
                            continue;
                        }
                        partsMode = true;
                        // テンプレート部品は解決済み（空）として数える。未知の空は未解決。
                        if (nested.emptyKind !== 'template') unresolvedPart = true;
                        continue;
                    }
                    // 部品本文は連結に必要な長さで打ち切って組み立てる
                    // （共有部品を多数の親が再利用してもコピーが膨らまない）。
                    let partText = '';
                    for (const entry of nested.entries) {
                        partText += entry.text;
                        if (partText.length >= MAX_RESOLVED_TEXT_LENGTH) {
                            partText = partText.slice(0, MAX_RESOLVED_TEXT_LENGTH);
                            break;
                        }
                    }
                    if (!partText) {
                        partEntries.push({ entries: nested.entries, notes: partNotes });
                        continue;
                    }
                    // 内側の注記は外側の連結でも落とさない。
                    for (const entry of nested.entries) {
                        for (const note of splitLabelNote(entry.label).notes) {
                            if (!innerNotes.includes(note)) innerNotes.push(note);
                        }
                    }
                    texts.push(partText);
                    partEntries.push({ entries: nested.entries, notes: partNotes });
                }
                // 部品列挙（未解決入力があった場合と、コピー予算が残っていない
                // 場合の受け皿）。
                const emitParts = () => {
                    // 打ち切りの有無は列挙の途中で決まる（ゼロ化一覧があふれる等）。
                    // 先に組み立ててから注記を付け、保持した項目のどれにも欠落を
                    // 伝える（列挙の後半だけ欠けているように見せない）。
                    const emitted = [];
                    for (const part of partEntries) {
                        for (const entry of part.entries) {
                            const item = {
                                label: composeLabel(entry.label, [
                                    'parts', ...partsNotes, ...(part.notes || []),
                                ]),
                                text: entry.text,
                            };
                            // 外側がゼロ化されている場合、部品の本文も有効ではない。
                            if (entry.zeroed || zeroed) item.zeroed = true;
                            emitted.push(item);
                        }
                    }
                    // 実際に落ちる項目があるかだけを見る（重複は欠落ではない）。
                    // 予測は実追加と同じ完全トークンで行い、安いキーの衝突で欠落を
                    // 隠さない。費用は本文長に比例して計上し、足りなければ欠落側に倒す。
                    const buckets = [
                        { seen: foundSeen, length: found.length, items: emitted.filter(item => item.zeroed !== true) },
                        { seen: zeroedSeen, length: zeroedFound.length, items: emitted.filter(item => item.zeroed === true) },
                    ];
                    const simulate = notes => {
                        let lost = false;
                        for (const bucket of buckets) {
                            const fresh = new Set();
                            let used = bucket.length;
                            for (const item of bucket.items) {
                                if (!chargeCopyWork(budget, String(item.text || '').length + MERGE_ID_COST_CHARS)) {
                                    lost = true;
                                    break;
                                }
                                const label = notes.length > 0 ? composeLabel(item.label, notes) : item.label;
                                const token = `${label}\0${item.text}\0${item.zeroed === true ? 1 : 0}`;
                                if (bucket.seen.has(token) || fresh.has(token)) continue;
                                if (used >= MAX_SUMMARY_ITEMS) {
                                    lost = true;
                                    break;
                                }
                                fresh.add(token);
                                used += 1;
                            }
                            if (lost) break;
                        }
                        return lost;
                    };
                    let lost = simulate([]);
                    if (cut || lost) {
                        // 注記付きのラベルで実際に足すため、その形でも予測する。
                        lost = simulate(['incomplete']) || lost;
                    }
                    const finalNotes = (cut || lost) ? ['incomplete'] : [];
                    if (lost) {
                        // 件数上限による欠落として limited にも反映する。
                        budget.capped = true;
                        markCut();
                    }
                    for (const item of emitted) {
                        // 両方の入れ物が満杯なら、以降は積めない（残りは予測済み）。
                        if (found.length >= MAX_SUMMARY_ITEMS && zeroedFound.length >= MAX_SUMMARY_ITEMS) break;
                        const next = finalNotes.length > 0
                            ? { ...item, label: composeLabel(item.label, finalNotes) }
                            : item;
                        addFound(next);
                    }
                };
                if (partsMode) {
                    emitParts();
                    finishCombine();
                    continue;
                }
                // 区切りなしで連結する（追補2: 実際の生成プロンプトの形に合わせる）。
                let joined = '';
                let copyCut = false;
                for (let index = 0; index < texts.length; index += 1) {
                    const text = texts[index];
                    const remaining = MAX_RESOLVED_TEXT_LENGTH - length;
                    if (remaining <= 0) {
                        // 以降の部品は入らない。
                        truncated = true;
                        break;
                    }
                    let added = text.length > remaining ? text.slice(0, remaining) : text;
                    if (added.length < text.length) truncated = true;
                    // コピー量も作業量に入れる（倍々に膨らむ共有部品を止める）。
                    // 予算が足りない場合は、残りに見合う長さへ切り詰めて部分結果を
                    // 返す（先頭の部品が丸ごと落ちないようにする）。
                    const affordable = Math.max(0, budget.remaining) * COPIED_CHARS_PER_WORK;
                    if (added.length > affordable) {
                        added = added.slice(0, affordable);
                        copyCut = true;
                        truncated = true;
                    }
                    if (added) {
                        chargeCopyWork(budget, added.length);
                        joined += added;
                        length += added.length;
                    }
                    if (copyCut) break;
                    if (length >= MAX_RESOLVED_TEXT_LENGTH) {
                        // 上限に達した。後ろに部品が残っていれば打ち切り。
                        if (index + 1 < texts.length) truncated = true;
                        break;
                    }
                }
                if (truncated || copyCut) {
                    noteTextTruncation({ shared: state, truncations: state.truncations || 0 });
                }
                if (!joined && copyCut && partEntries.length > 0) {
                    // 残り予算が無く連結できない場合は、部品列挙で本文を残す。
                    emitParts();
                    finishCombine();
                    continue;
                }
                if (copyCut) {
                    noteTextCut({ shared: state, cuts: state.cuts || 0 });
                    cut = true;
                    unsafeCut = true;
                }
                if (joined) {
                    promptNodeIds.add(id);
                    // 部品に混ざったテンプレートも、連結成功時に注記として残す。
                    const labels = truncated ? [...innerNotes, ...partsNotes, 'incomplete'] : [...innerNotes, ...partsNotes];
                    const entry = { label: composeLabel(node.title, labels), text: joined };
                    if (zeroed) entry.zeroed = true;
                    if (!addFound(entry)) break;
                }
                finishCombine();
                continue;
            }
            const links = inboundForOutput(graph, id, current.outputSlot, current.portName);
            if (links.length === 0) {
                // リンクが無い場合も、検証済みの出力スロットの意味を優先する
                // （負側の出力を正側へ繋いだ場合に別のプロンプトを出さない）。
                const literalPort = outputSlotSemantic(node, current.outputSlot) || current.portName;
                const literal = portLiteralText(node, literalPort);
                if (literal) {
                    promptNodeIds.add(id);
                    const entry = { label: node.title, text: literal };
                    if (zeroed) entry.zeroed = true;
                    if (!addFound(entry)) break;
                    continue;
                }
            }
            for (const link of links) {
                if (!consumeGraphWork(budget)) break;
                stack.push({ id: link.originId, outputSlot: link.originSlot, portName: '', zeroed });
            }
        }
        if (stack.length && seen.size >= MAX_NODES) {
            budget.truncated = true;
            cut = true;
            unsafeCut = true;
        }
        if ((state.cuts || 0) !== cutsAtEntry) {
            cut = true;
            unsafeCut = true;
        }
        if (budget.remaining <= 0) {
            cut = true;
            unsafeCut = true;
        }
        const cacheableCut = cut && nestingCut && !unsafeCut;
        const visitedIds = new Set(subtreeVisited);
        for (const key of seen) visitedIds.add(key.slice(0, key.indexOf('\0')));
        // 空と本文あり（または未解決）が混在した走査は「空」ではない。
        const emptyResolved = emptyKind !== '' && !emptyConflict;
        return {
            entries: [...found, ...zeroedFound],
            promptNodeIds,
            templates,
            cut,
            cacheableCut,
            visitedIds,
            emptyResolved,
            emptyKind: emptyResolved ? emptyKind : '',
            emptyNotes: emptyResolved ? emptyNotes : [],
        };
    }

    /**
     * 名前テーブルに無くても、サンプラー相当の役割を持つノードか。
     * 正負の両方にリンクが入り、seed / steps をスカラーで持つ形をアンカーとする
     * （UltimateSDUpscale や FaceDetailer のように、サンプラーとして動くノード）。
     * @param {Object} node
     * @returns {boolean}
     */
    /**
     * 正負の受け口にリンクが入っているか。
     * 接続は API 形式（配列）と UI 形式（正規化済みの inbound）の両方を見る。
     * @param {Object} node
     * @param {Object} [graph]
     * @returns {boolean}
     */
    function hasPromptPorts(node, graph) {
        if (!node || typeof node !== 'object') return false;
        const inputs = node.inputs || {};
        const inbound = graph && graph.inbound ? graph.inbound.get(node.id) || [] : [];
        const isLink = name => {
            const raw = inputs[name];
            if (Array.isArray(raw) && raw.length >= 1) return true;
            return inbound.some(link => String(link.name || '').toLowerCase() === name);
        };
        return isLink('positive') && isLink('negative');
    }

    function isShapeAnchor(node, graph) {
        if (!hasPromptPorts(node, graph)) return false;
        const inputs = node.inputs || {};
        const isScalar = name => inputs[name] != null && !Array.isArray(inputs[name]) && display(inputs[name]) !== '';
        return isScalar('seed') || isScalar('noise_seed') || isScalar('steps');
    }

    function isSamplerLike(node, graph) {
        return SAMPLER_TYPE.test(node.type) || isShapeAnchor(node, graph);
    }

    /**
     * 正負のプロンプトを持つノード（形のアンカーを含む）。
     * UI 形式では widget の位置から scalar を読めない型があるため、seed／steps が
     * 取れなくても、出力に直結する末端ノードならプロンプトの帰属先として扱う。
     * 中間の未知ノード（出力スロットが未登録のローダー等）は、これまでどおり
     * 正負を推測しない。
     * @param {Object} node
     * @param {Object} graph
     * @param {Set<string>} [outputConsumedIds] - 出力ノードが直接読むノードID
     * @returns {boolean}
     */
    function isPromptAnchor(node, graph, outputConsumedIds) {
        if (isShapeAnchor(node, graph)) return true;
        if (!hasPromptPorts(node, graph)) return false;
        return Boolean(outputConsumedIds) && outputConsumedIds.has(String(node.id));
    }

    /**
     * ガイダー鎖を辿り、正／負の条件付けポートを集める。
     * Director → Guide → Guider のように中継が続く形と、Director 自身が
     * プロンプトを持つ形の両方を扱う。帰属できない中継は unattributed に回す。
     * @param {Object} graph
     * @param {string} originId
     * @param {Object} budget
     * @returns {{ports:Array, unattributed:Array}}
     */
    function collectGuiderPorts(graph, originId, budget) {
        const ports = [];
        const unattributed = [];
        const visited = new Set();
        // 接続先の出力スロットが検証済みなら、その側（0=正 / 1=負）を引き継ぐ。
        const slotPortName = link => {
            const target = graph.nodes.get(String(link.originId));
            if (!target) return '';
            const semantic = outputSlotSemantic(target, link.originSlot);
            return semantic === 'positive' || semantic === 'negative' ? semantic : '';
        };
        const walk = (id, depth, inherit = { port: '', zeroed: false, side: '' }) => {
            if (depth > 8 || visited.has(String(id)) || !consumeGraphWork(budget)) return;
            const node = graph.nodes.get(String(id));
            if (!node) return;
            visited.add(String(id));
            // ConditioningZeroOut は受け取った条件付けを捨てる。有効なプロンプト
            // として帰属させず、呼び出し側が注記付きで残せるようにする。
            const zeroed = inherit.zeroed === true || /^ConditioningZeroOut$/i.test(node.type);
            if (isTextCarrier(node)) {
                ports.push({ port: inherit.port || 'positive', link: { originId: node.id, originSlot: 0 }, zeroed });
                return;
            }
            // 条件付けの結合は入力順の連結を下流の解決に任せる（1 本のプロンプト
            // として扱う）。ここで辿ると片側だけが positive に載る。
            if (conditioningCombineParts(node, graph)) {
                ports.push({ port: inherit.port || 'positive', link: { originId: node.id, originSlot: 0 }, zeroed });
                return;
            }
            const conditioningLinks = [];
            // positive／negative／guider のいずれかを持つノードは中継として扱う
            // （プロンプト系フィールドを持っていても、辿れる間はそちらを正とする）。
            let hasRelayInputs = false;
            for (const link of graph.inbound.get(node.id) || []) {
                if (!consumeGraphWork(budget)) return;
                const name = String(link.name || '').toLowerCase();
                if (name === 'positive' || name === 'negative') {
                    hasRelayInputs = true;
                    // 検証済みの出力スロットから入ってきた場合は、その側だけを辿る
                    // （負側の出力を正として取り込まない）。
                    if (inherit.side && name !== inherit.side) continue;
                    ports.push({ port: name, link, zeroed });
                } else if (name === 'guider') {
                    hasRelayInputs = true;
                    walk(link.originId, depth + 1, { port: '', zeroed, side: '' });
                } else if (name === 'conditioning' || /^conditioning_\d+$/.test(name)) {
                    conditioningLinks.push(link);
                }
            }
            if (conditioningLinks.length === 0 && !hasRelayInputs) {
                // 条件付け系の入力を持たない「出所」。下流のテキスト解決と同じ
                // 汎用採用の条件（prompt／text／string のリテラル）を満たすなら、
                // その本文を出所として登録する（単一 conditioning は正として扱う
                // 既存規則に倣い、引き継いだ側があればそちらを使う）。
                const text = genericTextField(node);
                if (text) {
                    ports.push({ port: inherit.port || 'positive', link: { originId: node.id, originSlot: 0 }, zeroed });
                }
                return;
            }
            if (conditioningLinks.length === 1) {
                // 中継が続く場合は 1 段下まで辿る（Director → Guide 等）。
                const link = conditioningLinks[0];
                const slotPort = slotPortName(link);
                walk(link.originId, depth + 1, {
                    port: slotPort || inherit.port,
                    zeroed,
                    side: slotPort || inherit.side,
                });
            } else if (conditioningLinks.length > 1) {
                // 中継ノードが複数の条件付けを持つ: どちらが正負か決めない。
                // 未接続の下書きと混ぜず、帰属不明として残す。
                for (const link of conditioningLinks) unattributed.push(link);
            }
        };
        walk(originId, 0);
        return { ports, unattributed };
    }

    // 後処理グラフ（検出・拡大・合成など）で意味のある事実だけを拾う表。
    // 実例が増えたらこの表に足す（全ノードの列挙はしない）。
    const POST_PROCESS_FACTS = [
        {
            key: 'Detector',
            type: /(?:UltralyticsDetectorProvider|BboxDetector|SegmDetector|ImpactDetector)/i,
            fields: ['model_name', 'bbox_detector', 'segm_detector', 'model'],
        },
        { key: 'Upscale model', type: /UpscaleModelLoader/i, fields: ['model_name'] },
        {
            key: 'Upscaler',
            type: /(?:UltimateSDUpscale|ImageUpscaleWithModel|UpscaleImage|ImageScale|ImageScaleBy)/i,
            fields: ['upscale_by', 'upscale_method', 'scale_by', 'megapixels'],
            // 拡大先サイズは width と height の組で示す。
            sizeFields: ['width', 'height'],
        },
        {
            key: 'Input file',
            type: /(?:LoadImage|LoadVideo|VHS_LoadVideo|SDBatchLoader)/i,
            fields: ['image', 'video', 'path', 'filename'],
        },
        {
            key: 'Output file',
            type: /(?:SaveImage|PreviewImage|SaveVideo|VHS_VideoCombine|VideoCombine)/i,
            fields: ['filename_prefix', 'filename'],
        },
    ];

    /**
     * 後処理グラフの事実（検出器モデル・拡大方法と倍率・入出力ファイル）を集める。
     * @param {Object} graph
     * @param {Set<string>} scope
     * @param {Object} budget
     * @returns {Array<{key:string, value:string}>}
     */
    function collectPostProcessFacts(graph, scope, budget) {
        const facts = [];
        const seen = new Set();
        for (const entry of POST_PROCESS_FACTS) {
            for (const id of scope) {
                if (!consumeGraphWork(budget)) return facts;
                const node = graph.nodes.get(String(id));
                if (!node || !entry.type.test(node.type)) continue;
                const pushFact = (key, text) => {
                    const token = `${key}\0${text}`;
                    if (!text || seen.has(token)) return false;
                    seen.add(token);
                    facts.push({ key, value: text });
                    return true;
                };
                const value = inputValueFrom(graph, node, ...entry.fields);
                if (value) pushFact(entry.key, value);
                // 拡大先サイズのように 2 つの値で 1 つの事実になる項目。
                if (Array.isArray(entry.sizeFields)) {
                    const parts = entry.sizeFields
                        .map(name => inputValueFrom(graph, node, name))
                        .filter(part => part);
                    if (parts.length === entry.sizeFields.length) {
                        pushFact(`${entry.key} size`, parts.join(' × '));
                    }
                }
                if (facts.length >= MAX_SUMMARY_ITEMS) return facts;
            }
        }
        return facts;
    }

    function analyzeGraph(graphValue, graphLabel) {
        const graph = normalizeGraph(graphValue);
        if (!graph) return null;
        const allNodes = Array.from(graph.nodes.values());
        // 生成アンカー: サンプラーかテキストエンコーダ。これが無いグラフは
        // 後処理グラフ（VHS_VideoCombine 等）であり、Unconnected を出さない。
        const hasGenerationAnchor = allNodes.some(node =>
            SAMPLER_TYPE.test(node.type) || TEXT_TYPE.test(node.type) || isShapeAnchor(node, graph));
        // ガイダー鎖（Director／Guide／Guider）があるグラフだけ、サンプラーの
        // `guider` 入力から条件付けを辿る。無いグラフではコストを増やさない（D1）。
        const hasGuiderChain = allNodes.some(node => GUIDER_CHAIN_TYPE.test(node.type));
        let outputs = allNodes.filter(node => OUTPUT_TYPE.test(node.type));
        if (outputs.length === 0) outputs = allNodes.filter(node => SAMPLER_TYPE.test(node.type));
        if (outputs.length === 0) outputs = [{ id: '__all__', title: 'Workflow', type: 'Workflow' }];

        // 出力ノードが直接読むノード。UI 形式で widget を読めない型でも、末端の
        // ノードは正負のプロンプトを持つ「アンカー」として扱える。
        const outputConsumedIds = new Set();
        for (const output of outputs) {
            if (output.id === '__all__') continue;
            for (const link of graph.inbound.get(output.id) || []) {
                outputConsumedIds.add(String(link.originId));
            }
        }

        // 出力から到達できる範囲に通常サンプラーがあるか。枯れ枝に残った
        // サンプラーでアンカーの Grid を抑止しないよう、到達範囲で判定する。
        const liveScope = new Set();
        if (outputs.length === 0 || outputs.some(output => output.id === '__all__')) {
            for (const id of graph.nodes.keys()) liveScope.add(id);
        } else {
            const liveBudget = { remaining: Math.min(MAX_GRAPH_WORK, 20000), exhausted: false, truncated: false };
            for (const output of outputs.slice(0, MAX_SUMMARY_OUTPUTS)) {
                for (const id of ancestors(graph, output.id, liveBudget)) liveScope.add(id);
                if (workSpent(liveBudget) || liveBudget.truncated) break;
            }
        }
        const graphHasLiveSampler = Array.from(liveScope).some(id => {
            const node = graph.nodes.get(id);
            return Boolean(node) && SAMPLER_TYPE.test(node.type);
        });


        const budget = { remaining: MAX_GRAPH_WORK, exhausted: false, capped: false, truncated: false };
        // ゼロ化の印は有効な未接続本文の後ろに回す（一覧の枠を食い尽くさない）。
        const pendingZeroed = [];
        const result = {
            positive: [], negative: [], unconnected: [], unattributed: [],
            models: [], loras: [], grid: [], facts: [],
            limited: graph.limited || outputs.length > MAX_SUMMARY_OUTPUTS,
            hasGenerationAnchor,
        };
        // Resolution results are shared across every output/sampler of this
        // graph so a repeated subtree is evaluated once.
        const textState = { memo: new Map(), work: { remaining: MAX_TEXT_WORK }, truncations: 0, partMemo: new Map() };
        const gridSeen = new Set();
        const addGrid = (key, value) => {
            const text = display(value);
            const token = `${key}\0${text}`;
            if (!text || gridSeen.has(token)) return;
            if (result.grid.length >= MAX_SUMMARY_ITEMS) {
                budget.capped = true;
                return;
            }
            gridSeen.add(token);
            result.grid.push({ key, value: text });
        };

        const resultSeen = Object.fromEntries(
            ['positive', 'negative', 'unconnected', 'unattributed', 'models', 'loras'].map(key => [key, new Set()])
        );
        // LoRAs are a set, not per-output data: the same loader can sit behind
        // several SaveImage/PreviewImage nodes.
        const loraTexts = new Set();
        const connectedPromptIds = new Set();
        for (const [outputIndex, output] of outputs.slice(0, MAX_SUMMARY_OUTPUTS).entries()) {
            if (!consumeGraphWork(budget)) break;
            const scope = output.id === '__all__' ? new Set(graph.nodes.keys()) : ancestors(graph, output.id, budget);
            const label = outputs.length > 1 ? (output.title || output.type || `Output ${outputIndex + 1}`) : (output.title || graphLabel || 'Workflow');
            const samplers = [];
            const anchorOnly = [];
            for (const id of scope) {
                if (!consumeGraphWork(budget)) break;
                const node = graph.nodes.get(id);
                if (!node) continue;
                if (SAMPLER_TYPE.test(node.type)) samplers.push(node);
                else if (isPromptAnchor(node, graph, outputConsumedIds)) anchorOnly.push(node);
            }
            // 正負のテキストは、名前で分かるサンプラーと形で判定したアンカーの両方から
            // 辿る（アンカーに接続されたテキストを Unconnected に出さない）。
            const samplerSources = samplers.concat(anchorOnly);
            // Grid の値は通常サンプラーを優先し、有効な経路に通常サンプラーが
            // 無い場合だけアンカー由来の値を使う（枯れ枝のサンプラーは数えない）。
            const gridSources = graphHasLiveSampler ? samplers : anchorOnly;
            const positive = [];
            const negative = [];
            const positiveSeen = new Set();
            const negativeSeen = new Set();
            // どのサンプラーがどの本文を出したか（D-A4 の段階ラベル用）。
            const samplerContributions = [];
            for (const sampler of samplerSources) {
                if (!consumeGraphWork(budget)) break;
                const links = graph.inbound.get(sampler.id) || [];
                // サンプラーが直接持つ positive／negative に加え、`guider` 入力の
                // 先（BasicGuider 等）が持つ positive／negative／conditioning を
                // 同じ組として扱う（Flux／SD3 の標準形を含む）。
                const promptPorts = [];
                const unattributedLinks = [];
                for (const link of links) {
                    const name = link.name.toLowerCase();
                    if (name === 'positive' || name === 'negative') promptPorts.push({ port: name, link });
                }
                if (hasGuiderChain) {
                    for (const link of links) {
                        if (!consumeGraphWork(budget)) break;
                        if (link.name.toLowerCase() !== 'guider') continue;
                        const collected = collectGuiderPorts(graph, link.originId, budget);
                        promptPorts.push(...collected.ports);
                        unattributedLinks.push(...collected.unattributed);
                    }
                }
                for (const link of unattributedLinks) {
                    if (!consumeGraphWork(budget)) break;
                    const traversal = textNodesFrom(graph, link.originId, link.originSlot, budget, '', textState);
                    for (const id of traversal.promptNodeIds) connectedPromptIds.add(id);
                    for (const template of traversal.templates || []) {
                        if (!addUniqueBounded(result.unattributed, resultSeen.unattributed, template, budget)) break;
                    }
                    for (const entry of traversal.entries) {
                        if (!addUniqueBounded(result.unattributed, resultSeen.unattributed, {
                            label: entry.label,
                            text: entry.text,
                        }, budget)) break;
                    }
                    if (workSpent(budget)) break;
                }
                for (const port of ['positive', 'negative']) {
                    for (const portEntry of promptPorts) {
                        if (!consumeGraphWork(budget)) break;
                        if (portEntry.port !== port) continue;
                        const link = portEntry.link;
                        const portZeroed = portEntry.zeroed === true;
                        const traversal = textNodesFrom(graph, link.originId, link.originSlot, budget, port, textState);
                        for (const id of traversal.promptNodeIds) connectedPromptIds.add(id);
                        for (const template of traversal.templates || []) {
                            if (!addUniqueBounded(result.unattributed, resultSeen.unattributed, template, budget)) break;
                        }
                        const entries = traversal.entries;
                        const destination = port === 'positive' ? positive : negative;
                        const destinationSeen = port === 'positive' ? positiveSeen : negativeSeen;
                        for (const entry of entries) {
                            if (entry.zeroed || portZeroed) {
                                // ゼロ化された条件付けは有効なプロンプトではない。
                                // 消さずに、ゼロ化されたことが分かる形で残す。
                                // ゼロ化の印は有効な本文より後ろに回す。一覧の枠を
                                // 食い尽くして後続の未接続プロンプトを落とさない。
                                pendingZeroed.push({
                                    label: `${entry.label} (ConditioningZeroOut)`,
                                    text: entry.text,
                                });
                                continue;
                            }
                            if (!addUniqueBounded(destination, destinationSeen, entry, budget)) break;
                            samplerContributions.push({ sampler, port, text: entry.text, label: entry.label });
                        }
                        if (workSpent(budget)) break;
                    }
                    if (workSpent(budget)) break;
                }
                if (!gridSources.includes(sampler)) continue;
                const addSamplerValue = (keys, label) => {
                    const value = keys.reduce((found, key) => {
                        if (found || !consumeGraphWork(budget)) return found;
                        return inputValueFrom(graph, sampler, key);
                    }, '');
                    if (value) addGrid(label || keys[0], value);
                };
                addSamplerValue(['seed', 'noise_seed'], 'Seed');
                addSamplerValue(['steps'], 'Steps');
                addSamplerValue(['cfg'], 'CFG');
                addSamplerValue(['sampler_name'], 'Sampler');
                addSamplerValue(['scheduler'], 'Scheduler');
                addSamplerValue(['denoise'], 'Denoise');
                if (workSpent(budget)) break;
            }

            // 出力が 1 つだけのグラフは、どのノードが読んだテキストかをノード名で示す
            // （合成ノードの素材を名指しできる）。複数出力では出力名で区別する。
            const entryLabel = item => (outputs.length > 1 ? label : (item.label || label));
            // D-A4: サンプラーが複数あり、結果が食い違う場合だけ段階が分かるよう
            // サンプラーの識別（型名＋ノードID）をラベルに付ける。
            const noteSuffixOf = text => {
                const match = String(text == null ? '' : text)
                    .match(/ \((?:incomplete|parts|template)(?:, (?:incomplete|parts|template))*\)$/);
                return match ? match[0] : '';
            };
            const samplerTexts = (port, sampler) => samplerContributions
                .filter(item => item.port === port && item.sampler.id === sampler.id)
                .map(item => item.text)
                .join('\u0000');
            const samplerDisagrees = port => {
                if (samplerSources.length < 2) return false;
                const seenTexts = new Set(samplerSources.map(sampler => samplerTexts(port, sampler)));
                return seenTexts.size > 1;
            };
            // 複数出力のグラフは出力名で区別できるので、段階ラベルで上書きしない。
            const multiSamplerLabels = outputs.length === 1 &&
                (samplerDisagrees('positive') || samplerDisagrees('negative'));
            const samplerLabelFor = (port, item) => {
                // 本文とラベルの両方が一致する寄与を確かな帰属とする。1 つも無い
                // 場合は本文だけの一致に広げる（同じ本文で注記だけ違う場合の
                // 誤帰属を避ける）。
                const exact = samplerContributions.filter(candidate =>
                    candidate.port === port &&
                    candidate.text === item.text &&
                    candidate.label === item.label);
                const matched = exact.length > 0
                    ? exact
                    : samplerContributions.filter(candidate =>
                        candidate.port === port && candidate.text === item.text);
                // 複数のサンプラーが同じ本文を共有する場合は、その全部を示す
                // （片方にだけ帰属させない）。
                const identities = [];
                const seenIds = new Set();
                for (const candidate of matched) {
                    const id = String(candidate.sampler.id);
                    if (seenIds.has(id)) continue;
                    seenIds.add(id);
                    identities.push(`${candidate.sampler.type} #${id}`);
                }
                return identities.join(' + ');
            };
            const labelFor = (item, port) => {
                if (!multiSamplerLabels) return entryLabel(item);
                const identity = samplerLabelFor(port, item);
                return identity ? `${identity}${noteSuffixOf(item.label)}` : entryLabel(item);
            };
            for (const item of positive) {
                addUniqueBounded(result.positive, resultSeen.positive, {
                    label: labelFor(item, 'positive'), text: item.text,
                }, budget);
                if (workSpent(budget)) break;
            }
            for (const item of negative) {
                addUniqueBounded(result.negative, resultSeen.negative, {
                    label: labelFor(item, 'negative'), text: item.text,
                }, budget);
                if (workSpent(budget)) break;
            }

            for (const id of scope) {
                if (!consumeGraphWork(budget)) break;
                const node = graph.nodes.get(id);
                if (!node) continue;
                if (MODEL_TYPE.test(node.type)) {
                    const model = inputValueFrom(graph, node, 'ckpt_name', 'model_name', 'unet_name', 'model', 'filename');
                    if (model) {
                        addUniqueBounded(result.models, resultSeen.models, { label, text: model }, budget);
                        addGrid('Model', model);
                    }
                }
                if (LORA_TYPE.test(node.type) || loraResolverFor(node.type)) {
                    for (const lora of lorasFor(node)) {
                        if (!loraTexts.has(lora.text)) {
                            loraTexts.add(lora.text);
                            addUniqueBounded(result.loras, resultSeen.loras, { label, text: lora.text }, budget);
                        }
                        addGrid('LoRA', lora.text);
                        if (workSpent(budget)) break;
                    }
                }
                if (workSpent(budget)) break;
            }
            if (workSpent(budget)) break;
        }

        // 出力の上流（出力から到達可能な有効ノード）。グラフに残った別ワークフローの
        // 残骸を「汎用テキスト推測」で拾わないための範囲（REQ-S1 / R7）。
        // 出力が無い（__all__ のフォールバック）ときは範囲を定めない。
        const reachableFromOutputs = (() => {
            const reachable = new Set();
            if (outputs.length === 1 && outputs[0].id === '__all__') return reachable;
            for (const output of outputs) {
                for (const id of ancestors(graph, output.id, budget)) {
                    if (!consumeGraphWork(budget)) break;
                    reachable.add(id);
                }
                if (workSpent(budget)) break;
            }
            return reachable;
        })();

        // Keep prompt nodes that do not feed a sampler's positive/negative input
        // visible, with an explicit unconnected classification in the UI.
        // 検証済みのテキスト担体（CLIPTextEncode 等）は到達性に関係なく見る
        // （死枝にリンクされた本物のプロンプトを落とさない / R6）。
        // 汎用テキスト推測（未知ノード）だけを「出力から到達可能」に限定する。
        // 未接続の本文は、他の未接続ノードの解決で消費されたものを出さない
        // （エンコーダとその上流の連結が同じ本文で二重に出るのを避ける）。
        const unconnectedCandidates = [];
        const consumedByCandidates = new Set();
        for (const node of allNodes) {
            if (!hasGenerationAnchor) break;
            if (!consumeGraphWork(budget)) break;
            if (connectedPromptIds.has(node.id)) continue;
            // テンプレートは生成文ではないが、本文は帰属不明として残す（D-A6）。
            // 到達性では落とさず、素の本文としても出さない。上限で入らなくても
            // 以降の未接続本文の収集は続ける（満杯の一覧が候補の収集を止めない）。
            if (isTemplateNode(node)) {
                addUniqueBounded(result.unattributed, resultSeen.unattributed, {
                    label: `${TEMPLATE_NODE_TYPE} (template)`,
                    text: templateTextOf(node),
                }, budget);
                continue;
            }
            const carrier = isTextCarrier(node);
            if (!carrier && !reachableFromOutputs.has(node.id)) continue;
            let text = '';
            let notes = null;
            let templates = [];
            let consumed = null;
            let directOrigins = new Set();
            if (carrier) {
                const ctx = createTextContext(graph, textState);
                text = resolveNodeText(node, ctx);
                notes = ctx.notes;
                templates = ctx.templates || [];
                for (const consumedId of ctx.consumed) {
                    if (consumedId !== String(node.id)) consumedByCandidates.add(consumedId);
                }
                consumed = ctx.consumed;
                // 直接の消費辺は、本文として実際に読まれた起源だけに限る
                // （clip 等の非テキスト入力からの辺を含めない）。
                for (const field of textConsumptionFields(node)) {
                    const link = inboundLinkFor(graph, node, field);
                    if (link) {
                        directOrigins.add(String(link.originId));
                        continue;
                    }
                    const key = inputKeyOf(node, field);
                    if (!key) continue;
                    const raw = node.inputs[key];
                    if (Array.isArray(raw) && raw.length >= 1) directOrigins.add(String(raw[0]));
                }
            } else {
                text = genericTextField(node);
            }
            // 未接続のエンコーダがテンプレートを指している場合は、本文の代わりに
            // テンプレートを帰属不明へ回す。
            for (const template of templates) {
                // 満杯でも収集は止めない（後続の孤立エンコーダを落とさない）。
                addUniqueBounded(result.unattributed, resultSeen.unattributed, template, budget);
            }
            if (text) {
                unconnectedCandidates.push({ node, text, notes, consumed: consumed || new Set(), directOrigins });
            }
        }
        // 他の未接続ノードが消費した本文は出さない。判定は一度索引化して線形に
        // 行い、「実際に表示される候補」を先に決めてから抑止する。
        const byId = new Map();
        const consumersOf = new Map();
        for (const candidate of unconnectedCandidates) {
            const id = String(candidate.node.id);
            byId.set(id, candidate);
            for (const consumedId of candidate.consumed) {
                if (consumedId === id || !consumedId) continue;
                let consumers = consumersOf.get(consumedId);
                if (!consumers) {
                    consumers = new Set();
                    consumersOf.set(consumedId, consumers);
                }
                consumers.add(id);
            }
        }
        // 消費関係（消費した側 -> 消費された側）の強連結成分を作る。相互参照は
        // 1 つの成分になり、成分の外から表示される消費者がいる場合だけその
        // 消費者が直接消費する成分員を抑止できる（閉じた相互参照は両方残す）。
        // 直接の消費関係（candidate.consumed は推移閉包なので、成分の判定には
        // 入力リンクから直接の辺を引く）。推移的な消費者は consumersOf を使う。
        const consumedEdges = new Map();
        const directConsumersOf = new Map();
        for (const candidate of unconnectedCandidates) {
            const id = String(candidate.node.id);
            const edges = [...(candidate.directOrigins || [])].filter(
                originId => originId !== id && byId.has(originId) && candidate.consumed.has(originId));
            consumedEdges.set(id, edges);
            for (const originId of edges) {
                let consumers = directConsumersOf.get(originId);
                if (!consumers) {
                    consumers = new Set();
                    directConsumersOf.set(originId, consumers);
                }
                consumers.add(id);
            }
        }
        const compOf = new Map();
        const comps = [];
        {
            const visited = new Set();
            const finishOrder = [];
            for (const candidate of unconnectedCandidates) {
                const startId = String(candidate.node.id);
                if (visited.has(startId)) continue;
                const stack = [{ id: startId, index: 0 }];
                visited.add(startId);
                while (stack.length > 0) {
                    const frame = stack[stack.length - 1];
                    const edges = consumedEdges.get(frame.id) || [];
                    if (frame.index < edges.length) {
                        const nextId = edges[frame.index];
                        frame.index += 1;
                        if (!visited.has(nextId)) {
                            visited.add(nextId);
                            stack.push({ id: nextId, index: 0 });
                        }
                    } else {
                        finishOrder.push(frame.id);
                        stack.pop();
                    }
                }
            }
            for (let index = finishOrder.length - 1; index >= 0; index -= 1) {
                const startId = finishOrder[index];
                if (compOf.has(startId)) continue;
                const compIndex = comps.length;
                const members = [];
                const stack = [startId];
                compOf.set(startId, compIndex);
                while (stack.length > 0) {
                    const id = stack.pop();
                    members.push(id);
                    // 逆順走査は「同じ辺集合」の逆辺で行う（consumersOf は推移閉包
                    // なので、逆辺に使うと無関係な祖先まで同じ成分に併合される）。
                    for (const consumerId of directConsumersOf.get(id) || []) {
                        if (compOf.has(consumerId)) continue;
                        compOf.set(consumerId, compIndex);
                        stack.push(consumerId);
                    }
                }
                comps.push(members);
            }
        }
        // 抑止の根拠になる表示中の消費者。単独候補は推移的な消費者、相互参照の
        // 成員は成分の外から直接辺を辿って到達できる表示中の消費者（抑止されて
        // いる中間消費者を経由してもよい。成分の中には入らない）。
        const effectiveSuppressors = (id, displayed) => {
            const compIndex = compOf.get(id);
            const comp = comps[compIndex];
            if (!comp || comp.length === 1) {
                return [...(consumersOf.get(id) || [])]
                    .filter(consumerId => compOf.get(consumerId) !== compIndex && displayed.has(consumerId));
            }
            const found = new Set();
            const visited = new Set([id]);
            const queue = [id];
            for (let head = 0; head < queue.length; head += 1) {
                for (const predecessor of directConsumersOf.get(queue[head]) || []) {
                    if (compOf.get(predecessor) === compIndex) continue;
                    if (displayed.has(predecessor)) found.add(predecessor);
                    if (!visited.has(predecessor)) {
                        visited.add(predecessor);
                        queue.push(predecessor);
                    }
                }
            }
            return [...found];
        };
        // 第1段: 成分を「消費した側が先」の順に処理し、表示対象を決める。
        // 成分の外から表示される消費者がいる候補だけを抑止する。相互参照の
        // 成分員同士では抑止し合わない。
        const displayedIds = new Set();
        {
            const compTargets = comps.map(() => new Set());
            const compIndegree = comps.map(() => 0);
            comps.forEach((members, compIndex) => {
                for (const id of members) {
                    for (const consumedId of consumedEdges.get(id) || []) {
                        const target = compOf.get(consumedId);
                        if (target !== compIndex && !compTargets[compIndex].has(target)) {
                            compTargets[compIndex].add(target);
                            compIndegree[target] += 1;
                        }
                    }
                }
            });
            const queue = comps.map((unused, compIndex) => compIndex)
                .filter(compIndex => compIndegree[compIndex] === 0);
            for (let head = 0; head < queue.length; head += 1) {
                const compIndex = queue[head];
                const members = comps[compIndex];
                // 単独の候補は推移的な消費者でも抑止する。相互参照の成分員は、
                // 成分の外から直接消費する表示中の消費者にだけ抑止される
                // （推移的な消費だけでは、成分員の異なる本文まで消える）。
                const externallyConsumed = id => effectiveSuppressors(id, displayedIds).length > 0;
                if (members.length === 1) {
                    if (!externallyConsumed(members[0])) displayedIds.add(members[0]);
                } else if (!members.some(externallyConsumed)) {
                    // 外部の消費者がいない相互参照は、本文を消さず全部残す。
                    for (const id of members) displayedIds.add(id);
                } else {
                    for (const id of members) {
                        if (!externallyConsumed(id)) displayedIds.add(id);
                    }
                }
                for (const target of compTargets[compIndex]) {
                    compIndegree[target] -= 1;
                    if (compIndegree[target] === 0) queue.push(target);
                }
            }
        }
        if (displayedIds.size === 0 && unconnectedCandidates.length > 0) {
            // 全候補が他の候補に消費されている場合でも本文を消さない。
            for (const candidate of unconnectedCandidates) {
                displayedIds.add(String(candidate.node.id));
            }
        }
        // 第2段: 表示上限を織り込む。実際に上限内に表示される消費者がいない
        // 候補は抑止せず、救済した消費者が実際に表示される場合はその消費先を
        // 抑止し直す。上限の外に回った消費者のせいで本文が消えないようにする。
        const simulateActual = () => {
            const actual = new Set();
            const seen = new Map();
            for (const token of resultSeen.unconnected) seen.set(token, null);
            let slots = MAX_SUMMARY_ITEMS - result.unconnected.length;
            for (const candidate of unconnectedCandidates) {
                const id = String(candidate.node.id);
                if (!displayedIds.has(id)) continue;
                const token = `${candidate.node.title + noteSuffix(candidate.notes)}\0${candidate.text}\0${0}`;
                if (seen.has(token)) {
                    // 重複トークンの候補は枠を消費せず表示済みとして数える。ただし
                    // トークンの出所がこの候補自身の消費先の場合は数えない
                    // （救済された側と同一本文の消費者同士で循環させない）。
                    const sourceId = seen.get(token);
                    if (sourceId == null || !candidate.consumed.has(sourceId)) actual.add(id);
                    continue;
                }
                if (slots <= 0) continue;
                seen.set(token, id);
                slots -= 1;
                actual.add(id);
            }
            return actual;
        };
        // 固定点: 実際に表示される抑止者がいる候補は抑止し、抑止者が実際に
        // 表示されていない候補は救済する。救済した候補の抑止者や、その消費先も
        // 同じ規則で見直す（状態の繰り返しで打ち切る）。
        const seenStates = new Set();
        for (let iteration = 0; iteration <= unconnectedCandidates.length + 1; iteration += 1) {
            const actual = simulateActual();
            const signature = [...displayedIds].sort().join('\0');
            if (seenStates.has(signature)) break;
            seenStates.add(signature);
            let changed = false;
            for (const candidate of unconnectedCandidates) {
                const id = String(candidate.node.id);
                const suppressedByActual = effectiveSuppressors(id, displayedIds)
                    .some(consumerId => actual.has(consumerId));
                if (displayedIds.has(id)) {
                    if (suppressedByActual) {
                        displayedIds.delete(id);
                        changed = true;
                    }
                } else if (!suppressedByActual) {
                    displayedIds.add(id);
                    changed = true;
                }
            }
            if (!changed) break;
        }
        for (const candidate of unconnectedCandidates) {
            const id = String(candidate.node.id);
            if (!displayedIds.has(id)) continue;
            // 満杯でも走査は続ける（以降の候補の判定・救済を止めない）。
            addUniqueBounded(result.unconnected, resultSeen.unconnected, {
                label: candidate.node.title + noteSuffix(candidate.notes),
                text: candidate.text,
            }, budget);
        }
        for (const item of pendingZeroed) {
            addUniqueBounded(result.unconnected, resultSeen.unconnected, item, budget);
        }
        // 生成アンカーが無い後処理グラフは、意味のある事実だけを抽出する。
        if (!hasGenerationAnchor) {
            const factScope = new Set(graph.nodes.keys());
            for (const fact of collectPostProcessFacts(graph, factScope, budget)) {
                result.facts.push(fact);
            }
        }
        if (budget.exhausted || budget.capped || budget.truncated) result.limited = true;
        // 深さ上限などで本文の一部が欠けた場合も「上限に当たった」と伝える。
        if (textState.truncations > 0) result.limited = true;
        // 値の探索が共有予算を使い切った場合も、Grid の一部が欠けている。
        if (scalarStateFor(graph).work.remaining <= 0) result.limited = true;
        return result;
    }

    const NEGATIVE_MARKER = 'Negative prompt:';
    const SETTINGS_MARKER = /(?:^|\n)\s*Steps:\s*\d/;

    /**
     * Interpret an A1111-style `parameters` carrier.
     *
     * ComfyUI saver nodes (SD Prompt Saver, Inspire's SaveImage, ...) often
     * write this carrier even though the graph itself has no literal prompt
     * text. Returns null when the value is not a plain-text A1111 record.
     *
     * @param {*} value - raw `parameters` chunk value
     * @returns {{positive:string, negative:string, settings:string}|null}
     */
    function parseA1111Parameters(value) {
        if (typeof value !== 'string') return null;
        const text = value.trim();
        if (!text) return null;
        // JSON carriers (SwarmUI, ComfyUI-Efficiency generation data) are
        // handled elsewhere; do not split them as prose.
        if (text[0] === '{' || text[0] === '[') return null;
        const negativeIndex = text.indexOf(NEGATIVE_MARKER);
        const settingsMatch = text.match(SETTINGS_MARKER);
        const settingsIndex = settingsMatch ? settingsMatch.index + (settingsMatch[0].startsWith('\n') ? 1 : 0) : -1;
        if (negativeIndex < 0 && settingsIndex < 0) return null;
        const bodyEnd = settingsIndex >= 0 ? settingsIndex : text.length;
        const positive = negativeIndex >= 0
            ? text.slice(0, Math.min(negativeIndex, bodyEnd)).trim()
            : text.slice(0, bodyEnd).trim();
        const negative = negativeIndex >= 0 && negativeIndex < bodyEnd
            ? text.slice(negativeIndex + NEGATIVE_MARKER.length, bodyEnd).trim()
            : '';
        const settings = settingsIndex >= 0 ? text.slice(settingsIndex).trim() : '';
        if (!positive && !negative) return null;
        return { positive, negative, settings };
    }

    // -----------------------------------------------------------------------
    // Platform records (REQ-C3)
    //
    // `extraMetadata` (Tensor.art and friends) and `generation_data` (SwarmUI,
    // ComfyUI-Efficiency, ...) are the same record with different field names.
    // One interpreter keyed by shape handles both; generator labels are never
    // used to pick an interpreter.
    // -----------------------------------------------------------------------
    const PLATFORM_FIELD_ALIASES = Object.freeze({
        positive: ['prompt', 'positive', 'positiveprompt', 'positivetext', 'prompttext', 'text'],
        negative: ['negativeprompt', 'negative', 'negativetext', 'uc', 'undesiredcontent'],
        sampler: ['sampler', 'samplername', 'samplers', 'samplertype'],
        scheduler: ['scheduler', 'schedulername', 'schedule'],
        cfg: ['cfg', 'cfgscale', 'guidance', 'guidancescale'],
        seed: ['seed', 'noiseseed', 'seedvalue', 'randomseed'],
        steps: ['steps', 'step', 'stepcount'],
        model: ['model', 'modelname', 'checkpoint', 'ckptname', 'basemodel', 'checkpointname'],
        vae: ['vae', 'vaename', 'vaemodel'],
        lora: ['lora', 'loras', 'loraname', 'lorasname'],
        denoise: ['denoise', 'denoisingstrength', 'strength'],
        width: ['width', 'imagewidth'],
        height: ['height', 'imageheight'],
        size: ['size', 'resolution', 'dimensions'],
        clipSkip: ['clipskip', 'clipskips'],
    });

    function normalizePlatformKey(key) {
        return String(key == null ? '' : key).toLowerCase().replace(/[^a-z0-9]+/g, '');
    }

    function readPlatformField(record, field) {
        const aliases = PLATFORM_FIELD_ALIASES[field];
        if (!aliases || !record || typeof record !== 'object') return '';
        for (const key of Object.keys(record)) {
            if (!aliases.includes(normalizePlatformKey(key))) continue;
            const text = display(record[key]);
            if (text) return text;
        }
        return '';
    }

    // プラットフォーム記録の既知ラッパー。1段だけ剥がして中身を読む。
    const PLATFORM_RECORD_WRAPPERS = new Set([
        'suiimageparams', 'invokeaimetadata', 'sdmetadata', 'generationdata',
        'extrametadata', 'parameters', 'meta', 'imagemetadata',
    ]);

    /** トップレベルに記録らしいフィールドがあるか。 */
    function hasRecordFields(record) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
        const candidates = ['positive', 'negative', 'seed', 'steps', 'sampler', 'cfg'];
        for (const key of Object.keys(record)) {
            const normalized = normalizePlatformKey(key);
            for (const field of candidates) {
                if ((PLATFORM_FIELD_ALIASES[field] || []).includes(normalized)) return true;
            }
        }
        return false;
    }

    /**
     * ラッパーを 1 段剥がす。トップレベルに記録らしいフィールドがあれば、
     * そちらを優先して剥がさない（トップレベルの prompt 等を捨てない）。
     * ラッパーの値が JSON 文字列（二重エンコード）の場合も中身を読む。
     * @param {*} record
     * @returns {*}
     */
    function unwrapPlatformRecord(record) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
        if (hasRecordFields(record)) return record;
        for (const key of Object.keys(record)) {
            if (!PLATFORM_RECORD_WRAPPERS.has(normalizePlatformKey(key))) continue;
            const inner = record[key];
            if (typeof inner === 'string') {
                const parsed = parseJson(inner);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !looksLikeGraphRecord(parsed)) {
                    return parsed;
                }
                continue;
            }
            if (inner && typeof inner === 'object' && !Array.isArray(inner) && !looksLikeGraphRecord(inner)) {
                return inner;
            }
        }
        return record;
    }

    function looksLikeGraphRecord(record) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
        if (Array.isArray(record.nodes) || Array.isArray(record.links)) return true;
        // API プロンプトは「直下の値がすべてノード」の形をしている。
        // 記録の中にグラフ形の値が 1 つ混ざっているだけなら、記録として読む
        // （以前は 1 つ見つけた時点で記録全体を捨てていた）。
        let nodeLike = 0;
        let objectEntries = 0;
        for (const key of Object.keys(record)) {
            const value = record[key];
            if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
            objectEntries += 1;
            if (value.class_type || value.inputs) nodeLike += 1;
        }
        return nodeLike >= 2 && nodeLike === objectEntries;
    }

    // 番兵値（REQ-L2 / D4）。seed の -1 は「未設定」であり、表示もしないし、
    // 他の記録の実値を上書きしない。適用範囲は未設定を表す seed 系に限る
    // （LoRA 強度などの正当な -1 を落とさない）。
    const SENTINEL_KEYS = new Set(['seed', 'noiseseed', 'seedvalue', 'randomseed', 'initialseed', 'seednumber']);

    /**
     * 番兵値か（REQ-L2 / D4）。
     * @param {string} key - Grid の項目名
     * @param {*} value
     * @returns {boolean}
     */
    function isSentinelValue(key, value) {
        if (!key) return false;
        if (!SENTINEL_KEYS.has(normalizePlatformKey(key))) return false;
        const text = display(value);
        if (!text) return false;
        const number = Number(text);
        return Number.isFinite(number) && number === -1;
    }

    /**
     * プラットフォーム記録（extraMetadata／generation_data）を形で解釈する。
     * グラフ形の値は null を返し、グラフ解釈段へ委ねる。
     * @param {*} value
     * @returns {{positive:string,negative:string,grid:Array<{key:string,value:string}>,
     *   models:Array<{label:string,text:string}>, loras:Array<{label:string,text:string}>}|null}
     */
    /**
     * NovelAI の Comment か（独自形式なので、この記録解釈の対象ではない）。
     * `uc` / `v4_prompt` / `v4_negative_prompt` が NovelAI 固有の目印。
     * @param {*} record
     * @returns {boolean}
     */
    function looksLikeNovelAiRecord(record) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
        const keys = Object.keys(record).map(key => key.toLowerCase());
        if (keys.includes('uc') || keys.includes('v4_prompt') || keys.includes('v4_negative_prompt')) return true;
        // V5 の記録は model_name / signed_hash / actual_prompts を持つ。
        return keys.includes('signed_hash') || keys.includes('actual_prompts');
    }

    function parsePlatformRecord(value, options = {}) {
        const parsed = parseJson(value) || value;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        if (looksLikeGraphRecord(parsed)) return null;
        // NovelAI の記録は UI 側の専用解釈に任せる。ただしその担体（Comment）だけ
        // が対象で、`generation_data` などの担体はここで構造化して表示する。
        const novelAiExcluded = options.allowNovelAi !== true;
        if (novelAiExcluded && looksLikeNovelAiRecord(parsed)) return null;
        const record = unwrapPlatformRecord(parsed);
        if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
        if (looksLikeGraphRecord(record)) return null;
        if (novelAiExcluded && looksLikeNovelAiRecord(record)) return null;
        const positive = readPlatformField(record, 'positive');
        const negative = readPlatformField(record, 'negative');
        const grid = [];
        const pushRow = (key, rawValue) => {
            const text = display(rawValue);
            if (!text || isSentinelValue(key, text)) return;
            if (grid.some(row => row.key === key)) return;
            grid.push({ key, value: key === 'Size' ? text.replace(/\s*[x×]\s*/i, ' × ') : text });
        };
        pushRow('Seed', readPlatformField(record, 'seed'));
        pushRow('Steps', readPlatformField(record, 'steps'));
        pushRow('CFG', readPlatformField(record, 'cfg'));
        pushRow('Sampler', readPlatformField(record, 'sampler'));
        pushRow('Scheduler', readPlatformField(record, 'scheduler'));
        pushRow('Denoise', readPlatformField(record, 'denoise'));
        pushRow('Clip skip', readPlatformField(record, 'clipSkip'));
        pushRow('Model', readPlatformField(record, 'model'));
        pushRow('VAE', readPlatformField(record, 'vae'));
        pushRow('LoRA', readPlatformField(record, 'lora'));
        const width = readPlatformField(record, 'width');
        const height = readPlatformField(record, 'height');
        pushRow('Size', readPlatformField(record, 'size') || (width && height ? `${width}x${height}` : ''));
        if (!positive && !negative && grid.length === 0) return null;
        const models = [];
        const loras = [];
        const model = readPlatformField(record, 'model');
        if (model) models.push({ label: 'Generation record', text: model });
        const vae = readPlatformField(record, 'vae');
        if (vae) models.push({ label: 'Generation record · VAE', text: vae });
        const lora = readPlatformField(record, 'lora');
        if (lora) loras.push({ label: 'Generation record', text: lora });
        return { positive, negative, grid, models, loras };
    }

    // A1111 settings are comma separated, but quoted values carry commas of
    // their own (`Lora hashes: "a: h1, b: h2"`). Split only on commas that
    // sit outside quotes and are followed by another `Key:` field.
    function splitA1111Settings(text) {
        const parts = [];
        let start = 0;
        let quote = '';
        for (let index = 0; index < text.length; index += 1) {
            const char = text[index];
            if (quote) {
                // エスケープされた引用符（`\"`）は引用領域を閉じない。
                if (char === '\\' && index + 1 < text.length) {
                    index += 1;
                    continue;
                }
                if (char === quote) quote = '';
                continue;
            }
            if (char === '"' || char === "'") {
                // 値の開始位置にある引用符だけを引用領域として扱う。`it's` の
                // ような語中のアポストロフィで以降の分割が止まらないようにする。
                let previous = '';
                for (let back = index - 1; back >= 0 && back > index - 8; back -= 1) {
                    const candidate = text[back];
                    if (candidate === ' ' || candidate === '\t') continue;
                    previous = candidate;
                    break;
                }
                const startsValue = char === '"' || previous === '' ||
                    previous === ':' || previous === ',' || previous === '(' || previous === '[';
                if (startsValue) quote = char;
                continue;
            }
            if (char !== ',') continue;
            const rest = text.slice(index + 1).trimStart();
            if (!/^[A-Za-z][^:]*:/.test(rest)) continue;
            parts.push(text.slice(start, index));
            start = index + 1;
        }
        parts.push(text.slice(start));
        return parts;
    }

    function a1111GridRows(parameters) {
        if (typeof parameters !== 'string') return [];
        const index = parameters.indexOf('Steps:');
        if (index < 0) return [];
        const text = parameters.substring(index).replace(/,\s*$/, '');
        return splitA1111Settings(text)
            .map(part => {
                const separator = part.indexOf(':');
                if (separator < 0) return null;
                const key = part.substring(0, separator).trim();
                let value = part.substring(separator + 1).trim();
                if (!key || !value) return null;
                if (key.toLowerCase() === 'size') value = value.replace(/\s*x\s*/i, ' × ');
                return { key, value };
            })
            .filter(Boolean);
    }

    function summarize(sourceValue) {
        const source = sourceValue && typeof sourceValue === 'object' ? sourceValue : {};
        const summary = {
            positive: [], negative: [], unconnected: [], unattributed: [],
            models: [], loras: [], grid: [], facts: [], limited: false,
            // Set only when the graph yields no prompt at all and the
            // `parameters` carrier can be read instead. Consumers must show its
            // origin explicitly instead of passing it off as graph prompts.
            fallback: null,
            // Set when a platform record (B) is the authoritative record.
            platform: null,
            // Which record supplied the prompts: 'graph' | 'container' | 'record' | 'parameters' | 'none'
            primary: 'none',
            // 表示に使った担体のキー（'prompt' | 'workflow' | 'parameters' | 'Comment' ...）。
            primaryCarrier: '',
        };
        const entrySeen = Object.fromEntries(
            ['positive', 'negative', 'unconnected', 'unattributed', 'models', 'loras'].map(key => [key, new Set()])
        );
        const appendEntries = (target, seen, items) => {
            for (const item of items || []) {
                const token = `${item.label}\0${item.text}`;
                if (seen.has(token)) continue;
                if (target.length >= MAX_SUMMARY_ITEMS) {
                    summary.limited = true;
                    break;
                }
                seen.add(token);
                target.push(item);
            }
        };

        // (A) グラフ。`parameters` に埋め込まれたグラフも同じ解釈段へ合流させる
        //（REQ-C1）。外側の Software 等の値は判定に影響させない。
        // `parameters` は最後に回す（担体の形が graph でも、生成記録としての
        // 優先は A: グラフ → B: 記録 → C: parameters の順）。
        // 担体キーも持たせる（表示に使った担体を呼び出し側が知れるようにする）。
        const graphSources = [
            ['API Prompt', source.prompt, 'prompt'],
            ['Workflow', source.workflow, 'workflow'],
            ['Generation Data', source.generation_data, 'generation_data'],
            ['Extra Metadata', source.extraMetadata, 'extraMetadata'],
            ['Parameters', looksStructured(source.parameters) ? source.parameters : null, 'parameters'],
        ];
        const graphs = [];
        for (const [label, value, carrier] of graphSources) {
            if (value == null || value === '') continue;
            const graphSummary = analyzeGraph(parseJson(value) || value, label);
            if (!graphSummary) continue;
            if (graphSummary.limited) summary.limited = true;
            graphs.push({ label, carrier, summary: graphSummary });
        }

        // (B) プラットフォーム記録（形で判定する。REQ-C3）。
        // REQ-C3 / 追補2: `extraMetadata` / `generation_data` に加えて、Comment や
        // Description に入った記録形 JSON も同じ解釈器へ回す（動画の WebM
        // COMMENT タグ等）。形が記録でなければ null が返る。
        const records = [];
        for (const [label, value] of [
            ['extraMetadata', source.extraMetadata],
            ['generation_data', source.generation_data],
            ['invokeai_metadata', source.invokeai_metadata],
            ['sui_image_params', source.sui_image_params],
            ['sd-metadata', source['sd-metadata']],
            ['Description', source.Description],
            ['Comment', source.Comment],
        ]) {
            if (value == null || value === '') continue;
            // Comment 担体の NovelAI 記録は UI 側の専用解釈が扱う。それ以外の
            // 担体（generation_data / extraMetadata 等）はここで構造化する。
            const record = parsePlatformRecord(value, { allowNovelAi: label !== 'Comment' });
            if (record) records.push({ label, record });
        }

        // (C) A1111 parameters。
        const a1111 = parseA1111Parameters(source.parameters);

        // コンテナ自身が持つ素のプロンプト（動画の PROMPT タグ等）。
        const containerText = typeof source.prompt === 'string' && !looksStructured(source.prompt)
            ? source.prompt.trim()
            : '';
        const containerNegative = display(source.negative_prompt);

        // 完全なペア（正・負の両方）を持つ記録を優先する（D2）。
        const hasPair = item => item.summary.positive.length > 0 && item.summary.negative.length > 0;
        const graphPrimary = graphs.find(hasPair) ||
            graphs.find(item => item.summary.positive.length > 0 || item.summary.negative.length > 0) || null;
        const recordHasPair = item => Boolean(item.record.positive && item.record.negative);
        const recordPrimary = records.find(recordHasPair) ||
            records.find(item => item.record.positive || item.record.negative) || null;

        if (graphPrimary) {
            // (A) サンプラーに接続されたグラフが正。正／負は同一の記録から取る。
            summary.primary = 'graph';
            // どの担体のグラフを表示に使ったか（担体キー）。
            summary.primaryCarrier = graphPrimary.carrier || '';
            appendEntries(summary.positive, entrySeen.positive, graphPrimary.summary.positive);
            appendEntries(summary.negative, entrySeen.negative, graphPrimary.summary.negative);
        } else if (recordPrimary) {
            // (B) プラットフォーム記録が正。container の素の値より記録のペアを採る（D2）。
            summary.primary = 'record';
            if (recordPrimary.record.positive) {
                appendEntries(summary.positive, entrySeen.positive, [
                    { label: recordPrimary.label, text: recordPrimary.record.positive },
                ]);
            }
            if (recordPrimary.record.negative) {
                appendEntries(summary.negative, entrySeen.negative, [
                    { label: recordPrimary.label, text: recordPrimary.record.negative },
                ]);
            }
            summary.platform = {
                source: recordPrimary.label,
                label: recordPrimary.label,
                reason: 'graph-prompts-unresolved',
            };
            summary.primaryCarrier = recordPrimary.label || '';
        } else if (containerText || containerNegative) {
            summary.primary = 'container';
            summary.primaryCarrier = containerText ? 'prompt' : 'negative_prompt';
            if (containerText) appendEntries(summary.positive, entrySeen.positive, [{ label: 'Prompt', text: containerText }]);
            if (containerNegative) appendEntries(summary.negative, entrySeen.negative, [{ label: 'Negative Prompt', text: containerNegative }]);
        } else if (a1111) {
            // (C) A1111 parameters。由来を明示する。
            summary.primary = 'parameters';
            summary.primaryCarrier = 'parameters';
            summary.fallback = {
                source: 'parameters',
                format: 'a1111',
                reason: 'graph-prompts-unresolved',
                positive: a1111.positive,
                negative: a1111.negative,
                settings: a1111.settings,
            };
        }

        // Grid: 正の記録を優先し、欠けた項目だけ他記録で補完する（REQ-C2）。
        const gridSeen = new Set();
        const addGridRow = row => {
            if (!row || row.key == null || row.key === '') return;
            if (row.value == null || row.value === '') return;
            if (isSentinelValue(row.key, row.value)) return;
            const key = String(row.key).toLowerCase();
            if (gridSeen.has(key)) return;
            if (summary.grid.length >= MAX_SUMMARY_ITEMS) {
                summary.limited = true;
                return;
            }
            gridSeen.add(key);
            summary.grid.push({ key: row.key, value: String(row.value) });
        };
        if (summary.primary === 'graph') graphPrimary.summary.grid.forEach(addGridRow);
        else if (summary.primary === 'record') recordPrimary.record.grid.forEach(addGridRow);
        else if (summary.primary === 'parameters') a1111GridRows(source.parameters).forEach(addGridRow);
        for (const item of graphs) item.summary.grid.forEach(addGridRow);
        for (const item of records) item.record.grid.forEach(addGridRow);
        if (a1111) a1111GridRows(source.parameters).forEach(addGridRow);

        // Models / LoRAs: 正の記録を先に、記録側にしか無いものは記録から（REQ-C3）。
        if (summary.primary === 'graph') {
            appendEntries(summary.models, entrySeen.models, graphPrimary.summary.models);
            appendEntries(summary.loras, entrySeen.loras, graphPrimary.summary.loras);
        } else if (summary.primary === 'record') {
            appendEntries(summary.models, entrySeen.models, recordPrimary.record.models);
            appendEntries(summary.loras, entrySeen.loras, recordPrimary.record.loras);
        }
        // グラフは表示対象そのものなので、正でなくても models／LoRAs を拾う。
        // 記録側は「正の記録」だけを見る（D2）。他の記録のモデル名は混ぜない。
        for (const item of graphs) {
            appendEntries(summary.models, entrySeen.models, item.summary.models);
            appendEntries(summary.loras, entrySeen.loras, item.summary.loras);
        }
        // Unconnected / 帰属不明 はグラフの表示補助。アンカーの無いグラフは空を返す。
        // いずれかのグラフで正／負として解決済みの本文は、未接続として繰り返さない。
        // ただし別々のノードが同じ本文を持つ場合まで畳むと、二重収集のような
        // 上流の不具合が見えなくなるため、本文だけを理由にした重複除去はしない。
        const resolvedPromptTexts = new Set(
            [...summary.positive, ...summary.negative]
                .map(entry => (entry && typeof entry.text === 'string' ? entry.text : ''))
                .filter(Boolean)
        );
        const appendUnconnected = items => {
            for (const item of items || []) {
                const text = item && typeof item.text === 'string' ? item.text : '';
                if (!text) continue;
                // ゼロ化された分岐は「有効なプロンプトではない」ことを示す別項目
                // なので、本文の重複畳み込みから外す。
                const zeroed = typeof item.label === 'string' && /ConditioningZeroOut/.test(item.label);
                // 解決済みの本文だけを外す（重複した下書きは別項目として残す）。
                if (!zeroed && resolvedPromptTexts.has(text)) continue;
                appendEntries(summary.unconnected, entrySeen.unconnected, [item]);
            }
        };
        for (const item of graphs) {
            appendUnconnected(item.summary.unconnected);
            appendEntries(summary.unattributed, entrySeen.unattributed, item.summary.unattributed);
        }
        // 後処理グラフの事実は、プロンプトの出所とは独立して集める。
        const factSeen = new Set();
        for (const item of graphs) {
            for (const fact of item.summary.facts || []) {
                const token = `${fact.key}\0${fact.value}`;
                if (factSeen.has(token)) continue;
                factSeen.add(token);
                if (summary.facts.length >= MAX_SUMMARY_ITEMS) {
                    summary.limited = true;
                    break;
                }
                summary.facts.push({ key: fact.key, value: fact.value });
            }
        }

        if (source.model != null) {
            const model = display(source.model);
            if (model && !summary.models.some(entry => entry.text === model)) {
                if (summary.models.length < MAX_SUMMARY_ITEMS) summary.models.push({ label: 'Metadata', text: model });
                else summary.limited = true;
                if (!summary.grid.some(row => row.key === 'Model' && row.value === model)) {
                    if (summary.grid.length < MAX_SUMMARY_ITEMS) summary.grid.push({ key: 'Model', value: model });
                    else summary.limited = true;
                }
            }
        }
        return summary;
    }

    const api = {
        normalizeGraph, summarize, parseA1111Parameters,
        parsePlatformRecord, isSentinelValue, a1111GridRows,
        registerTextResolver, resetTextResolvers,
        registerOutputSlots, registerLoraResolver, resetLoraResolvers,
    };
    root.ComfyUIParser = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
