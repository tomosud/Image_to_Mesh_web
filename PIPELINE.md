# 処理パイプライン解説（PIPELINE.md）

2026-12-26 時点。「画像を読み込んで MoGe-3 / MoGe-2 推論を行い、depth / world position / mesh /
backfill を作る」までに何が行われているかを、段階ごとに**何を入力し、何を変更し、
何を変更しないか**で整理する。

画像を読み込む/Recompute するたびに、下の 1→8 が毎回この順で実行される。
推論 0 だけは画像・モデル・`num_tokens` が変わったときのみ実行される。

---

## 0. 推論（js/inference.js、js/moge3.js）

- 入力: 元画像
- 縮小はアンチエイリアス付きバイキュービック（公式と同じ。canvas の縮小は細い輪郭を落とす）
- 出力: **point map（各画素の3D位置の素）/ 法線 / mask（空・不確実領域=0）/ metric scale**。
  解像度は1トークン 16px（`num_tokens` と画像の縦横比で決まる「モデル解像度」）。
  どのモデルでも出力の形は同じで、1 以降はモデルを区別しない
- **MoGe-3**（WebGPU のみ。使える環境での既定）: 2つのグラフを使う
  1. 本体が `(x/z, y/z, log z)` の粗い点マップを出す
  2. 点マップを `log z` 1あたり256段のボクセルにし、疎な 3D U-Net（リファイナ）が `log z` の
     補正量を出す。これを3回繰り返す。輪郭のランプが細くなり、面の縞状のゆがみが減る
  - リファイナは隣接ボクセルの表を入力に取る。表は毎回 `js/moge3.js` が作る。1画素1ボクセルの
    高さ場なので、列ごとに z で並べて隣の列と突き合わせるだけで済む（ハッシュ不要）
  - 入力はトークン格子ちょうどの画像と、元画像の縦横比。縦横比は後段の focal 復元にも使う
- **MoGe-2**: 縦横比を保った画像を渡す（トークン格子の倍数に丸めると、比が最大数%ずれて形がゆがむ）

## 1. MoGe 後処理 = metric depth（js/moge_post.js `process`）

- point map からカメラの focal / shift を復元し、各画素の **metric depth** と mask を作る
- 以後の段階は depth だけを変える。3D点は最後に `projectPoints` で画素のレイ上に置くので、
  画面上の位置はズレない

## 2. DepthModes = 高解像度化と縁の処理（js/depth_modes.js）

縁の画素の depth は手前と奥が混ざった値で、どちらの面でもない。これを平均も補間もせず、
**候補の面から1つだけ選ぶ**。考え方は [MDA](https://arxiv.org/abs/2606.02552) の「深度を複数の仮説で
持ち、1つを選ぶ」に基づく（MDA の重みは使わない。仮説は周囲の面から作る）。
旧構成の JBU / EdgeSnap / SkyMaskColorFill はこの1段に置き換えた。

1. **仮説作り（モデル解像度）**: 半径 `5px` の窓が1枚の平面で説明できる画素は縁ではない。
   説明できない画素、または空との境界は縁とし、窓内の depth 分布から最大5つの仮説を作る
   - 台地（安定した面）を重い順に2つまで / 最も手前の値 / 最も奥の値 / 空
   - 各仮説は disparity（1/z）平面と平均色を持つ。3D の平面は画面座標に対し disparity が
     アフィンなので、斜めの面でも階段にならない
2. **デコード（出力解像度。長辺最大 `2048px`、High-Res Depth OFF ならモデル解像度）**
   - 縁以外: disparity の2次 B スプライン補間（平面は平面のまま）
   - 縁: 「元の depth への近さ + 画素色の近さ」が最良の仮説を1つ選び、その平面を評価する
- Edge Threshold `1.000`（Off）では仮説を作らず、補間だけ行う
- Apply Mask OFF では mask を無視し、空もモデルの depth のまま扱う

## 3. Sky Backdrop（js/moge_post.js `fillBackdrop`、Sky モードのみ）

- 2 で空・無効になった画素を **max(有効画素の最大 depth × 2, 100m) の一定Z平面**に置き、
  全画素を有効にする

## 4. ColorPatch = テクスチャの混色帯の塗り直し（js/colorpatch.js）

- 写真のエッジ部分のテクスチャには手前と奥の**混ざった色**が写っている
- depth 段差の両側 `max(3, 長辺/600)` px だけを**元画像解像度で**塗り直す。空との境界も同じ扱い
- 帯の各画素は「自分と同じ depth 側（差10%以内）の帯の外の画素」から色をもらう。
  色がシームを越えない。届かない画素は元の色のまま
- 変更するもの: **表示/backfill 用テクスチャ画像のエッジ帯の色だけ**

## 5. World Position 化（js/worldpos.js）

- camera-space points を X,Y 反転して Y-up の world position へ変換する
- 無効画素（Apply Mask ON などで残る mask 除去）は NaN になる
- Sky モードでは Sky Backdrop により基本的に全画素が有効

## 6. メッシュ生成 + シーム分割（js/viewer.js `createMesh` / `splitDiscontinuousFaces`）

- world position のグリッドに 1画素=1頂点 のメッシュを張る
- geometry は最大 `2048×2048` に制限される
- UV は全頂点「元画像のその画素の位置」のまま
  - 色の問題は手順4のテクスチャ側補正で扱う
- depth 段差が `0.10`（固定）を超えるセルは面を削除せず near / far の2枚に分割する
  - 手前プレートと奥プレートがそれぞれ相手側へ**1セルずつ延長**し合う
  - 正面からは隙間ゼロ、覗くと切り離されている
  - 延長用の複製頂点だけは「自分のプレート側の角の UV」をコピーする
  - ただし near/far は2値分類なので、3つ以上の深度が集まる**三重点セル**では中間深度が
    片側に押し込まれてプレート内部に段差が残る。この場合そのプレート側は張らず（実在角の
    深度スパンが `0.10` を超えたら skip）、中間を跨ぐスパイクを防ぐ。欠けた1セルは backfill が埋める
- NaN を含むセルだけ面を張らない
- 分割・カット後、**Small Component Faces 未満の孤立連結成分を除去**する（`removeSmallFaceComponents`、既定 `64`）。
  三重点カットや NaN で切り離された小さい/細いポリ（フリンジのちぎれ等）を消す。除去面は
  透明になり再充填しない。巨大な連結面（本体）は残る

## 7. Backfill = 遮蔽穴の裏打ちレイヤー（js/backfill.js）

- シームの**奥側**エッジを種に、深度を奥へ伸長した第2レイヤー（別メッシュ）を作る
- 覗き込んだとき、手前プレートの裏に背景側の補完面が見えるようにする
- 種は depth 不連続の奥側から取る。手前側の位置・色は意図的に種にしない
- **各奥側エッジをそれぞれ独立に延長する（最奥1枚へ吸着しない）。**
  - 種を背景面ごとにラベル分けする（4近傍で disparity 比が近い種＝同一背景面。前景を
    挟んで分かれた背景は別ラベル）
  - 通常 BFS 前に、全 seed から黒穴（`holeMask`）内だけへ `Backfill Hole Preclaim`（既定 `3px`）
    ぶん自己深度・ラベル・色を先取り拡張する。同じ黒穴画素で競合した場合は、より奥のラベル
    （小さい disparity）が勝つ。foreground 裏へは入らない
  - 多源 BFS で各穴/前景画素を「最も近い奥側エッジ」に割り当て、その背景面の disparity・
    ラベル・色を伝播する。深度の平滑化・色の平滑化はいずれも**同一ラベル内のみ**で行い、
    別背景面（例: 空 vs 建物）が深度で膜になったり色が混ざったりしないようにする
  - BFS 後、近傍 `Backfill Far Priority`（既定 `12px`）以内だけ**奥側優先**で再割り当てする。より奥のラベル（小さい disparity）
    が近くに届く場合は手前寄りラベルの伸長を置き換えるが、距離を限定するので全域が最奥1枚へ
    吸着しない
  - 穴（1b）の種は「最寄り帯（=前景）より jumpTol 以上奥」を全部取る。前景だけ除外する
    ので手前へ突き出さず、複数の背景面がそれぞれ延長される
- **種の深度・色はロバスト化してから延長ターゲットにする（1e）。** エッジ直上の種は前景と
  の混色や、台地より手前に突出した薄い帯を含むことがある。
  各種の近傍窓で far 側の台地 disparity を推定し、その台地帯（前景・突出画素は大 disparity
  として自動除外）の深度中央値・色中央値に置き換える。これで「手前へ急に伸びる」挙動と、
  高周波エッジ由来の色の縞を抑える。近くに台地が無い孤立背景は元の値を保つ
- **延長ターゲットはラベル毎の disparity 平面フィット（1f。等深度ではない）。** 3D の平面は
  スクリーン座標に対して disparity がアフィン（1/z = a·x + b·y + c）になるため、ラベルごとに
  種（robust 値）+ 種から台地内へ `24px` 広げた有効画素を支持点に (x, y, disparity) を平面
  フィット（ridge + 外れ値1回除去）し、BFS の割り当て値を「各画素のレイとそのラベル平面の
  交点」にする。床・机・壁のような斜めの面が、エッジ深度のまま伸びる板ではなく傾きを保った
  延長になる。評価はラベル内 disparity 範囲の ±50% でクランプして外挿の暴走を防ぎ、薄い
  種帯で拘束できない方向の勾配は ridge により 0（=等深度）へ縮退する
- **共面ラベルのブリッジ統合（2d）。** 前景を挟んで左右に分かれた同一面（例: 前景の両側の壁）
  は別ラベルになり、延長同士が穴の中央でぶつかる disparity 段差 → 視差カットで開くシーム
  （黒い隙間）になる。割り当てが接するラベル対で、互いの平面が相手の重心の disparity を
  相対誤差 `0.15` 未満で予測し合えるなら同一面とみなして統合し、両ラベルの支持点で合同
  フィットした1枚の平面で延長を張り直す（合同残差 `0.08` 超は取り消し）。統合後は深度・色の
  平滑化もラベルを跨いで効くため内部シームが消える
- **カーテンクランプ（節3の出力時）。** 前景の下の生成 disparity は「局所前景のすぐ裏
  （前景 disparity / (1+jumpTol)）」を上限にする。平面延長が前景より手前に出ることを防ぎつつ、
  前景シルエット際では fill が前景の背中へ寄るため、視点を振ったときの開き幅
  （∝ 前景と fill の disparity 差）が小さくなる。BFS 中の判定値（bgDisp）には適用しない
- **BFS の margin 外に残った穴を最寄りリムで閉じる（2c）。** 黒く残った holeMask 画素へ、層から
  「最も手前(=最大 disparity)のリム値」を伝播して埋める。最寄りリムなので奥へ突き出さず、
  視差時の黒穴を減らす。`CLOSE_PASSES`=64 を超える巨大穴の芯は黒のまま
- 生成 depth は同一ラベル内の平滑化中に `Backfill Front Clamp` / `Backfill Far Clamp` で制限する。
  既定では front clamp `1.00x` により割り当てエッジより手前へ出さず、far clamp `4.0x` により
  割り当てエッジ深度の4倍より奥へ飛ばない
- 色は手順4で補正済みの表示/backfill 用画像をモデル解像度に縮小した基準色を、割り当て済み
  ラベルに沿って伝播し、間隔を 16,8,4,2,1 と変える à-trous 平滑化で徐々に拡散させて延長方向の
  縞を緩和する（同一ラベル内のみ）
- **質感の補完（5b）。** 拡散した色はのっぺりするため、背景側の細かい質感（色 − 長辺/300 px の
  ぼかし）を種のエッジで折り返して重ねる。折り返し先が同じ背景面の上にない場合や、局所
  コントラストが高い場合（質感ではなく別の物が写っている）は使わない
- 主メッシュには一切手を加えない
- backfill メッシュ生成（js/viewer.js）の面カットは**視差(disparity)差**で判定する。面の
  `(1/z_near - 1/z_far)` がしきい値を超えたら切る。目的が「視差で背面が見えることの緩和」で、
  視差量 ∝ disparity 差だから。遠い面同士は深度比が大きくても disparity 差が小さい（視差小）
  ので繋がり奥穴を埋め、手前を含む面は disparity 差が大きい（視差大）ので切れて奥から手前へ
  伸びる smear を除去する。しきい値 = シーン中央値 disparity × `Backfill Parallax Cut`（既定 `0.50`、スケール不変）。
  上げる→切りにくい（黒穴減・smear 増）／下げる→切りやすい（smear 減・黒穴増）
- 視差カット後、Small Component Faces 未満の孤立連結成分を除去する（`removeSmallFaceComponents`、主メッシュと共通、既定 `64`）。
  カットで切り離された細い fill 片（面張りの元）を消す

## 8. ポリゴン削減（js/reduce_worker.js、Reduce Polygons ON のみ）

- 表示用メッシュを Web Worker で meshoptimizer により削減する。境界は事前に平滑化し、近景の
  境界頂点は固定する
- 境界だけの三角形や細い三角形も消さない。細い柱や輪郭そのものがそういう三角形になるため

---

## 早見表: どの段階が何を変更するか

| 段階 | depth | mask | UV | テクスチャ画素 | 面（メッシュ） |
|---|---|---|---|---|---|
| 2. DepthModes | 高解像度化・縁は1つの面を選択 | 高解像度化・空の輪郭を決定 | - | - | - |
| 3. Sky Backdrop | 空画素を最奥平面へ | 全画素有効へ | - | - | - |
| 4. ColorPatch | - | - | - | エッジ帯のみ補正 | - |
| 5. WorldPos | 座標系変換 | - | - | - | - |
| 6. シーム分割 | - | - | 複製頂点のみプレート側をコピー | - | 段差セルを2枚に分割 |
| 7. Backfill | 第2レイヤーのみ生成 | 第2レイヤー用 | - | 第2レイヤー用に生成 | 第2レイヤーのみ |
| 8. ポリゴン削減 | - | - | 残った頂点は維持 | - | 面数を削減 |

## UI パラメータと対応段階

| UI | 効く段階 |
|---|---|
| Model / Quality (`num_tokens`) | 0 |
| High-Res Depth | 2 |
| Edge Threshold | 2（`1.000`=Off で 2 の縁処理、4、6 のシーム分割を無効化） |
| Sky / Masked Area | 2, 3 |
| Small Component Faces | 6, 7 |
| Fill Occlusion / Fill Margin | 7 |
| Backfill Parallax Cut | 7（backfill メッシュの視差カットのみ。backfill 生成は再計算しない） |
| Backfill Front Clamp / Far Clamp / Hole Preclaim / Far Priority | 7（backfill 生成深度・割り当ての調整。backfill のみ再生成） |
| Reduce Polygons | 8 |

固定しきい値 / UI既定値:

- mesh seam split: relative depth jump `0.10`
- Fill Margin UI: original image long edge percentage, default `25%`; converted to processing-grid `marginPx` before `Backfill.generate`
- Backfill Parallax Cut: scene median disparity multiplier, default `0.50`
- Backfill Front Clamp: max generated disparity multiplier, default `1.00`
- Backfill Far Clamp: max generated depth multiplier, default `4.0`
- Backfill Hole Preclaim: black-hole-only far-wins preclaim distance, default `3px`, `0` disables it
- Backfill Far Priority: local far-label override distance, default `12px`, `0` disables it
- backfill 種検出: relative depth jump `0.10`
- backfill 平面フィット: 支持帯 `24px` / 支持点上限 `600` / 評価クランプ帯 ラベル範囲 `±50%`
- backfill ブリッジ統合: 相互予測誤差 `0.15` 未満 / 合同フィット残差 `0.08` 以下
- ColorPatch 帯・側判定: relative depth jump `0.10`
