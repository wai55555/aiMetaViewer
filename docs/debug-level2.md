# デバッグ全検知 Level 2（強制 full-body 取得）

## 設定

オプション画面の Debug セクションで **Force Full Fetch (Level 2)** を有効にする。
設定キーは `debugForceFullFetch`（既定 `false`）。

Level 2 は取得経路の切り替えと論理抑制の解除を行い、キャッシュも bypass する。
バッジのラベルは Level 1 とは別で、Level 2 だけの設定では「通常の表示ゲートでも
出る結果」を `View Metadata` のままにする（強制取得したことは背景色で分かる）。
Level 1 を併用したときだけ全件 `DEBUG` になる。

## 挙動

- HTTP(S) の初回取得で Range リクエストを送らず、byte 0 からの full-body 取得を行う。
- PNG は byte 0 からの full stream として scanner に渡す。
- WebP は deep scan の上限まで構造を走査する。
- その他の形式は既存の full-fetch リーダーを使う。
- 動画（MP4 / WebM）も Range 走査の上限を広げ、エンコーダタグだけの動画を
  抑止せずに返す（通常時は従来どおり「メタデータなし」に落とす）。
- full-body 応答が既に得られている場合は追加取得しない。
- 通常モードの Range 取得、検出優先順位、キャッシュ版数は変更しない。

## コストと注意（通常モードとの差）

Level 2 は「取得の仕方を変える」だけでなく、**通常より明確に重い**。デバッグ用途以外では
有効にしないこと。

- **毎回フル取得**: Range を使わないため、形式ごとの head budget（JPEG / AVIF / WebP / Safetensors）
  ではなく本体を取得する。PNG は本体を stream のまま scanner へ渡すので 2MiB の上限は無い
  （同時実行の予算 64MiB・展開上限 512MiB の範囲で、5MB 程度の PNG はそのまま解析できる）。
  PNG 以外の full-body 取得は Level 2 専用の上限
  `FULL_FETCH_LEVEL2_SIZE_LIMIT`（64MiB）で打ち切る。
  WebP の深走査にも上限がある。ページ内の画像枚数 × 取得量の通信が発生する。
- **キャッシュを使わない**: `debugAllDetections` と同じく永続キャッシュを bypass するため、
  同じ画像を再訪しても再取得・再走査になる（`PersistentLRUCache.get/set` が debug 中は無効）。
- **同時実行が制限される**: PNG は full-body gate（同時本数・in-flight 予算）を通るため、
  画像が多いページでは取得が直列化して待ち時間が伸びる。PNG 以外の全取得も本体を
  丸ごと保持するため、同じ考え方の gate（1 本・64MiB 予算）を通す。
- **バッジの色が変わる**: このモードで取得した結果のバッジは背景色が変わり、
  通常の検知（範囲取得・キャッシュ）と見分けられる。実際に取得した画像だけが
  対象になる（Level 2 はキャッシュを使わない）。
- **CPU も増える**: IDAT の展開と画素 LSB の走査が常に走る（通常メタデータがあっても抑制しない）。
  実測では 1MP の Stealth 画像で 70ms 級、4096² では 180ms 級（`docs/perf-phase5-stealth.md`）。
- **端末・回線への影響**: モバイル回線や従量制環境では通信量がそのまま増える。
- 解析対象が多いページ（ギャラリー、SNS のタイムライン）では、体感速度が目に見えて落ちる。

そのため Level 2 は「1枚だけ挙動を確認したい」場面を想定し、確認後は速やかに無効化する。
常時有効化が必要な検証では、対象を絞ったローカルHTTPサーバと少数の画像で行う。

## 取得・走査範囲の違い（Level 2 でだけ広がる上限）

Level 2 は「通常経路で出ない結果」が「データが無い」のか「通常経路の上限で
見えていない」のかを切り分けるための比較基準なので、取得・走査範囲に関わる
上限だけを Level 2 専用に広げる。通常経路の既定値は変えない（定数も書き換えない）。

| 対象 | 通常経路 | Level 2 | 切り替え方 |
| --- | --- | --- | --- |
| JPEG head budget | 256KiB | 64MiB（実質、取得済みバッファ全体） | `getMetadataHeadBudget('jpeg', { fullFetch: true })` |
| AVIF head budget | 256KiB | 64MiB（同上） | `getMetadataHeadBudget('avif', { fullFetch: true })` |
| 非 PNG の full-body 上限 | 2MiB | 64MiB | `fullFetchSizeLimit(true)` |
| PNG trailing（IEND 後） | 1MiB | 入力の終端まで | `scanPngMetadataBuffer/Stream` の `maxTrailingBytes` |
| PNG eXIf チャンク | 先頭 64KiB | チャンク全体 | 同 `maxExifChunkBytes` |
| WebP 深走査 | 2MiB | RIFF 上限（256MiB） | `maxWebpScanBytes`（従来どおり） |
| 動画の合計取得量 | 8MiB | 64MiB | `videoMetadataLimits(true).maxBytes` |
| 動画の head | 256KiB | 2MiB | 同 `headBytes` |
| 動画の Range 読み出し回数 | 64 | 256 | 同 `maxReads` |
| WebM タグ 1 本 | 4MiB | 32MiB | 同 `maxTagBytes`（`maxTagBytesCap`） |
| MP4 の箱走査 | 64 個 | 256 個 | 同 `maxBoxes`（`maxBoxesCap`） |

- JPEG のパーサ仕様は変えない（SOS 到達で走査終了。SOS 以降のスキャンデータ内に
  埋め込まれた情報は対象外）。
- WebP の `METADATA_WEBP_HEAD_BUDGET_BYTES`（64KiB）は**ヘッドバッファ側**の上限で、
  deep scan の走査範囲とは別。Level 2 でもこの値は変えない。
- PNG の走査範囲は入力が既に取得済みなので、広げても追加の通信は発生しない。

## 維持される安全上限（Level 2 でも広げない）

暴走・フリーズ防止のための上限は Level 2 でも変更しない。

- PNG: `MAX_DECODED_BYTES`（512MiB）、`MAX_STEALTH_PIXELS`（2^25）、
  `MAX_PNG_DIMENSION`（16384）、`MAX_ROW_BYTES`（1MiB）、
  Stealth 圧縮／メタデータ上限（各 8MiB）
- PNG tEXt / iTXt 1 チャンク（8MiB）、zTXt 圧縮（2MiB）
- PNG full stream gate（同時本数・in-flight 予算）
- 全取得のレスポンスヘッダ待ち上限（10 秒）
- Safetensors head budget（16MiB。ヘッダ長が先頭で宣言される形式のため対象外）

上限で検査できなかった場合は `debug.limited` に理由が入る。理由は上限ごとに区別できる:

- `png-text-chunk-limit`（tEXt / iTXt の 8MiB）
- `png-ztxt-limit`（zTXt の圧縮 2MiB）
- `png-decoded-limit`（IDAT 展開 512MiB）
- `png-exif-prefix-limit`（eXIf 先頭 64KiB。※ Level 2 では広げるため出ない）
- `png-trailing-limit`（IEND 後 1MiB。※ Level 2 では広げるため出ない）
- `png-dimension-limit` / `png-row-limit`（寸法上限）
- `png-stealth-compressed-limit` / `png-stealth-metadata-limit`（Stealth 各 8MiB）
- `png-idat-not-acquired` / `png-idat-framing-only`（IDAT に到達できなかった場合）
- `full-fetch-incomplete`（Level 2 で表現が完全に取得できなかった場合）
- `level2-size-limit` / `level2-head-budget` / `level2-resource-limit`
  （Level 2 でも残る上限に当たった失敗）

## デバッグ表示

Level 2 のみ:

- バッジ: 通常の表示シグナルがある結果は `View Metadata`（背景色は Level 2 の色）、
  無い結果だけ `DEBUG`
- 判定は結果そのもの（`__debugDetection` を除いた表示シグナル）で行い、取得経路が
  `fullFetch` を渡したかどうかには依存しない（画像・動画・リンク・アダプターで共通）

Level 1 併用:

- バッジ: 全件 `DEBUG`
- モーダル: `Debug Detections` セクション
- Level 2 で full-body 取得を行った場合:
  `debug.forcedFullFetch = true`

## 確認例

`01_furina_1.png`（Software + Stealth）で Level 2 を有効にすると、
Range を使わず full-body 取得し、バッジは背景色が Level 2 の色になる
（表示シグナルが無いのでラベルは `DEBUG`）、`Debug Detections`、
`forcedFullFetch: true`、Stealth / Software の担体が表示される。

テストはヘッドレス Chromium 151 で CDP の
`Extensions.loadUnpacked` を使って実施した。


## 確認結果（2026-11-26）

- ブラウザ: ヘッドレス Chromium 151.0.7922.34
- 拡張: CDP `Extensions.loadUnpacked`
- 設定: `debugAllDetections=false`, `debugForceFullFetch=true`
- 画像: `01_furina_1.png`（Software + Stealth）
- ローカルHTTPサーバの観測: 画像取得に Range ヘッダなし（full-body GET）
- UI: `DEBUG` バッジ、`Debug Detections`、`"forcedFullFetch": true`、
  Stealth / Software の担体を確認
- 自動テスト: `node --test tests/metadata/*.test.cjs` 750 pass / 0 fail

> 追記（2026-12-12）: 現在のスイートは **806 pass / 0 fail**（ComfyUI プロンプト抽出規則の追加分を含む）。過去の記録は当時の値のまま残す。
> 追記（2026-12-13）: 現在のスイートは **811 pass / 0 fail**。過去の記録は当時の値のまま残す。
