# FM 音源の移植部のライセンス（ymfm）

| 項目 | 内容 |
| --- | --- |
| 上流の名前 | ymfm |
| 作者 | Aaron Giles |
| 著作権表示 | Copyright (c) 2021, Aaron Giles |
| 配布元 | https://github.com/aaronsgiles/ymfm |
| 移植元のコミット | `52955dc5d1f6cd709569d3493bfea954a8addb05` |
| ライセンス | BSD 3-Clause License（全文は下記） |
| 本プロジェクトでの範囲 | `core/opn_fm.js` のファイル全体 |
| 改変の有無 | あり（下記） |

## 適用範囲

`core/opn_fm.js` は、ymfm の YM2203 の FM 音源の部分を JavaScript へ移植したもので、
ファイル全体に下記の BSD 3-Clause License が適用されます。本プロジェクトの
MIT License（[`LICENSE`](LICENSE)）の対象ではありません。

`core/opn_fm.js` を使う `core/opn.js`（レジスタの受け口、タイマ、プリスケーラ、出力のレートへの変換）と
`core/psg.js`（SSG）は本プロジェクトの独自実装で、MIT License が適用されます。

## ライセンス文

```
BSD 3-Clause License

Copyright (c) 2021, Aaron Giles
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## 本プロジェクトでの改変内容

移植元は `src/ymfm_fm.h`・`src/ymfm_fm.ipp`・`src/ymfm_opn.h`・`src/ymfm_opn.cpp` です。
FM 合成の計算（位相、エンベロープ、SSG-EG、アルゴリズム、フィードバック、D/A の丸め）は移植元のとおりで、
違いは次のものです。

- C++ から JavaScript への翻訳。名前と関数の分け方、コメントは改めています。
- YM2203 の FM 音源の範囲への縮小。YM2203 に無い LFO とステレオの出力、ほかのチップの部分を除きました。
- タイマ、ステータス、プリスケーラ、SSG は移植せず、本プロジェクトの処理を使います。
- 正弦と指数の表は、同じ値を式から作ります。エンベロープの増分の表は、同じ値を繰り返しの型から組み立てます。
- キーオフのすぐ後、サンプルを 1 つも作らないうちにキーオンしたときも、音を始めからやり直します（移植元は鳴らし続けます）。
- 音量の表示のための読み出しを足しました。
