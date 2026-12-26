# 実装状況

最終更新: 2026-12-26

## 現在の構成

単一画像をブラウザ内で MoGe-3（または MoGe-2）に入力し、metric depth、world position、メッシュ、
backfill を生成する。画像と推論結果は外部へ送信しない。モデルと JavaScript ライブラリの
初回取得時のみネットワークを使用する。

処理順と各段階が変更する対象は [PIPELINE.md](PIPELINE.md)、使い方・UI 仕様・ライセンスは
[README.md](README.md) を正本とする。

## 実装済み

- MoGe-3 ViT-L（WebGPU）、MoGe-2 ViT-S / ViT-B（WebGPU → WASM フォールバック）/ ViT-L（WebGPU）
- focal / shift / intrinsics / metric depth の復元、長辺最大 2048px の高解像度化
- 縁の処理（DepthModes）: 縁の画素は候補の面から1つを選ぶ
- Sky Backdrop、ColorPatch、段差セルの near/far 分割、Backfill / Fill B
- メッシュ / 点群 / ワイヤーフレーム / Unlit / No Color 表示、ポリゴン削減（Web Worker）
- Adjust Horizontal Grid、Set Orbit Center、Maya 風カメラ操作
- EXR / PNG / OBJ ZIP / GLB 出力

## 直近の変更（2026-12-26）

- **MoGe-3 に対応。** 旧 MoGe-2 ONNX の配布元が 2026-12-11 に公開終了（404）したため、配布元も変更。
  重みは CC BY-NC-SA 4.0 なので、アプリ全体を非商用扱いに変更
- 縁の処理を JBU + EdgeSnap + SkyMaskColorFill の3段から DepthModes の1段に統合。Snap Width を廃止
- ゆがみ対策: MoGe-2 の入力で縦横比を維持。デコーダ解像度（16px/トークン）をそのまま使用。
  入力縮小を canvas からアンチエイリアス付きバイキュービックに変更（公式と同じ）
- 穴埋め: Backfill に背景の細かい質感を補完。輪郭や細い柱を削っていたポリゴン削減後の
  「境界の掃除」を廃止
- Backfill の深度を平面の外挿から境界値の補間に変更し、背景が前景の裏で手前へ伸びる問題を修正。
  見えている幅と前景からの深度差で、延ばす面を選ぶ。Front / Far Clamp は不要になり廃止
- three.js r128 → 0.188（ES module）、onnxruntime-web 1.20.1 → 1.31.1
- 修正: High-Res Depth ON のとき Apply Mask OFF が効いていなかった

## 要実機確認

- 実 GPU での MoGe-3 の速度とメモリ使用量（num_tokens 2500 まで）
- モデルの初回ダウンロードと Cache API への保存（約1.5GB）
- 縦長・横長・WebP / AVIF などの入力

## 履歴

完了済みの計画・検討ログは `docs/archive/` にある。

- [初期 DA3 版計画](docs/archive/PLAN_DA3_INITIAL.md)
- [MoGe-2 移行計画](docs/archive/PLAN_MOGE_MIGRATION.md)
- [Backfill / EdgeSnap 履歴](docs/archive/PLAN_INPAINT_HISTORY.md)
- [Edge Color / ColorPatch 履歴](docs/archive/PLAN_EDGE_COLOR_HISTORY.md)
- [Depth Upsampling 履歴](docs/archive/PLAN_DEPTH_UPSAMPLE_HISTORY.md)
- [最適化計画](docs/archive/PLAN_OPTIMIZE.md)
