# Stealth メタデータのオンデマンド判定（モーダルのボタン）

- 対象: メタデータ表示モーダル（`extension/ui.js`）
- 背景実装: `extension/background.js`, `extension/png_metadata_scanner.js`, `extension/parser.js`
- 目的: 通常スキャンでは Stealth（画素 LSB）を判定しないケースに限り、
  ユーザー操作でピンポイントに判定できるようにする。

## 1. なぜボタンが必要か

PNG scanner は Phase 5 以降、tEXt / iTXt / zTXt / eXIf で通常メタデータが確定した時点で
Stealth 候補を作らず、IDAT はフレーミング + CRC だけを見る（FR-STL-03）。
そのため「`parameters` はあるが `stealth_pnginfo` も埋まっている」画像では、
Stealth 側が通常表示に出ない。フル展開は 1024² で 70ms 級、4096² で 180ms 級かかるため、
常時判定には戻さず、明示操作のときだけ走らせる。

## 1.1 復号できた本文の扱い（表示の可否）

画素 LSB の Stealth も他の担体と同じ生成記録として解釈する。

| 復号状態 | 分類 | バッジ（Level 2） | モーダル |
| --- | --- | --- | --- |
| full（中身が A1111 本文／NovelAI JSON／ComfyUI グラフ） | 生成シグナル | `View Metadata` | その担体と同じセクション（Positive／Negative／Other Settings、NovelAI の各セクション、ComfyUI の要約） |
| full（中身がテキストチャンク集合 JSON。値がすべて文字列） | 展開して判定（1 段） | 展開結果が生成記録なら `View Metadata` | 展開した値を通常のチャンクとして解釈（`Comment` の NovelAI、`parameters` の A1111 など）。実チャンクは `Other Settings (text chunks)` に生のまま残す。来歴キーだけの集合は従来どおり生テキスト |
| full（上記のどれでもない） | 来歴 | `DEBUG` | 生テキストのセクションのみ |
| partial／undecodable | 来歴 | `DEBUG` | 署名種別と回収結果（§2 の表） |
| 署名のみ（候補） | 来歴 | `DEBUG` | — |

- 解釈はモーダルのセクション構築だけでなく生成元の判定にも効かせる（A1111 本文 → Stable Diffusion WebUI、NovelAI／ComfyUI の JSON → それぞれの帰属）。
- 担体名は `Stealth PNG Info (Alpha)` 等のまま。既に `parameters` がある画像ではそちらを優先する（優先順は変えない）。
- Stealth の本文からセクションを組んだ場合は、モーダル見出しに `Stealth` の印（紫色のチップ、ツールチップに担体名）を出し、本文の末尾に「画素 LSB から復号した」旨の注記セクションを置く。テキストチャンクから組んだ場合と区別できるようにするため。
- 印と注記は**実際に表示へ使われた担体**に合わせる（判定はセクションを組む過程で決めた担体とその出所だけを見る。担体ごとの近似判定は持たない。グラフ担体は表示側の選択（担体順とペア優先）の結果をそのまま使う）。`Comment` の記録や `Description` の正文が優先される画像（記録形 JSON のペイロード）では出さない。A1111 本文（`parameters` として先に読む）とグラフ（ComfyUI 経路）は Stealth 由来として出す。チャンク集合の形でも同じで、集合に無い本物の `parameters`／グラフ／`Comment`／`Description` が表示を担う場合は出さない（帰属もその担体に合わせる）。グラフ担体は表示側と同じ順（`prompt` → `workflow` → `generation_data` → `extraMetadata` → `parameters`）で、先に在る担体を表示の担体とみなす。NovelAI の正文の優先（`actual_prompts` → `Description` → v4 caption）も同じ順で判定する。
- 全文復号の結果は、Level 2 の走査ではスキャナが metadata に `Stealth PNG Info ...` として載せる（バッジの表示可否・セクションはこのキーを見る）。オンデマンド判定の結果はモーダルの Stealth セクションに表示し、バッジの判定材料には加えない。部分復号・復号不能も表示の根拠にしない。

## 2. UI 仕様

| 項目 | 挙動 |
| --- | --- |
| 位置（結果） | 押すまでは**本文の最下部**（従来と同じ位置）。押した時点で**本文の先頭**（positive セクションより上）へ移動する |
| 位置（ボタン） | モーダル最下部のフッター行の**左端**（`Update & Download` / `Copy All Data` と同じ行の行頭）に置く |
| 表示条件 | PNG かつ IHDR が **α あり（colorType 4/6）** または **8bit RGB（colorType 2）** |
| 非表示 | 上記以外、動画、既に Stealth を検出済み（metadata に `Stealth PNG Info ...` がある） |
| 初期状態 | セクションは展開（ヘッダ「Stealth Metadata (PNG LSB)」）。probe 完了までは非表示 |
| 押下 | 「Check stealth metadata」→ 実行中は「Scanning…」＋無効化。**押した瞬間にセクションを本文先頭へ移し、スクロールも先頭へ戻す**（進捗と結果がその場で見える） |
| 位置とスクロール | 本文を下まで読んでいても、押下・結果表示・失敗表示のいずれでも先頭へ戻す。モーダルを開いただけでは移動もスクロールもしない |
| 成功（完全復号） | ペイロード本文と担体名（`Stealth PNG Info (Alpha)` 等）を表示、ボタンは消える |
| 成功（部分復号） | 署名種別・モード・回収バイト数を表示し、接頭辞を `pre` で示す。末尾が壊れている旨を明記し、値が閉じているフィールドだけを「部分復号からの抽出」として併記する |
| 成功（復号不能） | 署名は一致したが復号できなかったことと、画像データが壊れている旨を表示する |
| 成功（未検出） | 「No stealth payload found in the pixel LSBs.」 |
| 上限・未対応 | `unsupported-stealth-*` 診断がある場合は「Not checked: …」と理由を表示 |
| 失敗（スキャン） | 「Stealth scan failed.」＋「Retry stealth scan」で再試行可 |
| 失敗（ヘッダ取得） | 「Could not read the PNG header, so the pixel LSBs were not checked.」＋「Retry header check」で再試行可（対象外と区別するため、黙って消さない） |
| 再表示 | 同一ページ内では結果をメモ化し、再スキャンしない。結果が既に分かっている画像は**開いた時点で本文先頭**に出す |

## 3. 実装

### 3.1 `parser.js`: `parsePngIhdrInfo(buffer)`

先頭 26 bytes（PNG シグネチャ + IHDR）から `colorType` / `bitDepth` を読み、
`hasAlpha` / `hasRgb` / `stealthEligible` を返す純関数。
`stealthEligible` は scanner の `LAYOUTS` に合わせ、
**α は 4/6（8/16bit）、RGB は 8bit のみ**を対象にする（16bit RGB は候補外）。

### 3.2 `png_metadata_scanner.js`: `forceStealth`

- オプション `forceStealth: true` で `hasStealthSuppressingMetadata()` の抑制を解除する
  （`debugAllDetections` とは独立。担体デバッグ収集は有効にしない）。
- 検出時は `result.stealth = { key, value, mode, signature, compressed }` を返す。
  **`metadata` へはマージしない**ため、通常メタデータを上書きしない。
- 画素上限（33,554,432）と IDAT の安全上限は通常時と同じく適用する。

### 3.3 `background.js`

| action | 内容 |
| --- | --- |
| `probePngInfo` | 先頭 64 bytes のみ取得して IHDR を返す。`Range: bytes=0-63`、Range 非対応なら body の先頭だけ読んで cancel。8s timeout。結果は最大 512 件までメモ化 |
| `scanStealthMetadata` | `requestImageMetadata(url, { forceStealth: true })` を 1 回実行し、`stealth` / `scannerStatus` / `diagnostics` を返す |

- `forceStealth` の解析は **永続キャッシュを read/write しない**
  （通常表示の結果を書き換えないため）。
- 進行中の通常解析と `forceStealth` 要求は同居できないので、
  通常解析が終わってから要求し直す（同一 `forceStealth` 同士は相乗り）。
- ゲート（`pngFullStreamGate`）と既存の安全上限はそのまま適用される。
- file:// でも同じ経路（`createFileResult` に `stealth` を追加）。

### 3.4 `ui.js`

`createStealthSection(imageUrl, metadata)` が `{ section, mount(footer) }` を返す。

- `section`: 結果表示。`createModal` は**本文の最下部**に `appendChild` する
  （押す前からプロンプトの上に割り込ませない）。probe が終わるまでは `display:none`。
- `mount(footer)`: 実行ボタンをフッター行の左端へ入れる。probe が `mount` より先に
  終わっても、`mount` 側でボタンを置ける（pending キュー）。キャッシュ済みの結果は
  このタイミングで本文先頭へ移す（`createStealthSection` は挿入前に返るため）。
- `promoteToTop()` / `revealAtTop()`: 押下・結果表示・失敗表示のときに、本文先頭へ
  移動してスクロールを戻す。

ボタンを本文最下部に置くとスクロールしないと見えず使われないため、**操作はフッター行**に
分離した。結果は押すまで従来の位置（最下部）に置き、押した瞬間に先頭へ移す。
フッターは `justify-content: flex-end` なので、ボタンは `margin-right: auto` で左端へ寄せる。
`window.createStealthSection` としてテスト用にエクスポートしている（既存の
`window.buildSections` などと同じ互換エクスポート）。

## 4. コスト

| 操作 | 追加コスト |
| --- | --- |
| モーダルを開くだけ | **0**（自動判定は増えない） |
| 初回の表示可否判定 | 64 bytes の Range（1 RTT）。同一 URL はセッション内メモ化 |
| ボタン押下（Stealth なし） | IDAT の再取得＋先頭 160 行までの展開で打ち切り（FR-STL-01/04） |
| ボタン押下（Stealth あり） | payload 長に応じた全展開（1MP で 70ms 級） |
| 同一 URL の再押下 | 0（結果をメモ化） |

参考実測は `docs/perf-phase5-stealth.md`。HTTP では CPU より再取得の通信が支配的。

## 5. 制限

- 33.5MP 超の PNG は候補を作らない（`unsupported-stealth-pixel-limit`）。
- インターレース PNG、scanner 未対応レイアウトは対象外。
- 16bit RGB は RGB モードの対象外（α 付きなら対象）。
- Stealth を既に検出済みの画像ではボタンを出さない（同じ結果になるため）。
- 動画、PNG 以外の形式ではセクション自体を表示しない。
- `file://` の画像は Range を使わず先頭 64 bytes を読む（ローカル読み出しに Range は無い）。
  取得に失敗した場合は上表の「ヘッダ取得」表示になり、`Retry header check` で再試行できる。
- 先頭 64 bytes を読めない状況（ローカルアクセス権限なし等）でもセクションは消さない。
  理由と `Retry header check` を出し、押すと再取得する。

## 6. テスト

- `tests/metadata/stealth_on_demand.test.cjs`（5 ケース）
  - 通常スキャンは従来どおり抑制する
  - `forceStealth` は `stealth` を別枠で返し、`metadata` を汚さない
  - 未検出時は `stealth` を返さない
  - compressed / RGB モードのフラグ
  - `parsePngIhdrInfo` の可否判定（RGBA / Gray+Alpha / RGB8 / RGB16 / Gray / 非PNG / 短い入力）
- `tests/metadata/stealth_modal.test.cjs`（10 ケース）
  - 対象外 PNG はセクションを消す
  - α PNG はボタンを出し、押下で結果を描画してボタンを消す
  - 失敗時は再試行ボタンを残す
  - 再表示はメモ化結果を使い、probe/scan を再送しない
  - 検出済みメタデータではセクションを出さない
  - ヘッダ取得失敗時の理由表示と `Retry header check`
  - 結果表示は本文先頭へスクロールして移動する
  - 再試行ボタンはフッター左端に置く
  - ペイロード描画後にボタンを残さない
  - 抽出側が読めないレイアウトの PNG は対象外としてセクションを出さない

`node --test tests/metadata/*.test.cjs` → **750 pass / 0 fail**。

> 追記（2026-12-12）: 現在のスイートは **806 pass / 0 fail**（ComfyUI プロンプト抽出規則の追加分を含む）。過去の記録は当時の値のまま残す。
> 追記（2026-12-13）: 現在のスイートは **826 pass / 0 fail**。過去の記録は当時の値のまま残す。

- `stealth_modal.test.cjs` は「ヘッダ取得に失敗したときは黙って消さず、理由と
  `Retry header check` を出す」ことも固定している（`file://` の取得制限を可視化するため）。

## 7. 実機確認（未実施）

ブラウザでの実機確認はまだ行っていない。作業環境が WSL2 で、Windows 側 Chrome の
CDP ポート（127.0.0.1）へ到達できないため、自動の E2E は実行できなかった。

手順は **`docs/stealth-on-demand-e2e.md`** に、期待結果付きのチェックリストとして分離した。
画像セットは `tests/e2e/stealth-on-demand/images/`（`node tests/e2e/stealth-on-demand/build.cjs`
で再生成・自己検証。8 枚、合計 約138KB（137,662 bytes））。チェックリストは次の 4 分類を必ず含む。

| 分類 | 画像 | 期待 |
| --- | --- | --- |
| stealth + 通常メタデータ | `01-…alpha-with-metadata.png`, `08-…rgb-with-metadata.png` | セクション表示 → 押下でペイロード（Alpha / RGB 担体） |
| 通常メタデータのみ | `02-normal-metadata-no-stealth.png` | セクション表示 → 押下で未検出 |
| メタデータ無し（負のコントロール） | `03-no-metadata-alpha.png` | バッジが出ない。モーダルも開けない（表示ゲートで空確定になるため） |
| ComfyUI 発端 | `04-comfyui-api-prompt.png` | ComfyUI の正負 + 押下で未検出 |
| 非表示の分岐 | `05`（検出済み）/ `06`（Gray8）/ `07`（RGB16） | セクションを出さない |

以前この節に書いていた `01_furina_1.png` の例は誤りだった。同ファイルは通常スキャンで
`Stealth PNG Info (Alpha)` が確定する（tEXt に抑制メタデータが無い）ため、
「既に検出済み」の規則でボタンは出ない。押下対象の例としては `test.png` を使う。
