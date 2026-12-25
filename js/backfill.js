// backfill.js — 遮蔽穴インペイント（docs/archive/PLAN_INPAINT_HISTORY.md 参照）
// viewer が深度段差で面を除去して開く「幅ゼロの隙間」と、エッジ切断で消えた画素の両方を対象に、
// 深度不連続の奥側画素を種として深度（ラベル毎の disparity 平面フィット + ラプラス平滑化）と
// 色（伝播 + 拡散）を前景の裏へ伸長し、第2レイヤー（world position + テクスチャ）を生成する。
// 前景を挟んで分かれた共面ラベルはブリッジ統合し（2d）、前景の下の生成深度は
// 「局所前景のすぐ裏」へカーテンクランプする（節3）。手前側の位置・色は一切参照しない。

const Backfill = (function () {

    const DX4 = [1, -1, 0, 0];
    const DY4 = [0, 0, 1, -1];
    const DX8 = [1, -1, 0, 0, 1, 1, -1, -1];
    const DY8 = [0, 0, 1, -1, 1, -1, 1, -1];

    // 元解像度の ImageData をモデル解像度 W×H へバイリニア縮小
    function resampleColor(imageData, W, H) {
        const sw = imageData.width, sh = imageData.height;
        const src = imageData.data;
        const out = new Uint8Array(W * H * 4);
        for (let y = 0; y < H; y++) {
            const fy = (y + 0.5) * sh / H - 0.5;
            const y0 = Math.max(0, Math.floor(fy)), y1 = Math.min(sh - 1, y0 + 1);
            const wy = fy - y0;
            for (let x = 0; x < W; x++) {
                const fx = (x + 0.5) * sw / W - 0.5;
                const x0 = Math.max(0, Math.floor(fx)), x1 = Math.min(sw - 1, x0 + 1);
                const wx = fx - x0;
                const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4;
                const i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
                const oi = (y * W + x) * 4;
                for (let c = 0; c < 4; c++) {
                    const v0 = src[i00 + c] * (1 - wx) + src[i10 + c] * wx;
                    const v1 = src[i01 + c] * (1 - wx) + src[i11 + c] * wx;
                    out[oi + c] = Math.round(v0 * (1 - wy) + v1 * wy);
                }
            }
        }
        return out;
    }

    // 4ch の box blur（横→縦、累積和）。4ch 目を重みとして使う
    function boxBlur4(a, W, H, r) {
        const line = new Float64Array((Math.max(W, H) + 1) * 4);
        const run = (start, stride, n) => {
            for (let k = 0; k < n; k++) {
                for (let c = 0; c < 4; c++) line[(k + 1) * 4 + c] = line[k * 4 + c] + a[(start + k * stride) * 4 + c];
            }
            for (let k = 0; k < n; k++) {
                const lo = Math.max(0, k - r) * 4, hi = Math.min(n, k + r + 1) * 4;
                for (let c = 0; c < 4; c++) a[(start + k * stride) * 4 + c] = line[hi + c] - line[lo + c];
            }
        };
        for (let y = 0; y < H; y++) run(y * W, 1, W);
        for (let x = 0; x < W; x++) run(x, W, H);
    }

    // メイン処理
    // input: { depth: Float32[H*W](metric), validMask: Uint8(切断後有効), holeMask: Uint8(エッジ切断で消えた画素),
    //          intrinsics: {fx,fy,cx,cy}(正規化), color: ImageData(元解像度), width, height }
    // opts: { marginPx, jumpTol, frontDispLimit, maxDepthFactor, holePreclaimPx, farPriorityPx }
    // 戻り値: { worldPos: Float32[H*W*4], colorTex, validMask: Uint8, width, height, stats } | null
    function generate(input, opts) {
        const { depth, validMask, holeMask, intrinsics, width: W, height: H } = input;
        const marginPx = Math.max(1, (opts && opts.marginPx) || 48);
        // viewer.removeInvalidAndDiscontinuousFaces の relativeDepthThreshold と同じ既定値。
        // これを超える段差で面が除去され隙間が開くため、同じ基準で種を検出する。
        const jumpTol = (opts && opts.jumpTol) || 0.10;
        const frontDispLimit = Math.max(0.001, (opts && opts.frontDispLimit) || 1.0);
        const maxDepthFactor = Math.max(1.0, (opts && opts.maxDepthFactor) || 4.0);
        const COLLAR_PX = 4;      // 奥面への食い込み幅（継ぎ目を主メッシュの裏に隠す）
        const PUSH_BASE = 0.015;  // 層全体の基礎押し込み（z-fighting とクラック回避）
        const PUSH_BACK = 0.04;   // 種から離れるほど追加で奥へ押し込む最大比率
        const RAMP_PX = 12;       // PUSH_BACK がフルに効くまでの距離
        const holePreclaimPx = Math.max(0, Math.floor((opts && opts.holePreclaimPx) ?? 3));
        const farPriorityPx = Math.max(0, Math.floor((opts && opts.farPriorityPx) ?? 12));
        const N = W * H;
        const invDisp = new Float64Array(N);
        for (let i = 0; i < N; i++) invDisp[i] = 1 / depth[i];

        // ---- 1a. 種の検出: 有効画素同士の深度不連続エッジの「奥側」画素 ----
        // （面除去で開く幅ゼロの隙間に対応。手前側は種にしない）
        const seed = new Uint8Array(N);
        let seedCount = 0;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = y * W + x;
                if (!validMask[i]) continue;
                for (let k = 0; k < 2; k++) {
                    const nx = x + (k === 0 ? 1 : 0), ny = y + (k === 0 ? 0 : 1);
                    if (nx >= W || ny >= H) continue;
                    const j = ny * W + nx;
                    if (!validMask[j]) continue;
                    const di = depth[i], dj = depth[j];
                    const rel = Math.abs(di - dj) / Math.max(Math.min(di, dj), 1e-6);
                    if (rel > jumpTol) {
                        const f = di > dj ? i : j;
                        if (!seed[f]) { seed[f] = 1; seedCount++; }
                    }
                }
            }
        }

        // ---- 1b. 種の追加: エッジ切断で消えた画素（穴）の奥側境界 ----
        // 穴の連結成分ごとに境界有効画素を分類し、最も手前（=前景）の帯より奥の
        // 画素をすべて種に加える。幾何平均しきい値だと中景の奥面が落ちて最奥1枚に
        // 吸着したため、「最寄り帯(dmin)より jumpTol 以上奥」を全部種にする。前景帯
        // だけ除外するので手前へ突き出さず、複数の背景面がそれぞれラベル付けされる。
        const hlabel = new Int32Array(N).fill(-1);
        const queue = new Int32Array(N);
        {
            let compId = 0;
            for (let start = 0; start < N; start++) {
                if (!holeMask[start] || hlabel[start] >= 0) continue;
                let head = 0, tail = 0;
                queue[tail++] = start;
                hlabel[start] = compId;
                const ringSet = new Set();
                while (head < tail) {
                    const i = queue[head++];
                    const x = i % W, y = (i / W) | 0;
                    for (let k = 0; k < 4; k++) {
                        const dx = DX4[k], dy = DY4[k];
                        const nx = x + dx, ny = y + dy;
                        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                        const j = ny * W + nx;
                        if (holeMask[j] && hlabel[j] < 0) { hlabel[j] = compId; queue[tail++] = j; }
                        else if (validMask[j]) ringSet.add(j);
                    }
                }
                compId++;
                if (ringSet.size < 8) continue;
                let dmin = Infinity, dmax = 0;
                for (const j of ringSet) { const d = depth[j]; if (d < dmin) dmin = d; if (d > dmax) dmax = d; }
                if (!(dmax / dmin >= 1 + jumpTol)) continue;
                const t = dmin * (1 + jumpTol);   // 前景帯の上限。これより奥を全部種に
                for (const j of ringSet) {
                    if (depth[j] > t && !seed[j]) { seed[j] = 1; seedCount++; }
                }
            }
        }
        if (seedCount === 0) {
            console.log('[Backfill] no seeds (no depth discontinuities found)');
            return null;
        }

        // ---- 1c. 襟(collar): 種から奥面に沿って有効画素を数px層へ取り込む ----
        // 種の1px鎖だけだと斜めの段差でピンホールが残り、主メッシュと完全同位置の
        // ためクラックも見え得る。奥面へ COLLAR_PX 食い込ませて重ね、層全体を
        // わずかに奥へ置く（PUSH_BASE、節6）ことで継ぎ目を主メッシュの裏に隠す。
        {
            const cdist = new Int32Array(N).fill(-1);
            let head = 0, tail = 0;
            for (let i = 0; i < N; i++) if (seed[i]) { cdist[i] = 0; queue[tail++] = i; }
            while (head < tail) {
                const i = queue[head++];
                if (cdist[i] >= COLLAR_PX) continue;
                const x = i % W, y = (i / W) | 0;
                const di = invDisp[i];
                for (let k = 0; k < 4; k++) {
                    const dx = DX4[k], dy = DY4[k];
                    const nx = x + dx, ny = y + dy;
                    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                    const j = ny * W + nx;
                    if (cdist[j] >= 0 || !validMask[j]) continue;
                    // 奥面上（種と同等かそれより奥）のみ。前景へは広げない
                    if (invDisp[j] > di * (1 + jumpTol)) continue;
                    cdist[j] = cdist[i] + 1;
                    seed[j] = 1;
                    seedCount++;
                    queue[tail++] = j;
                }
            }
        }

        // ---- 1d. 種を背景面ごとにラベル分け ----
        // 4近傍の種を disparity(=1/depth) 比が近いもの同士で連結成分にまとめる。
        // 前景を挟んで分かれた背景（例: 空 vs 建物）は互いに非隣接なので別ラベルに
        // なり、各ラベルが独立に裏へ延長される（＝各奥側エッジからの延長）。
        // これにより「最奥1枚へ吸着」ではなく「各奥側の面をそれぞれ伸ばす」になる。
        const label = new Int32Array(N).fill(-1);
        let labelCount = 0;
        {
            for (let s = 0; s < N; s++) {
                if (!seed[s] || label[s] >= 0) continue;
                let head = 0, tail = 0;
                queue[tail++] = s; label[s] = labelCount;
                while (head < tail) {
                    const i = queue[head++];
                    const x = i % W, y = (i / W) | 0;
                    const di = invDisp[i];
                    for (let k = 0; k < 4; k++) {
                        const dx = DX4[k], dy = DY4[k];
                        const nx = x + dx, ny = y + dy;
                        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                        const j = ny * W + nx;
                        if (!seed[j] || label[j] >= 0) continue;
                        const dj = invDisp[j];
                        const hi = Math.max(di, dj), lo = Math.min(di, dj);
                        if (hi > lo * (1 + jumpTol)) continue;  // 段差は別背景面
                        label[j] = labelCount; queue[tail++] = j;
                    }
                }
                labelCount++;
            }
        }

        // 色の基準（元解像度→モデル解像度）。BFS での種色伝播に使う。
        const colorBase = resampleColor(input.color, W, H);

        // ---- 1e. 種の depth/色をロバスト化（突出画素・混色・縞の無視）----
        // エッジ直上の種は、前景との混色や、わずかに残った中間段差
        // （＝背景の台地より手前に突出した薄い帯）を含みやすい。これらは段差で別ラベルに
        // なり、前景に隣接するため BFS で勝ってしまい、手前へ伸びる・縞になる原因になる。
        // 各種の近傍窓で「最も奥の台地」を推定し、その台地の深度・色に置き換える:
        //   1. 窓内の有効画素の disparity から far 側(10%ile)を台地の目安 dfar とする
        //   2. dfar 近傍（disp <= dfar*(1+jumpTol)）＝台地の帯だけを集める
        //      → これで前景・突出画素・別の手前面（大 disparity）は自動的に除外される
        //   3. 帯の disparity 中央値を深度ターゲット、帯の色中央値を色にする
        // 近くに台地が無い（本当に手前の孤立背景）場合は帯＝自分自身になり元の値を保つ。
        // 種の描画ジオメトリ（節6）は主メッシュ接続のため元 depth のまま。ここでの値は
        // 「延長のターゲット深度・色」としてのみ使う。
        const ROBUST_R = 4;               // 近傍窓の半径(px)
        const ROBUST_FAR_Q = 0.10;        // 台地 disparity の目安に使う far 側パーセンタイル
        const seedDispRobust = new Float32Array(N);
        const seedColRobust = new Float32Array(N * 3);
        {
            const maxRobustSamples = (ROBUST_R * 2 + 1) * (ROBUST_R * 2 + 1);
            const da = new Float64Array(maxRobustSamples);
            const ra = new Float64Array(maxRobustSamples);
            const ga = new Float64Array(maxRobustSamples);
            const ba = new Float64Array(maxRobustSamples);
            const bd = new Float64Array(maxRobustSamples);
            const br = new Float64Array(maxRobustSamples);
            const bg = new Float64Array(maxRobustSamples);
            const bb = new Float64Array(maxRobustSamples);
            const sortBuf = new Float64Array(maxRobustSamples);
            const median = (arr, len) => { const t = arr.subarray(0, len); t.sort(); return t[len >> 1]; };
            for (let s = 0; s < N; s++) {
                if (!seed[s]) continue;
                const sx = s % W, sy = (s / W) | 0;
                let daLen = 0;
                for (let dy = -ROBUST_R; dy <= ROBUST_R; dy++) {
                    const ny = sy + dy; if (ny < 0 || ny >= H) continue;
                    for (let dx = -ROBUST_R; dx <= ROBUST_R; dx++) {
                        const nx = sx + dx; if (nx < 0 || nx >= W) continue;
                        const j = ny * W + nx;
                        if (!validMask[j]) continue;              // 穴は対象外
                        da[daLen] = invDisp[j];
                        ra[daLen] = colorBase[j * 4]; ga[daLen] = colorBase[j * 4 + 1]; ba[daLen] = colorBase[j * 4 + 2];
                        daLen++;
                    }
                }
                if (daLen === 0) {
                    seedDispRobust[s] = invDisp[s];
                    seedColRobust[s * 3] = colorBase[s * 4];
                    seedColRobust[s * 3 + 1] = colorBase[s * 4 + 1];
                    seedColRobust[s * 3 + 2] = colorBase[s * 4 + 2];
                    continue;
                }
                sortBuf.set(da.subarray(0, daLen));
                const sorted = sortBuf.subarray(0, daLen);
                sorted.sort();
                const dfar = sorted[Math.floor(daLen * ROBUST_FAR_Q)];
                const thr = dfar * (1 + jumpTol);            // 台地の帯（前景・突出画素を除外）
                let bdLen = 0;
                for (let k = 0; k < daLen; k++) {
                    if (da[k] <= thr) { bd[bdLen] = da[k]; br[bdLen] = ra[k]; bg[bdLen] = ga[k]; bb[bdLen] = ba[k]; bdLen++; }
                }
                seedDispRobust[s] = median(bd, bdLen);
                seedColRobust[s * 3] = median(br, bdLen);
                seedColRobust[s * 3 + 1] = median(bg, bdLen);
                seedColRobust[s * 3 + 2] = median(bb, bdLen);
            }
        }

        // ---- 1f. ラベル毎の disparity 平面フィット ----
        // 等深度（disparity 一定）の延長は、斜めの面（床・机・壁）で「エッジの深度のまま
        // 手前エッジまで長く伸びる板」を作る。3D の平面はスクリーン座標に対して disparity が
        // アフィン（1/z = a*x + b*y + c）になるため、ラベルごとに (x, y, disparity) へ平面を
        // フィットし、延長ターゲットを「各画素のレイとそのラベル平面の交点」に置き換える。
        // 種帯（幅 COLLAR_PX）だけでは延長方向の勾配を拘束できないので、種から台地内を
        // FIT_SUPPORT_PX まで広げた有効画素も支持点に加える。
        const FIT_SUPPORT_PX = 24;    // フィット支持点を台地内へ広げる距離(px)
        const FIT_MIN_SAMPLES = 12;   // これ未満は定数（等深度）フォールバック
        const FIT_MAX_SAMPLES = 600;  // フィットに使う支持点の上限（間引き）
        const FIT_BAND_EXTRA = 0.5;   // 平面評価のクランプ帯: ラベル内 disparity 範囲の拡張率
        const MERGE_TOL = 0.15;       // 2d: 相互予測の相対誤差がこれ未満なら同一面として統合
        const JOINT_RMS_TOL = 0.08;   // 2d: 統合後の合同フィット残差の上限（超えたら取り消し）

        // (x,y)→disparity の centered ridge 最小二乗 + 相対残差による外れ値1回除去。
        // 薄い種帯で拘束の無い方向の勾配は ridge により 0（等深度）へ縮退する。
        // lo/hi は評価時のクランプ帯（外挿の暴走防止）。
        function fitAffine(xs, ys, ds) {
            const n = ds.length;
            const sorted = ds.slice().sort((a, b) => a - b);
            const pct = (q) => sorted[Math.min(n - 1, Math.floor(n * q))];
            const result = {
                a: 0, b: 0, c: sorted[n >> 1], cx: 0, cy: 0, rms: 0,
                lo: pct(0.02) / (1 + FIT_BAND_EXTRA), hi: pct(0.98) * (1 + FIT_BAND_EXTRA)
            };
            for (let k = 0; k < n; k++) { result.cx += xs[k]; result.cy += ys[k]; }
            result.cx /= n; result.cy /= n;
            if (n < FIT_MIN_SAMPLES) return result;
            const keep = new Uint8Array(n).fill(1);
            for (let pass = 0; pass < 2; pass++) {
                let cx = 0, cy = 0, cd = 0, m = 0;
                for (let k = 0; k < n; k++) if (keep[k]) { cx += xs[k]; cy += ys[k]; cd += ds[k]; m++; }
                if (m < FIT_MIN_SAMPLES) break;   // 外れ値除去で減りすぎたら前パスの結果を使う
                cx /= m; cy /= m; cd /= m;
                let sxx = 0, sxy = 0, syy = 0, sxd = 0, syd = 0;
                for (let k = 0; k < n; k++) {
                    if (!keep[k]) continue;
                    const dx = xs[k] - cx, dy = ys[k] - cy, dd = ds[k] - cd;
                    sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
                    sxd += dx * dd; syd += dy * dd;
                }
                const lam = 1e-3 * (sxx + syy) * 0.5 + 1e-12;
                const det = (sxx + lam) * (syy + lam) - sxy * sxy;
                result.a = ((syy + lam) * sxd - sxy * syd) / det;
                result.b = ((sxx + lam) * syd - sxy * sxd) / det;
                result.c = cd; result.cx = cx; result.cy = cy;
                const absr = [];
                let sq = 0, mm = 0;
                for (let k = 0; k < n; k++) {
                    if (!keep[k]) continue;
                    const r = (ds[k] - (result.a * (xs[k] - cx) + result.b * (ys[k] - cy) + cd)) / ds[k];
                    absr.push(Math.abs(r)); sq += r * r; mm++;
                }
                result.rms = Math.sqrt(sq / mm);
                if (pass === 1) break;
                absr.sort((p, q) => p - q);
                const thr = Math.max(3 * absr[absr.length >> 1], 0.01);
                for (let k = 0; k < n; k++) {
                    if (!keep[k]) continue;
                    const r = Math.abs(ds[k] - (result.a * (xs[k] - cx) + result.b * (ys[k] - cy) + result.c)) / ds[k];
                    if (r > thr) keep[k] = 0;
                }
            }
            return result;
        }

        // 支持点の収集: 各ラベルの種（robust disparity）+ 種から台地内へ広げた有効画素（raw disparity）
        const sampX = [], sampY = [], sampD = [];
        for (let l = 0; l < labelCount; l++) { sampX.push([]); sampY.push([]); sampD.push([]); }
        for (let i = 0; i < N; i++) {
            if (!seed[i]) continue;
            const l = label[i];
            sampX[l].push(i % W); sampY[l].push((i / W) | 0); sampD[l].push(seedDispRobust[i]);
        }
        {
            const sdist = new Int32Array(N).fill(-1);
            const slab = new Int32Array(N).fill(-1);
            let head = 0, tail = 0;
            for (let i = 0; i < N; i++) if (seed[i]) { sdist[i] = 0; slab[i] = label[i]; queue[tail++] = i; }
            while (head < tail) {
                const i = queue[head++];
                if (sdist[i] >= FIT_SUPPORT_PX) continue;
                const x = i % W, y = (i / W) | 0;
                const di = invDisp[i];
                for (let k = 0; k < 4; k++) {
                    const dx = DX4[k], dy = DY4[k];
                    const nx = x + dx, ny = y + dy;
                    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                    const j = ny * W + nx;
                    if (sdist[j] >= 0 || !validMask[j]) continue;
                    const dj = invDisp[j];
                    const hi = Math.max(di, dj), lo = Math.min(di, dj);
                    if (hi > lo * (1 + jumpTol)) continue;   // 台地の外（段差越え）は含めない
                    sdist[j] = sdist[i] + 1;
                    slab[j] = slab[i];
                    sampX[slab[j]].push(nx); sampY[slab[j]].push(ny); sampD[slab[j]].push(dj);
                    queue[tail++] = j;
                }
            }
        }
        const planes = new Array(labelCount);
        for (let l = 0; l < labelCount; l++) {
            const xs = sampX[l], ys = sampY[l], ds = sampD[l];
            if (ds.length > FIT_MAX_SAMPLES) {
                const step = Math.ceil(ds.length / FIT_MAX_SAMPLES);
                const fx = [], fy = [], fd = [];
                for (let k = 0; k < ds.length; k += step) { fx.push(xs[k]); fy.push(ys[k]); fd.push(ds[k]); }
                planes[l] = fitAffine(fx, fy, fd);
            } else {
                planes[l] = fitAffine(xs, ys, ds);
            }
        }

        // 延長ターゲット: ラベル平面のこの画素での disparity（クランプ帯つき）。
        // 前景の裏かどうかは見ない（BFS の isForeground 判定や奥側優先の比較に使うため、
        // カーテンクランプは節3の出力時にのみ適用する）。
        function targetDisp(l, j) {
            const P = planes[l];
            const x = j % W, y = (j / W) | 0;
            let v = P.a * (x - P.cx) + P.b * (y - P.cy) + P.c;
            if (v < P.lo) v = P.lo; else if (v > P.hi) v = P.hi;
            return v;
        }

        // カーテンクランプ: 前景の下では「局所前景のすぐ裏」より手前に出さない。
        // 前景シルエット際で fill が前景の背中へ寄るため、視点を振ったときの
        // 開き幅（∝ 前景と fill の disparity 差）が小さくなる。
        function curtainCap(i, v) {
            if (!validMask[i]) return v;
            const cap = invDisp[i] / (1 + jumpTol);
            return v > cap ? cap : v;
        }

        // ---- 2. 種からマージン付き BFS（最寄り奥側エッジの延長を割り当て）----
        // 多源 BFS で各種から disparity・ラベル・色を同時に伝播する。各穴/前景画素は
        // 「最も近い奥側エッジ」に割り当てられ、その背景面の等深度延長になる。前景を
        // 挟んだ反対側の背景とは別ラベルなので、深度も色も混ざらない。
        const synth = new Uint8Array(N);
        const dist = new Int32Array(N).fill(-1);
        const bgDisp = new Float32Array(N);
        const colorF = new Float32Array(N * 3);
        let filledPx = 0;
        const root = new Int32Array(N);      // 割り当て元の種。模様の折り返し（節5b）の軸
        // j に i の割り当て（背景面・色・種）を引き継ぐ
        const inherit = (j, i) => {
            label[j] = label[i];
            root[j] = root[i];
            colorF[j * 3] = colorF[i * 3];
            colorF[j * 3 + 1] = colorF[i * 3 + 1];
            colorF[j * 3 + 2] = colorF[i * 3 + 2];
        };
        const seedList = new Int32Array(N);
        let seedListLen = 0;
        for (let i = 0; i < N; i++) {
            if (!seed[i]) continue;
            dist[i] = 0;
            root[i] = i;
            bgDisp[i] = seedDispRobust[i];       // 突出画素を無視した台地深度をターゲットに
            colorF[i * 3] = seedColRobust[i * 3];
            colorF[i * 3 + 1] = seedColRobust[i * 3 + 1];
            colorF[i * 3 + 2] = seedColRobust[i * 3 + 2];
            seedList[seedListLen++] = i;
        }

        // ---- 2a. 黒穴内だけの奥側 preclaim ----
        // seed 全体から holeMask へ数pxだけ先に自己深度を広げる。同じ黒穴画素に複数 seed が
        // 届いた場合は、より奥（小さい disparity）の値だけが勝つ。ここでは foreground 裏へは
        // 入らないので、黒い削れ幅ぶんの初期割り当てだけを奥側優先にできる。
        let holePreclaimFilled = 0, holePreclaimOverrides = 0;
        const preclaimOrder = new Int32Array(N);
        let preclaimOrderLen = 0;
        {
            const passes = Math.min(holePreclaimPx, marginPx);
            let frontier = new Int32Array(N);
            let nextFrontier = new Int32Array(N);
            frontier.set(seedList.subarray(0, seedListLen));
            let frontierLen = seedListLen;
            const candSrc = new Int32Array(N).fill(-1);
            const candDisp = new Float32Array(N);
            const candList = new Int32Array(N);
            for (let p = 0; p < passes && frontierLen; p++) {
                let candListLen = 0;
                for (let f = 0; f < frontierLen; f++) {
                    const i = frontier[f];
                    const x = i % W, y = (i / W) | 0;
                    for (let k = 0; k < 4; k++) {
                        const dx = DX4[k], dy = DY4[k];
                        const nx = x + dx, ny = y + dy;
                        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                        const j = ny * W + nx;
                        if (!holeMask[j]) continue;
                        const candidate = targetDisp(label[i], j);
                        if (dist[j] >= 0 && !(candidate < bgDisp[j] / (1 + jumpTol))) continue;
                        if (candSrc[j] < 0) {
                            candSrc[j] = i;
                            candDisp[j] = candidate;
                            candList[candListLen++] = j;
                        } else if (candidate < candDisp[j] / (1 + jumpTol)) {
                            candSrc[j] = i;
                            candDisp[j] = candidate;
                        }
                    }
                }
                let nextFrontierLen = 0;
                for (let c = 0; c < candListLen; c++) {
                    const j = candList[c];
                    const src = candSrc[j];
                    candSrc[j] = -1;
                    if (src < 0) continue;
                    const candidate = candDisp[j];
                    if (dist[j] >= 0 && !(candidate < bgDisp[j] / (1 + jumpTol))) continue;
                    if (dist[j] < 0) { filledPx++; holePreclaimFilled++; }
                    else holePreclaimOverrides++;
                    dist[j] = Math.min(p + 1, marginPx);
                    bgDisp[j] = candidate;
                    inherit(j, src);
                    synth[j] = 1;
                    nextFrontier[nextFrontierLen++] = j;
                    preclaimOrder[preclaimOrderLen++] = j;
                }
                const tmp = frontier;
                frontier = nextFrontier;
                nextFrontier = tmp;
                frontierLen = nextFrontierLen;
            }
        }

        let head = 0, tail = 0;
        for (let k = 0; k < seedListLen; k++) queue[tail++] = seedList[k];
        for (let k = 0; k < preclaimOrderLen; k++) queue[tail++] = preclaimOrder[k];
        while (head < tail) {
            const i = queue[head++];
            if (dist[i] >= marginPx) continue;
            const x = i % W, y = (i / W) | 0;
            for (let k = 0; k < 4; k++) {
                const dx = DX4[k], dy = DY4[k];
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                const j = ny * W + nx;
                if (dist[j] >= 0) continue;
                const isHole = holeMask[j] === 1;
                const isForeground = validMask[j] === 1 &&
                    invDisp[j] > bgDisp[i] * (1 + jumpTol);
                if (!isHole && !isForeground) continue;
                dist[j] = dist[i] + 1;
                inherit(j, i);
                // 等深度コピーではなく、割り当てラベル平面のこの画素での disparity を延長ターゲットにする
                bgDisp[j] = targetDisp(label[j], j);
                synth[j] = 1;
                filledPx++;
                queue[tail++] = j;
            }
        }
        if (filledPx === 0) {
            console.log('[Backfill] seeds found but nothing to fill', { seedCount });
            return null;
        }
        const synthList = new Int32Array(N);
        let synthListLen = 0;
        for (let i = 0; i < N; i++) if (synth[i]) synthList[synthListLen++] = i;

        // ---- 2b. 局所的な奥側優先 ----
        // 多源 BFS は最寄り seed が勝つため、手前寄りの seed が細い帯として奥穴へ伸びることがある。
        // ただし全体を最奥1枚に吸わせると別の破綻になる。そこで「近傍から届く、明確に奥の
        // label」だけが最大 farPriorityPx ぶん割り当てを奪えるようにする。
        // 1 pass = 1px の同時更新なので、奥優先は局所に留まり、遠方の最奥面は全域へ届かない。
        let farPriorityOverrides = 0;
        {
            const passes = Math.min(farPriorityPx, marginPx);
            const changed = new Int32Array(N);
            const sources = new Int32Array(N);
            for (let p = 0; p < passes; p++) {
                let changedLen = 0;
                for (let s = 0; s < synthListLen; s++) {
                    const i = synthList[s];
                    const x = i % W, y = (i / W) | 0;
                    let best = bgDisp[i], bj = -1;
                    for (let k = 0; k < 4; k++) {
                        const dx = DX4[k], dy = DY4[k];
                        const nx = x + dx, ny = y + dy;
                        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                        const j = ny * W + nx;
                        if (!seed[j] && !synth[j]) continue;
                        // disparity が小さいほど奥。jumpTol 未満の差は同じ面の揺れとして無視する。
                        if (bgDisp[j] < best / (1 + jumpTol)) { best = bgDisp[j]; bj = j; }
                    }
                    if (bj >= 0) { changed[changedLen] = i; sources[changedLen] = bj; changedLen++; }
                }
                if (!changedLen) break;
                for (let k = 0; k < changedLen; k++) {
                    const i = changed[k], j = sources[k];
                    if (!(bgDisp[j] < bgDisp[i] / (1 + jumpTol))) continue;
                    inherit(i, j);
                    bgDisp[i] = targetDisp(label[i], i);
                    dist[i] = Math.min(marginPx, Math.max(0, dist[j]) + 1);
                    farPriorityOverrides++;
                }
            }
        }

        // ---- 2d. 共面ラベルのブリッジ統合 ----
        // 前景を挟んで左右に分かれた同一面（例: 前景の両側に見える同じ壁・床）は 1d で
        // 別ラベルになり、延長同士が穴の中央でぶつかる disparity 段差になる。段差は
        // メッシュ化時の視差カットで開き、視点を振ると黒い隙間として見える。
        // 割り当てが接しているラベル対について、互いの平面が相手の重心位置の disparity を
        // 予測し合える（相互予測誤差 < MERGE_TOL）なら同一面とみなして統合し、両ラベルの
        // 支持点で合同フィットした1枚の平面で延長を張り直す（内部シームが消える）。
        // 合同フィット残差が JOINT_RMS_TOL を超える組は誤統合として取り消す。
        let mergedGroups = 0, mergedLabels = 0;
        {
            // 割り当て済み領域（synth ∪ seed）内で接触しているラベル対を数える
            const pairCounts = new Map();
            for (let y = 0; y < H; y++) {
                for (let x = 0; x < W; x++) {
                    const i = y * W + x;
                    if (!synth[i] && !seed[i]) continue;
                    const la = label[i];
                    for (let k = 0; k < 2; k++) {
                        const nx = x + (k === 0 ? 1 : 0), ny = y + (k === 0 ? 0 : 1);
                        if (nx >= W || ny >= H) continue;
                        const j = ny * W + nx;
                        if (!synth[j] && !seed[j]) continue;
                        const lb = label[j];
                        if (la === lb) continue;
                        const key = la < lb ? la * labelCount + lb : lb * labelCount + la;
                        pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
                    }
                }
            }
            // 相互予測テストに通った対を union-find でまとめる
            const parent = new Int32Array(labelCount);
            for (let l = 0; l < labelCount; l++) parent[l] = l;
            const find = (l) => { while (parent[l] !== l) { parent[l] = parent[parent[l]]; l = parent[l]; } return l; };
            for (const [key, cnt] of pairCounts) {
                if (cnt < 3) continue;
                const la = (key / labelCount) | 0, lb = key % labelCount;
                const Pa = planes[la], Pb = planes[lb];
                const predAB = Pa.a * (Pb.cx - Pa.cx) + Pa.b * (Pb.cy - Pa.cy) + Pa.c;
                const predBA = Pb.a * (Pa.cx - Pb.cx) + Pb.b * (Pa.cy - Pb.cy) + Pb.c;
                const errAB = Math.abs(predAB - Pb.c) / Pb.c;
                const errBA = Math.abs(predBA - Pa.c) / Pa.c;
                if (Math.max(errAB, errBA) >= MERGE_TOL) continue;
                const ra = find(la), rb = find(lb);
                if (ra !== rb) parent[rb] = ra;
            }
            const groups = new Map();
            for (let l = 0; l < labelCount; l++) {
                const r = find(l);
                if (r === l) continue;
                if (!groups.has(r)) groups.set(r, [r]);
                groups.get(r).push(l);
            }
            const remap = new Int32Array(labelCount).fill(-1);
            for (const [root, members] of groups) {
                const jx = [], jy = [], jd = [];
                for (const l of members) {
                    const xs = sampX[l], ys = sampY[l], ds = sampD[l];
                    const step = Math.max(1, Math.ceil(ds.length * members.length / FIT_MAX_SAMPLES));
                    for (let k = 0; k < ds.length; k += step) { jx.push(xs[k]); jy.push(ys[k]); jd.push(ds[k]); }
                }
                const Pj = fitAffine(jx, jy, jd);
                if (Pj.rms > JOINT_RMS_TOL) continue;   // 共面と言えない → このグループは統合しない
                planes[root] = Pj;
                for (const l of members) remap[l] = root;
                mergedGroups++;
                mergedLabels += members.length;
            }
            if (mergedGroups) {
                for (let i = 0; i < N; i++) {
                    if (!synth[i] && !seed[i]) continue;
                    const r = remap[label[i]];
                    if (r < 0) continue;
                    label[i] = r;
                    // 種は Dirichlet 値（robust disparity）のまま。延長側だけ合同平面で張り直す
                    if (synth[i] && !seed[i]) bgDisp[i] = targetDisp(r, i);
                }
            }
        }

        // ---- 2c. 残り穴を最寄りリムで閉じる（黒穴を消す・奥へ出さない）----
        // BFS の margin 外に残った holeMask 画素が黒く残ると視差で穴が見える。層(synth∪seed)
        // から holeMask 内へ「最も手前(=最大 disparity)のリム値」を伝播して閉じる。最寄りリムを
        // 採るので埋めた面が周囲より奥へ突き出さない。ラベル・色もそのリムから引き継ぐ。
        // 各画素は反復で「より手前のリム」が届けば更新する（単調増加＝収束）。
        {
            const closeList = new Int32Array(N);
            let closeListLen = 0;
            for (let i = 0; i < N; i++) if (holeMask[i] && !seed[i] && !synth[i]) closeList[closeListLen++] = i;
            if (closeListLen) {
                const CLOSE_PASSES = 64;   // 穴を閉じる最大伝播距離(px)。超える巨大穴の芯は黒のまま
                for (let p = 0; p < CLOSE_PASSES; p++) {
                    let changed = false;
                    for (let c = 0; c < closeListLen; c++) {
                        const i = closeList[c];
                        const x = i % W, y = (i / W) | 0;
                        let best = -1, bj = -1;
                        for (let k = 0; k < 4; k++) {
                            const dx = DX4[k], dy = DY4[k];
                            const nx = x + dx, ny = y + dy;
                            if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                            const j = ny * W + nx;
                            if (!(synth[j] || seed[j])) continue;
                            if (bgDisp[j] > best) { best = bgDisp[j]; bj = j; }
                        }
                        if (bj < 0) continue;
                        const cur = synth[i] ? bgDisp[i] : -1;
                        if (best > cur) {
                            synth[i] = 1;
                            bgDisp[i] = best;
                            inherit(i, bj);
                            dist[i] = RAMP_PX;   // 裏当てとして PUSH_BACK フル
                            changed = true;
                        }
                    }
                    if (!changed) break;
                }
                synthListLen = 0;
                for (let i = 0; i < N; i++) if (synth[i]) synthList[synthListLen++] = i;
            }
        }

        // ---- 3. 深度の伸長（同一ラベル内のみ平滑化）----
        // 初期値 = BFS で割り当てた最寄り奥側エッジの disparity（等深度延長）。
        // 同じラベル（同じ背景面）の隣接のみで Gauss-Seidel 平滑化し、別背景面とは
        // 繋がない。これにより深度の異なる背景を跨ぐ「膜」が張られない。各画素は反復
        // 内で frontDispLimit / maxDepthFactor の範囲へクランプ。
        const disp = new Float32Array(N);
        for (let i = 0; i < N; i++) {
            if (seed[i]) { disp[i] = seedDispRobust[i]; continue; }  // Dirichlet も台地深度
            if (synth[i]) disp[i] = curtainCap(i, bgDisp[i]);
        }
        for (let it = 0; it < 40; it++) {
            const forward = (it % 2) === 0;
            for (let k = 0; k < synthListLen; k++) {
                const i = synthList[forward ? k : synthListLen - 1 - k];
                const x = i % W, y = (i / W) | 0;
                let sum = 0, cnt = 0;
                for (let n = 0; n < 4; n++) {
                    const dx = DX4[n], dy = DY4[n];
                    const nx = x + dx, ny = y + dy;
                    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                    const j = ny * W + nx;
                    if (!synth[j] && !seed[j]) continue;
                    if (label[j] !== label[i]) continue;           // 別背景面とは混ぜない
                    sum += disp[j]; cnt++;
                }
                if (cnt === 0) continue;
                let v = sum / cnt;
                const maxDisp = bgDisp[i] * frontDispLimit;
                if (v > maxDisp) v = maxDisp;                  // 既定では割り当てラベル平面より手前に出さない
                const minDisp = bgDisp[i] / maxDepthFactor;
                if (v < minDisp) v = minDisp;                  // 外挿の暴走防止
                disp[i] = curtainCap(i, v);                    // 前景の下では局所前景のすぐ裏まで
            }
        }
        // 層全体を PUSH_BASE 分、さらに種から離れるほど PUSH_BACK 分奥へ押し込む。
        // 継ぎ目は襟（1c）が主メッシュの裏に隠すため、基礎押し込みしても切れ目は見えない。
        const depthOut = new Float32Array(N);
        for (let k = 0; k < synthListLen; k++) {
            const i = synthList[k];
            const t = Math.min(dist[i], RAMP_PX) / RAMP_PX;
            depthOut[i] = (1 / disp[i]) * (1 + PUSH_BASE + PUSH_BACK * t);
        }

        // ---- 5. 色の伸長（同一ラベル内・多スケールで徐々に拡散）----
        // 初期値 = BFS で伝播した最寄り奥側エッジの中央値色（1e）。等深度延長は種色を延長
        // 方向へ平行に敷くため高周波エッジでは縞に見える。間隔を 16,8,4,2,1 と変える à-trous
        // 平滑化で「徐々に広がる」拡散をかけ、少ないパスで遠方まで均して縞を溶かす（別ラベル
        // とは混ぜない）。粗いスケールほど広く、細かいスケールで局所を整える。
        // 細かい模様は消えるので、節5b で背景から補う。
        const ATROUS_SCALES = [16, 8, 4, 2, 1];
        const ATROUS_PASSES = 3;
        for (const s of ATROUS_SCALES) {
            for (let it = 0; it < ATROUS_PASSES; it++) {
                for (let q = 0; q < synthListLen; q++) {
                    const i = synthList[q];
                    const x = i % W, y = (i / W) | 0;
                    const li = label[i];
                    let r = colorF[i * 3], g = colorF[i * 3 + 1], b = colorF[i * 3 + 2], cnt = 1;
                    for (let k = 0; k < 8; k++) {
                        const dx = DX8[k], dy = DY8[k];
                        const nx = x + dx * s, ny = y + dy * s;
                        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                        const j = ny * W + nx;
                        if (!synth[j] && !seed[j]) continue;
                        if (label[j] !== li) continue;
                        r += colorF[j * 3]; g += colorF[j * 3 + 1]; b += colorF[j * 3 + 2]; cnt++;
                    }
                    colorF[i * 3] = r / cnt; colorF[i * 3 + 1] = g / cnt; colorF[i * 3 + 2] = b / cnt;
                }
            }
        }
        addMirroredDetail();

        // ---- 5b. 模様の補完 ----
        // 拡散した色はのっぺりするため、背景側の細かい模様（元の色 - ぼかし）を種のエッジで
        // 折り返して重ねる。明るさは拡散色のままなので継ぎ目は出ない。
        function addMirroredDetail() {
            const DETAIL_MAX_RMS = 12; // これを超えると弱め、2倍で使わない（0..255）
            // 種までの距離が最短になるよう、隣の種を採用していく（BFS は4近傍なので偏る）
            for (let pass = 0; pass < 2; pass++) {
                for (let q = 0; q < synthListLen; q++) {
                    const i = synthList[pass ? synthListLen - 1 - q : q];
                    const x = i % W, y = (i / W) | 0;
                    const d2 = (r) => (r % W - x) ** 2 + (((r / W) | 0) - y) ** 2;
                    let best = d2(root[i]);
                    for (let k = 0; k < 8; k++) {
                        const nx = x + DX8[k], ny = y + DY8[k];
                        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                        const j = ny * W + nx;
                        if ((!synth[j] && !seed[j]) || label[j] !== label[i]) continue;
                        const d = d2(root[j]);
                        if (d < best) { best = d; root[i] = root[j]; }
                    }
                }
            }
            // 縁の数px（種と襟）は手前の色が混ざるので、模様としては使わない
            const usable = (j) => validMask[j] && !synth[j] && !seed[j];
            // 背景だけのぼかし
            const radius = Math.max(2, Math.round(Math.max(W, H) / 300)); // 質感だけを取り出す幅。広いと物の形まで写る
            const low = new Float32Array(N * 4);
            for (let i = 0; i < N; i++) {
                if (!usable(i)) continue;
                for (let c = 0; c < 3; c++) low[i * 4 + c] = colorBase[i * 4 + c];
                low[i * 4 + 3] = 1;
            }
            boxBlur4(low, W, H, radius);
            // 局所コントラスト（二乗平均）。模様ではなく別の物が写っている場所を避けるのに使う
            const contrast = new Float32Array(N * 4);
            for (let i = 0; i < N; i++) {
                if (!usable(i)) continue;
                for (let c = 0; c < 3; c++) {
                    contrast[i * 4 + c] = (colorBase[i * 4 + c] - low[i * 4 + c] / low[i * 4 + 3]) ** 2;
                }
                contrast[i * 4 + 3] = 1;
            }
            boxBlur4(contrast, W, H, radius);
            for (let q = 0; q < synthListLen; q++) {
                const i = synthList[q], r = root[i];
                const rx = r % W, ry = (r / W) | 0;
                const vx = rx - i % W, vy = ry - ((i / W) | 0);
                for (let scale = 1; scale >= 0.25; scale /= 2) {
                    const mx = Math.round(rx + vx * scale), my = Math.round(ry + vy * scale);
                    if (mx < 0 || mx >= W || my < 0 || my >= H) continue;
                    const m = my * W + mx;
                    if (!usable(m)) continue;
                    // 折り返し先が同じ背景面の上にあるときだけ使う
                    const expect = targetDisp(label[i], m);
                    if (Math.abs(invDisp[m] - expect) > 2 * jumpTol * expect) continue;
                    const lw = low[m * 4 + 3];
                    if (!(lw > 0)) continue;
                    const rms = Math.sqrt((contrast[m * 4] + contrast[m * 4 + 1] + contrast[m * 4 + 2]) / (3 * contrast[m * 4 + 3]));
                    const strength = Math.max(0, Math.min(1, 2 - rms / DETAIL_MAX_RMS));
                    for (let c = 0; c < 3; c++) colorF[i * 3 + c] += strength * (colorBase[m * 4 + c] - low[m * 4 + c] / lw);
                    break;
                }
            }
        }

        // 出力テクスチャ: RGB は全画素（非対象は元画像色 → シーム/バイリニアのにじみ防止）、
        // alpha=255 は生成領域 ∪ 種のみ（有効領域の判定用）
        const colorOut = new Uint8Array(N * 4);
        const layerMask = new Uint8Array(N);
        for (let i = 0; i < N; i++) {
            const isLayer = (synth[i] || seed[i]) ? 1 : 0;
            const r = isLayer ? colorF[i * 3] : colorBase[i * 4];
            const g = isLayer ? colorF[i * 3 + 1] : colorBase[i * 4 + 1];
            const b = isLayer ? colorF[i * 3 + 2] : colorBase[i * 4 + 2];
            colorOut[i * 4] = Math.max(0, Math.min(255, Math.round(r)));
            colorOut[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(g)));
            colorOut[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(b)));
            layerMask[i] = isLayer;
            colorOut[i * 4 + 3] = isLayer ? 255 : 0;
        }

        // ---- 6. world position 化(既存パスを流用) ----
        // 種・襟は元 depth を PUSH_BASE 分だけ奥へ。主メッシュのすぐ裏に重なり、
        // 襟の食い込み幅の分だけ視差が付いても継ぎ目が見えない。
        const camPoints = new Float32Array(N * 3);
        const { fx, fy, cx, cy } = intrinsics;
        for (let i = 0; i < N; i++) {
            if (!layerMask[i]) continue;
            const z = seed[i] ? depth[i] * (1 + PUSH_BASE) : depthOut[i];
            const u01 = ((i % W) + 0.5) / W;
            const v01 = (((i / W) | 0) + 0.5) / H;
            camPoints[i * 3] = (u01 - cx) / fx * z;
            camPoints[i * 3 + 1] = (v01 - cy) / fy * z;
            camPoints[i * 3 + 2] = z;
        }
        const wp = WorldPos.fromCameraPoints(camPoints, W, H, layerMask, { scale: 1.0, applyMask: true });

        const stats = { seeds: seedCount, filledPx };
        console.log('[Backfill]', {
            ...stats,
            marginPx,
            jumpTol,
            frontDispLimit,
            maxDepthFactor,
            holePreclaimPx,
            holePreclaimFilled,
            holePreclaimOverrides,
            farPriorityPx,
            farPriorityOverrides,
            labels: labelCount,
            mergedGroups,
            mergedLabels,
            size: `${W}x${H}`
        });
        return {
            worldPos: wp.data,
            colorTex: { data: colorOut, width: W, height: H },
            validMask: layerMask,
            width: W,
            height: H,
            stats
        };
    }

    return { generate };
})();
