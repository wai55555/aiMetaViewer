// ui.js - UIコンポーネントモジュール
//
// Service Worker の ui_guard.js がナビゲーション不一致を検出した場合は、
// このファイルの読み込みを先頭で中断し、グローバル関数を定義しない。
// 全体を per-run スコープに閉じ込め、abort 後の再注入で lexical binding が
// 衝突しないようにする。
(function installUiModule() {
// 中断は throw ではなく return で行う。注入ファイル内の例外は拡張側で捕捉できず、
// ページのコンソールに「Uncaught Error」として出る（SNS/EC サイトのように
// UI が不要なページでは操作のたびに再試行され、大量のエラーになる）。
// グローバルを定義しなければ中断としては十分なので、静かに抜ける。
if (window.__aiMetaViewerAbortUiModule === true) {
    return;
}

/**
 * 表示ゲートの分類器（metadata_classifier.js）。原則2 の3層分類はここが唯一の正。
 * 読み込まれていない場合だけ null を返し、呼び出し側は従来判定へ退避する。
 * @returns {Object|null}
 */
function metadataClassifier() {
    return (typeof window !== 'undefined' && window.MetadataClassifier) || null;
}

/**
 * バッジ要素を作成
 * @param {boolean} isLoading - 初期状態がローディングかどうか
 * @returns {HTMLElement} - バッジ要素
 */
function createBadge(isLoading = false) {
    const badge = document.createElement('div');
    badge.className = 'ai-meta-badge';

    if (isLoading) {
        badge.classList.add('loading');
        badge.textContent = 'Analyzing...';
        badge.title = 'Checking for image metadata...';
    } else {
        badge.textContent = 'View Metadata';
        badge.title = 'Click to view image metadata';
    }

    return badge;
}

/**
 * バッジの状態を更新
 * @param {HTMLElement} badge - 対象のバッジ要素
 * @param {Object|null} metadata - メタデータ（nullの場合はエラーまたはデータなし）
 * @param {boolean} isError - エラーかどうか
 */
function updateBadge(badge, metadata, isError = false) {
    badge.classList.remove('loading');

    if (isError) {
        // エラー時は通常非表示にするか、エラーアイコンにするが、
        // 今回の要件ではメタデータがない場合はバッジを削除するため、
        // ここでは明示的なエラー表示（赤色など）は行わない
        // 呼び出し元で remove() される想定
        return;
    }

    if (metadata) {
        badge.textContent = 'View Metadata';

        // ホバープレビュー用のツールチップ設定
        const generator = attributionLabel(metadata);
        let previewText = generator;

        // プロンプトの冒頭を追加
        const previewSection = buildSections(metadata).find(section =>
            section.id === 'positive' || section.id === 'comfySummaryPositive'
        );
        const positive = previewSection
            ? (previewSection.text || previewSection.children?.map(child => child.text).filter(Boolean).join('\n') || '')
            : '';
        if (positive) {
            // 最初の50文字程度を表示
            const truncatedPrompt = positive.length > 50 ? positive.substring(0, 50) + '...' : positive;
            previewText += `\n${truncatedPrompt}`;
        }

        badge.setAttribute('data-tooltip', previewText);
        badge.title = ''; // title属性はツールチップと競合するので削除
    }
}

/**
 * エラー通知を表示（設定で有効な場合のみ）
 * 同一ページ内で同じ文面は一度だけ出し、表示は最大10秒・閉じるボタンで即時消去する。
 * ユーザー起点の再試行など、同じ文面を明示的に再表示したい場合は
 * options.allowRepeat を true にすると一度だけ抑止を迂回する。
 * @param {string} message - エラーメッセージ
 * @param {number} durationMs - 表示時間（上限 10 秒）
 * @param {Object} [options] - { allowRepeat: true } で同一文面の再表示を許可
 */
function showErrorNotification(message, durationMs, options) {
    if (!document.body) return;
    const allowRepeat = Boolean(options && options.allowRepeat === true);
    const memo = typeof window !== 'undefined' ? window : globalThis;
    if (!(memo.__aiMetaViewerShownErrorNotifications instanceof Set)) {
        memo.__aiMetaViewerShownErrorNotifications = new Set();
    }
    const shown = memo.__aiMetaViewerShownErrorNotifications;
    if (!allowRepeat && shown.has(message)) return;
    if (!shown.has(message)) {
        shown.add(message);
        while (shown.size > 50) shown.delete(shown.values().next().value);
    }
    if (typeof memo.__aiMetaViewerDismissErrorNotification === 'function') {
        memo.__aiMetaViewerDismissErrorNotification();
    }

    const notification = document.createElement('div');
    notification.className = 'ai-meta-error-notification';
    notification.style.display = 'flex';
    notification.style.alignItems = 'center';
    notification.style.gap = '8px';
    notification.textContent = message;

    const dismiss = () => {
        if (notification._aiMetaViewerTimer) clearTimeout(notification._aiMetaViewerTimer);
        if (notification._aiMetaViewerFadeTimer) clearTimeout(notification._aiMetaViewerFadeTimer);
        notification._aiMetaViewerTimer = null;
        notification._aiMetaViewerFadeTimer = null;
        if (notification.parentNode) notification.parentNode.removeChild(notification);
        if (memo.__aiMetaViewerDismissErrorNotification === dismiss) {
            memo.__aiMetaViewerDismissErrorNotification = null;
        }
    };
    memo.__aiMetaViewerDismissErrorNotification = dismiss;

    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'ai-meta-error-notification-close';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', 'Dismiss');
    closeButton.style.cssText = 'padding:0 4px;border:none;background:transparent;color:#fff;font-size:14px;line-height:1;cursor:pointer;';
    if (typeof closeButton.addEventListener === 'function') {
        closeButton.addEventListener('click', event => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            dismiss();
        });
    }
    if (typeof notification.appendChild === 'function') notification.appendChild(closeButton);

    document.body.appendChild(notification);

    // 既定は 3 秒。長めに読ませたい案内は呼び出し側が durationMs を渡す。
    // transitionend が来ない環境でも必ず消えるよう、フォールバックのタイマーで削除する。
    const lifetime = Number(durationMs) > 0 ? Math.min(Number(durationMs), 10000) : 3000;
    notification._aiMetaViewerTimer = setTimeout(() => {
        notification.style.opacity = '0';
        notification.style.transform = 'translateY(10px)';
        if (typeof notification.addEventListener === 'function') {
            notification.addEventListener('transitionend', dismiss);
        }
        notification._aiMetaViewerFadeTimer = setTimeout(dismiss, 500);
    }, lifetime);
}

/**
 * A1111 形式の parameters で、`Version: ComfyUI` が設定欄にあるか。
 *
 * 本文（プロンプト）に同じ文字列が出てきても ComfyUI と名乗らないよう、
 * 設定欄（`Steps:` 行以降）だけを見る。設定欄が無い場合は、値全体が
 * `Version:` で始まるときだけ設定欄とみなす。
 * @param {string} parameters
 * @returns {boolean}
 */
function comfySaverVersion(parameters) {
    const text = typeof parameters === 'string' ? parameters.trim() : '';
    if (!text) return false;
    // A1111 の設定欄は 1 行（`Steps: 20, Sampler: ...`）で、本文の後ろに置かれる。
    // 本文中の `Steps: 1.` のような行を設定欄と誤認しないよう、行頭の
    // `Steps: <数字>` がカンマか行末で続くものだけを設定欄の開始とする。
    const settingsMarker = text.match(/(?:^|\n)[ \t]*Steps:[ \t]*\d+[ \t]*(?:,|$)/);
    let settings = '';
    if (settingsMarker) {
        const lineStart = settingsMarker.index + (settingsMarker[0].startsWith('\n') ? 1 : 0);
        const lineEnd = text.indexOf('\n', lineStart);
        settings = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
    } else if (/^Version:\s*ComfyUI\b/i.test(text)) {
        settings = text;
    }
    return /\bVersion:\s*ComfyUI\b/i.test(settings);
}

/**
 * Comment の JSON が NovelAI の記録か。
 *
 * JSON として読めるだけでは名乗らない（SwarmUI／InvokeAI の記録や、単なる
 * JSON のメモもあり得る）。NovelAI 固有のキーがあるときだけ真を返す。
 * @param {*} parsed
 * @returns {boolean}
 */
function isNovelAiComment(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const keys = Object.keys(parsed).map(key => key.toLowerCase());
    // NovelAI の担体（他形式の記録 JSON はここで除外する）。
    if (keys.some(key => key === 'sui_image_params' || key === 'invokeai_metadata' ||
        key === 'sd-metadata' || key === 'sd_metadata' || key === 'class_type' || key === 'workflow')) {
        return false;
    }
    if (keys.includes('uc') || keys.includes('v4_prompt') || keys.includes('v4_negative_prompt')) return true;
    // V5 の記録は model_name / signed_hash / actual_prompts を持つ。
    if (keys.includes('actual_prompts') || keys.includes('signed_hash')) {
        if (keys.includes('model_name') || keys.includes('actual_prompts') || keys.includes('signed_hash')) return true;
    }
    try {
        return /NovelAI Diffusion V[\d.]+/i.test(JSON.stringify(parsed));
    } catch (error) {
        return false;
    }
}

/**
 * 生成ツールを判別
 * @param {Object} metadata - 生のメタデータ
 * @returns {string} - ツール名とバージョン（例: "NovelAI V4.5", "ComfyUI workflow", "Civitai", "Stable Diffusion WebUI"）
 */
/**
 * 完全復号できた Stealth ペイロードの本文。
 * 部分復号・復号不能（キーに状態が付く）と空は対象外。
 * @param {Object|null} metadata
 * @returns {string}
 */
function stealthPayloadText(metadata) {
    const entry = stealthPayloadEntry(metadata);
    return entry ? entry.text : '';
}

/**
 * 完全復号した Stealth ペイロードの担体名と本文。
 * @param {Object|null} metadata
 * @returns {{key: string, text: string}|null}
 */
function stealthPayloadEntry(metadata) {
    if (!metadata || typeof metadata !== 'object') return null;
    for (const [key, value] of Object.entries(metadata)) {
        if (!/^stealth\s*png\s*info/i.test(key)) continue;
        if (/·\s*(?:partial|undecodable)\b/i.test(key)) continue;
        const text = toDisplayText(value).trim();
        if (text) return { key, text };
    }
    return null;
}

/**
 * Stealth ペイロードがテキストチャンク集合（値がすべて文字列の JSON
 * オブジェクト）なら、1 段だけ展開して返す。
 *
 * NovelAI の PNG はチャンク集合をまとめて JSON にした形で Stealth に埋まる
 * ことがある。展開後は各値が通常のテキストチャンクと同じ解釈経路へ流れる。
 * @param {Object|null} metadata
 * @returns {Object|null} 展開した集合。形が違えば null
 */
function stealthChunkSet(metadata) {
    if (!metadata || typeof metadata !== 'object') return null;
    const payload = stealthPayloadText(metadata);
    if (!payload) return null;
    let parsed;
    try {
        parsed = JSON.parse(payload);
    } catch (error) {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed);
    if (entries.length === 0) return null;
    // 値がすべて文字列のときだけ「テキストチャンク集合」とみなす
    // （グラフや記録そのものの JSON は従来どおり別の経路で解釈する）。
    if (!entries.every(entry => typeof entry[1] === 'string')) return null;
    // 展開して生成記録が得られる場合だけ解釈する。来歴だけの集合は
    // 従来どおり解釈不能（生テキスト）として扱う。
    const classifier = metadataClassifier();
    const isRecord = typeof classifier?.hasGenerationText === 'function'
        ? entries.some(entry => {
            try {
                return classifier.hasGenerationText(entry[1]) === true;
            } catch (error) {
                return false;
            }
        })
        : false;
    return isRecord ? parsed : null;
}

/**
 * 展開した集合で置き換わる「実チャンク」を取り出す。
 * Stealth の鍵と、集合と同じ値のキーは残す意味が無いので除く。
 * @param {Object} original - 元のメタデータ
 * @param {Object} chunkSet - 展開した集合
 * @returns {Object} 生ダンプに残す実チャンク（無ければ空）
 */
function stealthChunkSetRemainder(original, chunkSet) {
    const remainder = {};
    if (!original || typeof original !== 'object' || !chunkSet) return remainder;
    for (const [key, value] of Object.entries(original)) {
        if (/^stealth\s*png\s*info/i.test(key)) continue;
        // 集合と同じ内容なら、展開した側に既に出ている。
        if (Object.prototype.hasOwnProperty.call(chunkSet, key) &&
            String(chunkSet[key]) === String(value)) continue;
        remainder[key] = value;
    }
    return remainder;
}

/**
 * Stealth の完全な記録を `parameters` と同じ担体として見せる。
 *
 * 画素 LSB の Stealth は他の担体と同じ生成記録なので、A1111 形式の本文も、
 * NovelAI／ComfyUI の JSON も既存の解釈経路へそのまま流す。既に `parameters`
 * がある場合はそちらを優先する（担体の優先順は変えない）。
 * @param {Object|null} metadata
 * @returns {Object}
 */
function withStealthCarrier(metadata) {
    const source = metadata && typeof metadata === 'object' ? metadata : {};
    const existing = typeof source.parameters === 'string' ? source.parameters.trim() : '';
    if (existing) return source;
    const payload = stealthPayloadText(source);
    // 解釈できない本文は担体にしない（生テキストのセクションとして見せる）。
    if (!payload || !isInterpretableStealthPayload(payload)) return source;
    return { ...source, parameters: payload };
}

/**
 * 解釈できる記録の形か（A1111 の本文／生成記録形の JSON）。
 * 判定は分類器と同じ述語を使い、独自の言語・文面リストは持たない。
 * @param {string} text
 * @returns {boolean}
 */
function isInterpretableStealthPayload(text) {
    const value = typeof text === 'string' ? text.trim() : '';
    if (!value) return false;
    const classifier = metadataClassifier();
    if (classifier && typeof classifier.hasGenerationText === 'function') {
        try {
            return classifier.hasGenerationText(value) === true;
        } catch (error) {
            return false;
        }
    }
    // 分類器が読めない環境では、JSON 形式だけを手掛かりにする。
    return /^[{[]/.test(value);
}

/**
 * チャンク集合を展開したとき、帰属を読む対象を選ぶ。
 *
 * 帰属（モーダル見出しの生成元）は表示の担体に合わせる必要があるため、
 * 表示側の担体順（グラフ → `parameters` → 正文）で「どちら側の担体が使われるか」
 * を決めてから読む。印の判定には使わない（印は表示の plan だけで決める）。
 * @param {Object} metadata
 * @param {Object} chunkSet
 * @returns {Object}
 */
function chunkSetAttributionSource(metadata, chunkSet) {
    const source = metadata && typeof metadata === 'object' ? metadata : {};
    const set = chunkSet && typeof chunkSet === 'object' ? chunkSet : {};
    const hasValue = value => value != null && value !== '';
    const merged = { ...source, ...set };
    for (const key of ['prompt', 'workflow', 'generation_data', 'extraMetadata', 'parameters']) {
        if (looksLikeGraphPayload(set[key])) return merged;
        if (looksLikeGraphPayload(source[key])) return { ...source };
    }
    if (hasValue(set.parameters)) return merged;
    if (hasValue(source.parameters)) return { ...source };
    const mergedComment = hasValue(set.Comment) ? set.Comment : source.Comment;
    const actualPrompts = novelAiActualPrompts(parseCommentObject(mergedComment));
    if (actualPrompts.positive) return hasValue(set.Comment) ? merged : { ...source };
    if (hasValue(set.Description)) return merged;
    if (hasValue(source.Description)) return { ...source };
    return merged;
}

function detectGenerator(metadata, allowChunkSet = true) {
    // チャンク集合の形なら、展開した集合を通常のテキストチャンクとして読む。
    // 集合に無いキーは実チャンクのまま残す（Software 等の来歴を落とさない）。
    const chunkSet = allowChunkSet ? stealthChunkSet(metadata) : null;
    if (chunkSet) {
        // 帰属は表示の担体に合わせる（既存の規則を変えない）。
        return detectGenerator(chunkSetAttributionSource(metadata, chunkSet), false);
    }
    const source = withStealthCarrier(metadata);

    if (source.generator === 'ComfyUI') return 'ComfyUI';

    // Midjourney
    // Description に "Job ID:" または "--v" (バージョンフラグ) が含まれている場合
    if (typeof source.Description === 'string' && source.Description) {
        const desc = source.Description;

        // Job ID の存在チェック（最も確実）
        if (desc.includes('Job ID:')) {
            // バージョン抽出 (例: "--v 7" -> "V7")
            const versionMatch = desc.match(/--v\s+(\d+(?:\.\d+)?)/);
            const version = versionMatch ? ` V${versionMatch[1]}` : '';
            return `Midjourney${version}`;
        }

        // Midjourneyパラメータの存在チェック（--ar, --profile など）
        if (desc.match(/--(?:ar|v|profile|chaos|quality|style|stylize|weird|tile|no|stop|video|seed|sref|cref)\s+/)) {
            const versionMatch = desc.match(/--v\s+(\d+(?:\.\d+)?)/);
            const version = versionMatch ? ` V${versionMatch[1]}` : '';
            return `Midjourney${version}`;
        }
    }

    // Tensor.art
    // generation_dataキーがあり、かつprompt内にECHOCheckpointLoaderSimpleがある場合
    if (source.generation_data && typeof source.prompt === 'string' &&
        source.prompt.includes('ECHOCheckpointLoaderSimple')) {
        return 'Tensor.art';
    }

    // ComfyUI
    // workflow／generation_data、または ComfyUI の saver が書く
    // `Version: ComfyUI` 設定行、またはグラフ形式の prompt。
    // `ComfyUI` という文字列を含むだけの parameters では名乗らない。
    const parametersText = typeof source.parameters === 'string' ? source.parameters : '';
    if (source.workflow || source.generation_data || comfySaverVersion(parametersText)) {
        return 'ComfyUI';
    }
    if (window.ComfyUIParser?.normalizeGraph(source.prompt)) {
        return 'ComfyUI';
    }
    // `parameters` に埋め込まれたグラフも同じ解釈段（セクション構築）へ回るので、
    // 帰属もそちらに合わせる。
    if (typeof source.parameters === 'string' && window.ComfyUIParser?.normalizeGraph(source.parameters)) {
        return 'ComfyUI';
    }

    // InvokeAI / SwarmUI JSON carriers
    if (source.invokeai_metadata || source['sd-metadata']) return 'InvokeAI';
    if (source.sui_image_params) return 'SwarmUI';
    // 追補2: 担体（Comment／Description）に入った記録形 JSON からも帰属する。
    for (const carrier of [source.Comment, source.Description]) {
        if (typeof carrier !== 'string' || carrier.indexOf('"') < 0) continue;
        // `"comfyui":` は ComfyUI 側の目印で、SwarmUI の根拠ではない（R2）。
        if (/"sui_image_params"\s*:/i.test(carrier)) return 'SwarmUI';
        if (/"(?:invokeai_metadata|sd-metadata)"\s*:/i.test(carrier)) return 'InvokeAI';
    }
    // SwarmUI writes its JSON to the PNG tEXt `parameters` chunk in real
    // exports. Keep the generic carrier intact, but interpret the nested
    // record when no dedicated key was produced by the parser.
    if (typeof source.parameters === 'string') {
        const structured = parseStructuredMetadata(source.parameters);
        if (structured?.sui_image_params) return 'SwarmUI';
    }

    // NovelAI
    // Comment、または eXIf の `parameters` が NovelAI の記録である場合。
    // 他形式の記録 JSON を NovelAI と誤認しないよう、形を確認してから名乗る。
    const novelAiRecord = resolveNovelAiRecord(source);
    const novelAiComment = novelAiRecord.record;
    if (novelAiComment && isNovelAiComment(novelAiComment)) {
        let version = '';
        // inputフィールドなどからバージョンを探すヒューリスティック
        // 例: "NovelAI Diffusion V4.5 1229B44F"
        const jsonStr = JSON.stringify(novelAiComment);
        const match = jsonStr.match(/NovelAI Diffusion V([\d.]+)/);
        if (match) {
            version = ` V${match[1]}`;
        }
        return `NovelAI${version}`;
    }

    // Civitai
    // parameters内に「Civitai metadata」がある、または Version: v... がある場合
    if (typeof source.parameters === 'string') {
        if (source.parameters.includes('Civitai metadata')) {
            return 'Civitai';
        }
        // Version: v1.10.xxxxx などのパターンを検出 (A1111とCivitai生成画像の特徴)
        if (source.parameters.match(/Version:\s*v1\.10\./)) {
            return 'A1111';
        }
    }

    // Stable Diffusion WebUI 系。ここは「根拠がある場合だけ帰属を名乗る」
    // （REQ-G5）。A1111 の本文（Negative prompt: / Steps:）を持つ parameters が
    // あるときだけ名乗り、根拠が無ければ空文字を返す（既定帰属をしない）。
    if (typeof source.parameters === 'string' &&
        /(?:Negative prompt:|(?:^|\n)\s*Steps:\s*\d)/.test(source.parameters)) {
        return 'Stable Diffusion WebUI';
    }
    // 構造化された担体をすべて見た後の最後の手掛かりとしてだけ、
    // Description の "NovelAI" を採用する。
    if (typeof source.Description === 'string' && source.Description.includes('NovelAI')) {
        return 'NovelAI';
    }
    return '';
}

/**
 * 帰属表示のラベルを作る。
 *
 * 生成元の根拠（判定層が認めたもの）があればそれを返す。無い場合は、
 * 分類器が「能動」と認めた Software 名（英字を含む名前）だけを返す（R3）。
 * UUID・版番号のみの Software は不活性なので名乗らない。
 * @param {Object|null} metadata
 * @returns {string} - 帰属ラベル。根拠が無ければ空文字
 */
function attributionLabel(metadata) {
    const source = metadata && typeof metadata === 'object' ? metadata : {};
    const generator = detectGenerator(source);
    if (generator) return generator;
    const classifier = metadataClassifier();
    if (!classifier || typeof classifier.classifyMetadata !== 'function') return '';
    try {
        const toolNames = classifier.classifyMetadata(source).toolNames;
        return Array.isArray(toolNames) && toolNames.length > 0 ? String(toolNames[0]) : '';
    } catch (error) {
        return '';
    }
}

/**
 * ドット区切りのパスから値を安全に取得する。
 * @param {Object|null} object - 検索対象
 * @param {string} path - ドット区切りのパス
 * @returns {*} - 取得値、存在しない場合は undefined
 */
function safeGet(object, path) {
    try {
        return path.split('.').reduce((value, key) => (
            value == null ? undefined : value[key]
        ), object);
    } catch (error) {
        return undefined;
    }
}

/**
 * 値を表示用の文字列へ変換する。
 * @param {*} value - 変換対象
 * @returns {string} - 表示文字列
 */
function toDisplayText(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try {
        const serialized = JSON.stringify(value, null, 2);
        return serialized == null ? '' : serialized;
    } catch (error) {
        return '';
    }
}

/**
 * caption/prompt/uc 系の値を深さと件数を制限して再帰回収する。
 * @param {*} value - 検索対象
 * @returns {Array<{key:string,text:string,path:string}>} - 回収結果
 */
function collectCaptionsLike(value) {
    const MAX_DEPTH = 6;
    const MAX_RESULTS = 400;
    const results = [];
    const visited = new Set();
    const keyPattern = /(?:caption|prompt|uc|u[_-]?c|text|char|negative|undesired)/i;

    const visit = (current, depth, path) => {
        if (results.length >= MAX_RESULTS || depth > MAX_DEPTH || current == null) return;
        if (typeof current !== 'object' || visited.has(current)) return;
        visited.add(current);

        for (const [key, child] of Object.entries(current)) {
            if (results.length >= MAX_RESULTS) break;
            const childPath = path ? `${path}.${key}` : key;
            if (typeof child === 'string' && child.trim() && keyPattern.test(key)) {
                results.push({ key, text: child, path: childPath });
            } else if (child && typeof child === 'object') {
                visit(child, depth + 1, childPath);
            }
        }
    };

    visit(value, 0, '');
    return results;
}

/**
 * Comment 内のパスが負値系かを判定する。
 * @param {string} path - Comment 相対パス
 * @returns {boolean} - 負値系なら true
 */
function isNegativeCaptionPath(path) {
    return /negative|undesired|(?:^|\.)(?:uc|u[_-]?c)(?:\.|$)/i.test(path);
}

/**
 * Comment 内のパスがキャラクター系かを判定する。
 * @param {string} path - Comment 相対パス
 * @returns {boolean} - キャラクター系なら true
 */
function isCharacterCaptionPath(path) {
    return /char/i.test(path);
}

/**
 * NovelAI の Comment JSON を一度だけ安全に解析する。
 * @param {*} comment - Comment 値
 * @returns {Object|null} - 解析結果
 */
function parseCommentObject(comment) {
    if (!comment) return null;
    if (typeof comment === 'object') return comment;
    if (typeof comment !== 'string') return null;
    try {
        const parsed = JSON.parse(comment);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
        return null;
    }
}

/**
 * 文字列（またはオブジェクト）が NovelAI の記録か。
 * @param {*} value
 * @returns {boolean}
 */
function isNovelAiRecordValue(value) {
    if (value == null) return false;
    const parsed = typeof value === 'string' ? parseStructuredMetadata(value) : value;
    return Boolean(parsed) && isNovelAiComment(parsed);
}

/**
 * NovelAI の記録と、それを運んでいる担体を返す。
 * `Comment` を優先し、無ければ eXIf の `parameters`（JSON 文字列）を見る。
 * @param {Object} source
 * @returns {{record:Object|null, carrier:string}}
 */
function resolveNovelAiRecord(source) {
    const fromComment = parseCommentObject(source?.Comment);
    if (fromComment && isNovelAiComment(fromComment)) {
        return { record: fromComment, carrier: 'Comment' };
    }
    if (typeof source?.parameters === 'string') {
        const parsed = parseStructuredMetadata(source.parameters);
        if (parsed && isNovelAiComment(parsed)) return { record: parsed, carrier: 'parameters' };
    }
    return { record: fromComment, carrier: 'Comment' };
}

/**
 * 記録の `actual_prompts`（実際に使われた正／負）を読む。
 * @param {Object|null} comment
 * @returns {{positive:string, negative:string}}
 */
function novelAiActualPrompts(comment) {
    const actual = comment && typeof comment === 'object' ? comment.actual_prompts : null;
    if (!actual || typeof actual !== 'object') return { positive: '', negative: '' };
    const pick = names => {
        for (const name of names) {
            const text = toDisplayText(actual[name]).trim();
            if (text) return text;
        }
        return '';
    };
    return {
        positive: pick(['positive', 'positive_prompt', 'prompt', 'positive_text']),
        negative: pick(['negative', 'negative_prompt', 'uc', 'undesired_content']),
    };
}

/**
 * NovelAI のベース負値を既存優先順で抽出する。
 * @param {Object|null} comment - 解析済みComment JSON
 * @returns {{text:string,dataFields:string[]}} - 負値本文と書き戻し先
 */
function extractNovelAiNegative(comment, carrierPrefix = 'comment', actualNegative = '') {
    // actual_prompts（実際に使われた負値）があれば、それを最優先の正とする。
    if (typeof actualNegative === 'string' && actualNegative.trim()) {
        return { text: actualNegative.trim(), dataFields: [`${carrierPrefix}.actual_prompts`] };
    }
    const uc = toDisplayText(safeGet(comment, 'uc')).trim();
    const v4BasePath = 'v4_negative_prompt.caption.base_caption';
    const v4Base = toDisplayText(safeGet(comment, v4BasePath)).trim();
    const dataFields = [];
    if (uc) dataFields.push(`${carrierPrefix}.uc`);
    if (v4Base) dataFields.push(`${carrierPrefix}.${v4BasePath}`);

    // V4 以降は v4 caption が実際に符号化された負値。テンプレート側の uc より
    // 優先する（正側で v4 caption を優先するのと対称）。
    if (v4Base) return { text: v4Base, dataFields };
    if (uc) return { text: uc, dataFields };

    const fallback = collectCaptionsLike(comment).find(entry =>
        isNegativeCaptionPath(entry.path) && !isCharacterCaptionPath(entry.path)
    );
    if (fallback) return {
        text: fallback.text.trim(),
        dataFields: [`${carrierPrefix}.${fallback.path}`]
    };

    return { text: '', dataFields: [] };
}

/**
 * キャラクター負値の重複本文を除外する。
 * @param {Array<Object>} children - キャラクター負値
 * @param {string} baseText - ベース負値
 * @returns {Array<Object>} - 重複除外後のキャラクター負値
 */
function dedupeNegativeCharacterChildren(children, baseText) {
    const seen = new Set();
    const base = toDisplayText(baseText).trim();
    if (base) seen.add(base);
    return children.filter(child => {
        const text = toDisplayText(child && child.text).trim();
        if (!text || seen.has(text)) return false;
        seen.add(text);
        return true;
    });
}

/**
 * セクションモデルの要素を作成する。
 * @param {string} id - 識別子
 * @param {string} name - 表示名
 * @param {string} kind - セクション種別
 * @param {boolean} defaultOpen - 初期展開状態
 * @param {*} text - 初期テキスト
 * @param {Object} extras - 追加属性
 * @returns {Object} - セクションモデル
 */
function createSectionModel(id, name, kind, defaultOpen, text, extras = {}) {
    const section = {
        id,
        name,
        kind,
        defaultOpen,
        text: toDisplayText(text)
    };
    if (extras.highlight) section.highlight = true;
    if (Array.isArray(extras.dataFields) && extras.dataFields.length > 0) {
        section.dataFields = extras.dataFields;
    }
    if (Array.isArray(extras.children) && extras.children.length > 0) {
        section.children = extras.children;
    }
    if (extras.editable === false) section.editable = false;
    // raw 表示（折り返さない・横スクロール）にするセクション。
    if (extras.rawText === true) section.rawText = true;
    return section;
}

/**
 * NovelAI のキャプション配列をセクション子要素へ変換する。
 * @param {*} captions - キャプション配列
 * @param {string} pathPrefix - data-field の接頭辞
 * @returns {Array<Object>} - 子要素
 */
function buildCharacterChildren(captions, pathPrefix) {
    if (!Array.isArray(captions)) return [];
    return captions.map((caption, index) => {
        if (!caption || typeof caption !== 'object') return null;
        const text = caption.char_caption || caption.caption || caption.prompt || '';
        if (!toDisplayText(text)) return null;
        let fieldName = 'char_caption';
        if (caption.char_caption == null && caption.caption != null) fieldName = 'caption';
        if (caption.char_caption == null && caption.caption == null && caption.prompt != null) fieldName = 'prompt';
        return {
            label: `Character ${index + 1}`,
            text: toDisplayText(text),
            dataFields: [`${pathPrefix}.${index}.${fieldName}`]
        };
    }).filter(Boolean);
}

/**
 * 固定パスで取得できないキャラクターキャプションを回収する。
 * @param {*} comment - NovelAI Comment JSON
 * @param {boolean} negative - ネガティブ側だけを対象にするか
 * @returns {Array<Object>} - セクション子要素
 */
function collectCharacterChildrenFallback(comment, negative = false) {
    return collectCaptionsLike(comment)
        .filter(entry => {
            const isNegativePath = isNegativeCaptionPath(entry.path);
            return isCharacterCaptionPath(entry.path) && (negative === isNegativePath);
        })
        .map((entry, index) => ({
            label: `Character ${index + 1}`,
            text: entry.text,
            dataFields: [`comment.${entry.path}`]
        }));
}

/**
 * A1111系メタデータをセクションモデルへ変換する。
 * @param {Object} source - 生のメタデータ
 * @returns {Array<Object>} - A1111系セクション
 */
function buildA1111Sections(source) {
    const parameters = typeof source.parameters === 'string' ? source.parameters : '';
    const negativeMarker = 'Negative prompt:';
    const negativeIndex = parameters.indexOf(negativeMarker);
    const stepsIndex = parameters.indexOf('Steps:');
    const parameterSettings = toDisplayText(source.parameters_settings).trim();
    const positive = negativeIndex >= 0
        ? parameters.substring(0, negativeIndex).trim()
        : parameters.substring(0, stepsIndex >= 0 ? stepsIndex : parameters.length).trim();
    const negative = negativeIndex >= 0
        ? parameters.substring(negativeIndex + negativeMarker.length,
            stepsIndex >= 0 ? stepsIndex : parameters.length).trim()
        : '';
    const settingsText = parameterSettings || (stepsIndex >= 0
        ? parameters.substring(stepsIndex).trim()
        : '');
    const sections = [];

    if (positive) {
        sections.push(createSectionModel(
            'positive', 'Positive Prompt', 'positive', true, positive,
            { dataFields: ['description'] }
        ));
    }
    if (negative) {
        sections.push(createSectionModel(
            'negative', 'Negative Prompt', 'negative', false, negative,
            { dataFields: ['negative_prompt'] }
        ));
    }
    if (settingsText) {
        sections.push(createSectionModel(
            'genSettings', 'Other Settings', 'settings', false, settingsText,
            { highlight: true, dataFields: ['parameters_settings'] }
        ));
    }
    return sections;
}

/**
 * NovelAI V3(legacy)のメタデータをセクションモデルへ変換する。
 * @param {Object} source - 生のメタデータ
 * @param {Object|null} comment - 解析済みComment JSON
 * @returns {Array<Object>} - V3用セクション
 */
function buildNovelAiLegacySections(source, comment, carrierPrefix = 'comment') {
    const sections = [];
    const commentPrompt = toDisplayText(safeGet(comment, 'prompt'));
    const description = toDisplayText(source.Description);
    const promptText = commentPrompt || description;
    const promptFields = [];

    if (description) promptFields.push('description');
    if (commentPrompt) promptFields.push(`${carrierPrefix}.prompt`);
    if (promptText) {
        sections.push(createSectionModel(
            'positive', 'Prompt', 'positive', true, promptText,
            { dataFields: promptFields }
        ));
    }

    const negative = extractNovelAiNegative(comment, carrierPrefix);
    if (negative.text) {
        sections.push(createSectionModel(
            'negative', 'Undesired Content', 'negative', false, negative.text,
            { dataFields: negative.dataFields }
        ));
    }

    const parameterKeys = ['seed', 'steps', 'sampler', 'scale', 'strength', 'noise', 'smea'];
    const parameterFields = [];
    const parameterLines = [];
    parameterKeys.forEach(key => {
        let value = comment && comment[key];
        let fieldKey = key;
        if ((value == null || value === '') && key === 'smea' && comment && comment.use_smea != null) {
            value = comment.use_smea;
            fieldKey = 'use_smea';
        }
        if (value != null && value !== '') {
            parameterLines.push(`${key}: ${toDisplayText(value)}`);
            parameterFields.push(`${carrierPrefix}.${fieldKey}`);
        }
    });
    if (parameterLines.length > 0) {
        sections.push(createSectionModel(
            'novelaiParams', 'NovelAI Parameters', 'settings', false,
            parameterLines.join('\n'),
            { dataFields: parameterFields }
        ));
    }

    if (comment) {
        const rawComment = toDisplayText(comment);
        if (rawComment) {
            sections.push(createSectionModel(
                'rawComment', 'Raw Comment', 'raw', false, rawComment,
                { dataFields: ['raw_comment'] }
            ));
        }
    }
    return sections;
}

/**
 * Description または prompt を持つ未分類ジェネレータのセクションを構築する。
 * @param {Object} source - 生のメタデータ
 * @param {string} generatorName - 判定済みジェネレータ名
 * @returns {Array<Object>} - フォールバック用セクション
 */
function buildDescriptionSections(source, generatorName) {
    const description = toDisplayText(source.Description).trim();
    const prompt = description ? '' : toDisplayText(source.prompt).trim();
    const promptText = description || prompt;
    const promptField = description ? 'description' : (prompt ? 'prompt' : 'description');
    const promptLabel = description ? 'Description' : 'Prompt';
    const sections = [];

    if (promptText) {
        sections.push(createSectionModel(
            'positive', promptLabel, 'positive', true, promptText,
            { dataFields: [promptField] }
        ));
    }

    const otherEntries = Object.entries(source).filter(([key, value]) => {
        if (key === 'Description' || (key === 'prompt' && prompt)) return false;
        return value != null && value !== '';
    });
    if (otherEntries.length > 0) {
        const otherText = otherEntries.map(([key, value]) => {
            let valueText = toDisplayText(value);
            if (typeof value !== 'string') {
                try {
                    valueText = JSON.stringify(value, null, 2);
                } catch (error) {
                    valueText = toDisplayText(value);
                }
            }
            return `${key}:\n${valueText}`;
        }).join('\n\n').trim();
        if (otherText) {
            sections.push(createSectionModel(
                'other', 'Other Settings', 'settings', false, otherText,
                { dataFields: ['other'], rawText: true }
            ));
        }
    }
    return sections;
}

function parseStructuredMetadata(value) {
    if (value && typeof value === 'object') return value;
    if (typeof value !== 'string') return null;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
        return null;
    }
}

function firstDisplayValue(...values) {
    for (const value of values) {
        const text = toDisplayText(value).trim();
        if (text) return text;
    }
    return '';
}

function getInvokeAiPayload(source) {
    const parsed = parseStructuredMetadata(source.invokeai_metadata || source['sd-metadata']);
    if (!parsed) return null;
    const payload = parsed.invokeai_metadata || parsed.image || parsed;
    return payload && typeof payload === 'object' ? payload : null;
}

function getSwarmUiPayload(source) {
    let parsed = parseStructuredMetadata(source.sui_image_params);
    if (!parsed && typeof source.parameters === 'string') {
        const parameters = parseStructuredMetadata(source.parameters);
        if (parameters?.sui_image_params) parsed = parameters;
    }
    if (!parsed) return null;
    const payload = parsed.sui_image_params || parsed;
    return payload && typeof payload === 'object' ? payload : null;
}

function buildInvokeAiSections(source) {
    const payload = getInvokeAiPayload(source);
    if (!payload) return buildDescriptionSections(source, 'InvokeAI');
    const positive = firstDisplayValue(payload.positive_prompt, payload.prompt);
    const negative = firstDisplayValue(payload.negative_prompt);
    const sections = [];
    if (positive) {
        sections.push(createSectionModel(
            'positive', 'Positive Prompt', 'positive', true, positive,
            { dataFields: ['invokeai_metadata'] }
        ));
    }
    if (negative) {
        sections.push(createSectionModel(
            'negative', 'Negative Prompt', 'negative', false, negative,
            { dataFields: ['invokeai_metadata'] }
        ));
    }
    return sections.length > 0 ? sections : buildDescriptionSections(source, 'InvokeAI');
}

function buildSwarmUiSections(source) {
    const payload = getSwarmUiPayload(source);
    if (!payload) return buildDescriptionSections(source, 'SwarmUI');
    const positive = firstDisplayValue(payload.prompt);
    const negative = firstDisplayValue(payload.negativeprompt, payload.negative_prompt);
    const sections = [];
    if (positive) {
        sections.push(createSectionModel(
            'positive', 'Positive Prompt', 'positive', true, positive,
            { dataFields: ['sui_image_params'] }
        ));
    }
    if (negative) {
        sections.push(createSectionModel(
            'negative', 'Negative Prompt', 'negative', false, negative,
            { dataFields: ['sui_image_params'] }
        ));
    }
    return sections.length > 0 ? sections : buildDescriptionSections(source, 'SwarmUI');
}

function pushGridRow(rows, key, value) {
    const text = toDisplayText(value).trim();
    if (text && text !== 'undefined' && text !== 'null') rows.push({ key, value: text });
}

function buildInvokeAiGrid(source) {
    const payload = getInvokeAiPayload(source);
    if (!payload) return [];
    const rows = [];
    pushGridRow(rows, 'Steps', payload.steps);
    pushGridRow(rows, 'CFG scale', payload.cfg_scale);
    pushGridRow(rows, 'Sampler', payload.scheduler);
    pushGridRow(rows, 'Seed', payload.seed);
    if (payload.width && payload.height) {
        pushGridRow(rows, 'Size', `${payload.width}x${payload.height}`);
    }
    pushGridRow(rows, 'Model', payload.model?.model_name || payload.model);
    return rows;
}

function buildSwarmUiGrid(source) {
    const payload = getSwarmUiPayload(source);
    if (!payload) return [];
    const rows = [];
    pushGridRow(rows, 'Steps', payload.steps);
    pushGridRow(rows, 'Sampler', payload.sampler);
    pushGridRow(rows, 'Schedule type', payload.scheduler);
    pushGridRow(rows, 'CFG scale', payload.cfgscale);
    pushGridRow(rows, 'Seed', payload.seed);
    if (payload.width && payload.height) {
        pushGridRow(rows, 'Size', `${payload.width}x${payload.height}`);
    }
    pushGridRow(rows, 'Aspect ratio', payload.aspectratio);
    pushGridRow(rows, 'Model', payload.model);
    if (Array.isArray(payload.loras) && payload.loras.length > 0) {
        const weights = Array.isArray(payload.loraweights) ? payload.loraweights : [];
        pushGridRow(rows, 'LoRAs', payload.loras.map((name, index) =>
            weights[index] === undefined ? name : `${name}:${weights[index]}`
        ).join(', '));
    }
    pushGridRow(rows, 'SwarmUI version', payload.swarm_version);
    return rows;
}

/**
 * 値が ComfyUI のグラフ形か（形だけの軽い判定。パースはしない）。
 * 経路判定は毎回の表示で走るため、巨大な workflow を抱えたまま
 * normalizeGraph を呼ばない。実際の解釈は summarize() が行う。
 * @param {*} value
 * @returns {boolean}
 */
function looksLikeGraphPayload(value) {
    if (value && typeof value === 'object') {
        if (Array.isArray(value.nodes)) return true;
        for (const key of Object.keys(value)) {
            const node = value[key];
            if (node && typeof node === 'object' && !Array.isArray(node) &&
                (node.class_type || node.inputs)) return true;
        }
        return false;
    }
    if (typeof value !== 'string') return false;
    if (value.trimStart()[0] !== '{') return false;
    return /"(?:class_type|nodes|links)"\s*:/.test(value);
}

/**
 * 解釈経路を決める（REQ-L1）。
 *
 * 生成元ラベル（Tensor.art、SwarmUI 等）で経路を決めない。値の形で
 * 「グラフとして解釈できるか」「プラットフォーム記録か」を先に判定し、
 * ラベルは帰属表示にだけ使う。
 * @param {Object} source - 生のメタデータ
 * @param {string} generatorName - detectGenerator の結果
 * @returns {string} - 'comfyui' | 'invokeai' | 'swarmui' | 'other'
 */
function metadataRoute(source, generatorName) {
    const parametersText = typeof source.parameters === 'string' ? source.parameters.trim() : '';
    const structuredParameters = parametersText !== '' && /^[{[]/.test(parametersText);
    if (looksLikeGraphPayload(source.prompt)) return 'comfyui';
    if (Boolean(source.workflow)) return 'comfyui';
    // `parameters` に入ったグラフも同じ解釈段へ合流させる（REQ-C1）。
    if (structuredParameters && looksLikeGraphPayload(parametersText)) return 'comfyui';
    // プラットフォーム記録（形で判定する。REQ-C3）。
    if (typeof window.ComfyUIParser?.parsePlatformRecord === 'function') {
        // 追補2: 動画の Comment／Description 担体にも形解釈を適用する。
        for (const value of [source.generation_data, source.extraMetadata, source.Comment, source.Description]) {
            if (window.ComfyUIParser.parsePlatformRecord(value)) return 'comfyui';
        }
    } else if (source.generation_data || source.extraMetadata) {
        return 'comfyui';
    }
    if (generatorName === 'InvokeAI') return 'invokeai';
    if (generatorName === 'SwarmUI') return 'swarmui';
    return 'other';
}

/**
 * parseMetadataToTabs() を置き換える純粋なセクションモデル構築関数。
 * @param {Object|null} metadata - 生のメタデータ
 * @returns {Array<Object>} - 表示セクション
 */
/**
 * セクションを組み、表示に使った担体とその出所を plan に書き戻す。
 *
 * plan（呼び出し側が渡す）:
 *   carrier - 表示の本文を担った担体のキー（'parameters' / 'Comment' / 'prompt' など）
 *   origin  - その担体の出所（'real' 実チャンク / 'set' 集合の展開 / 'stealth' 復号本文）
 *   key     - Stealth の担体名（印と注記に使う）
 * 印の判定はこの plan だけを見る（担体ごとの近似判定は行わない）。
 * @param {Object|null} metadata
 * @param {Object} [options]
 * @returns {Array<Object>}
 */
function buildSectionsInternal(metadata, options = {}) {
    const allowChunkSet = options.allowChunkSet !== false;
    const plan = options.plan || { carrier: '', origin: 'real', key: '' };
    let provenance = options.provenance || null;
    // チャンク集合の形なら、1 段だけ展開して各値を通常の担体として解釈する。
    if (allowChunkSet) {
        const chunkSet = stealthChunkSet(metadata);
        if (chunkSet) {
            // 解釈は復号した集合（Stealth の記録）を優先し、集合に無いキーは
            // 実チャンクのまま残す。どのキーがどちら由来かも持ち回る。
            const mergedProvenance = {};
            for (const key of Object.keys(metadata || {})) mergedProvenance[key] = 'real';
            for (const key of Object.keys(chunkSet)) mergedProvenance[key] = 'set';
            const sections = buildSectionsInternal({ ...(metadata || {}), ...chunkSet }, {
                allowChunkSet: false,
                plan,
                provenance: mergedProvenance,
            });
            // 集合で置き換わる実チャンクは、生の内容として併記する
            // （Other Settings が展開後の集合だけにならないようにする）。
            const remainder = stealthChunkSetRemainder(metadata, chunkSet);
            if (Object.keys(remainder).length > 0 && Array.isArray(sections)) {
                sections.push(createSectionModel(
                    'textChunks',
                    'Other Settings (text chunks)',
                    'raw',
                    false,
                    JSON.stringify(remainder, null, 2),
                    { dataFields: ['other'], rawText: true, editable: false }
                ));
            }
            return sections;
        }
    }
    // 完全復号できた Stealth は `parameters` と同じ担体として解釈する。
    const base = metadata && typeof metadata === 'object' ? metadata : {};
    const originalParameters = typeof base.parameters === 'string' ? base.parameters.trim() : '';
    const source = { ...withStealthCarrier(base) };
    delete source.__debugDetection;
    // 注入した `parameters` は、生の `Stealth PNG Info ...` と同じ本文なので、
    // 生ダンプ側では二重に出さない（元からあった parameters は残す）。
    const stealthParametersInjected = originalParameters === '' &&
        typeof source.parameters === 'string' && source.parameters !== '';
    if (stealthParametersInjected) {
        provenance = { ...(provenance || {}), parameters: 'stealth' };
    }
    if (!provenance) provenance = {};
    // 担体名の大小は経路ごとに揺れる（'comment' / 'Comment'）ため、
    // 出所の照合は大文字小文字を無視する。
    const provenanceOf = carrier => {
        if (!carrier) return 'real';
        if (Object.prototype.hasOwnProperty.call(provenance, carrier)) return provenance[carrier];
        const lower = String(carrier).toLowerCase();
        for (const [key, value] of Object.entries(provenance)) {
            if (String(key).toLowerCase() === lower) return value;
        }
        return 'real';
    };
    // 表示の本文を担った担体を記録する（印の判定はこの記録だけを見る）。
    const setPlan = carrier => {
        plan.carrier = carrier || '';
        plan.origin = provenanceOf(plan.carrier);
    };
    const setPlanFromSections = list => {
        const rootOf = field => String(field || '').split('.')[0];
        for (const section of list || []) {
            if (section.id !== 'positive' && section.id !== 'negative') continue;
            const root = rootOf((section.dataFields || [])[0]);
            if (root) {
                setPlan(root);
                return;
            }
        }
    };
    const generatorName = detectGenerator(source);
    const sections = [];
    const parametersText = typeof source.parameters === 'string' ? source.parameters.trim() : '';
    const structuredParameters = parametersText !== '' && /^[{[]/.test(parametersText);
    // `parameters` は A1111 の担体。本文がグラフ／JSON でなければ従来どおり
    // A1111 経路で読む（設定行の有無は問わない）。構造を持つ値はグラフ解釈段へ
    // 回す（REQ-C1）。
    const route = metadataRoute(source, generatorName);
    if (route === 'other' && !structuredParameters &&
        (parametersText !== '' || source.parameters_settings)) {
        setPlan(parametersText !== '' ? 'parameters' : 'parameters_settings');
        return buildA1111Sections(source);
    }

    if (route === 'invokeai') {
        setPlan('invokeai_metadata');
        return buildInvokeAiSections(source);
    }
    if (route === 'swarmui') {
        setPlan('sui_image_params');
        return buildSwarmUiSections(source);
    }

    const isComfyMetadata = route === 'comfyui';
    // 説明文フォールバックは、グラフもプラットフォーム記録も無い場合だけ。
    const isDescriptionFallback = !isComfyMetadata && (
        generatorName.startsWith('Midjourney') ||
        (!source.Comment && (source.Description || source.prompt) &&
            !generatorName.startsWith('NovelAI'))
    );
    if (isDescriptionFallback) {
        setPlan(source.Description ? 'description' : 'prompt');
        return buildDescriptionSections(source, generatorName);
    }

    if (isComfyMetadata) {
        const formatComfyJson = value => {
            if (value == null || value === '') return '';
            // Keep string payloads unchanged; summaries are rendered above this
            // section, which preserves the complete source metadata for inspection.
            if (typeof value === 'string') return value;
            try {
                return JSON.stringify(value, null, 2);
            } catch (error) {
                return toDisplayText(value);
            }
        };
        const summary = window.ComfyUIParser?.summarize(source) || {
            positive: [], negative: [], unconnected: [], models: [], loras: [], grid: []
        };
        // 表示に使った担体は表示側の選択結果（担体順＋ペア優先）をそのまま受け取る。
        setPlan(summary.primaryCarrier || '');
        const makeChildren = entries => entries.map((entry, index) => ({
            label: entry.label || `Item ${index + 1}`,
            text: entry.text,
            dataFields: []
        }));

        if (summary.positive.length > 0) {
            sections.push(createSectionModel(
                'comfySummaryPositive', 'Positive Prompt Summary', 'positive', true, '',
                { children: makeChildren(summary.positive), editable: false }
            ));
        }
        if (summary.negative.length > 0) {
            sections.push(createSectionModel(
                'comfySummaryNegative', 'Negative Prompt Summary', 'negative', false, '',
                { children: makeChildren(summary.negative), editable: false }
            ));
        }
        // The graph carried no prompt text at all (custom-node string chains,
        // SD Prompt Reader round-trips, ...). Fall back to the A1111-style
        // `parameters` carrier and label the origin instead of guessing.
        if (summary.fallback) {
            if (summary.fallback.positive) {
                sections.push(createSectionModel(
                    'comfyFallbackPositive', 'Positive Prompt (parameters)', 'positive', true,
                    summary.fallback.positive, { editable: false }
                ));
            }
            if (summary.fallback.negative) {
                sections.push(createSectionModel(
                    'comfyFallbackNegative', 'Negative Prompt (parameters)', 'negative', false,
                    summary.fallback.negative, { editable: false }
                ));
            }
        }
        if (summary.unconnected?.length > 0) {
            sections.push(createSectionModel(
                'comfySummaryUnconnected', 'Unconnected Prompt Nodes', 'settings', false, '',
                { children: makeChildren(summary.unconnected), editable: false }
            ));
        }
        const modelAndLora = [
            ...summary.models.map(item => ({ label: `Model · ${item.label}`, text: item.text })),
            ...summary.loras.map(item => ({ label: `LoRA · ${item.label}`, text: item.text }))
        ];
        if (modelAndLora.length > 0) {
            sections.push(createSectionModel(
                'comfySummaryModels', 'Models and LoRAs', 'settings', false, '',
                { children: makeChildren(modelAndLora), editable: false }
            ));
        }
        // 接続はされているが、正／負のどちらか決められないプロンプト。
        // 未接続の下書き（Unconnected）とは混ぜない。
        if (summary.unattributed?.length > 0) {
            sections.push(createSectionModel(
                'comfySummaryUnattributed', 'Connected Prompts (attribution unknown)', 'settings', false, '',
                { children: makeChildren(summary.unattributed), editable: false }
            ));
        }
        // 後処理グラフ（検出・拡大・合成）の事実。生 JSON を読まなくても要点が分かる。
        if (summary.facts?.length > 0) {
            sections.push(createSectionModel(
                'comfySummaryFacts', 'Post-processing', 'settings', false, '',
                { children: makeChildren(summary.facts.map(item => ({ label: item.key, text: item.value }))), editable: false }
            ));
        }

        const promptText = formatComfyJson(source.prompt);
        if (promptText) {
            sections.push(createSectionModel(
                'rawApiPrompt', 'Raw API Prompt JSON', 'raw', false, promptText,
                { dataFields: ['comfy_prompt_json'] }
            ));
        }
        const workflowText = formatComfyJson(source.workflow);
        if (workflowText) {
            sections.push(createSectionModel(
                'workflow', 'Raw Workflow JSON', 'raw', false, workflowText,
                { dataFields: ['comfy_workflow_json'] }
            ));
        }
        const generationDataText = formatComfyJson(source.generation_data);
        if (generationDataText) {
            sections.push(createSectionModel(
                'rawGenerationData', 'Raw Generation Data JSON', 'raw', false, generationDataText,
                { dataFields: ['generation_data'] }
            ));
        }

        const other = { ...source };
        delete other.prompt;
        delete other.workflow;
        delete other.generation_data;
        // Stealth の本文を `parameters` として注入した場合、同じ本文が
        // `Stealth PNG Info ...` にも残っている。生ダンプでは片方だけにする。
        if (stealthParametersInjected) delete other.parameters;
        const otherText = formatComfyJson(other);
        if (otherText && otherText !== '{}') {
            sections.push(createSectionModel(
                'other', 'Other Settings', 'settings', false, otherText,
                { dataFields: ['other'], rawText: true }
            ));
        }

        // 由来の注記は本文の先頭を占領しないよう、末尾（Stealth セクションの
        // 直前）へ置く。本文より先に「出典」を読ませる必要はない。
        if (summary.platform) {
            sections.push(createSectionModel(
                'comfyRecordOrigin', 'Prompt Source', 'settings', false,
                `The prompts above come from the ${summary.platform.source} record, `
                + 'not from the graph. The graph itself is kept in the raw sections above.',
                { editable: false, highlight: true }
            ));
        }
        if (summary.fallback) {
            sections.push(createSectionModel(
                'comfyFallbackOrigin', 'Prompt Source', 'settings', false,
                'No prompt text could be resolved from the ComfyUI graph. '
                + 'The prompts above come from the A1111-format `parameters` carrier.',
                { editable: false, highlight: true }
            ));
        }
        return sections;
    }

    if (generatorName.startsWith('NovelAI') || source.Description || source.Comment ||
        isNovelAiRecordValue(source.parameters)) {
        // NovelAI の記録は Comment 担体にも、eXIf の `parameters` にも載る。
        // 同じ解釈経路へ流し、書き戻し先だけ担体に合わせる。
        const novelAiSource = resolveNovelAiRecord(source);
        const comment = novelAiSource.record;
        const carrierPrefix = novelAiSource.carrier === 'parameters' ? 'parameters' : 'comment';
        const hasNovelAiV4Prompt = Boolean(
            safeGet(comment, 'v4_prompt') || safeGet(comment, 'v4_negative_prompt')
        );
        const fallbackEntries = collectCaptionsLike(comment);
        const hasV4LikeCaptions = fallbackEntries.some(entry =>
            /(?:v4|caption|char|negative|undesired)/i.test(entry.path) &&
            entry.path !== 'prompt' && entry.path !== 'uc'
        );
        const actualPrompts = novelAiActualPrompts(comment);
        // V5 の記録は v4_prompt を持たないが、actual_prompts に実際に使われた
        // 本文がある。旧形式の分岐へ流すとテンプレート側の prompt を出してしまう。
        if (comment && !hasNovelAiV4Prompt && !hasV4LikeCaptions && !actualPrompts.positive) {
            const legacySections = buildNovelAiLegacySections(source, comment, carrierPrefix);
            setPlanFromSections(legacySections);
            return legacySections;
        }
        const v4Base = safeGet(comment, 'v4_prompt.caption.base_caption');
        const legacyBase = safeGet(comment, 'prompt');
        // 実際に使われたプロンプト（actual_prompts）があれば、それを最優先の正とする。
        let baseText = actualPrompts.positive || source.Description || v4Base || legacyBase || '';
        let baseFields = actualPrompts.positive
            ? [`${carrierPrefix}.actual_prompts`]
            : source.Description && v4Base
                ? ['description', `${carrierPrefix}.v4_prompt.caption.base_caption`]
                : source.Description
                    ? ['description']
                    : v4Base
                        ? [`${carrierPrefix}.v4_prompt.caption.base_caption`]
                        : [`${carrierPrefix}.prompt`];
        if (!baseText) {
            const fallbackBase = fallbackEntries.find(entry =>
                !isNegativeCaptionPath(entry.path) && !isCharacterCaptionPath(entry.path)
            );
            if (fallbackBase) {
                baseText = fallbackBase.text;
                baseFields = [`${carrierPrefix}.${fallbackBase.path}`];
            }
        }
        if (baseText) {
            sections.push(createSectionModel(
                'positive', 'Base Prompt', 'positive', true, baseText,
                { dataFields: baseFields }
            ));
        }

        let positiveCharacters = buildCharacterChildren(
            safeGet(comment, 'v4_prompt.caption.char_captions'),
            `${carrierPrefix}.v4_prompt.caption.char_captions`
        );
        if (positiveCharacters.length === 0) {
            positiveCharacters = collectCharacterChildrenFallback(comment, false);
        }
        if (positiveCharacters.length > 0) {
            sections.push(createSectionModel(
                'charPrompts', 'Character Prompts', 'positive', false, '',
                { children: positiveCharacters }
            ));
        }

        const negative = extractNovelAiNegative(comment, carrierPrefix, actualPrompts.negative);
        let negativeCharacters = buildCharacterChildren(
            safeGet(comment, 'v4_negative_prompt.caption.char_captions'),
            `${carrierPrefix}.v4_negative_prompt.caption.char_captions`
        );
        if (negativeCharacters.length === 0) {
            negativeCharacters = collectCharacterChildrenFallback(comment, true);
        }
        negativeCharacters = dedupeNegativeCharacterChildren(negativeCharacters, negative.text);
        if (negativeCharacters.length > 0) {
            sections.push(createSectionModel(
                'charUndesired', 'Character Undesired Content', 'negative', false, '',
                { children: negativeCharacters }
            ));
        }

        if (negative.text) {
            sections.push(createSectionModel(
                'negative', 'Undesired Content', 'negative', false, negative.text,
                { dataFields: negative.dataFields }
            ));
        }

        const parameterKeys = ['seed', 'steps', 'sampler', 'scale', 'strength', 'noise', 'smea'];
        const parameterFields = [];
        const parameterLines = [];
        parameterKeys.forEach(key => {
            let value = comment && comment[key];
            let fieldKey = key;
            if ((value == null || value === '') && key === 'smea' && comment && comment.use_smea != null) {
                value = comment.use_smea;
                fieldKey = 'use_smea';
            }
            if (value != null && value !== '') {
                parameterLines.push(`${key}: ${toDisplayText(value)}`);
                parameterFields.push(`${carrierPrefix}.${fieldKey}`);
            }
        });
        if (parameterLines.length > 0) {
            sections.push(createSectionModel(
                'novelaiParams', 'NovelAI Parameters', 'settings', false,
                parameterLines.join('\n'),
                { dataFields: parameterFields }
            ));
        }
        if (comment) {
            const rawComment = toDisplayText(comment);
            if (rawComment) {
                // 記録が `parameters` に載っている場合は、その担体名で見せる。
                sections.push(createSectionModel(
                    'rawComment',
                    novelAiSource.carrier === 'parameters' ? 'Raw Parameters Record' : 'Raw Comment',
                    'raw', false, rawComment,
                    { dataFields: ['raw_comment'] }
                ));
            }
        }

        if (sections.length === 0) {
            const fallback = fallbackEntries.find(entry => !isNegativeCaptionPath(entry.path));
            if (fallback) {
                sections.push(createSectionModel(
                    'positive', 'Base Prompt', 'positive', true, fallback.text,
                    { dataFields: [`${carrierPrefix}.${fallback.path}`] }
                ));
            }
        }
        setPlanFromSections(sections);
        return sections;
    }

    setPlan(source.Description ? 'description' : 'prompt');
    return buildDescriptionSections(source, generatorName);
}

/**
 * セクション構築を例外なしで公開する。
 * @param {Object|null} metadata - 生のメタデータ
 * @returns {Array<Object>} - 表示セクション
 */
function buildSections(metadata, displayPlan = null) {
    const plan = displayPlan || { carrier: '', origin: 'real', key: '' };
    let sections;
    try {
        sections = buildSectionsInternal(metadata, { plan });
    } catch (error) {
        const source = metadata && typeof metadata === 'object' ? { ...metadata } : {};
        delete source.__debugDetection;
        try {
            sections = buildDescriptionSections(source, 'Unknown');
        } catch (fallbackError) {
            sections = [];
        }
    }
    // Stealth の本文から組んだ場合は、その出所を本文の末尾に明記する
    // （テキストチャンクと同じ見た目になるため、出所が分からないと混乱する）。
    // 出所の判定は表示を組んだ結果（plan）だけを見る。
    if (plan.origin !== 'real' && !plan.key) {
        const entry = stealthPayloadEntry(metadata);
        if (entry) plan.key = entry.key;
    }
    const stealthKey = plan.origin !== 'real' ? plan.key : '';
    if (stealthKey && Array.isArray(sections) && !sections.some(section => section.id === 'stealthOrigin')) {
        sections.push(createSectionModel(
            'stealthOrigin',
            'Stealth Metadata',
            'settings',
            false,
            `The metadata above was decoded from the PNG pixel LSBs (${stealthKey}). `
            + 'It is not taken from the text chunks of the image.',
            { editable: false, highlight: true }
        ));
    }

    const debug = metadata && typeof metadata === 'object' ? metadata.__debugDetection : null;
    if (debug && Array.isArray(sections)) {
        try {
            sections.push(createSectionModel(
                'debugDetections',
                'Debug Detections',
                'raw',
                true,
                JSON.stringify(debug, null, 2),
            ));
        } catch (_) {
            // デバッグ表示の失敗で通常表示を壊さない。
        }
    }
    return sections;
}

/**
 * A1111 の parameters 文字列を Grid 行へ変換する。
 * @param {*} parameters - parameters 文字列
 * @returns {Array<{key:string,value:string}>} - Grid 行
 */
function parseA1111Grid(parameters) {
    if (typeof parameters !== 'string') return [];
    const parser = window.ComfyUIParser;
    // 引用符内のカンマを割らない分割は comfyui_parser 側に一本化する
    // （グラフ経由と A1111 単独経路で Grid の行が食い違わないようにする）。
    const rows = typeof parser?.a1111GridRows === 'function'
        ? parser.a1111GridRows(parameters)
        : [];
    return rows
        // seed の -1（未設定）は表示しない（D4）。
        .filter(row => row && row.key && row.value && !isSentinelGridValue(row.key, row.value));
}

/**
 * Grid 行が「未設定」を表す番兵か（D4）。
 * 判定は comfyui_parser の isSentinelValue に一本化する。
 * @param {string} key
 * @param {*} value
 * @returns {boolean}
 */
function isSentinelGridValue(key, value) {
    const parser = window.ComfyUIParser;
    if (typeof parser?.isSentinelValue !== 'function') return false;
    return parser.isSentinelValue(key, value);
}

/**
 * NovelAI Comment と画像サイズから Grid 行を作成する。
 * @param {Object} source - 生のメタデータ
 * @param {Object|null} comment - 解析済み Comment
 * @returns {Array<{key:string,value:string}>} - Grid 行
 */
function buildNovelAiGrid(source, comment) {
    const parsedComment = parseCommentObject(comment);
    if (!parsedComment) return [];
    const metadata = source && typeof source === 'object' ? source : {};
    const rows = [];
    const add = (key, value) => {
        const text = toDisplayText(value).trim();
        if (text) rows.push({ key, value: text });
    };
    const firstNonEmpty = (...values) => values.find(value => (
        value != null && (typeof value !== 'string' || value.trim() !== '')
    ));
    add('Model', firstNonEmpty(metadata.Source, parsedComment.source, parsedComment.model));
    add('Sampler', parsedComment.sampler);
    add('Steps', parsedComment.steps);
    add('Guidance', parsedComment.scale);
    add('Seed', parsedComment.seed);
    add('Strength', parsedComment.strength);
    add('Noise', parsedComment.noise);
    const smea = parsedComment.smea != null ? parsedComment.smea : parsedComment.use_smea;
    if (smea === true) add('SMEA', smea);
    const width = firstNonEmpty(metadata.width, metadata.Width, safeGet(metadata, 'IHDR.width'));
    const height = firstNonEmpty(metadata.height, metadata.Height, safeGet(metadata, 'IHDR.height'));
    if (width != null && height != null) add('Size', `${width} × ${height}`);
    return rows;
}

/**
 * ComfyUI の prompt JSON から主要なサンプラー情報を回収する。
 * @param {*} prompt - prompt JSON または JSON 文字列
 * @returns {Array<{key:string,value:string}>} - Grid 行
 */
function buildComfyGrid(prompt) {
    let parsed = prompt;
    if (typeof prompt === 'string') {
        try { parsed = JSON.parse(prompt); } catch (error) { return []; }
    }
    if (!parsed || typeof parsed !== 'object') return [];

    const rows = [];
    const seen = new Set();
    const supportedKeys = ['sampler_name', 'scheduler', 'steps', 'cfg', 'seed', 'noise_seed', 'ckpt_name'];
    const samplerNodeTypes = new Set(['KSampler', 'KSamplerAdvanced']);
    const visited = new Set();
    const maxDepth = 8;

    const addInputRows = inputs => {
        if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return;
        for (const key of supportedKeys) {
            const input = inputs[key];
            // 0 / false は有効値として残し、null と空文字だけを欠損扱いにする。
            if (seen.has(key) || input == null || input === '') continue;
            if (isSentinelGridValue(key, input)) continue;
            seen.add(key);
            rows.push({ key, value: toDisplayText(input) });
        }
    };

    const visit = (value, depth) => {
        if (depth > maxDepth || value == null || typeof value !== 'object' || visited.has(value)) return;
        visited.add(value);
        if (Array.isArray(value)) {
            value.forEach(item => visit(item, depth + 1));
            return;
        }

        if (samplerNodeTypes.has(value.class_type)) {
            addInputRows(value.inputs || value);
        }
        Object.values(value).forEach(child => {
            if (child && typeof child === 'object') visit(child, depth + 1);
        });
    };

    visit(parsed, 0);
    if (seen.has('seed') && seen.has('noise_seed')) {
        const noiseSeedIndex = rows.findIndex(row => row.key === 'noise_seed');
        if (noiseSeedIndex >= 0) rows.splice(noiseSeedIndex, 1);
    }
    return rows;
}

/**
 * メタデータから Generation Grid の行を作成する。
 * @param {Object|null} metadata - 生のメタデータ
 * @returns {Array<{key:string,value:string}>} - 空値を除いた Grid 行
 */
function buildGridInternal(metadata) {
    const source = metadata && typeof metadata === 'object' ? { ...metadata } : {};
    delete source.__debugDetection;
    const generatorName = detectGenerator(source);
    const route = metadataRoute(source, generatorName);
    // A1111 の担体（グラフでも JSON でもない parameters／parameters_settings）は
    // 生成元が名乗れなくても A1111 として読む。
    const parametersText = typeof source.parameters === 'string' ? source.parameters.trim() : '';
    const a1111Carrier = route === 'other' && !/^[{[]/.test(parametersText) &&
        (parametersText !== '' || Boolean(source.parameters_settings));
    if (route === 'other' &&
        (['A1111', 'Civitai', 'Forge', 'Stable Diffusion WebUI'].includes(generatorName) || a1111Carrier)) {
        const parameters = typeof source.parameters === 'string' && source.parameters.includes('Steps:')
            ? source.parameters
            : source.parameters_settings;
        return parseA1111Grid(parameters);
    }
    if (generatorName.startsWith('NovelAI')) {
        return buildNovelAiGrid(source, parseCommentObject(source.Comment));
    }
    if (generatorName === 'Tensor.art') {
        const parameters = typeof source.parameters === 'string' && source.parameters.includes('Steps:')
            ? source.parameters
            : source.parameters_settings;
        return parseA1111Grid(parameters);
    }
    if (route === 'invokeai') {
        return buildInvokeAiGrid(source);
    }
    if (route === 'swarmui') {
        return buildSwarmUiGrid(source);
    }
    if (route === 'comfyui') {
        const normalized = window.ComfyUIParser?.summarize(source);
        if (normalized?.grid?.length) return normalized.grid;
        return buildComfyGrid(source.prompt);
    }
    if (generatorName.startsWith('Midjourney') && typeof source.Description === 'string') {
        const description = source.Description;
        const flagExpression = /--([A-Za-z][\w-]*)(?=[ \t]|$)/g;
        const flags = [];
        let match;

        while ((match = flagExpression.exec(description)) !== null) {
            flags.push({
                key: `--${match[1]}`,
                valueStart: flagExpression.lastIndex,
                index: match.index
            });
        }

        return flags.map((flag, index) => {
            const nextFlag = flags[index + 1];
            const valueEnd = nextFlag ? nextFlag.index : description.length;
            const value = description.substring(flag.valueStart, valueEnd).trim();
            return value ? { key: flag.key, value } : null;
        }).filter(Boolean);
    }
    return [];
}

/**
 * Generation Grid 構築を例外なしで公開する。
 * @param {Object|null} metadata - 生のメタデータ
 * @returns {Array<{key:string,value:string}>} - 空値を除いた Grid 行
 */
function buildGrid(metadata) {
    try {
        return buildGridInternal(metadata);
    } catch (error) {
        return [];
    }
}

// ---------------------------------------------------------------------------
// ComfyUI graph JSON export
//
// A ComfyUI image/video keeps the executed graph in its PNG/MP4 metadata.
// The modal offers that payload as a file whose name is derived from the
// original media file, so a saved workflow can be dropped back into ComfyUI
// without renaming. Sites whose media names carry no information (booru md5
// hashes, Civitai UUIDs) get a manageable "site_postId" name instead, and
// board-style threads keep the media name because there it is the post id.
// ---------------------------------------------------------------------------
const EXPORT_NAME_FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const EXPORT_NAME_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;
const EXPORT_NAME_MAX_BYTES = 200;

const utf8ByteLength = character => {
    const codePoint = character.codePointAt(0);
    if (codePoint < 0x80) return 1;
    if (codePoint < 0x800) return 2;
    if (codePoint < 0x10000) return 3;
    return 4;
};

/**
 * 保存名として安全な幹（拡張子なし）へ整える。
 * 禁止文字を置換し、末尾のドット/空白を落とし、UTF-8 で 200 バイトに収める。
 * Windows の予約名は先頭に "_" を足して回避する。
 * @param {*} value - 元のファイル名
 * @returns {string} - 安全な幹
 */
function toSafeExportStem(value) {
    const cleaned = String(value == null ? '' : value).replace(EXPORT_NAME_FORBIDDEN, '-').trim();
    let stem = '';
    let bytes = 0;
    for (const character of cleaned) {
        const size = utf8ByteLength(character);
        if (bytes + size > EXPORT_NAME_MAX_BYTES) break;
        stem += character;
        bytes += size;
    }
    stem = stem.replace(/[. ]+$/, '');
    if (!stem || stem === '.' || stem === '..') return 'metadata';
    return EXPORT_NAME_DEVICE.test(stem) ? `_${stem}` : stem;
}

/**
 * モーダルを開いた画像/動画の URL から元ファイル名（拡張子なし）を取り出す。
 * クエリ・ハッシュ・パーセントエスケープは落とし、名前を持たない
 * blob:/data: URL は既定名にフォールバックする。
 * @param {*} mediaUrl - 画像/動画の URL
 * @returns {string} - 拡張子を除いたファイル名
 */
function mediaExportStem(mediaUrl) {
    if (typeof mediaUrl !== 'string' || mediaUrl.length === 0) return 'metadata';
    if (/^(?:data|blob):/i.test(mediaUrl)) return 'metadata';
    let url;
    try {
        url = new URL(mediaUrl, 'https://media.invalid/');
    } catch (error) {
        return 'metadata';
    }
    let name = url.pathname.split('/').filter(Boolean).pop() || '';
    try {
        name = decodeURIComponent(name);
    } catch (error) {
        // 壊れたパーセントエスケープはそのまま使う
    }
    if (name.lastIndexOf('.') <= 0) {
        // ComfyUI の /view?filename=... のように、名前がクエリ側にある URL も拾う。
        const hinted = url.searchParams.get('filename');
        if (hinted) name = hinted.split('/').pop() || name;
    }
    const dot = name.lastIndexOf('.');
    if (dot > 0) name = name.slice(0, dot);
    return name || 'metadata';
}

/**
 * ホスト名から保存名用の ASCII スラッグを作る。
 * 先頭の CDN 用サブドメインを捨て、最初のラベルだけを使う。
 * @param {*} hostname - 例: cdn.aibooru.online, danbooru.donmai.us
 * @returns {string} - 例: aibooru, danbooru
 */
function hostnameSlug(hostname) {
    return String(hostname || '')
        .toLowerCase()
        .replace(/^(?:www|cdn|image|images|media|static|i|p)\./, '')
        .split('.')[0]
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 30);
}

/**
 * サイト別の保存名ルール。
 *
 * `describe(pageUrl, mediaUrl)` は投稿の文脈を返す。null を返すと
 * そのルールは該当なしとして次へ進む。
 *   site          保存名に使う ASCII スラッグ
 *   board         掲示板の板名（あれば site の次に入る）
 *   postId        数字の投稿ID（スレッドIDを含む）
 *   keepMediaName 元ファイル名を残すか。ハッシュ名しかないサイトでは false
 *
 * 並び順は優先順。`hosts: null` のルールは任意のホストに適用される。
 */
/**
 * ホスト名から機械的に決めたスラッグが実態と合わないサイトの上書き。
 * 例: chan.sankakucomplex.com の先頭ラベルは "chan" だが、保存名は "sankaku" が分かりやすい。
 */
const EXPORT_SITE_SLUGS = [
    [/(?:^|\.)sankakucomplex\.com$/i, 'sankaku'],
];

/**
 * ホスト名から booru 系の保存名用スラッグを決める。
 * @param {string} hostname
 * @returns {string}
 */
function booruSiteSlug(hostname) {
    const name = String(hostname || '');
    for (const [pattern, slug] of EXPORT_SITE_SLUGS) {
        if (pattern.test(name)) return slug;
    }
    return hostnameSlug(name);
}

/**
 * booru 系の投稿IDが現れる URL の形。
 *   Danbooru / e621 / aibooru … /posts/<id>
 *   Moebooru (yande.re / konachan) … /post/show/<id>
 *   Gelbooru 系 (gelbooru / safebooru / rule34 / xbooru) … index.php?page=post&s=view&id=<id>
 */
const BOORU_POST_ID_PATTERNS = [
    /\/posts?\/(\d+)(?:[/?#]|$)/i,
    /\/post\/show\/(\d+)(?:[/?#]|$)/i,
    /[?&]page=post\b[^#]*?[?&]id=(\d+)/i,
];

const EXPORT_HASH_NAME =
    /^(?:(?:thumbnail|sample|preview)[_-])?(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * booru 系の URL から投稿IDを抜き出す。
 * @param {URL} pageUrl
 * @returns {string} - 数字の投稿ID。見つからなければ空文字
 */
function booruPostIdFromUrl(pageUrl) {
    const target = `${pageUrl.pathname}${pageUrl.search}`;
    for (const pattern of BOORU_POST_ID_PATTERNS) {
        const match = target.match(pattern);
        if (match) return match[1];
    }
    return '';
}

/**
 * 元ファイル名がハッシュ（md5/sha1/UUID）かどうか。
 * ハッシュ名のサイトでは投稿IDだけを残し、それ以外では元ファイル名も残す。
 * @param {string} stem - 拡張子を除いた元ファイル名
 * @returns {boolean}
 */
function looksLikeHashName(stem) {
    return EXPORT_HASH_NAME.test(String(stem || ''));
}

const EXPORT_SITE_RULES = [
    {
        // 掲示板（ふたば等）: /<board>/res/<thread>.htm と /<board>/src/<timestamp>.jpg。
        // 元ファイル名がそのまま投稿の識別子なので必ず残す。
        hosts: /(?:^|\.)2chan\.net$/i,
        describe: ({ pageUrl }) => {
            const segments = pageUrl.pathname.split('/').filter(Boolean);
            const board = /^[a-z][a-z0-9]{0,9}$/.test(segments[0] || '') ? segments[0] : '';
            const threadId = (pageUrl.pathname.match(/\/res\/(\d+)\.html?$/i) || [])[1] || '';
            if (!board) return null;
            return { site: 'futaba', board, postId: threadId, keepMediaName: true };
        },
    },
    {
        // Pixiv: 元ファイル名は <id>_p<i>.png で、投稿IDとページ番号が入っている。
        hosts: /(?:^|\.)pixiv\.net$/i,
        describe: ({ pageUrl, domPostId }) => {
            const fromQuery = pageUrl.searchParams.get('illust_id') || '';
            const postId = (pageUrl.pathname.match(/\/artworks\/(\d+)/) || [])[1] ||
                (/^\d+$/.test(fromQuery) ? fromQuery : '') || domPostId;
            return postId ? { site: 'pixiv', postId, keepMediaName: true } : null;
        },
    },
    {
        // Civitai: 元ファイル名は CDN の UUID。投稿IDだけを残す。
        hosts: /(?:^|\.)civitai\.(?:com|red)$/i,
        describe: ({ pageUrl, domPostId }) => {
            const postId = (pageUrl.pathname.match(/\/images\/(\d+)/) || [])[1] || domPostId;
            return postId ? { site: 'civitai', postId, keepMediaName: false } : null;
        },
    },
    {
        // Discord: CDN のパスに channel/message のIDが入っている。
        hosts: /(?:^|\.)discord(?:app)?\.(?:com|net)$/i,
        describe: ({ pageUrl, mediaUrl }) => {
            const fromPage = (pageUrl.pathname.match(/\/channels\/[^/]+\/\d+\/(\d+)/) || [])[1] || '';
            const fromMedia = (mediaUrl.pathname.match(/\/attachments\/\d+\/(\d+)/) || [])[1] || '';
            const postId = fromPage || fromMedia;
            return postId ? { site: 'discord', postId, keepMediaName: true } : null;
        },
    },
    {
        // booru 系の共通ルール（Danbooru / e621 / Moebooru / Gelbooru 系）。
        // 元ファイル名はハッシュであることが多いので、サイト名＋投稿IDを基本とする。
        // 検索・一覧ページでは URL にIDが無いため、サムネイルの祖先から拾ったIDを使う。
        hosts: null,
        describe: ({ pageUrl, mediaStem, domPostId }) => {
            const postId = booruPostIdFromUrl(pageUrl) || domPostId;
            const site = booruSiteSlug(pageUrl.hostname);
            if (!postId || !site) return null;
            return { site, postId, keepMediaName: !looksLikeHashName(mediaStem) };
        },
    },
];

/**
 * ページ URL・メディア URL・DOM から取れた投稿IDから、サイト別の保存名の文脈を返す。
 * 該当ルールが無い（file:// や一般サイト）場合は null。
 * @param {string} pageUrl - モーダルを開いているページの URL
 * @param {string} mediaUrl - 画像/動画の URL
 * @param {string} [domPostId] - バッジ対象要素の祖先から拾った投稿ID（一覧ページ用）
 * @returns {{site:string,board?:string,postId?:string,keepMediaName:boolean}|null}
 */
function describeExportSite(pageUrl, mediaUrl, domPostId = '') {
    if (typeof pageUrl !== 'string' || pageUrl.length === 0) return null;
    let page;
    let media;
    try {
        page = new URL(pageUrl, 'https://media.invalid/');
        media = new URL(typeof mediaUrl === 'string' && mediaUrl ? mediaUrl : pageUrl, 'https://media.invalid/');
    } catch (error) {
        return null;
    }
    if (!/^https?:$/i.test(page.protocol)) return null;
    const context = {
        pageUrl: page,
        mediaUrl: media,
        mediaStem: mediaExportStem(mediaUrl),
        domPostId: /^\d+$/.test(String(domPostId || '')) ? String(domPostId) : '',
    };
    for (const rule of EXPORT_SITE_RULES) {
        if (rule.hosts && !rule.hosts.test(page.hostname)) continue;
        const matched = rule.describe(context);
        if (!matched) continue;
        if (matched.postId || matched.board) return matched;
    }
    return null;
}

/**
 * 保存名の幹を決める。サイト別ルールが当たれば <site>[_board][_postId][_元名]、
 * 当たらなければ元ファイル名だけ。
 * @param {string} pageUrl - モーダルを開いているページの URL
 * @param {string} mediaUrl - 画像/動画の URL
 * @param {string} [domPostId] - バッジ対象要素の祖先から拾った投稿ID
 * @returns {string} - 拡張子を除いた保存名
 */
function exportFileStem(pageUrl, mediaUrl, domPostId = '') {
    const mediaStem = mediaExportStem(mediaUrl);
    const context = describeExportSite(pageUrl, mediaUrl, domPostId);
    if (!context) return mediaStem;
    const parts = [context.site];
    if (context.board) parts.push(context.board);
    if (context.postId) parts.push(context.postId);
    // 元ファイル名に投稿IDが入っている（Pixiv の <id>_p0 等）場合は繰り返さない。
    let extra = mediaStem;
    if (context.postId && extra.startsWith(`${context.postId}_`)) {
        extra = extra.slice(context.postId.length + 1);
    }
    if (extra === 'metadata' || extra === context.postId) extra = '';
    if (extra && (context.keepMediaName || !context.postId)) parts.push(extra);
    return parts.join('_');
}

/**
 * テキストを Blob にして、ブラウザの download 属性で保存する。
 *
 * chrome.downloads.download() に data URL を渡すと、現行の Chrome は
 * filename を無視して MIME 由来の既定名（download.json）で保存する。
 * download 属性はその制限を受けず、付けた名前がそのまま使われる。
 * @param {string} text - 保存する内容
 * @param {string} filename - 保存名
 * @param {string} mimeType - Blob の MIME タイプ
 * @returns {string} - 生成した blob URL（再利用はしない）
 */
function saveTextFileWithDownloadAttribute(text, filename, mimeType = 'application/json') {
    const blob = new Blob([text], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    const parent = document.body || document.documentElement;
    parent.appendChild(link);
    link.click();
    link.remove();
    // ダウンロードが始まるまで URL を残す。
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return url;
}

/**
 * ComfyUI のグラフ JSON をファイル保存するための記述子を組み立てる。
 * ワークフロー（UI 形式）を主、API 形式のプロンプトを従として返す。
 * @param {Object|null} metadata - モーダルに渡されたメタデータ
 * @param {string|null} mediaUrl - 画像/動画の URL（保存名の元）
 * @param {string} [pageUrl] - モーダルを開いているページの URL（省略時は location）
 * @param {string} [domPostId] - 一覧ページで祖先要素から拾った投稿ID
 * @returns {Array<{id:string,label:string,filename:string,text:string}>}
 */
function buildComfyJsonExports(metadata, mediaUrl, pageUrl = undefined, domPostId = '') {
    const source = metadata && typeof metadata === 'object' ? metadata : {};
    const page = typeof pageUrl === 'string' && pageUrl
        ? pageUrl
        : (typeof location !== 'undefined' && location && typeof location.href === 'string' ? location.href : '');
    const stem = toSafeExportStem(exportFileStem(page, mediaUrl, domPostId));
    const toJsonText = value => {
        if (typeof value === 'string') {
            const text = value.trim();
            if (!text) return '';
            try {
                const parsed = JSON.parse(text);
                // 元の文字列をそのまま保存する（埋め込み時の改行や空白を保つ）。
                return parsed && typeof parsed === 'object' ? value : '';
            } catch (error) {
                return '';
            }
        }
        if (!value || typeof value !== 'object') return '';
        try {
            return JSON.stringify(value, null, 2);
        } catch (error) {
            return '';
        }
    };
    const entries = [];
    const workflowText = toJsonText(source.workflow);
    if (workflowText) {
        entries.push({
            id: 'workflow',
            label: 'Download Workflow JSON',
            filename: `${stem}.json`,
            text: workflowText,
        });
    }
    if (window.ComfyUIParser?.normalizeGraph(source.prompt)) {
        const promptText = toJsonText(source.prompt);
        if (promptText) {
            entries.push({
                id: 'apiPrompt',
                label: 'Download API Prompt JSON',
                filename: `${stem}${entries.length > 0 ? '.api-prompt' : ''}.json`,
                text: promptText,
            });
        }
    }
    return entries;
}

/**
 * Modal Sectionの共有状態を管理するStoreを作成する。
 * @returns {{STORAGE_KEY:string,load:Function,normalize:Function,mergeAndSave:Function,getInitialState:Function}}
 */
const sectionStateStore = (() => {
    const STORAGE_KEY = 'modalSectionOpenStates';
    let lastValidMap = {};

    const cloneMap = source => {
        const clone = {};
        Object.keys(source).forEach(identifier => {
            Object.defineProperty(clone, identifier, {
                configurable: true,
                enumerable: true,
                value: source[identifier],
                writable: true
            });
        });
        return clone;
    };

    const isPlainObject = value => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
        try {
            const prototype = Object.getPrototypeOf(value);
            if (prototype === null) return true;
            if (Object.prototype.toString.call(value) !== '[object Object]') return false;
            return typeof prototype.constructor === 'function' &&
                prototype.constructor.name === 'Object';
        } catch (error) {
            return false;
        }
    };

    const normalize = value => {
        if (!isPlainObject(value)) return {};

        const normalized = {};
        try {
            Object.keys(value).forEach(identifier => {
                if (typeof identifier !== 'string' || identifier.length === 0 ||
                    typeof value[identifier] !== 'boolean') return;
                Object.defineProperty(normalized, identifier, {
                    configurable: true,
                    enumerable: true,
                    value: value[identifier],
                    writable: true
                });
            });
        } catch (error) {
            return {};
        }
        return normalized;
    };

    const getStorage = () => {
        try {
            if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync ||
                typeof chrome.storage.sync.get !== 'function') return null;
            return chrome.storage.sync;
        } catch (error) {
            return null;
        }
    };

    // 拡張のコンテキストが無効化されると chrome.storage のコールバックが
    // 永遠に来ないことがある。その場合モーダル生成が止まり、バッジが
    // 無反応のまま残るため、必ず上限で打ち切って既定値で続行する。
    const STORAGE_CALL_TIMEOUT_MS = Number(window.__aiMetaViewerStorageTimeoutMs) > 0
        ? Number(window.__aiMetaViewerStorageTimeoutMs)
        : 1200;
    const callStorageMethod = (method, args) => new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            callback(value);
        };
        timer = setTimeout(() => finish(reject, new Error('Chrome storage operation timed out')), STORAGE_CALL_TIMEOUT_MS);
        const callback = value => {
            try {
                if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
                    finish(reject, new Error('Chrome storage operation failed'));
                    return;
                }
            } catch (error) {
                finish(reject, error);
                return;
            }
            finish(resolve, value);
        };

        try {
            const result = method(...args, callback);
            if (result && typeof result.then === 'function') {
                result.then(value => finish(resolve, value), error => finish(reject, error));
            } else if (result !== undefined) {
                // 同期APIの非undefined戻り値だけは直ちに完了扱いにする。
                // callback APIのundefined戻り値はcallbackが呼ばれるまで待つ。
                finish(resolve, result);
            }
        } catch (error) {
            finish(reject, error);
        }
    });

    const load = async () => {
        const storage = getStorage();
        if (!storage) return cloneMap(lastValidMap);

        try {
            const record = await callStorageMethod(storage.get.bind(storage), [STORAGE_KEY]);
            if (!isPlainObject(record) || !Object.prototype.hasOwnProperty.call(record, STORAGE_KEY)) {
                return cloneMap(lastValidMap);
            }
            const normalized = normalize(record[STORAGE_KEY]);
            if (!isPlainObject(record[STORAGE_KEY])) return cloneMap(lastValidMap);
            lastValidMap = normalized;
            return cloneMap(lastValidMap);
        } catch (error) {
            return cloneMap(lastValidMap);
        }
    };

    const mergeAndSave = async currentStates => {
        const normalizedSnapshot = normalize(currentStates);
        if (!isPlainObject(currentStates)) return false;

        const storage = getStorage();
        if (!storage || typeof storage.set !== 'function') return false;
        try {
            // 保存直前のstorage状態を読み直し、別tabの更新をmerge基礎へ反映する。
            const latestMap = await load();
            const mergedMap = cloneMap(latestMap);
            Object.keys(normalizedSnapshot).forEach(identifier => {
                Object.defineProperty(mergedMap, identifier, {
                    configurable: true,
                    enumerable: true,
                    value: normalizedSnapshot[identifier],
                    writable: true
                });
            });
            await callStorageMethod(storage.set.bind(storage), [{
                [STORAGE_KEY]: mergedMap
            }]);
            lastValidMap = mergedMap;
            return true;
        } catch (error) {
            return false;
        }
    };

    const getInitialState = (sectionId, existingDefault, loadedMap) => {
        if (typeof sectionId === 'string' && sectionId.length > 0 &&
            isPlainObject(loadedMap) &&
            Object.prototype.hasOwnProperty.call(loadedMap, sectionId) &&
            typeof loadedMap[sectionId] === 'boolean') {
            return loadedMap[sectionId];
        }
        return existingDefault;
    };

    return { STORAGE_KEY, load, normalize, mergeAndSave, getInitialState };
})();

if (typeof window !== 'undefined') window.sectionStateStore = sectionStateStore;

/**
 * コピー機能の実装
 * @param {HTMLElement} button - トリガーとなるボタン
 * @param {string} text - コピーするテキスト
 */
function setupCopyButton(button, text) {
    button.addEventListener('click', async (e) => {
        e.stopPropagation(); // 親要素へのイベント伝播を防ぐ
        try {
            await navigator.clipboard.writeText(text);

            // ツールチップの表示更新
            const originalTitle = button.getAttribute('data-tooltip');
            button.setAttribute('data-tooltip', 'Copied!');
            button.classList.add('copied');

            setTimeout(() => {
                button.setAttribute('data-tooltip', originalTitle);
                button.classList.remove('copied');
            }, 2000);
        } catch (err) {
            console.error('Failed to copy text: ', err);
        }
    });
}

/**
 * モーダル要素を作成
 * @param {Object} metadata - メタデータ
 * @returns {Promise<HTMLElement>} - モーダルオーバーレイ要素
 */
/**
 * ui.js から background へメッセージを送る薄いラッパー。
 * @param {Object} message
 * @returns {Promise<Object>}
 */
function sendBackgroundMessage(message) {
    return new Promise((resolve, reject) => {
        try {
            chrome.runtime.sendMessage(message, response => {
                const lastError = chrome.runtime.lastError;
                if (lastError) {
                    reject(new Error(lastError.message || 'Extension message failed'));
                    return;
                }
                resolve(response);
            });
        } catch (error) {
            reject(error);
        }
    });
}

// Stealth 判定は画像ごとに高価なので、モーダル再表示では再実行しない。
const stealthProbeCache = new Map();
const stealthScanCache = new Map();

function getCachedStealthProbe(imageUrl) {
    return stealthProbeCache.get(imageUrl) || null;
}

async function probePngInfoForModal(imageUrl) {
    const cached = stealthProbeCache.get(imageUrl);
    if (cached) return cached;
    const pacingHint = getRequestPacingHint(imageUrl);
    const response = await sendBackgroundMessage({
        action: 'probePngInfo',
        imageUrl,
        ...(pacingHint > 0 ? { requestIntervalMs: pacingHint } : {}),
    });
    if (response && response.success === true) {
        stealthProbeCache.set(imageUrl, response);
        return response;
    }
    // 失敗も呼び出し側へ返す。null に潰すと「対象外」と「取得失敗」を
    // 区別できず、黙ってセクションが消えるだけになる。
    return response || null;
}

/**
 * Stealth メタデータ判定セクションを構築する。
 * PNG かつ α チャンネル（または 8bit RGB）のときだけ表示する。
 * @param {string} imageUrl
 * @returns {HTMLElement} - セクション（対象外なら DOM から外す）
 */
function createStealthSection(imageUrl, metadata) {
    const cachedScan = stealthScanCache.get(imageUrl);
    if (!cachedScan) {
        const alreadyFound = metadata && typeof metadata === 'object' &&
            Object.keys(metadata).some(key => key.startsWith('Stealth PNG Info'));
        // 通常のスキャンで既に検出済みなら、押しても同じ結果になるだけ。
        if (alreadyFound) return null;
    }

    const section = document.createElement('div');
    section.className = 'ai-meta-section';
    section.dataset.sectionId = 'stealth';
    // probe が終わるまでは何も出さない（対象外ならこのまま消す）。
    section.style.display = 'none';

    const header = document.createElement('div');
    header.className = 'ai-meta-section-header';
    header.addEventListener('click', () => section.classList.toggle('collapsed'));
    const label = document.createElement('span');
    label.className = 'ai-meta-section-label';
    label.textContent = 'Stealth Metadata (PNG LSB)';
    header.appendChild(label);
    section.appendChild(header);

    const body = document.createElement('div');
    body.className = 'ai-meta-section-body';
    const status = document.createElement('div');
    status.className = 'ai-meta-text-area empty';
    status.textContent = 'Checking PNG color type…';
    body.appendChild(status);
    section.appendChild(body);

    // 実行ボタンはモーダル最下部のフッター行の左端に置く（本文の最下部は
    // スクロールしないと見えず、押す気にならない）。結果は本文の先頭に出す。
    let footer = null;
    let pendingTrigger = null;
    let trigger = null;
    const placeTrigger = button => {
        if (!button) return;
        if (footer) footer.insertBefore(button, footer.firstChild);
        else pendingTrigger = button;
    };
    const setTrigger = button => {
        if (trigger) trigger.remove();
        trigger = button;
        placeTrigger(button);
    };
    const showSection = () => {
        section.style.display = '';
    };
    const hideSection = () => {
        section.remove();
        setTrigger(null);
    };
    // 押すまでは本文の最下部（従来の位置）に置き、押したら本文の先頭へ移す。
    // モーダルを開いただけでプロンプトの上に割り込ませないための順序。
    const promoteToTop = () => {
        const parent = section.parentNode;
        if (!parent || parent.firstChild === section) return;
        parent.insertBefore(section, parent.firstChild);
    };
    // 移した先（本文の先頭）が見えるように、スクロールも先頭へ戻す。
    const revealResult = () => {
        // モーダル内のスクロール領域だけを対象にする。モーダル境界とページ本体
        // より上へは辿らない（モーダル外の祖先を触らない / R13）。
        const isBoundary = node => node === document.body || node === document.documentElement ||
            Boolean(node.classList && node.classList.contains('ai-meta-modal'));
        let node = section.parentNode;
        while (node && node.nodeType === 1 && !isBoundary(node)) {
            if (node.scrollHeight > node.clientHeight) {
                node.scrollTop = 0;
                return;
            }
            node = node.parentNode;
        }
    };
    const revealAtTop = () => {
        promoteToTop();
        revealResult();
    };
    // createStealthSection は本文へ挿入される前に返るため、キャッシュ済みの結果を
    // 先頭へ出すのは mount（挿入後）に任せる。既に結果が分かっている画像は
    // 開いた時点で先頭に出したいので、押下を待たない。
    let promoteWhenMounted = false;
    const mount = target => {
        footer = target || null;
        if (footer && pendingTrigger) {
            const button = pendingTrigger;
            pendingTrigger = null;
            footer.insertBefore(button, footer.firstChild);
        }
        if (promoteWhenMounted) {
            promoteWhenMounted = false;
            promoteToTop();
        }
    };

    const setStatus = text => {
        status.textContent = text;
        status.classList.toggle('empty', !text);
    };

    const createTrigger = text => {
        const button = document.createElement('button');
        button.className = 'ai-meta-copy-all-btn';
        button.textContent = text;
        // フッターは justify-content: flex-end なので、左端に寄せる。
        button.style.marginRight = 'auto';
        return button;
    };

    const signatureLabel = stealth => {
        const signature = typeof stealth.signature === 'string' && stealth.signature
            ? stealth.signature
            : 'stealth signature';
        const mode = typeof stealth.mode === 'string' && stealth.mode ? stealth.mode : '';
        return `${signature}${mode ? ` (${mode})` : ''}${stealth.compressed === true ? ' · compressed' : ''}`;
    };
    const createLabel = text => {
        const meta = document.createElement('div');
        meta.className = 'ai-meta-char-label';
        meta.textContent = text;
        return meta;
    };
    const renderResult = result => {
        body.textContent = '';
        const stealth = result && result.stealth ? result.stealth : null;
        if (stealth) {
            const state = typeof stealth.state === 'string' ? stealth.state : 'full';
            const payload = typeof stealth.value === 'string' ? stealth.value : '';
            if (state === 'undecodable') {
                // 署名は一致したが復号できなかった。壊れていることを明示する。
                body.appendChild(createLabel(`${signatureLabel(stealth)} — payload could not be decoded`));
                const note = document.createElement('div');
                note.className = 'ai-meta-text-area';
                note.textContent = 'A stealth signature was found in the pixel LSBs, but the payload does '
                    + 'not decode: the image data is damaged (for example, it was cropped or re-encoded after '
                    + 'generation), so there is no text to show.';
                body.appendChild(note);
                return;
            }
            if (state === 'partial') {
                const recovered = Number.isFinite(stealth.recoveredBytes) ? stealth.recoveredBytes : payload.length;
                body.appendChild(createLabel(
                    `${signatureLabel(stealth)} — partial decode: ${recovered} bytes recovered`
                ));
                const warning = document.createElement('div');
                warning.className = 'ai-meta-text-area';
                warning.textContent = 'Only the beginning of the payload could be decoded. The rest is damaged, '
                    + 'so this text may end mid-field and later characters may be garbled.';
                body.appendChild(warning);
                // 接頭辞は pre 形式でそのまま見せる（整形すると壊れた JSON が読めなくなる）。
                const prefix = document.createElement('pre');
                prefix.className = 'ai-meta-text-area ai-meta-stealth-prefix';
                prefix.textContent = buildSectionDisplayText(payload);
                prefix.aiMetaSourceText = payload;
                body.appendChild(prefix);
                const fields = Array.isArray(stealth.fields) ? stealth.fields.slice(0, 20) : [];
                if (fields.length > 0) {
                    body.appendChild(createLabel('Fields closed before the cut (from the partial decode)'));
                    const list = document.createElement('div');
                    list.className = 'ai-meta-text-area ai-meta-stealth-fields';
                    for (const field of fields) {
                        const row = document.createElement('div');
                        const key = document.createElement('span');
                        key.className = 'ai-meta-grid-key';
                        key.textContent = `${field.key}: `;
                        const value = document.createElement('span');
                        value.textContent = String(field.value);
                        row.appendChild(key);
                        row.appendChild(value);
                        list.appendChild(row);
                    }
                    body.appendChild(list);
                }
                return;
            }
            const found = document.createElement('div');
            found.className = 'ai-meta-text-area';
            // ペイロード全文をそのまま DOM へ入れない（上限＋トークン省略）。
            // 保持しているデータは全文のまま。
            // 1 行の JSON はそのままでは読みにくい。表示だけ整形し、保持する
            // 原文（コピー用）は変えない。
            found.textContent = buildSectionDisplayText(prettyPrintJsonText(payload));
            found.aiMetaSourceText = payload;
            body.appendChild(found);
            const meta = document.createElement('div');
            meta.className = 'ai-meta-char-label';
            meta.textContent = `${stealth.key}${stealth.compressed ? ' · compressed' : ''}`;
            body.insertBefore(meta, found);
            return;
        }
        const note = document.createElement('div');
        note.className = 'ai-meta-text-area empty';
        const unsupported = Array.isArray(result && result.diagnostics)
            ? result.diagnostics.find(entry => entry && typeof entry.category === 'string' &&
                entry.category.startsWith('unsupported-stealth'))
            : null;
        note.textContent = unsupported
            ? `Not checked: ${unsupported.category}.`
            : 'No stealth payload found in the pixel LSBs.';
        body.appendChild(note);
    };

    if (cachedScan) {
        // 結果が既に分かっている画像では、開いた時点で先頭に出す。
        promoteWhenMounted = true;
        showSection();
        renderResult(cachedScan);
        return { section, mount };
    }

    // probe は「対象外（非PNG・非対象レイアウト）」と「取得失敗」を区別する。
    // 前者はセクションごと消すが、後者は理由を出さないと原因が分からない
    // （file:// のローカルアクセス制限など）。
    let failureNodes = [];
    const clearFailureNodes = () => {
        for (const node of failureNodes) {
            if (node.parentNode === body) body.removeChild(node);
        }
        failureNodes = [];
    };
    // 取得拒否（サーバーが返した）と、取得・解析の失敗を分けて伝える。
    // HTTP ステータスはデバッグ表示側にだけ出す。
    const renderProbeFailure = info => {
        clearFailureNodes();
        showSection();
        const status = Number.isInteger(info?.status) ? info.status : null;
        const refused = status !== null && [401, 403, 407, 451].includes(status);
        const note = document.createElement('div');
        note.className = 'ai-meta-text-area empty';
        // 利用者向けの文言にステータスコードは出さない（デバッグ表示側にだけ出す）。
        note.textContent = refused
            ? 'The server refused to serve the image, so the pixel LSBs were not checked.'
            : status !== null
                ? 'The image could not be fetched (the server returned an error), '
                    + 'so the pixel LSBs were not checked.'
                : 'The PNG header could not be read (the request failed or timed out), '
                    + 'so the pixel LSBs were not checked.';
        body.appendChild(note);
        failureNodes = [note];
        if (status !== null) {
            // ステータスはデバッグ側にだけ残す（利用者向けの文言には出さない）。
            if (typeof debugLog === 'function') {
                debugLog({ category: 'acquisition', phase: 'content', status });
            }
            if (window.settings?.debugMode === true) {
                const detail = document.createElement('div');
                detail.className = 'ai-meta-char-label';
                detail.textContent = `HTTP ${status}`;
                body.appendChild(detail);
                failureNodes.push(detail);
            }
        }
        const retry = createTrigger('Retry header check');
        retry.onclick = event => {
            event.stopPropagation();
            startProbe();
        };
        setTrigger(retry);
        revealAtTop();
    };
    const renderProbe = info => {
        clearFailureNodes();
        if (!info || info.success !== true) {
            renderProbeFailure(info);
            return;
        }
        if (info.format !== 'png' || info.stealthEligible !== true) {
            hideSection();
            return;
        }
        showSection();
        // REQ-G6: 「既にメタデータがあるので走査しなかった」と言えるのは、
        // 生成系キーを持つ場合だけ。来歴・日時だけなら空の画像と同じ導線にする。
        const classifier = metadataClassifier();
        // 分類器が無いときに「生成情報あり」と決めつけない。来歴だけの画像に
        // 「すでにメタデータがある」という文言を出さないため。
        const hasGenerationCarrier = Boolean(classifier &&
            typeof classifier.hasStealthGenerationCarrier === 'function' &&
            classifier.hasStealthGenerationCarrier(metadata));
        setStatus(hasGenerationCarrier
            ? 'This image already has metadata, so the pixel LSBs were not scanned. '
                + 'Scanning reads the image again and can take a moment for large PNGs.'
            : 'Scanning reads the image again and can take a moment for large PNGs.');
        if (metadata && metadata.stealthCandidate === true) {
            // 署名プローブで表示が成立した画像は、そのこと（と前回の復号結果）を示す。
            const signature = typeof metadata.stealthSignature === 'string' && metadata.stealthSignature
                ? metadata.stealthSignature
                : 'stealth signature';
            const lastState = typeof metadata.stealthState === 'string' ? metadata.stealthState : '';
            const suffix = lastState === 'partial'
                ? ' The last scan recovered only a prefix of it.'
                : lastState === 'undecodable'
                    ? ' The last scan could not decode it.'
                    : '';
            const hint = document.createElement('div');
            hint.className = 'ai-meta-text-area empty';
            hint.textContent = `A ${signature} signature was detected in this PNG's pixel LSBs.${suffix}`;
            body.appendChild(hint);
            failureNodes.push(hint);
        }
        const button = createTrigger('Check stealth metadata');
        button.setAttribute('data-tooltip', 'Scan pixel LSBs for stealth_pnginfo (extra read, no cache write)');
        button.onclick = async event => {
            event.stopPropagation();
            button.disabled = true;
            button.textContent = 'Scanning…';
            setStatus('Scanning pixel LSBs…');
            revealAtTop();
            try {
                const pacingHint = getRequestPacingHint(imageUrl);
                const response = await sendBackgroundMessage({
                    action: 'scanStealthMetadata',
                    imageUrl,
                    ...(pacingHint > 0 ? { requestIntervalMs: pacingHint } : {}),
                });
                if (!response || response.success !== true) {
                    setStatus('Stealth scan failed.');
                    button.disabled = false;
                    button.textContent = 'Retry stealth scan';
                    revealAtTop();
                    return;
                }
                stealthScanCache.set(imageUrl, response);
                renderResult(response);
                setTrigger(null);
                revealAtTop();
            } catch (error) {
                setStatus('Stealth scan failed.');
                button.disabled = false;
                button.textContent = 'Retry stealth scan';
            }
        };
        setTrigger(button);
    };
    const startProbe = () => {
        clearFailureNodes();
        setStatus('Checking PNG color type…');
        probePngInfoForModal(imageUrl).then(renderProbe).catch(renderProbeFailure);
    };

    startProbe();

    return { section, mount };
}

// ---------------------------------------------------------------------------
// 表示描画の上限（文書2）
//
// 巨大なメタデータ（Base64 の埋め込み画像を含む ComfyUI workflow 等）を
// 「全文・折り返しあり」で DOM に入れるとレイアウトが破綻する。データは捨てず、
// **描画する量にだけ上限を設ける**。完全なデータはコピー／保存の経路
// （元文字列）で担保する。
//
// 対象は raw 系だけではなく、すべてのセクションが通る共通の描画経路
// （createTextArea → buildSectionDisplayText）。
// ---------------------------------------------------------------------------

/** 1セクションあたりに DOM へ入れる最大文字数。 */
const SECTION_TEXT_RENDER_LIMIT = 65536;

/** 空白なしの連続トークンを表示上省略する閾値。 */
const LONG_TOKEN_RENDER_LIMIT = 2000;

/** 省略時に残す先頭と末尾の文字数。 */
const LONG_TOKEN_HEAD = 128;
const LONG_TOKEN_TAIL = 64;

/**
 * JSON の本文を表示用に整形する（1 行のペイロードを読みやすくする）。
 * 解析できない値はそのまま返す。
 * @param {*} text
 * @returns {string}
 */
function prettyPrintJsonText(text) {
    if (typeof text !== 'string') return '';
    const value = text.trim();
    if (!value || (value[0] !== '{' && value[0] !== '[')) return text;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? JSON.stringify(parsed, null, 2) : text;
    } catch (error) {
        return text;
    }
}

/**
 * 上限を超える本文を切り詰め、理由と全文の入手方法を末尾に付ける。
 * @param {string} text - 元の本文
 * @returns {{text:string, truncated:boolean, originalLength:number}}
 */
function limitSectionText(text, cap = SECTION_TEXT_RENDER_LIMIT) {
    const source = typeof text === 'string' ? text : '';
    const limit = Number.isFinite(cap) && cap >= 0 ? Math.min(cap, SECTION_TEXT_RENDER_LIMIT) : SECTION_TEXT_RENDER_LIMIT;
    if (source.length <= limit) {
        return { text: source, truncated: false, originalLength: source.length, limit };
    }
    return {
        text: source.slice(0, safeCutIndex(source, limit)),
        truncated: true,
        originalLength: source.length,
        limit,
    };
}

/**
 * サロゲートペアの途中で切らない位置を返す。
 * @param {string} text
 * @param {number} cap
 * @returns {number}
 */
function safeCutIndex(text, cap) {
    if (cap <= 0) return 0;
    if (text.length <= cap) return text.length;
    // 末尾が上位サロゲートなら 1 文字戻す（絵文字が壊れない）。
    const code = text.charCodeAt(cap - 1);
    return code >= 0xD800 && code <= 0xDBFF ? cap - 1 : cap;
}

/**
 * 空白なしの長大トークン（Base64 の埋め込み画像等）を先頭・末尾＋長さの
 * 注記へ置き換える。表示専用の変換で、保持している元データは変えない。
 * @param {string} text
 * @returns {{text:string, elided:number}}
 */
function elideLongTokens(text) {
    const source = typeof text === 'string' ? text : '';
    if (source.length <= LONG_TOKEN_RENDER_LIMIT) return { text: source, elided: 0 };
    let elided = 0;
    const elidedText = source.replace(/\S{2001,}/g, token => {
        elided += 1;
        const head = token.slice(0, LONG_TOKEN_HEAD);
        const tail = token.slice(token.length - LONG_TOKEN_TAIL);
        return `${head}…[${token.length} characters]…${tail}`;
    });
    return { text: elidedText, elided };
}

/**
 * セクション本文を DOM へ入れる形に整える（共通の描画経路）。
 * 負例コストを増やさないため、行うのは文字列長の判定とトークン走査だけ。
 * @param {*} text - 元の本文（文字列以外は表示用文字列へ変換）
 * @returns {string} - 描画用テキスト
 */
function buildSectionDisplayText(text, cap = SECTION_TEXT_RENDER_LIMIT) {
    const source = typeof text === 'string' ? text : toDisplayText(text);
    if (!source) return '';
    // 先に長大トークンを省略し、そのあとで上限まで切る。順序を逆にすると
    // 省略注記の「元の長さ」が切断後の値になってしまう（表示のみの修正）。
    const elided = elideLongTokens(source);
    const limited = limitSectionText(elided.text, cap);
    const notes = [];
    if (limited.truncated) {
        notes.push(`[display limited: only the first ${limited.limit} characters are rendered `
            + `(source: ${source.length} characters) — use Copy or Save to get the full text]`);
    }
    if (elided.elided > 0) {
        notes.push(`[display shortened: ${elided.elided} long token(s) over ${LONG_TOKEN_RENDER_LIMIT} `
            + 'characters — use Copy or Save to get the full text]');
    }
    return notes.length > 0 ? `${limited.text}\n\n${notes.join('\n')}` : limited.text;
}

/**
 * モーダルの表示内容を組み立てる。記録の形が想定外でもモーダルは開けるよう、
 * 各構築を個別に隔離し、失敗したら空の内容で続行する。失敗の理由はログと
 * 短い通知に残す（空のモーダルだけが出て原因が消えるのを防ぐ）。
 * @param {Object} metadata
 * @param {(message: string, type?: string) => void} [notify]
 * @returns {{sectionModel: Array, gridRows: Array, generatorName: string,
 *   buildFailures: Array<{label: string, name: string, message: string}>}}
 */
function buildModalModel(metadata, notify) {
    const buildFailures = [];
    // 印・注記の判定は、セクションを組んだ結果（担体と出所）だけで決める。
    const displayPlan = { carrier: '', origin: 'real', key: '' };
    const attempt = (label, build, fallback) => {
        try {
            return build();
        } catch (error) {
            buildFailures.push({
                label,
                name: typeof error?.name === 'string' ? error.name : 'Error',
                message: typeof error?.message === 'string' ? error.message.slice(0, 200) : '',
            });
            return fallback;
        }
    };
    const sectionModel = attempt('sections', () => buildSections(metadata, displayPlan), []);
    const gridRows = attempt('grid', () => buildGrid(metadata), []);
    const generatorName = attempt('generator', () => attributionLabel(metadata || {}), '');
    if (buildFailures.length > 0) {
        if (typeof debugLog === 'function') {
            debugLog('[AI Meta Viewer] Failed to build modal content.', buildFailures);
        }
        if (typeof notify === 'function') {
            notify('Some metadata sections could not be rendered.', 'error');
        }
    }
    return { sectionModel, gridRows, generatorName, buildFailures, displayPlan };
}

async function createModal(metadata, imageUrl = null, options = {}) {
    const mediaType = options?.mediaType === 'video' ? 'video' : 'image';
    let loadedSectionStates = {};
    try {
        loadedSectionStates = await sectionStateStore.load();
    } catch (error) {
        loadedSectionStates = {};
    }

    // 記録の形が想定外でも、モーダル自体は必ず開く（ボタンが無反応になるのを防ぐ）。
    const { sectionModel, gridRows, generatorName, buildFailures, displayPlan } = buildModalModel(metadata, showNotification);
    const modalSettings = window.settings && typeof window.settings === 'object'
        ? window.settings
        : {};

    const existingOverlay = document.getElementById('ai-meta-modal-overlay');
    if (existingOverlay) {
        const existingClose = existingOverlay.closeModal;
        if (typeof existingClose === 'function') {
            // 前のモーダルの後始末（storage 保存）が詰まっていても、新しいモーダルは
            // 必ず開く。0.5 秒で見切って先へ進む。
            try {
                await Promise.race([
                    existingClose(),
                    new Promise(resolve => setTimeout(resolve, 500)),
                ]);
            } catch (error) {
                // 失敗しても続行する。
            }
        }
        if (existingOverlay.isConnected) existingOverlay.remove();
    }

    const overlay = document.createElement('div');
    overlay.id = 'ai-meta-modal-overlay';
    overlay.className = 'ai-meta-modal-overlay';

    const modal = document.createElement('div');
    modal.className = 'ai-meta-modal';
    modal.style.width = (modalSettings.modalWidth || 600) + 'px';
    modal.style.height = (modalSettings.modalHeight || 500) + 'px';
    if (modalSettings.modalX === 'center' || modalSettings.modalY === 'center') {
        modal.style.left = '50%';
        modal.style.top = '50%';
        modal.style.transform = 'translate(-50%, -50%)';
    } else {
        modal.style.left = (typeof modalSettings.modalX === 'number' ? modalSettings.modalX : 100) + 'px';
        modal.style.top = (typeof modalSettings.modalY === 'number' ? modalSettings.modalY : 100) + 'px';
        modal.style.transform = 'none';
    }

    const header = document.createElement('div');
    header.className = 'ai-meta-modal-header';
    const title = document.createElement('h2');
    // 帰属は根拠がある場合だけ名乗る（REQ-G5）。空なら種別だけを出す。
    const titleSuffix = generatorName ? ` - ${generatorName}` : '';
    title.textContent = `${mediaType === 'video' ? 'Video' : 'Image'} Metadata${titleSuffix}`;
    // Stealth（画素 LSB）から復号した記録は、テキストチャンクの記録と同じ見た目に
    // なるため、見出しの隣に出所を示す小さな印を付ける。
    const stealthKeyForTitle = displayPlan && displayPlan.origin !== 'real' ? displayPlan.key : '';
    if (stealthKeyForTitle) {
        const chip = document.createElement('span');
        chip.className = 'ai-meta-stealth-chip';
        chip.textContent = 'Stealth';
        chip.title = `Decoded from the PNG pixel LSBs (${stealthKeyForTitle})`;
        chip.setAttribute('data-stealth-key', stealthKeyForTitle);
        title.appendChild(chip);
    }
    const closeBtn = document.createElement('button');
    closeBtn.className = 'ai-meta-close-btn';
    closeBtn.textContent = '×';
    closeBtn.title = 'Close';
    header.appendChild(title);
    header.appendChild(closeBtn);

    const content = document.createElement('div');
    content.className = 'ai-meta-modal-content';
    const collectSectionStates = () => {
        const states = {};
        content.querySelectorAll('.ai-meta-section[data-section-id]').forEach(section => {
            const sectionId = section.dataset.sectionId;
            if (typeof sectionId !== 'string' || sectionId.length === 0) return;
            Object.defineProperty(states, sectionId, {
                configurable: true,
                enumerable: true,
                value: !section.classList.contains('collapsed'),
                writable: true
            });
        });
        return states;
    };
    let closePromise = null;
    const closeModal = () => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
            // 閉じる操作は待たせない。セクション状態は先に控え、保存は後追いにする
            // （バッジが再表示されるまでの体感が storage の往復に引きずられるため）。
            let states = {};
            try {
                states = collectSectionStates();
            } catch (error) {
                states = {};
            }
            overlay.remove();
            document.removeEventListener('keydown', handleEsc);
            try {
                await sectionStateStore.mergeAndSave(states);
            } catch (error) {
                // 保存失敗時もModalの終了処理は継続する。
            }
        })();
        return closePromise;
    };
    const handleEsc = event => {
        if (event.key === 'Escape') closeModal();
    };
    closeBtn.onclick = event => {
        event.stopPropagation();
        closeModal();
    };
    overlay.onclick = event => {
        if (event.target === overlay) closeModal();
    };
    overlay.closeModal = closeModal;
    document.addEventListener('keydown', handleEsc);

    const editingEnabled = mediaType !== 'video' &&
        (typeof modalSettings.enableMetadataEditing === 'undefined' || modalSettings.enableMetadataEditing);
    const sectionOpenSettings = {
        negative: modalSettings.sectionDefaultOpenNegative,
        genSettings: modalSettings.sectionDefaultOpenGenSettings,
        charPrompts: modalSettings.sectionDefaultOpenCharPrompts,
        charUndesired: modalSettings.sectionDefaultOpenCharUndesired,
        novelaiParams: modalSettings.sectionDefaultOpenNovelaiParams,
        rawComment: modalSettings.sectionDefaultOpenRawComment,
        workflow: modalSettings.sectionDefaultOpenWorkflow,
        other: modalSettings.sectionDefaultOpenOther
    };
    const getInitialSectionState = (sectionId, modelDefaultOpen) => {
        const configuredDefaultOpen = sectionOpenSettings[sectionId];
        const existingDefaultOpen = typeof configuredDefaultOpen === 'boolean'
            ? configuredDefaultOpen
            : modelDefaultOpen;
        return sectionStateStore.getInitialState(
            sectionId,
            existingDefaultOpen,
            loadedSectionStates
        );
    };

    const countTags = text => String(text || '').split(/[,\n]/).map(tag => tag.trim()).filter(Boolean).length;
    const readAreaText = area => area ? (area.innerText || area.textContent || '') : '';

    const appendHighlightedText = (target, text) => {
        const pattern = /(Model:\s*[^,]+|ADetailer[^:]*:\s*[^,]+|Hires\s+(?:checkpoint|Module\s+\d+|CFG\s+Scale|upscale|steps|upscaler):\s*[^,]+|Lora\s+hashes:\s*(?:"[^"]+"|\{[^}]+\}|[^,]+))/gi;
        let cursor = 0;
        let match;
        while ((match = pattern.exec(text)) !== null) {
            if (match.index > cursor) target.appendChild(document.createTextNode(text.substring(cursor, match.index)));
            const span = document.createElement('span');
            span.textContent = match[0];
            if (/^Model:/i.test(match[0])) span.style.color = '#4a9eff';
            else if (/^ADetailer/i.test(match[0])) span.style.color = '#bb86fc';
            else if (/^Hires/i.test(match[0])) span.style.color = '#03dac6';
            else span.style.color = '#ffcb2b';
            span.style.fontWeight = 'bold';
            target.appendChild(span);
            cursor = pattern.lastIndex;
        }
        if (cursor < text.length) target.appendChild(document.createTextNode(text.substring(cursor)));
    };

    const createTextArea = (text, dataFields, highlight = false, sectionEditable = true, isRaw = false, maxText = null) => {
        const area = document.createElement('div');
        area.className = 'ai-meta-text-area';
        // 元データはそのまま保持し、描画だけを上限つきの形に整える。
        // maxText はセクション全体の残り予算（子ブロックで共有する）。
        const sourceText = toDisplayText(text);
        const cap = Number.isFinite(maxText) ? Math.max(0, sourceText ? Math.min(maxText, SECTION_TEXT_RENDER_LIMIT) : 0) : SECTION_TEXT_RENDER_LIMIT;
        const displayText = buildSectionDisplayText(sourceText, cap);
        area.aiMetaSourceText = sourceText;
        // 表示が元データより短い（切り詰め／トークン省略）場合、その本文を編集
        // させると保存・コピーが欠けた文になる。上限が効いたセクションは
        // 読み取り専用にし、コピーは常に元データを返す（PR前 項目3）。
        const displayLossy = displayText !== sourceText;
        if (isRaw) area.classList.add('ai-meta-text-area-raw');
        if (highlight && displayText) appendHighlightedText(area, displayText);
        else area.textContent = displayText || 'None';
        if (!displayText) area.classList.add('empty');
        if (Array.isArray(dataFields) && dataFields.length > 0) {
            area.setAttribute('data-field', dataFields.join(','));
        }
        if (editingEnabled && sectionEditable && !displayLossy) {
            area.contentEditable = 'true';
            // 利用者が本文を書き換えた場合だけ、コピーも編集後の本文に従う。
            area.addEventListener('input', () => { area.aiMetaEdited = true; });
        }
        if (displayLossy) area.dataset.displayLimited = 'true';
        return area;
    };

    /**
     * コピー用の本文。描画用に切り詰めた DOM ではなく、保持している元文字列を返す
     * （文書2 3.3）。編集された場合だけ編集後の本文を使う。
     * @param {HTMLElement} area
     * @returns {string}
     */
    const readCopyText = area => {
        if (!area) return '';
        if (area.aiMetaEdited === true) return readAreaText(area);
        return typeof area.aiMetaSourceText === 'string' ? area.aiMetaSourceText : readAreaText(area);
    };

    const renderSection = sectionModelItem => {
        const section = document.createElement('div');
        section.className = 'ai-meta-section';
        section.dataset.sectionId = sectionModelItem.id;
        // 子ブロックが描画予算で省かれた場合でも、コピーは元テキストを返す。
        const childAreas = [];
        const defaultOpen = getInitialSectionState(
            sectionModelItem.id,
            sectionModelItem.defaultOpen
        );
        if (!defaultOpen) section.classList.add('collapsed');

        const sectionHeader = document.createElement('div');
        sectionHeader.className = 'ai-meta-section-header';
        sectionHeader.addEventListener('click', () => section.classList.toggle('collapsed'));

        const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        chevron.classList.add('ai-meta-chevron');
        chevron.setAttribute('viewBox', '0 0 12 12');
        chevron.setAttribute('width', '14');
        chevron.setAttribute('height', '14');
        chevron.setAttribute('aria-hidden', 'true');
        chevron.setAttribute('focusable', 'false');
        const chevronPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        chevronPath.setAttribute('d', 'M2 4.5 6 8l4-3.5');
        chevronPath.setAttribute('fill', 'none');
        chevronPath.setAttribute('stroke', 'currentColor');
        chevronPath.setAttribute('stroke-width', '1.5');
        chevronPath.setAttribute('stroke-linecap', 'round');
        chevronPath.setAttribute('stroke-linejoin', 'round');
        chevron.appendChild(chevronPath);
        sectionHeader.appendChild(chevron);

        const label = document.createElement('span');
        label.className = 'ai-meta-section-label';
        label.textContent = sectionModelItem.name;
        sectionHeader.appendChild(label);

        const values = sectionModelItem.children
            ? sectionModelItem.children.map(child => child.text).join('\n')
            : sectionModelItem.text;
        if (sectionModelItem.kind === 'positive' || sectionModelItem.kind === 'negative') {
            const tally = document.createElement('span');
            tally.className = 'ai-meta-section-tally';
            tally.textContent = String(countTags(values));
            sectionHeader.appendChild(tally);
        }

        const copyBtn = document.createElement('button');
        copyBtn.className = 'ai-meta-copy-btn';
        copyBtn.textContent = 'Copy';
        copyBtn.setAttribute('data-tooltip', 'Copy to clipboard');
        copyBtn.addEventListener('click', event => {
            event.stopPropagation();
            copyToClipboard(readSectionCopyText(), copyBtn);
        });
        sectionHeader.appendChild(copyBtn);

        // コピー本文は DOM ではなく保持している元テキストから組み立てる。
        // 描画予算で DOM を持たない子ブロックも全文がコピーされる（文書2 3.3）。
        const readSectionCopyText = () => {
            if (sectionModelItem.children && sectionModelItem.children.length > 0) {
                return sectionModelItem.children.map((child, index) => {
                    const area = childAreas[index];
                    return area ? readCopyText(area) : toDisplayText(child.text);
                }).join('\n');
            }
            const area = section.querySelector('.ai-meta-text-area');
            return area ? readCopyText(area) : toDisplayText(sectionModelItem.text);
        };
        section.aiMetaCopyText = readSectionCopyText;

        const body = document.createElement('div');
        body.className = 'ai-meta-section-body';
        if (sectionModelItem.children && sectionModelItem.children.length > 0) {
            // 子ブロックは 1 セクションぶんの予算を共有する。子ごとに上限を
            // 当てると、子が多いセクションで合計が上限を超えてしまう。
            let budgetLeft = SECTION_TEXT_RENDER_LIMIT;
            let hiddenBlocks = 0;
            sectionModelItem.children.forEach(child => {
                if (budgetLeft <= 0) {
                    hiddenBlocks += 1;
                    return;
                }
                const block = document.createElement('div');
                block.className = 'ai-meta-char-block';
                const childLabel = document.createElement('div');
                childLabel.className = 'ai-meta-char-label';
                childLabel.textContent = child.label;
                block.appendChild(childLabel);
                const childArea = createTextArea(
                    child.text,
                    child.dataFields,
                    false,
                    sectionModelItem.editable !== false,
                    sectionModelItem.kind === 'raw' || sectionModelItem.rawText === true,
                    budgetLeft
                );
                budgetLeft -= childArea.textContent.length;
                childAreas.push(childArea);
                block.appendChild(childArea);
                body.appendChild(block);
            });
            if (hiddenBlocks > 0) {
                const note = document.createElement('div');
                note.className = 'ai-meta-text-area empty';
                note.textContent = `[display limited: ${hiddenBlocks} block(s) not rendered — `
                    + 'use Copy or Save to get the full text]';
                body.appendChild(note);
            }
        } else {
            body.appendChild(createTextArea(
                sectionModelItem.text,
                sectionModelItem.dataFields,
                sectionModelItem.highlight,
                sectionModelItem.editable !== false,
                sectionModelItem.kind === 'raw' || sectionModelItem.rawText === true
            ));
        }
        section.appendChild(sectionHeader);
        section.appendChild(body);
        return section;
    };

    const renderGrid = rows => {
        if (!Array.isArray(rows) || rows.length === 0) return null;
        const section = document.createElement('div');
        section.className = 'ai-meta-section ai-meta-grid';
        section.dataset.sectionId = 'grid';
        if (!getInitialSectionState('grid', true)) section.classList.add('collapsed');
        const sectionHeader = document.createElement('div');
        sectionHeader.className = 'ai-meta-section-header';
        sectionHeader.addEventListener('click', () => section.classList.toggle('collapsed'));
        const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        chevron.classList.add('ai-meta-chevron');
        chevron.setAttribute('viewBox', '0 0 12 12');
        chevron.setAttribute('width', '14');
        chevron.setAttribute('height', '14');
        chevron.setAttribute('aria-hidden', 'true');
        chevron.setAttribute('focusable', 'false');
        const chevronPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        chevronPath.setAttribute('d', 'M2 4.5 6 8l4-3.5');
        chevronPath.setAttribute('fill', 'none');
        chevronPath.setAttribute('stroke', 'currentColor');
        chevronPath.setAttribute('stroke-width', '1.5');
        chevronPath.setAttribute('stroke-linecap', 'round');
        chevronPath.setAttribute('stroke-linejoin', 'round');
        chevron.appendChild(chevronPath);
        sectionHeader.appendChild(chevron);
        const label = document.createElement('span');
        label.className = 'ai-meta-section-label';
        label.textContent = 'Generation Grid';
        sectionHeader.appendChild(label);
        section.appendChild(sectionHeader);
        const body = document.createElement('div');
        body.className = 'ai-meta-section-body ai-meta-grid-body';
        rows.forEach(row => {
            if (!row || row.key == null || row.key === '' ||
                row.value == null || row.value === '') return;
            const gridRow = document.createElement('div');
            gridRow.className = 'ai-meta-grid-row';
            const key = document.createElement('span');
            key.className = 'ai-meta-grid-key';
            key.textContent = row.key;
            const value = document.createElement('span');
            value.className = 'ai-meta-grid-val';
            value.textContent = row.value;
            value.dataset.gridValue = row.value;
            gridRow.appendChild(key);
            gridRow.appendChild(value);
            body.appendChild(gridRow);
        });
        section.appendChild(body);
        return section;
    };

    let gridInserted = false;
    const negativeIndexes = sectionModel
        .map((section, index) => ({ section, index }))
        .filter(({ section }) => section.kind === 'negative' || section.id === 'charUndesired')
        .map(({ index }) => index);
    const lastNegativeIndex = negativeIndexes.length > 0
        ? negativeIndexes[negativeIndexes.length - 1]
        : -1;
    sectionModel.forEach((sectionModelItem, index) => {
        content.appendChild(renderSection(sectionModelItem));
        const shouldInsertGrid = lastNegativeIndex >= 0
            ? index === lastNegativeIndex
            : sectionModelItem.kind === 'positive';
        if (!gridInserted && shouldInsertGrid) {
            const grid = renderGrid(gridRows);
            if (grid) content.appendChild(grid);
            gridInserted = true;
        }
    });
    if (!gridInserted) {
        const grid = renderGrid(gridRows);
        if (grid) content.appendChild(grid);
    }

    let stealthBlock = null;
    if (mediaType !== 'video' && typeof imageUrl === 'string' && imageUrl.length > 0) {
        stealthBlock = createStealthSection(imageUrl, metadata);
        // 押すまでは従来どおり本文の最下部。押した時点でセクション自身が先頭へ移る。
        if (stealthBlock) content.appendChild(stealthBlock.section);
    }

    const footer = document.createElement('div');
    footer.className = 'ai-meta-modal-footer';
    if (mediaType !== 'video' && modalSettings.advancedModeEnabled && modalSettings.enableExperimentalWriting && imageUrl) {
        const writeBtn = document.createElement('button');
        writeBtn.className = 'ai-meta-copy-all-btn';
        writeBtn.textContent = 'Update & Download';
        writeBtn.style.backgroundColor = '#d32f2f';
        writeBtn.setAttribute('data-tooltip', '埋め込みメタデータを更新してダウンロード (PNG/WebP/JPEG対応、AVIFは非対応)');
        writeBtn.onclick = async event => {
            event.stopPropagation();
            const payload = {};
            content.querySelectorAll('.ai-meta-section:not(.ai-meta-grid)').forEach(section => {
                const area = section.querySelector('.ai-meta-text-area');
                if (!area) return;
                const sectionId = section.dataset.sectionId;
                const dataFields = String(area.dataset.field || '')
                    .split(',')
                    .map(field => field.trim())
                    .filter(Boolean);
                const isPositive = sectionId === 'positive' || dataFields.includes('description');
                const isNegative = sectionId === 'negative' || dataFields.some(field =>
                    field === 'negative' || field === 'negative_prompt' || field === 'negativePrompt'
                );
                const isOther = sectionId === 'genSettings' || sectionId === 'other' ||
                    dataFields.some(field => ['parameters_settings', 'other'].includes(field));
                // 書き戻しもコピーと同じ規則で読む: 編集したセクションは編集後の
                // 本文、上限で切り詰めた（読み取り専用の）セクションは元データ全文。
                // DOM をそのまま読むと、切り詰め表示がそのまま書き戻されて欠ける。
                if (isPositive) payload.positive = readCopyText(area);
                else if (isNegative) payload.negative = readCopyText(area);
                else if (isOther) payload.other = readCopyText(area);
            });
            const hasStealthData = metadata && Object.keys(metadata).some(key => key.startsWith('Stealth PNG Info'));
            const warning = hasStealthData ? '\n\n⚠ この画像にはアルファチャンネルに隠されたステルスメタデータが含まれています。\n保存後もステルスデータは残ります。' : '';
            if (!window.confirm(`編集したメタデータで画像を再保存（ダウンロード）しますか？\n※元のファイルは変更されません。${warning}`)) return;
            writeBtn.disabled = true;
            writeBtn.textContent = 'Processing...';
            try {
                const response = await browserAPI.runtime.sendMessage({ action: 'writeMetadataAndDownload', imageUrl, metadata: payload });
                if (response && response.success) showNotification('Metadata updated and download started!');
                else throw new Error(response && response.error ? response.error : 'Failed to process image');
            } catch (error) {
                showNotification('Error: ' + error.message, 'error');
            } finally {
                writeBtn.disabled = false;
                writeBtn.textContent = 'Update & Download';
            }
        };
        footer.appendChild(writeBtn);
    }

    // ComfyUI のグラフをそのまま JSON ファイルとして保存する。
    // 保存名は元の画像/動画ファイル名に合わせる（video でも同じ扱い）。
    buildComfyJsonExports(metadata, imageUrl, undefined, options?.postId).forEach(descriptor => {
        const jsonBtn = document.createElement('button');
        jsonBtn.className = 'ai-meta-copy-all-btn ai-meta-json-download-btn';
        jsonBtn.textContent = descriptor.label;
        jsonBtn.dataset.filename = descriptor.filename;
        jsonBtn.setAttribute('data-tooltip', `Save as ${descriptor.filename}`);
        jsonBtn.onclick = async event => {
            event.stopPropagation();
            jsonBtn.disabled = true;
            try {
                saveTextFileWithDownloadAttribute(descriptor.text, descriptor.filename);
                showNotification(`${descriptor.filename} saved`);
            } catch (error) {
                showNotification('Error: ' + error.message, 'error');
            } finally {
                jsonBtn.disabled = false;
            }
        };
        footer.appendChild(jsonBtn);
    });

    const copyAllBtn = document.createElement('button');
    copyAllBtn.className = 'ai-meta-copy-all-btn';
    copyAllBtn.textContent = 'Copy All Data';
    copyAllBtn.setAttribute('data-tooltip', 'Copy all metadata (raw format)');
    copyAllBtn.onclick = event => {
        event.stopPropagation();
        const text = Array.from(content.querySelectorAll('.ai-meta-section:not(.ai-meta-grid)')).map(section => {
            const label = section.querySelector('.ai-meta-section-label');
            const areas = Array.from(section.querySelectorAll('.ai-meta-text-area'));
            const payload = typeof section.aiMetaCopyText === 'function'
                ? section.aiMetaCopyText()
                : areas.map(readCopyText).join('\n');
            return `${label ? label.textContent : ''}:\n${payload}`;
        }).join('\n\n');
        copyToClipboard(text.trim(), copyAllBtn);
    };
    footer.appendChild(copyAllBtn);
    if (stealthBlock) stealthBlock.mount(footer);

    modal.appendChild(header);
    modal.appendChild(content);
    modal.appendChild(footer);
    overlay.appendChild(modal);
    initDragAndResize(modal, header);
    return overlay;
}

/**
 * モーダルのドラッグとリサイズ機能を初期化
 * @param {HTMLElement} modal - モーダル本体
 * @param {HTMLElement} header - ドラッグハンドルとなるヘッダー
 */
function initDragAndResize(modal, header) {
    let isDragging = false;
    let isResizing = false;
    let currentHandle = null;
    let startX, startY, startWidth, startHeight, startLeft, startTop;

    // リサイズハンドルの作成
    const handles = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
    handles.forEach(dir => {
        const handle = document.createElement('div');
        handle.className = `ai-meta-resize-handle ai-meta-resize-${dir}`;
        handle.dataset.dir = dir;
        modal.appendChild(handle);

        handle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            isResizing = true;
            currentHandle = dir;
            startX = e.clientX;
            startY = e.clientY;
            startWidth = modal.offsetWidth;
            startHeight = modal.offsetHeight;
            startLeft = modal.offsetLeft;
            startTop = modal.offsetTop;

            // 中央揃え解除
            modal.style.transform = 'none';
            modal.style.left = startLeft + 'px';
            modal.style.top = startTop + 'px';

            document.addEventListener('mousemove', handleMouseMove);
            document.addEventListener('mouseup', handleMouseUp);
        });
    });

    // ヘッダードラッグ
    header.addEventListener('mousedown', (e) => {
        if (e.target.tagName === 'BUTTON' || e.target.closest('button')) return;

        isDragging = true;
        startX = e.clientX;
        startY = e.clientY;
        startLeft = modal.offsetLeft;
        startTop = modal.offsetTop;

        // 中央揃え解除
        modal.style.transform = 'none';
        modal.style.left = startLeft + 'px';
        modal.style.top = startTop + 'px';

        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
        e.preventDefault();
    });

    function handleMouseMove(e) {
        if (isDragging) {
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            modal.style.left = (startLeft + dx) + 'px';
            modal.style.top = (startTop + dy) + 'px';
        } else if (isResizing) {
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            let newWidth = startWidth;
            let newHeight = startHeight;
            let newLeft = startLeft;
            let newTop = startTop;

            if (currentHandle.includes('e')) newWidth = startWidth + dx;
            if (currentHandle.includes('w')) {
                newWidth = startWidth - dx;
                newLeft = startLeft + dx;
            }
            if (currentHandle.includes('s')) newHeight = startHeight + dy;
            if (currentHandle.includes('n')) {
                newHeight = startHeight - dy;
                newTop = startTop + dy;
            }

            // 最小サイズ制約
            if (newWidth > 300) {
                modal.style.width = newWidth + 'px';
                modal.style.left = newLeft + 'px';
            }
            if (newHeight > 200) {
                modal.style.height = newHeight + 'px';
                modal.style.top = newTop + 'px';
            }
        }
    }

    function handleMouseUp() {
        if (isDragging || isResizing) {
            // 設定を保存
            saveWindowSettings(modal);
        }
        isDragging = false;
        isResizing = false;
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', handleMouseUp);
    }
}

/**
 * ウィンドウの位置とサイズを設定に保存
 * @param {HTMLElement} modal 
 */
function saveWindowSettings(modal) {
    const settingsUpdate = {
        modalWidth: modal.offsetWidth,
        modalHeight: modal.offsetHeight,
        modalX: modal.offsetLeft,
        modalY: modal.offsetTop
    };

    // グローバルなsettingsオブジェクトも更新
    Object.assign(settings, settingsUpdate);

    // Chrome Storageに保存
    if (typeof chrome !== 'undefined' && chrome.storage) {
        chrome.storage.sync.set(settingsUpdate);
    }
}

/**
 * ヘルパークリップボードコピー
 */
async function copyToClipboard(text, button) {
    try {
        await navigator.clipboard.writeText(text);
        const originalText = button.textContent;
        button.textContent = 'Copied!';
        button.classList.add('copied');
        setTimeout(() => {
            button.textContent = originalText;
            button.classList.remove('copied');
        }, 2000);
    } catch (err) {
        console.error('Failed to copy:', err);
    }
}

/**
 * 通知表示 (UI内)
 */
function showNotification(message, type = 'success') {
    const notification = document.createElement('div');
    notification.className = 'ai-meta-error-notification'; // スタイル流用
    if (type === 'success') {
        notification.style.backgroundColor = '#2ea043';
    }
    notification.textContent = message;
    document.body.appendChild(notification);
    setTimeout(() => {
        notification.style.opacity = '0';
        setTimeout(() => notification.remove(), 500);
    }, 3000);
}

/**
 * ホスト冷却の残り時間を画面に表示する。
 * 同一ページ内で同じホストの通知は一度だけ出す（冷却解除後の再冷却でも再表示しない）。
 * 表示は最大10秒で、閉じるボタンでも即座に消せる。
 * ホスト表記はスキームの有無を問わず同じものとして扱い、表示中 origin の
 * 情報があれば解除は同じ origin のときだけ行う。
 * @param {string} host
 * @param {number} retryAfterMs
 * @param {Object} [options] - { origin: 'https://example.test' }
 */
function showHostCooldownNotice(host, retryAfterMs, options) {
    const normalizedHost = typeof host === 'string' ? host.replace(/^https?:\/\//i, '') : '';
    if (!normalizedHost || !(retryAfterMs > 0) || typeof document === 'undefined' || !document.body) return;
    const memo = typeof window !== 'undefined' ? window : globalThis;
    if (!(memo.__aiMetaViewerCooldownNoticeHosts instanceof Set)) {
        memo.__aiMetaViewerCooldownNoticeHosts = new Set();
    }
    const now = Date.now();
    const maxDisplayMs = 10000;
    const id = 'ai-meta-host-cooldown-notice';
    let notice = document.getElementById(id);
    if (notice && notice._aiMetaViewerShownAt) {
        const elapsed = now - notice._aiMetaViewerShownAt;
        if (elapsed >= maxDisplayMs) {
            if (notice._aiMetaViewerTimer) clearTimeout(notice._aiMetaViewerTimer);
            if (notice.parentNode) notice.parentNode.removeChild(notice);
            notice = null;
        }
    }
    if (memo.__aiMetaViewerCooldownNoticeHosts.has(normalizedHost)) return;
    memo.__aiMetaViewerCooldownNoticeHosts.add(normalizedHost);
    const rawOrigin = options && typeof options.origin === 'string'
        ? options.origin.trim().toLowerCase()
        : '';
    const origin = rawOrigin && /^https?:\/\//i.test(rawOrigin)
        ? rawOrigin
        : (typeof host === 'string' && /^https?:\/\//i.test(host) ? host.toLowerCase() : '');
    if (!notice) {
        notice = document.createElement('div');
        notice.id = id;
        notice.className = 'ai-meta-host-cooldown-notice';
        notice.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483646;padding:8px 12px;border-radius:6px;background:#7a3e00;color:#fff;font-size:12px;box-shadow:0 2px 8px rgba(0,0,0,.35);display:flex;align-items:center;gap:8px;';
        notice._aiMetaViewerShownAt = now;
        document.body.appendChild(notice);
    } else if (!notice._aiMetaViewerShownAt) {
        notice._aiMetaViewerShownAt = now;
    }
    notice.dataset.host = normalizedHost;
    if (origin) notice.dataset.origin = origin;
    else delete notice.dataset.origin;
    const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    notice.textContent = `AI Meta Viewer: ${normalizedHost} is temporarily rate limited (retry in ${seconds}s)`;
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'ai-meta-host-cooldown-close';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', 'Dismiss');
    closeButton.style.cssText = 'padding:0 4px;border:none;background:transparent;color:#fff;font-size:14px;line-height:1;cursor:pointer;';
    closeButton.addEventListener('click', event => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        hideHostCooldownNotice(normalizedHost, origin ? { origin } : undefined);
    });
    notice.appendChild(closeButton);
    if (notice._aiMetaViewerTimer) clearTimeout(notice._aiMetaViewerTimer);
    const elapsed = Math.max(0, now - (notice._aiMetaViewerShownAt || now));
    const remainingElementMs = Math.max(0, maxDisplayMs - elapsed);
    notice._aiMetaViewerTimer = setTimeout(() => {
        if (notice.parentNode) notice.parentNode.removeChild(notice);
    }, Math.min(retryAfterMs + 1000, maxDisplayMs, remainingElementMs));
}

function hideHostCooldownNotice(host, options) {
    if (typeof document === 'undefined') return;
    const normalizedHost = typeof host === 'string' ? host.replace(/^https?:\/\//i, '') : '';
    const rawOrigin = options && typeof options.origin === 'string'
        ? options.origin.trim().toLowerCase()
        : '';
    const origin = rawOrigin && /^https?:\/\//i.test(rawOrigin)
        ? rawOrigin
        : (typeof host === 'string' && /^https?:\/\//i.test(host) ? host.toLowerCase() : '');
    const notice = document.getElementById('ai-meta-host-cooldown-notice');
    if (!notice) return;
    if (origin && notice.dataset.origin && notice.dataset.origin !== origin) return;
    if (normalizedHost && notice.dataset.host && notice.dataset.host !== normalizedHost) return;
    if (notice._aiMetaViewerTimer) clearTimeout(notice._aiMetaViewerTimer);
    if (notice.parentNode) notice.parentNode.removeChild(notice);
}

/**
 * ページ内ダウンローダー起動ボタンを作成
 * @returns {HTMLElement}
 */
function createDownloadButton() {
    const btn = document.createElement('div');
    btn.className = 'ai-meta-download-fab';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'white');
    svg.setAttribute('stroke-width', '2');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3');
    svg.appendChild(path);
    btn.appendChild(svg);
    btn.title = 'Download AI Images';

    // スタイル (JSで直接書いても良いがCSSの方が管理しやすい)
    // ここでは最低限だけ設定し、詳細はstyles.cssで
    btn.style.position = 'fixed';
    btn.style.bottom = '20px';
    btn.style.right = '20px';
    btn.style.zIndex = '2147483646'; // モーダルより下、バッジより上

    return btn;
}

/**
 * ダウンローダーモーダルを作成
 * @param {Array} images - [{url, filename, metadata}, ...]
 * @returns {HTMLElement}
 */
/**
 * ダウンローダーモーダルを作成
 * @param {Array} images - [{url, filename, metadata, isAI}, ...]
 * @param {Object} context - {pageTitle, domain}
 * @returns {HTMLElement}
 */
function createDownloaderModal(images, context) {
    const { pageTitle, domain } = context || {};
    const overlay = document.createElement('div');
    overlay.className = 'ai-meta-modal-overlay';

    const modal = document.createElement('div');
    modal.className = 'ai-meta-modal ai-meta-downloader-modal';

    // ヘッダー
    const header = document.createElement('div');
    header.className = 'ai-meta-modal-header';
    const headerTitle = document.createElement('h2');
    headerTitle.textContent = 'Select Images to Download';
    header.appendChild(headerTitle);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'ai-meta-close-btn';
    closeBtn.textContent = '×';
    header.appendChild(closeBtn);

    // フィルタ・設定エリア
    const toolbar = document.createElement('div');
    toolbar.className = 'ai-meta-downloader-toolbar';
    toolbar.style.padding = '12px 16px';
    toolbar.style.borderBottom = '1px solid #333';
    toolbar.style.display = 'flex';
    toolbar.style.justifyContent = 'space-between';
    toolbar.style.alignItems = 'center';
    toolbar.style.flexWrap = 'wrap';
    toolbar.style.gap = '10px';

    // フィルタボタン
    const filterGroup = document.createElement('div');
    filterGroup.className = 'ai-meta-filter-group';
    filterGroup.style.display = 'flex';
    filterGroup.style.gap = '8px';

    const filterAI = document.createElement('button');
    filterAI.textContent = 'AI Images Only';
    filterAI.className = 'ai-meta-filter-btn active';
    filterAI.style.padding = '4px 12px';
    filterAI.style.borderRadius = '4px';
    filterAI.style.border = '1px solid #4a9eff';
    filterAI.style.background = '#4a9eff';
    filterAI.style.color = 'white';
    filterAI.style.cursor = 'pointer';

    const filterAll = document.createElement('button');
    filterAll.textContent = 'Show All';
    filterAll.className = 'ai-meta-filter-btn';
    filterAll.style.padding = '4px 12px';
    filterAll.style.borderRadius = '4px';
    filterAll.style.border = '1px solid #555';
    filterAll.style.background = 'transparent';
    filterAll.style.color = '#aaa';
    filterAll.style.cursor = 'pointer';

    filterGroup.appendChild(filterAI);
    filterGroup.appendChild(filterAll);

    // 保存先ヒント
    const saveHint = document.createElement('div');
    saveHint.className = 'ai-meta-save-hint';
    saveHint.style.fontSize = '12px';
    saveHint.style.color = '#888';

    // 非同期で設定を読み込んでヒントを更新
    chrome.storage.sync.get({ downloaderFolderMode: 'pageTitle' }, (settings) => {
        let path = 'AI_Meta_Viewer/';
        if (settings.downloaderFolderMode === 'id_pageTitle') {
            path += '123456_Page Title (Sample)/';
        } else if (settings.downloaderFolderMode === 'pageTitle' && pageTitle) {
            path += pageTitle.replace(/[\\/:*?"<>|]/g, '_').substring(0, 20) + '.../';
        } else if (settings.downloaderFolderMode === 'domain' && domain) {
            path += domain + '/';
        }

        // 安全な要素操作に置き換え
        while (saveHint.firstChild) {
            saveHint.removeChild(saveHint.firstChild);
        }
        const textNode = document.createTextNode('Save path: ');
        const codeNode = document.createElement('code');
        codeNode.style.color = '#4a9eff';
        codeNode.textContent = path;
        saveHint.appendChild(textNode);
        saveHint.appendChild(codeNode);
    });

    toolbar.appendChild(filterGroup);
    toolbar.appendChild(saveHint);

    // コンテンツ (グリッド表示)
    const content = document.createElement('div');
    content.className = 'ai-meta-modal-content ai-meta-downloader-grid';
    content.style.display = 'grid';
    content.style.gridTemplateColumns = 'repeat(auto-fill, minmax(120px, 1fr))';
    content.style.gap = '12px';
    content.style.padding = '16px';
    content.style.maxHeight = '60vh';
    content.style.overflowY = 'auto';

    // 画像アイテム作成
    const renderImages = (onlyAI = true) => {
        while (content.firstChild) {
            content.removeChild(content.firstChild);
        }

        // 設定を読み込み (settings_loader.js が window.settings をセットしている前提)
        const settings = window.settings || { minPixelCount: 0, minImageSize: 0 };
        const minPixels = Number(settings.minPixelCount) || 0;
        const minSize = Number(settings.minImageSize) || 0;

        const targets = images.filter(img => {
            // AI画像は常に表示
            if (img.isAI) return true;

            // onlyAI モードなら非AIは除外
            if (onlyAI && !img.isAI) return false;

            // 非AI画像の場合、サイズチェックを再適用 (アダプターで拾われた小さなアイコン等を除外するため)
            if (img.type === 'image' && img.width && img.height) {
                if (img.width * img.height < minPixels) return false;
                if (img.width < minSize || img.height < minSize) return false;
            }

            return true;
        });

        targets.forEach((img, idx) => {
            const item = document.createElement('div');
            item.className = 'ai-meta-downloader-item';
            item.style.position = 'relative';
            item.style.aspectRatio = '1';
            item.style.cursor = 'pointer';
            item.style.border = '2px solid #4a9eff';
            item.style.borderRadius = '4px';
            item.style.overflow = 'hidden';
            item.dataset.selected = 'true';
            item.dataset.url = img.url;

            const thumb = document.createElement('img');
            thumb.src = img.url;
            thumb.style.width = '100%';
            thumb.style.height = '100%';
            thumb.style.objectFit = 'cover';

            // AIバッジ（グリッド内）
            if (img.isAI) {
                const aiIndicator = document.createElement('div');
                aiIndicator.textContent = 'AI';
                aiIndicator.style.position = 'absolute';
                aiIndicator.style.top = '4px';
                aiIndicator.style.right = '4px';
                aiIndicator.style.background = 'rgba(74, 158, 255, 0.9)';
                aiIndicator.style.color = 'white';
                aiIndicator.style.fontSize = '10px';
                aiIndicator.style.padding = '1px 4px';
                aiIndicator.style.borderRadius = '2px';
                aiIndicator.style.fontWeight = 'bold';
                item.appendChild(aiIndicator);
            }

            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.checked = true;
            checkbox.style.position = 'absolute';
            checkbox.style.bottom = '4px';
            checkbox.style.left = '4px';
            checkbox.style.width = '16px';
            checkbox.style.height = '16px';
            checkbox.style.accentColor = '#4a9eff';

            item.appendChild(thumb);
            item.appendChild(checkbox);

            item.addEventListener('click', (e) => {
                const isSelected = item.dataset.selected === 'true';
                if (isSelected) {
                    item.dataset.selected = 'false';
                    item.style.border = '2px solid transparent';
                    item.style.opacity = '0.4';
                    checkbox.checked = false;
                } else {
                    item.dataset.selected = 'true';
                    item.style.border = '2px solid #4a9eff';
                    item.style.opacity = '1';
                    checkbox.checked = true;
                }
                updateDownloadBtn();
            });

            content.appendChild(item);
        });
        updateDownloadBtn();
    };

    // フッター
    const footer = document.createElement('div');
    footer.className = 'ai-meta-modal-footer';
    footer.style.display = 'flex';
    footer.style.justifyContent = 'space-between';
    footer.style.alignItems = 'center';

    const stats = document.createElement('span');
    stats.style.fontSize = '13px';
    stats.style.color = '#888';

    const dlBtn = document.createElement('button');
    dlBtn.className = 'ai-meta-copy-all-btn';
    dlBtn.style.backgroundColor = '#4a9eff';
    dlBtn.style.color = '#fff';

    footer.appendChild(stats);
    footer.appendChild(dlBtn);

    const updateDownloadBtn = () => {
        const selectedItems = content.querySelectorAll('.ai-meta-downloader-item[data-selected="true"]');
        const count = selectedItems.length;
        dlBtn.textContent = `Download Selected (${count})`;
        dlBtn.disabled = count === 0;
        dlBtn.style.opacity = count === 0 ? '0.5' : '1';
        stats.textContent = `Selected: ${count} / Total on page: ${images.length}`;
    };

    // フィルタ切り替えイベント
    filterAI.onclick = () => {
        filterAI.style.background = '#4a9eff';
        filterAI.style.color = 'white';
        filterAI.style.border = '1px solid #4a9eff';
        filterAll.style.background = 'transparent';
        filterAll.style.color = '#aaa';
        filterAll.style.border = '1px solid #555';
        renderImages(true);
    };

    filterAll.onclick = () => {
        filterAll.style.background = '#4a9eff';
        filterAll.style.color = 'white';
        filterAll.style.border = '1px solid #4a9eff';
        filterAI.style.background = 'transparent';
        filterAI.style.color = '#aaa';
        filterAI.style.border = '1px solid #555';
        renderImages(false);
    };

    dlBtn.onclick = () => {
        const selectedItems = content.querySelectorAll('.ai-meta-downloader-item[data-selected="true"]');
        const targets = Array.from(selectedItems).map(item => {
            const url = item.dataset.url;
            const originalData = images.find(img => img.url === url);
            return {
                url: url,
                filename: originalData ? originalData.filename : 'image.png'
            };
        });

        if (targets.length > 0) {
            dlBtn.disabled = true;
            dlBtn.textContent = 'Processing...';

            chrome.runtime.sendMessage({
                action: 'downloadImages',
                images: targets,
                context: { pageTitle, domain } // フォルダ名決定のため
            }, (response) => {
                if (response && response.success) {
                    dlBtn.textContent = 'Downloads Started!';
                    setTimeout(close, 1500);
                } else {
                    alert('Download failed: ' + (response ? response.error : 'Unknown error'));
                    updateDownloadBtn();
                }
            });
        }
    };

    // 初期化
    renderImages(true); // AI画像のみをデフォルト

    modal.appendChild(header);
    modal.appendChild(toolbar);
    modal.appendChild(content);
    modal.appendChild(footer);
    overlay.appendChild(modal);

    // 閉じる処理
    const close = () => {
        if (overlay.parentNode) {
            document.body.removeChild(overlay);
            document.body.style.overflow = '';
        }
    };

    closeBtn.onclick = close;
    overlay.onclick = (e) => { if (e.target === overlay) close(); };

    document.body.style.overflow = 'hidden';
    return overlay;
}

/**
 * 汎用的なsafetensorsリンクを監視
 */
let safetensorsObserver = null; // グローバル変数でObserverを管理

function observeGenericSafetensorsLinks() {
    // 既にObserverが作成されている場合は何もしない
    if (safetensorsObserver) {
        debugLog('[AI Meta Viewer] Safetensors observer already exists, skipping');
        return;
    }

    debugLog('[AI Meta Viewer] Starting generic safetensors link observation');

    // 既存のsafetensorsリンクをチェック
    const checkExistingLinks = () => {
        const safetensorsLinks = document.querySelectorAll('a[href*=".safetensors"]');
        safetensorsLinks.forEach(link => {
            if (!processedImages.has(link)) {
                debugLog('[AI Meta Viewer] Found safetensors link:', link.href);
                checkMetadataForElement(link);
            }
        });
    };

    // 初回チェック
    checkExistingLinks();

    // ページ読み込み完了後に再度チェック（遅延実行）
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            setTimeout(() => {
                debugLog('[AI Meta Viewer] DOMContentLoaded - rechecking safetensors links');
                checkExistingLinks();
            }, 500);
        });
    } else {
        // ページが既に読み込まれている場合
        setTimeout(() => {
            debugLog('[AI Meta Viewer] Delayed recheck - safetensors links');
            checkExistingLinks();
        }, 1000);
    }

    // 新しく追加されるsafetensorsリンクを監視
    let debounceTimer = null;
    safetensorsObserver = new MutationObserver((mutations) => {
        // ノードの追加・削除の監視 (URLチェックは setInterval 側に任せる)
        mutations.forEach((mutation) => {
            if (mutation.addedNodes.length > 0) {
                mutation.addedNodes.forEach((node) => {
                    if (node.nodeType === Node.ELEMENT_NODE) {
                        const links = [];
                        if (node.tagName === 'A' && node.href && node.href.includes('.safetensors')) links.push(node);
                        const innerLinks = node.querySelectorAll?.('a[href*=".safetensors"]');
                        if (innerLinks) innerLinks.forEach(l => links.push(l));

                        links.forEach(link => {
                            if (!processedImages.has(link)) {
                                debugLog('[AI Meta Viewer] New link added to DOM:', link.href);
                                checkMetadataForElement(link);
                            }
                        });
                    }
                });
            }

            if (mutation.removedNodes.length > 0) {
                mutation.removedNodes.forEach((node) => {
                    if (node.nodeType === Node.ELEMENT_NODE) {
                        const links = [];
                        if (node.tagName === 'A' && node.href && node.href.includes('.safetensors')) links.push(node);
                        const innerLinks = node.querySelectorAll?.('a[href*=".safetensors"]');
                        if (innerLinks) innerLinks.forEach(l => links.push(l));
                        links.forEach(link => processedImages.delete(link));
                    }
                });
            }
        });

        // デバウンス処理（safetensorsリンクの再チェック用）
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            checkExistingLinks();
        }, 500);
    });

    if (!document.body) {
        debugLog('[AI Meta Viewer] document.body not found, waiting for DOMContentLoaded to start safetensors observer');
        document.addEventListener('DOMContentLoaded', () => {
            if (!document.body) return; // R5: DOMContentLoaded後もbodyがない場合（リダイレクトページ等）は中断
            safetensorsObserver.observe(document.body, { childList: true, subtree: true });
            debugLog('[AI Meta Viewer] Generic safetensors link observer started (deferred)');
        }, { once: true });
        return;
    }

    safetensorsObserver.observe(document.body, {
        childList: true,
        subtree: true
    });

    debugLog('[AI Meta Viewer] Generic safetensors link observer started');
}

async function checkMetadataForElement(el) {
    // 拡張機能のコンテキストが無効化されている場合は処理を停止
    if (!isExtensionContextValid()) {
        // すでに読み込まれている設定があればデバッグログを表示
        if (window.settings && window.settings.debugMode) {
            debugLog({ category: 'message', phase: 'content', errorType: 'unknown', retryable: false });
        }
        return;
    }

    if (processedImages.has(el)) {
        const data = processedImages.get(el);
        if (data) return; // 既に処理済み
    }

    // 抽出対象URLの特定
    let url = null;
    if (el.tagName === 'A') {
        url = el.href;
        // ローカルファイルテスト時の相対パス解決
        if (window.location.protocol === 'file:' && document.title.includes('Civitai')) {
            const href = el.getAttribute('href');
            if (href && href.startsWith('/')) {
                url = 'https://civitai.com' + href;
            }
        }
    } else {
        return;
    }

    if (!url) return;
    if (isVideoMetadataUrl(url)) return;

    // 処理済みフラグを一時的に立てる
    processedImages.set(el, { processing: true });

    try {
        const response = await sendMessageToBrave({
            action: 'fetchImageMetadata',
            imageUrl: url
        });

        // 分類・バッジ化はバッジ側の共通規則に任せる（応答の fullFetch も
        // そのまま渡る）。
        const applied = applyMetadataResultToBadge(el, response, { originalUrl: url });
        const responseState = applied.state;
        // resolved はバッジ付与、confirmed-empty は除去までヘルパーが済ませる。
        if (responseState !== 'resolved' && responseState !== 'confirmed-empty') {
            // failure/unresolvedはempty処理へ降格させず、再解析可能にする。
            logContentAnalysisFailure(response && typeof response === 'object'
                ? { ...response, success: false, analysisState: responseState }
                : { success: false, analysisState: responseState, diagnostics: { category: 'response-contract', phase: 'content' } });
            processedImages.delete(el);
        }
    } catch (e) {
        // 切断系は通常の診断ログへ出さず、markerだけを解除して再解析可能にする。
        if (!isTransientExtensionContextError(e)) {
            logContentAnalysisFailure({
                success: false,
                diagnostics: {
                    category: 'message',
                    phase: 'content',
                    errorType: 'unknown'
                }
            });
        }
        processedImages.delete(el);
    }
}

/**
 * 直接表示画像の処理
 */
function handleDirectImageView() {
    debugLog('[AI Meta Viewer] handleDirectImageView() called');
    if (!document.body) {
        debugLog('[AI Meta Viewer] No document.body, returning');
        return;
    }

    const img = document.querySelector('img');
    if (!img) {
        debugLog('[AI Meta Viewer] No img element found');
        return;
    }

    debugLog('[AI Meta Viewer] Found img element:', img.currentSrc || img.src);

    // スタイル調整
    document.body.style.backgroundColor = '#0e0e0e';
    document.body.style.display = 'flex';
    document.body.style.justifyContent = 'center';
    document.body.style.alignItems = 'center';
    document.body.style.minHeight = '100vh';
    document.body.style.margin = '0';

    img.style.maxWidth = '100%';
    img.style.height = 'auto';
    img.style.boxShadow = '0 0 20px rgba(0,0,0,0.5)';

    debugLog('[AI Meta Viewer] Calling checkImageMetadata()');
    checkImageMetadata(img);
}

// moved from content.js: video observation (lazy UI module)
function refreshVideoElement(element, reobserve = false) {
    const oldSource = videoSelectedSources.get(element);
    const newSource = getVideoMetadataSource(element);
    if (oldSource === newSource) {
        if (reobserve && newSource && element.isConnected) {
            videoMetadataIntersectionObserver?.unobserve(element);
            videoMetadataIntersectionObserver?.observe(element);
        }
        return;
    }

    if (oldSource) {
        cancelVideoElement(element);
        videoAnalyzedSources.delete(element);
        if (typeof clearImageAnalysisFailure === 'function') {
            clearImageAnalysisFailure(element, getVideoAnalysisFailureIdentity(oldSource), '');
        }
        const badge = processedImages.get(element)?.badge;
        if (badge?._mediaType === 'video' || element.tagName === 'IMG') removeBadge(element);
        processedImages.delete(element);
    }
    if (newSource) videoSelectedSources.set(element, newSource);
    else videoSelectedSources.delete(element);

    if (element.tagName === 'IMG') {
        if (newSource) {
            viewportAnalysisQueue.cancel(element, 'video-linked-thumbnail');
            if (processedImages.get(element)?.badge?._mediaType === 'image') removeBadge(element);
            processedImages.delete(element);
        } else if (oldSource && element.isConnected) {
            // Re-enter the existing image viewport observer after a link stops targeting video.
            viewportAnalysisQueue.observer?.unobserve(element);
            viewportAnalysisQueue.observer?.observe(element);
        }
    }

    if (reobserve && newSource && element.isConnected) {
        videoMetadataIntersectionObserver?.unobserve(element);
        videoMetadataIntersectionObserver?.observe(element);
    } else if (reobserve && element.tagName === 'IMG' && !newSource) {
        videoMetadataIntersectionObserver?.unobserve(element);
        observedVideoElements.delete(element);
    }
}

function enqueueVideoAnalysis(element) {
    refreshVideoElement(element);
    const url = videoSelectedSources.get(element);
    // 署名は再発行で変わるので、解析済み判定は投稿の同一性（md5）で行う。
    if (!url || videoAnalyzedSources.get(element) === videoSourceKey(url) || !element.isConnected) return;
    if (isVideoAnalysisSuppressed(element, url)) return;
    pendingVideoAnalyses.set(element, { url });
    drainVideoAnalyses();
}

function drainVideoAnalyses() {
    for (const [element, entry] of pendingVideoAnalyses) {
        // 署名は再発行で変わる。開始前の再署名でキューを捨てないよう、
        // 有効性も URL の同一性キーで判定する。
        if (!element.isConnected ||
            videoSourceKey(videoSelectedSources.get(element)) !== videoSourceKey(entry.url) ||
            videoAnalyzedSources.get(element) === videoSourceKey(entry.url)) {
            pendingVideoAnalyses.delete(element);
        }
    }
    while (runningVideoAnalyses.size < VIDEO_ANALYSIS_MAX_CONCURRENT) {
        const candidates = Array.from(pendingVideoAnalyses.entries())
            .filter(([element, entry]) => !runningVideoAnalyses.has(element) && element.isConnected &&
                videoSourceKey(videoSelectedSources.get(element)) === videoSourceKey(entry.url) &&
                videoAnalyzedSources.get(element) !== videoSourceKey(entry.url))
            .sort(([a], [b]) => distanceFromViewportCenter(a) - distanceFromViewportCenter(b));
        if (candidates.length === 0) return;
        const [element, entry] = candidates[0];
        pendingVideoAnalyses.delete(element);
        runVideoAnalysis(element, entry.url);
    }
}

/**
 * 動画の取得候補。アダプターが複数返す場合（サムネイルから拡張子が分からない等）は
 * 失敗したときだけ次を試す。取得順は最大 3 件に制限する。
 * @param {Element} element
 * @param {string} url - 第一候補（videoSelectedSources の値）
 * @returns {string[]}
 */
function videoAnalysisCandidates(element, url) {
    const list = typeof getAdapterVideoCandidates === 'function'
        ? getAdapterVideoCandidates(element)
        : [];
    const candidates = Array.isArray(list)
        ? list.filter(value => typeof value === 'string' && value)
        : [];
    if (url && !candidates.includes(url)) candidates.unshift(url);
    return candidates.slice(0, 3);
}

/**
 * 動画解析の診断ログ（デバッグログ有効時のみ。既存の debugLog は既知フィールドしか
 * 通さないため、コンソールへ直接出す）。
 * @param {string} message
 * @param {Object} detail
 */
function getRequestPacingHint(url) {
    try {
        return typeof getAdapterPacingHintForUrl === 'function'
            ? Math.max(0, Number(getAdapterPacingHintForUrl(url)) || 0)
            : 0;
    } catch (_) {
        return 0;
    }
}

function videoDebug(message, detail) {
    try {
        if (!window.settings || window.settings.debugMode !== true) return;
        console.log(`[AI Meta Viewer] video ${message}`, detail || {});
    } catch (error) {
        // ログ失敗は解析に影響させない。
    }
}

/**
 * 動画 URL の同一性キー。署名クエリは再発行で変わるため、パスの md5 で比較する。
 * md5 が取れない URL はクエリを落としたパスを使う。
 * @param {string} value
 * @returns {string}
 */
function videoSourceKey(value) {
    const text = String(value || '');
    if (!text) return '';
    const md5 = text.match(/[0-9a-f]{32}/i);
    if (md5) return md5[0].toLowerCase();
    // クエリで動画が切り替わる URL（`/play.mp4?id=1`）があるため、クエリは
    // 落とさない。再発行で変わる署名だけを取り除く。
    let parsed;
    try {
        parsed = new URL(text);
    } catch (error) {
        return text;
    }
    // 署名と特定できる名前は値に関係なく落とす。
    const signatureName = /^(?:expires?|policy|key-pair-id|signature|sig|hdnts|x-amz-.+|x-goog-.+|response-content-.+)$/i;
    // 汎用名は動画を選ぶパラメータにも使われる。`key` / `token` / `hash` は
    // 動画 ID として使われ得るので既定では残し、署名と確認できた名前だけを
    // 落とす（有効期限の形・サイト固有の署名名）。
    const ambiguousName = /^(?:e|exp|expiry|t|ts|time|timestamp|m|s|st|auth|auth_key|access_token)$/i;
    const expiryValue = /^\d{10,13}$/;
    const signatureValue = /^(?:[0-9a-f]{32,}|[A-Za-z0-9+/=_.~-]{24,})$/i;
    for (const name of [...parsed.searchParams.keys()]) {
        const value = parsed.searchParams.get(name) || '';
        if (signatureName.test(name)) {
            parsed.searchParams.delete(name);
            continue;
        }
        if (!ambiguousName.test(name)) continue;
        if (expiryValue.test(value) || signatureValue.test(value)) parsed.searchParams.delete(name);
    }
    parsed.hash = '';
    return parsed.toString();
}

/**
 * 動画の解析中バッジを出す。画像側の状態（imageAnalyzingBadgeStates）とは
 * 別に持つ（動画は取得に時間がかかり、画像の解析とは経路が違う）。
 * @param {Element} element
 * @returns {Object|null}
 */
function showVideoAnalyzingBadge(element) {
    if (typeof addAnalyzingBadge !== 'function') return null;
    if (window.settings && window.settings.showAnalyzingBadge === false) return null;
    if (typeof imageAnalyzingBadgeStates !== 'undefined' && imageAnalyzingBadgeStates.has(element)) return null;
    try {
        return addAnalyzingBadge(element);
    } catch (error) {
        return null;
    }
}

function hashVideoFailureIdentity(value) {
    const text = String(value || '');
    if (typeof getSafeUrlId === 'function') {
        return `${getSafeUrlId('v1:' + text)}${getSafeUrlId('v2:' + text)}`;
    }
    let hashA = 2166136261;
    let hashB = 0x9e3779b9;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        hashA = Math.imul(hashA ^ code, 16777619);
        hashB = Math.imul(hashB ^ code, 2246822519);
    }
    return `${(hashA >>> 0).toString(16).padStart(8, '0')}${(hashB >>> 0).toString(16).padStart(8, '0')}`;
}

function getVideoAnalysisFailureIdentity(url) {
    return 'video:' + hashVideoFailureIdentity(videoSourceKey(url));
}

function clearVideoAnalysisFailure(element, url) {
    if (typeof clearImageAnalysisFailure === 'function') {
        clearImageAnalysisFailure(element, getVideoAnalysisFailureIdentity(url), '');
    }
}

function isVideoAnalysisSuppressed(element, url, now = Date.now()) {
    if (typeof getImageAnalysisRetryDecision !== 'function') return false;
    return getImageAnalysisRetryDecision(element, getVideoAnalysisFailureIdentity(url), now, '').suppressed;
}

function applyVideoHostCooldown(element, url, response, now = Date.now()) {
    if (!response || (response.hostCooldown !== true && response.deferred !== true)) return false;
    if (typeof getImageAnalysisFailureOptions === 'function' && typeof recordImageAnalysisFailure === 'function') {
        const options = getImageAnalysisFailureOptions(response, now);
        if (options && options.hostCooldownUntil > 0) {
            recordImageAnalysisFailure(element, getVideoAnalysisFailureIdentity(url), now, {
                ...options,
                targetKey: '',
            });
        }
    }
    return true;
}

async function runVideoAnalysis(element, url) {
    if (!isExtensionContextValid()) return;
    if (isVideoAnalysisSuppressed(element, url)) return;
    const state = { url, cancelled: false };
    activeVideoAnalysisStates.set(element, state);
    runningVideoAnalyses.add(element);
    if (typeof rememberAdapterVideoPacingOrigins === 'function') {
        rememberAdapterVideoPacingOrigins(element);
    }
    const candidates = videoAnalysisCandidates(element, url);
    const cooledHostOrigins = new Set();
    videoDebug('analysis start', { tag: element.tagName, candidates: candidates.length });
    // 動画の取得は数秒かかることがある。何も出ないと反応が無いように見えるため、
    // 解析中は画像と同じ Analyzing を出す。
    const analyzingBadge = showVideoAnalyzingBadge(element);
    try {
        for (const [candidateIndex, candidate] of candidates.entries()) {
            const candidateOrigin = (() => {
                try { return new URL(candidate).origin.toLowerCase(); } catch (_) { return ''; }
            })();
            if (candidateOrigin && cooledHostOrigins.has(candidateOrigin)) continue;
            const pacingHint = getRequestPacingHint(candidate);
            const response = await sendMessageToBrave({
                action: 'fetchVideoMetadata',
                videoUrl: candidate,
                ...(pacingHint > 0 ? { requestIntervalMs: pacingHint } : {}),
            });
            const currentSource = getVideoMetadataSource(element);
            const sourceSame = videoSourceKey(currentSource) === videoSourceKey(url);
            if (state.cancelled || activeVideoAnalysisStates.get(element) !== state ||
                !element.isConnected || !sourceSame) {
                videoDebug('analysis skipped', {
                    cancelled: state.cancelled,
                    sameState: activeVideoAnalysisStates.get(element) === state,
                    connected: element.isConnected,
                    sourceSame,
                });
                return;
            }

            if (applyVideoHostCooldown(element, url, response)) {
                videoDebug('analysis deferred', {
                    retryAfterMs: Number.isFinite(response?.retryAfterMs) ? response.retryAfterMs : 0,
                });
                if (candidateOrigin) cooledHostOrigins.add(candidateOrigin);
                continue;
            }
            const responseState = classifyMetadataResponse(response);
            if (responseState === 'resolved') {
                videoDebug('analysis resolved', {
                    keys: Object.keys(response.metadata || {}).length,
                    fullFetch: response?.fullFetch === true,
                });
                const applied = applyMetadataResultToBadge(element, response, {
                    originalUrl: candidate,
                    mediaType: 'video',
                });
                if (applied.added === true) {
                    videoAnalyzedSources.set(element, videoSourceKey(url));
                }
                clearVideoAnalysisFailure(element, url);
                return;
            }
            if (response?.analysisState === 'confirmed-empty' && response.success === true) {
                // ファイルは存在する（メタデータが無いだけ）。別候補は試さない。
                videoDebug('analysis empty', { attempt: candidateIndex + 1 });
                videoAnalyzedSources.set(element, videoSourceKey(url));
                clearVideoAnalysisFailure(element, url);
                if (processedImages.get(element)?.badge?._mediaType === 'video') removeBadge(element);
                return;
            }
            // 取得失敗（404 等）のときだけ次の候補へ進む。
            if (candidateIndex === candidates.length - 1) {
                videoDebug('analysis failed', {
                    analysisState: response?.analysisState || null,
                    success: response?.success === true,
                    reason: typeof response?.reason === 'string' ? response.reason : null,
                });
                logContentAnalysisFailure(response && typeof response === 'object'
                    ? { ...response, success: false, analysisState: response?.analysisState || 'unresolved' }
                    : { success: false, analysisState: 'unresolved', diagnostics: { category: 'response-contract', phase: 'content' } });
            }
        }
    } catch (error) {
        if (!isTransientExtensionContextError(error)) {
            logContentAnalysisFailure({
                success: false,
                analysisState: 'unresolved',
                diagnostics: { category: 'message', phase: 'content', errorType: 'unknown' }
            });
        }
    } finally {
        if (analyzingBadge) {
            try { removeAnalyzingBadge(analyzingBadge); } catch (error) { /* ignore */ }
        }
        if (activeVideoAnalysisStates.get(element) === state) activeVideoAnalysisStates.delete(element);
        runningVideoAnalyses.delete(element);
        drainVideoAnalyses();
    }
}

function collectVideoElements(rootNode, output = new Set()) {
    if (!rootNode || rootNode.nodeType !== Node.ELEMENT_NODE) return output;
    if (rootNode.tagName === 'VIDEO') output.add(rootNode);
    if (rootNode.tagName === 'SOURCE') {
        const parentVideo = rootNode.closest('video');
        if (parentVideo) output.add(parentVideo);
    }
    if (rootNode.tagName === 'IMG' && isVideoLinkedThumbnail(rootNode)) output.add(rootNode);
    rootNode.querySelectorAll?.('video, img').forEach(element => {
        if (element.tagName === 'VIDEO' || isVideoLinkedThumbnail(element)) output.add(element);
    });
    return output;
}

/**
 * DOM から取り除かれた動画要素を後始末する。
 * 親の付け替えで文書に残っている要素は状態を保つ。
 * @param {Node} node
 */
function cleanupRemovedVideoNode(node) {
    for (const element of collectVideoElements(node)) {
        if (element.isConnected === true) continue;
        cleanupVideoElement(element);
    }
}

function observeVideoCandidate(element) {
    if (!element || !['VIDEO', 'IMG'].includes(element.tagName)) return;
    if (element.tagName === 'IMG' && !isVideoLinkedThumbnail(element) && !videoSelectedSources.has(element)) return;
    const wasObserved = observedVideoElements.has(element);
    refreshVideoElement(element, wasObserved);
    if (element.tagName === 'IMG' && !videoSelectedSources.has(element)) {
        videoMetadataIntersectionObserver?.unobserve(element);
        observedVideoElements.delete(element);
        return;
    }
    if (!observedVideoElements.has(element)) {
        observedVideoElements.add(element);
        videoMetadataIntersectionObserver?.observe(element);
    }
}

function observeVideoMetadata() {
    if (typeof IntersectionObserver === 'undefined' || typeof MutationObserver === 'undefined') return;
    if (!videoMetadataIntersectionObserver) {
        videoMetadataIntersectionObserver = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const element = entry.target;
                refreshVideoElement(element);
                if (entry.isIntersecting) enqueueVideoAnalysis(element);
                else {
                    pendingVideoAnalyses.delete(element);
                    cancelVideoElement(element);
                }
            }
        }, { rootMargin: '100px' });
    }

    const discover = rootNode => {
        if (rootNode?.tagName === 'A') {
            rootNode.querySelectorAll?.('img').forEach(img => {
                if (isVideoLinkedThumbnail(img) || videoSelectedSources.has(img)) observeVideoCandidate(img);
            });
        }
        for (const element of collectVideoElements(rootNode)) observeVideoCandidate(element);
    };
    discover(document.documentElement);

    if (!videoMetadataMutationObserver && document.documentElement) {
        videoMetadataMutationObserver = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                if (mutation.type === 'attributes') {
                    const target = mutation.target;
                    if (target.tagName === 'VIDEO' || target.tagName === 'IMG' || target.tagName === 'A') {
                        if (target.tagName === 'VIDEO' || target.tagName === 'IMG') {
                            refreshVideoElement(target, true);
                            observeVideoCandidate(target);
                        }
                        discover(target);
                    } else if (target.tagName === 'SOURCE') {
                        const video = target.closest('video');
                        if (video) {
                            refreshVideoElement(video, true);
                            observeVideoCandidate(video);
                        }
                    }
                }
                for (const node of mutation.addedNodes || []) discover(node);
                for (const node of mutation.removedNodes || []) cleanupRemovedVideoNode(node);
                if (mutation.type === 'childList') {
                    const target = mutation.target?.nodeType === Node.ELEMENT_NODE
                        ? mutation.target
                        : mutation.target?.parentElement;
                    const video = target?.tagName === 'VIDEO' ? target : target?.closest?.('video');
                    if (video) {
                        refreshVideoElement(video, true);
                        observeVideoCandidate(video);
                    }
                }
            }
        });
        videoMetadataMutationObserver.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['src', 'href', 'srcset', 'type']
        });
    }

    if (!videoMediaEventsRegistered) {
        const refreshFromMediaEvent = event => {
            const target = event.target;
            const video = target?.tagName === 'VIDEO' ? target : target?.closest?.('video');
            if (video) {
                refreshVideoElement(video, true);
                observeVideoCandidate(video);
            }
        };
        for (const eventName of ['loadstart', 'loadedmetadata', 'emptied', 'error']) {
            document.addEventListener(eventName, refreshFromMediaEvent, true);
        }
        videoMediaEventsRegistered = true;
    }
}


// 既存の classic script 利用箇所との互換エクスポート。
// ready フラグは ui.js の初期化が最後まで完了した後だけ立てる。
window.createBadge = createBadge;
window.updateBadge = updateBadge;
window.createModal = createModal;
window.createDownloaderModal = createDownloaderModal;
window.detectGenerator = detectGenerator;
window.buildSections = buildSections;
window.attributionLabel = attributionLabel;
window.buildGrid = buildGrid;
// 文書2 の描画上限。値を1か所に定義し、テストから参照できる形にする。
window.AI_META_RENDER_LIMITS = Object.freeze({
    sectionText: SECTION_TEXT_RENDER_LIMIT,
    longToken: LONG_TOKEN_RENDER_LIMIT,
    longTokenHead: LONG_TOKEN_HEAD,
    longTokenTail: LONG_TOKEN_TAIL,
});
window.buildSectionDisplayText = buildSectionDisplayText;
window.limitSectionText = limitSectionText;
window.elideLongTokens = elideLongTokens;
window.buildComfyJsonExports = buildComfyJsonExports;
window.exportFileStem = exportFileStem;
window.describeExportSite = describeExportSite;
window.saveTextFileWithDownloadAttribute = saveTextFileWithDownloadAttribute;
window.createStealthSection = createStealthSection;
window.observeVideoMetadata = observeVideoMetadata;
window.observeVideoCandidate = observeVideoCandidate;
window.enqueueVideoAnalysis = enqueueVideoAnalysis;
window.observeGenericSafetensorsLinks = observeGenericSafetensorsLinks;
window.showHostCooldownNotice = showHostCooldownNotice;
window.hideHostCooldownNotice = hideHostCooldownNotice;
window.handleDirectImageView = handleDirectImageView;
window.checkMetadataForElement = checkMetadataForElement;
window.showErrorNotification = showErrorNotification;
window.sectionStateStore = sectionStateStore;
window.__aiMetaViewerUiModuleReady = true;
})();
