# Bundled font: provenance and license / 同梱するフォントの由来とライセンス

This file covers the one third-party material bundled in this repository:
the bitmap font in fonts/shinonome/, and the glyphs in roms/kanji.rom /
roms/kanji2.rom taken from it (section 3). Everything else in the repository,
except the upstream license text reproduced in section 4, is this project's own
work under the MIT License (see LICENSE).

本ファイルは、本リポジトリが同梱する唯一の第三者素材である fonts/shinonome/
のビットマップフォントと、roms/kanji.rom / roms/kanji2.rom に含まれる同フォント
由来の字形 (第 3 節) について述べます。それ以外は、第 4 節に写した上流の
ライセンス文を除き、すべて本プロジェクトの成果物で、MIT License (LICENSE)
の対象です。

--------------------------------------------------------------------------
1. Upstream / 上流

  Name        : Shinonome font family, 16-dot kanji gothic (shnmk16)
  Version     : 0.9.11
  Author      : Yasuyuki Furukawa
  Distributor : The Electronic Font Open Laboratory (/efont/)
  Source      : http://openlab.ring.gr.jp/efont/dist/shinonome/shinonome-0.9.11p1.tar.bz2
  License     : Public domain. The upstream LICENSE declares that this
                material is provided as public domain; the declaration itself
                is in section 4. It permits modification, conversion to other
                formats, embedding and redistribution, with no warranty.

  素材名      : 東雲フォントファミリー 16 ドット 漢字ゴシック体 (shnmk16)
  バージョン  : 0.9.11
  原作者      : 古川泰之 氏
  一次配布元  : The Electronic Font Open Laboratory (/efont/)
  取得元      : 上記 URL
  ライセンス  : パブリックドメイン。上流の LICENSE は、本素材をパブリック
                ドメインとして提供すると宣言しています。宣言の原文は第 4 節
                を参照してください。改造・他フォーマットへの変換・組込み・
                再配布が許され、無保証です。

--------------------------------------------------------------------------
2. What is bundled, and how / 同梱の形

  fonts/shinonome/shnmk16.bdf
      Modified BDF (CHARS 6772). From the upstream bdf/shnmk16.bdf
      (CHARS 6879) the CHAR records of 107 code positions in JIS X 0208
      rows 1-8 are removed; they are the characters the upstream AUTHORS
      lists as taken from the X11 jiskan16 font. The remaining glyph
      records are byte-for-byte as distributed upstream. The modification
      is done by scripts/strip_bdf_chars.py; how to reproduce the bundled
      BDF from the upstream archive is in docs/BUILD.md section 3.1.
  fonts/shinonome/LICENSE
      The upstream license text, byte-for-byte (EUC-JP).
  fonts/shinonome/LICENSE.utf8.txt
      The same text converted to UTF-8 for readability.
  fonts/shinonome/UPSTREAM_SHA256SUMS
      SHA-256 of the upstream archive and of the unmodified bdf/shnmk16.bdf
      (this project's own file).
  fonts/SHA256SUMS
      SHA-256 of the bundled BDF, the license text and the generated ANK
      font images (this project's own file).

  The upstream archive itself, the unmodified BDF, and the other fonts,
  sizes and scripts in the archive are not bundled.

  fonts/shinonome/shnmk16.bdf
      改変した BDF (CHARS 6772)。上流の bdf/shnmk16.bdf (CHARS 6879) から、
      JIS X 0208 の 1〜8 区の 107 符号位置の CHAR レコードを取り除いて
      あります。取り除いたのは、上流の AUTHORS が X11 の jiskan16 フォント
      から採ったと列挙する文字です。残る字形レコードは上流のバイト列の
      ままです。改変は scripts/strip_bdf_chars.py が行い、上流のアーカイブ
      から同梱の BDF を再現する手順は docs/BUILD.md §3.1 にあります。
  fonts/shinonome/LICENSE
      上流のライセンス文 (バイト列のまま。文字コードは EUC-JP)。
  fonts/shinonome/LICENSE.utf8.txt
      同じ本文を可読性のために UTF-8 へ文字コード変換したもの。
  fonts/shinonome/UPSTREAM_SHA256SUMS
      上流のアーカイブと、改変前の bdf/shnmk16.bdf の SHA-256
      (本プロジェクトの文書)。
  fonts/SHA256SUMS
      同梱する BDF・ライセンス文と ANK フォント生成物の SHA-256
      (本プロジェクトの文書)。

  上流のアーカイブそのもの、改変前の BDF、アーカイブ中の他のフォント・
  サイズ・スクリプトは同梱していません。

--------------------------------------------------------------------------
3. Use in this project, and what is MIT / 用途と区分

  The bundled BDF is the glyph source of roms/kanji.rom and roms/kanji2.rom.
  The glyphs taken from it are covered by the upstream declaration in
  section 1, not by the MIT License. If you redistribute those two ROM
  images, please keep this file with them so that the origin of the glyphs
  is passed on.

  The following are this project's own work under the MIT License:
    - the independent replacement glyphs for the removed 107 code positions
      (scripts/kanji_glyph_overrides.py; the list of the code positions is
      in docs/LEGAL.md section 9.2),
    - the layout rule implementation and the conversion script that build
      the ROM images from the font (scripts/genkanji.py).

  同梱の BDF は roms/kanji.rom と roms/kanji2.rom の字形 (グリフ) の入力
  です。そこから採った字形には第 1 節の上流の宣言が及び、MIT License は
  適用されません。この 2 本の ROM イメージを再配布されるときは、字形の
  出所が伝わるよう本ファイルを添えてください。

  次のものは本プロジェクトの成果物で、MIT License の対象です。
    - 除去した 107 符号位置を補う独自字形 (scripts/kanji_glyph_overrides.py。
      符号位置の一覧は docs/LEGAL.md §9.2)
    - フォントから ROM イメージを組み上げる配置規則の実装と変換スクリプト
      (scripts/genkanji.py)

--------------------------------------------------------------------------
4. Upstream license text / 上流のライセンス文
   (copy of fonts/shinonome/LICENSE.utf8.txt)

●東雲フォントライセンス
                                                                    2001
                                     The Electronic Font Open Laboratory
                                        http://openlab.ring.gr.jp/efont/

このアーカイブに含まれるすべてのフォントデータ、ドキュメント、スクリプ
ト類はすべて Public Domain で提供されています 。

但し、日本に於いては現時点で著作権を放棄することは法律上不可能であり、
AUTHORS に列挙されている作者がその権利を行使しないと宣言することで実質
的な Public Domain であるとします。

自由な改造、他フォーマットへの変換、組込み、再配布を行うことができます。
同時に、これらはすべて完全に無保証です。
