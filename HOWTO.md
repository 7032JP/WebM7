# HOWTO — 開発者向けガイド

WebM7 をローカル環境で動かす方法と、ソースコードの構成について説明します。

## ローカルでの起動方法

ES Modules (`import`) を使っているため、ファイルを直接ブラウザで開くと動きません。ローカルに HTTP サーバーを立ててください。

※ Visual Studio Code の Live Server 拡張がオススメです。

```bash
# Python 3 の場合
python -m http.server 8080

# Node.js (npx) の場合
npx serve -l 8080 .
```

ブラウザで `http://localhost:8080` を開きます。

互換 ROM セット（`assets/altroms/`）を同梱済みのため、ROM ファイルなしでそのまま起動できます。互換 ROM セットの配布元と権利表示は [LICENSE-AltROMs.md](LICENSE-AltROMs.md) を参照してください。

ROM ファイルの読み込みや操作方法については [README.md](README.md) を参照してください。
キーボードの配置・固有キーの対応・キーの割り当て変更は [docs/Keyboard_Manual.md](docs/Keyboard_Manual.md) にまとめています。

## ソース構成

```
index.html          メイン画面 & UI
README.md           使い方の説明
HOWTO.md            起動のしかたとソース構成（本書）
CHANGELOG.md        更新履歴
LICENSE, LICENSE-*.md  ライセンスと権利表示
docs/               マニュアルと図
manifest.webmanifest  PWA マニフェスト
sw.js               PWA サービスワーカー（オフライン対応・アプリシェルのキャッシュ）
icons/              PWA アイコン一式（192/512/maskable/apple-touch/favicon）
css/
  style.css         スタイルシート（機種テーマ・スキン・ハードウェアパネルの配色を含む）
  softkbd.css       ソフトウェアキーボードのスタイル
assets/
  granite.png       FM77AV40SX スキンの前面パネルのテクスチャ
  altroms/          同梱の互換 ROM セット（独立実装。本体は MIT License、漢字字形の扱いはルートの LICENSE-Shinonome.md）
core/               エンジン（ブラウザに依存しない中核）とブラウザ結合部
  [エンジン部: ブラウザ API 非依存。Node.js から直接動かせる（docs/Headless_Test_Manual.md）]
  index.js          コアの公開 API 窓口（FM7 / FloppyImage / CPU6809 / Display / キーボード定数 等を再エクスポート）
  fm7.js            システム全体の統合クラス（メモリマップ、I/O、スケジューラ連携、キーボードエンコーダ）
  cpu6809.js        MC6809 CPU エミュレーション
  display.js        画面生成（VRAM、ALU、ライン描画、パレット、320×200/640×200/640×400/262K色。RGBA フレームへ描く）
  fdc.js            フロッピーディスクコントローラ（MB8877、D77/2Dパーサ、論理フォーマット）
  hfe.js            HFE イメージのデコード
  cmt.js            カセットテープコントローラ（T77 / WAV の読み込み・保存）
  keyboard.js       キーボード入力（FM-7 ASCIIモード / FM77AV スキャンコードモード、カスタムリマップ対応）
  psg.js            PSG音源（AY-3-8910）のレジスタと波形生成
  opn.js            OPN FM音源（YM2203）のレジスタ、タイマー、SSG との混合、出力のレートへの変換
  opn_fm.js         OPN の FM 合成（3 チャンネル。ymfm の移植で、BSD 3-Clause License）
  exseries.js       FM77AV20 / FM77AV20EX / FM77AV40 / FM77AV40EX で増えるレジスタとメモリ（拡張 MMR、拡張サブシステム RAM、第 2 水準漢字 ROM ほか。FM77AV20 は第 2 水準漢字のポートだけ）
  inputports.js     マウスとジョイスティックの口（マウスセットのカード、OPN の I/O ポートとジョイスティック端子、ジョイスティック端子のマウス）
  scheduler.js      タイミング制御（デュアルCPU同期、イベントスケジューラ）
  debug.js          デバッガ（CPU の停止・1 命令ずつの実行・ブレークポイント）
  debug_expr.js     デバッガの条件式の評価
  disasm6809.js     MC6809 の逆アセンブラ
  isa_tables.generated.js  逆アセンブラの命令表（生成物）
  [ブラウザ結合部: DOM / Canvas / Web Audio を扱う。index.html はここから FM7Browser を生成する]
  fm7_browser.js    FM7 をブラウザに結び付ける（キー・フォーカスイベント、描画ループ、ゲームパッド、BEEP、音声の開始）
  display_canvas.js Canvas への画面出力
  audio_output.js   音声出力
  audio-worklet-processor.js  音声の再生処理
  fdd_sound.js      FDD動作音合成（シーク・ヘッドロード・モーター・挿入/取出し音）
  softkbd.js        ソフトウェアキーボード
  cgrom_glyph.js    キートップ用の文字描画
  guide_balloons.js 初回の操作案内（吹き出し）
```

## 画面 UI の構成

`index.html` の UI は、主に次の 3 か所に分かれています。スタイルは `css/style.css` にまとまっています。

| 要素 | DOM | 役割 |
|---|---|---|
| ヘッダー | `.app-header` / `#machineTabs` / `#skinChips` / `#capBadgeRow` | 機種タブ、スキン切り替え、能力バッジ、RAM / VRAM 容量表示（幅の狭い画面・タッチ端末では非表示） |
| ハードウェアパネル | `#hwPanel`（FM-7 は `#hwTowerBand` と `#hwTower`、それ以外の機種は `#hwBar`） | 電源・リセット・起動モード・ドライブの操作部。FM-7 では電源・リセット・起動モードが `#hwTowerBand`（画面下の上面帯）、ドライブが `#hwTower`（画面右の外付けユニット）にあります。機種ごとの配色 |
| サイドパネル | `.side-panel` の各 `.sp-section` | Options / ROM Files / Library / Disk Images / Tape Image / BASIC Paste |

![図: ハードウェアパネルとステータスバーの各部。電源、リセット、起動モード、ドライブ、イジェクト、ステータスバー](docs/images/ui_front_panel.svg)

![図: ステータスバー 2 段目の読み方。ドライブのアクセス LED と DMAC、FDC の状態、2D / 2DD、MMR、NO STEAL、画面モードと色数](docs/images/ui_status_bar.svg)

- 機種タブ・ハードウェアパネルから、機種選択・電源・リセット・起動モードを操作できます。
- Disk Images / Tape Image の「ファイルを選択」は、履歴があれば `#recentPopover`（最近使ったファイルの一覧）を先に開き、「Choose a new file…」で初めてファイル選択ダイアログを開きます。
- スキンを選べる機種（FM-7、FM77AV40EX/SX）では、選択が機種ごとにブラウザに保存されます。
- 機種による表示差（LED 色、無変換 / 変換キーの有無、BREAK キーの色、ドライブベイの形状）は、選択した機種に応じて切り替わります。

## 対応機種

| 機種 | 画面モード・主な追加機能 | 音源 | キーボード |
|------|-----------|------|-----------|
| FM-7 | 640×200 8色 | PSG (AY-3-8910)。FM 音源カード (OPN) はオプション | ASCIIコード |
| FM-77 | 640×200 8色 | PSG (AY-3-8910)。FM 音源カード (OPN) はオプション | ASCIIコード |
| FM77AV | 640×200 8色 / 320×200 4096色 | PSG + OPN FM (YM2203) | ASCIIコード（ソフトウェアの指定でスキャンコードへ切り替え） |
| FM77AV20 | FM77AV + 2DD 対応。第 2 水準漢字は日本語拡張カードを足したときだけ（ROM Files 欄に行は無く、Folder の読み込みでだけ使える） | PSG + OPN FM (YM2203) | ASCIIコード（ソフトウェアの指定でスキャンコードへ切り替え） |
| FM77AV20EX | FM77AV20 + DMAC・高速MMR。第 2 水準漢字は FM77AV20 と同じ | PSG + OPN FM (YM2203) | ASCIIコード（ソフトウェアの指定でスキャンコードへ切り替え） |
| FM77AV40 | 640×200 8色 / 320×200 4096色・262,144色 / 640×400 8色、2DD、DMAC、KANJI2.ROM（第 2 水準漢字 ROM） | PSG + OPN FM (YM2203) | ASCIIコード（ソフトウェアの指定でスキャンコードへ切り替え） |
| FM77AV40EX/SX | FM77AV40 + 高速MMR・EXTSUB.ROM（拡張サブシステム ROM）・DICROM.ROM（辞書 ROM）。ハードウェアウィンドウは未対応（設定を受け付けるだけ） | PSG + OPN FM (YM2203) | ASCIIコード（ソフトウェアの指定でスキャンコードへ切り替え） |

## ライセンス

[MIT License](LICENSE) © 2026 [7032](https://x.com/7032) / Naomitsu Tsugiiwa

本ライセンスは WebM7 自体の成果物（ソースコードのほか、本プロジェクトが作成したドキュメント・図・アイコン・テクスチャ等を含みます）に適用されます。第三者に権利が帰属する要素（各社ブランドロゴなど）には適用されません。FM 音源の移植部（core/opn_fm.js のファイル全体）は ymfm（Copyright (c) 2021, Aaron Giles）の移植で、MIT License の対象ではなく、BSD 3-Clause License が適用されます（全文は [LICENSE-ymfm.md](LICENSE-ymfm.md)）。同梱の互換 ROM セット（`assets/altroms/`）の条件は同梱の `assets/altroms/LICENSE` に従います（漢字系 ROM の字形の扱いは [LICENSE-Shinonome.md](LICENSE-Shinonome.md)）。詳細は [LICENSE-MIT.md](LICENSE-MIT.md)（「ライセンスの案内」の表と各 `LICENSE-*.md`） を参照してください。
