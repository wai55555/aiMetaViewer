# ComfyUI の pos/neg 抽出規則（prompt-extract-library 由来）

ComfyUI メタデータのプロンプト帰属規則。上位仕様（ライブラリ）の決定 D-A1〜D-A7
と、その実装定義・追補・最終決定を取り込み、ビューア向けの表示規則として固定した
もの。優先順位は **最終決定 > 後の追補 > 前の追補 > 実装定義 > 決定本文**。

- 変換原則: ライブラリの「未抽出にする」規則は、ビューアでは「隠さず格下げ表示
  （Unconnected／帰属不明／注記）」に変換する。「連結して1本にする」規則はそのまま
  取り込む。
- 負ケース: すべて `summarize()` の内側の規則なので、ComfyUI メタデータを持たない
  画像には追加コストが無い。

## 決定

| ID | 決定 |
| --- | --- |
| D-A1 | CR Combine Prompt／CR Text Concatenate は、解決できたパーツを連結して1本で表示し、欠けがあれば `(incomplete)` を付ける。空パーツの区切りは表示で厳密にしない。 |
| D-A2 | ConditioningConcat／ConditioningCombine／ImpactConcatConditionings は、同一役割で全入力が解決できた場合のみ入力順に区切りなしで連結する。空エンコーダは空として連結する。未解決入力や役割混在は部品列挙＋`(parts)` に格下げする。ゼロ化入力は欠けとして扱い、ゼロ化本文は既存どおり Unconnected へ回す。 |
| D-A3 | 役割が決められないテキストは positive に入れず、帰属不明／Unconnected へ格下げする。guider 鎖の既定 positive は現行範囲を維持する（BasicGuider 限定に戻さない）。 |
| D-A4 | 複数アンカーの一致規則は取り込まない。サンプラーが複数あり結果が相違する場合だけ、ラベルにサンプラー識別（`型名 #ノードID`）を付ける。 |
| D-A5 | parameters フォールバックは現行の優先順位（グラフ→記録→素のプロンプト→parameters）を維持し、併記しない。「弱いグラフ本文」の判定基準は新設しない。 |
| D-A6 | DPRandomGenerator はテンプレートであり生成文ではない。positive 等に使わず、帰属不明側に `DPRandomGenerator (template)` として本文付きで残す。型判定は完全一致のみ。 |
| D-A7 | 複数フィールドエンコーダ（text_g／text_l 等）の改行連結表示は維持する（格下げしない）。 |

## 実装定義（要旨）

### 注記

- 注記はエントリの `label` 末尾に英語で付ける。文言は `incomplete` / `parts` /
  `template` の 3 語に固定し、`(incomplete, parts, template)` の順・重複なしで
  1 つの括弧に合成する。既存の `(ConditioningZeroOut)` マーカーは保持する。
- 注記は `text` に混ぜない（コピー対象に含めない）。重複除去キーは label＋text
  なので、注記の有無で別エントリになる（意図した挙動）。
- 全パーツ／全入力が欠けた場合は連結エントリを作らない（テンプレート本文の別
  エントリは残す）。

### D-A1 補足

- パーツの入力キー・区切り・順序は一次資料で裏取りしたものだけを解決器表に載せる
  （下表）。裏取りできないノードは追加しない。
- パーツ集合は「キーとして存在するスロット」全て。接続があるスロットと空リテラル
  のスロットは欠けとして数え、キー自体が無い任意スロットは欠けに数えない。
- 空白のみのパーツは欠け。区切りが空文字に解決された場合は空区切りとして扱い、
  欠けにしない。区切り入力自体が解決できない場合は欠け（`(incomplete)`）として
  区切りなしで連結する。
- CR ノードがサンプラー未接続の場合は、既存の Unconnected 収集に連結結果＋注記で
  乗せる（生成アンカーがあるグラフでのみ）。

### D-A2 補足

- 入力順はノード定義の入力名順（下表）。区切りは入れない。
- 役割は下流ポートの継承で決める。ゼロ化入力が混ざる場合は部品列挙＋`(parts)`。
- 未登録の条件付け中継は従来の汎用辿りを維持し、順序を推測しない。

### D-A4 補足

- 相違判定は pos／neg ペア単位。どちらか一方でも相違すれば両方向にラベルを付ける。
- ラベルはサンプラーの型名＋ノードID（`_meta.title` は読まない）。注記は保持する。
- 一致する場合は従来どおり 1 件に畳む。

### D-A6 補足

- 型判定は `class_type === 'DPRandomGenerator'` の完全一致のみ。派生型は対象外。
- 本文取得は `text` / `prompt` / `string` のリテラル（汎用テキストの語彙）。取得
  できない場合は label のみの注記エントリとする。
- 連結・結合の中に混ざる場合はそのパーツ／入力を欠けとして扱い、`template` を
  注記に含める。

### 入力スロットの状態

- 入力は `linked`（接続あり）／`unconnected`（スロットは在るが未接続）／
  `absent`（入力そのものが無い）の三状態で判定する。接続は正規化した inbound
  索引（リンク名の大小を無視、graph ごとに 1 回だけ構築）で引き、API 形式の
  配列入力も同じ状態に畳む。
- workflow（UI）形式の `link: null` は `unconnected` として数える。API 形式と
  表示が揃う。
- 結合ノードの必須入力が `absent`／`unconnected` の場合は未解決として部品列挙
  へ格下げする（片側欠けを連結結果にしない）。

### 区切りの三状態

- 入力が無い → ノード既定の区切り（`CR Combine Prompt` は `,`、
  `CR Text Concatenate` は空文字）。
- 空文字に解決（空リテラル・空の値ノード） → 空区切り。欠けにしない。
- 解決できない（リンク先が無い・テンプレート） → 欠け。区切りなしで連結し
  `(incomplete)` を付ける。workflow 形式で区切りがリンク接続の場合はリンク先を
  読む。

### 空白の扱い

- パーツ本文と区切りは、リテラル・値ノード（`PrimitiveString` 等）のどちらでも
  境界の空白を保つ（連結時に trim しない）。表示段で前後 trim する。

### メモ化と注記

- メモには「そのノードの解決で増えた注記」だけを残す（解決前後の差）。共有
  ノード経由で無関係な本文に注記が付かない。
- 外側の連結・部品列挙は、内側の注記を落とさず 1 つの括弧へ合成する
  （`(incomplete, parts)`）。

### 再帰の上限

- 結合の入れ子は経路上の結合ノード集合で循環を切り、段数上限
  `MAX_TEXT_NESTING = 32` を保険にする。上限・予算・長さ上限に当たった場合は
  例外にせず、そこまでの部分結果を返して `limited` を立てる。
- 連結本文は `MAX_RESOLVED_TEXT_LENGTH`（65536）で打ち切り、打ち切り時は
  `(incomplete)` を付ける（ダイヤモンド状の再利用で本文が膨らまない）。

### テンプレートと未接続表示

- 組成に使ったテンプレート・値ノードは消費済みとして扱い、Unconnected に素の
  本文で二重表示しない。テンプレート本文は帰属不明側の
  `DPRandomGenerator (template)` にだけ出す。
- 未接続のエンコーダがテンプレートを指す場合も、本文の代わりにテンプレートを
  帰属不明側へ回す。未接続の CR ノードは注記付きの連結結果を Unconnected に
  残す。

### 段階ラベル（D-A4）

- 段階ラベルは出力が 1 つのグラフに限る（複数出力は出力名で区別できるため
  上書きしない）。帰属は本文とラベルの両方の一致を優先し、本文だけの一致は
  その本文を出したサンプラーが 1 つに限るときだけ使う。

### コスト

- 新規の辿りは既存の作業量予算（`MAX_GRAPH_WORK` / `MAX_TEXT_WORK`）の内側に
  収める。新設した上限は結合の入れ子段数 `MAX_TEXT_NESTING = 32` のみ（循環は
  経路集合で先に切るため、これは病的に深い鎖を止める保険）。打ち切り時は部分
  結果を表示する（`limited` の扱いを変えない）。
- inbound の参照は graph ごとの索引（`WeakMap`）で 1 回だけ構築し、入力ごとの
  線形走査を繰り返さない。
- `summarize()` の呼び出し箇所は増やさない。

## 裏取り表（実装側で確認した値）

| 対象 | 確認した内容 | 根拠 |
| --- | --- | --- |
| `CR Combine Prompt` | optional `part1`..`part4`（multiline STRING）, `separator`（既定 `','`）。戻り値は `part1 + sep + part2 + sep + part3 + sep + part4` | Comfyroll `nodes/nodes_core.py` の `CR_CombinePrompt` |
| `CR Text Concatenate` | optional `text1` / `text2`（`forceInput` のため widget ではない）, `separator`（既定 `''`）。戻り値は `text1 + separator + text2` | Comfyroll `nodes/nodes_utils_text.py` の `CR_TextConcatenate` |
| `ConditioningConcat` | `conditioning_to`, `conditioning_from` の順に連結 | ComfyUI core `nodes.py` |
| `ConditioningCombine` | `conditioning_1`, `conditioning_2` の順に連結 | ComfyUI core `nodes.py` |
| `ImpactConcatConditionings` | `conditioning_1`, `conditioning_2` の順に連結 | Impact Pack |
| `DPRandomGenerator` | テンプレート保持ノード。本文キーは裏取りできていないため、汎用テキスト語彙（`text`/`prompt`/`string`）だけを使う | 一次資料を確認できず。取得できない場合は label のみ |
| 注記語 | `incomplete` / `parts` / `template` の 3 語、この順 | 本仕様の実装定義（追補2・3） |
| 連結の区切り | 条件付けの結合は区切りなし（`first partsecond part`） | 本仕様の追補2 |
| パーツ本文 | trim しない（連結境界の空白を保持）。表示段で前後 trim | 本仕様の追補13・14 |

## 検証結果（実装時に確認した3点）

1. **CR 系の workflow 形式のパーツ順序と widget リテラル**: 上表のとおり一次資料で
   確定。`CR Combine Prompt` は `widgets_values` の先頭4つが parts、5番目が
   separator。`CR Text Concatenate` は text1/text2 が `forceInput` なので widget は
   separator のみ。workflow 形式でも接続は `graph.inbound` から解決する
   （widget リテラルは読まない）。テストで固定。
2. **未接続テキストが positive に混ざる残り経路**: サンプラー／ガイダーのポートから
   到達しないテキストは Unconnected に残り、positive には入らないことをフィクスチャ
   で確認。残る差は (a) guider 鎖の既定 positive（D-A3 で維持を再判定済み）、
   (b) 結合ノードの部品が `(parts)` 注記付きで positive に並ぶ経路（D-A2 の正当な
   表示）で、いずれも意図した差。
3. **DPRandomGenerator のテンプレート表示経路**: 検出を無効化した状態では、汎用
   テキスト推測がテンプレートを拾い positive に本文が出ることを確認（
   `DPRandomGenerator` / `{artist}, {quality}`）。型判定を有効にすると positive から
   消え、帰属不明に `DPRandomGenerator (template)` として残る。

## 未解決（実装側の簿記として保留）

- 本文長上限・件数上限・深さ上限などの詳細な予算会計は現行コードの値
  （`MAX_RESOLVED_TEXT_LENGTH` / `MAX_SUMMARY_ITEMS` / `MAX_TEXT_DEPTH` /
  `MAX_GRAPH_WORK` / `MAX_TEXT_WORK`）をそのまま使う。新設は
  `MAX_TEXT_NESTING = 32`（結合の入れ子段数）のみ。
- 結合ノードの役割混在判定（同一サンプラーの反対側ポートにも解決される場合の
  格下げ）は、未解決入力による `(parts)` 格下げとして実装している。両側に同じ
  本文が出る構成の細かい判定は実サンプルで当たった時点で詰める。
- D-A1 の「CR ノード未接続時の消費パーツ除外」は、既存の Unconnected 収集が
  消費記録を担体内和集合で除外する挙動に委ねている。
