// backfill.js — 遮蔽穴インペイント（docs/archive/PLAN_INPAINT_HISTORY.md 参照）
// viewer が深度段差で面を除去して開く「幅ゼロの隙間」と、エッジ切断で消えた画素の両方を対象に、
// 深度不連続の奥側画素を種として、深度（種を境界値にした disparity の調和補間）と
// 色（伝播 + 拡散）を前景の裏へ伸長し、第2レイヤー（world position + テクスチャ）を生成する。
// 手前側の位置・色は一切参照しない。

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
    // opts: { marginPx, jumpTol, holePreclaimPx, farPriorityPx }
    // 戻り値: { worldPos: Float32[H*W*4], colorTex, validMask: Uint8, width, height, stats } | null
    function generate(input, opts) {
        const { depth, validMask, holeMask, intrinsics, width: W, height: H } = input;
        const marginPx = Math.max(1, (opts && opts.marginPx) || 48);
        // viewer.removeInvalidAndDiscontinuousFaces の relativeDepthThreshold と同じ既定値。
        // これを超える段差で面が除去され隙間が開くため、同じ基準で種を検出する。
        const jumpTol = (opts && opts.jumpTol) || 0.10;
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

        // 色の基準（元解像度→モデル解像度）。種の色の伝播に使う。
        const colorBase = resampleColor(input.color, W, H);

        // ---- 1e. 種の depth/色をロバスト化（突出画素・混色・縞の無視）----
        // エッジ直上の種は、前景との混色や、わずかに残った中間段差
        // （＝背景の台地より手前に突出した薄い帯）を含みやすい。これらは段差で別ラベルに
        // なり、前景に隣接するため割り当てで勝ってしまい、手前へ伸びる・縞になる原因になる。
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

        // カーテンクランプ: 前景の下では「局所前景のすぐ裏」より手前に出さない。
        // 前景シルエット際で fill が前景の背中へ寄るため、視点を振ったときの
        // 開き幅（∝ 前景と fill の disparity 差）が小さくなる。
        function curtainCap(i, v) {
            if (!validMask[i]) return v;
            const cap = invDisp[i] / (1 + jumpTol);
            return v > cap ? cap : v;
        }

        // ---- 2. 種から背景面を割り当てる（最大 marginPx）----
        // 各種から disparity・ラベル・色を同時に伝播する。各穴/前景画素は、種からの
        // コストが最小の背景面に割り当てられる。ここでの深度は種の値の
        // ままの仮の値で、割り当ての比較にだけ使う。実際の深度は節3で決める。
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
                        const candidate = bgDisp[i];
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

        // 見えている幅が広く、前景から奥へ離れた背景面ほど遠くまで延ばす。距離だけで決めると、
        // 前景の横に覗く小さな物（葉・椅子の背など）が、壁や床より先に前景の裏へ長く延びる。
        const MIN_NEARNESS = 0.4;      // 前景との disparity 比の下限。空などの遠景が勝ちすぎるのを防ぐ
        const extent = visibleExtent();
        const buckets = new Map();     // 到達コスト（整数）-> 画素
        const cost = new Float64Array(N).fill(Infinity);
        const COST_SCALE = 1024;
        let maxBucket = 0;
        const enqueue = (i, c) => {
            cost[i] = c;
            const b = Math.floor(c * COST_SCALE);
            if (!buckets.has(b)) buckets.set(b, []);
            buckets.get(b).push(i);
            if (b > maxBucket) maxBucket = b;
        };
        for (let k = 0; k < seedListLen; k++) enqueue(seedList[k], 0);
        for (let k = 0; k < preclaimOrderLen; k++) {
            const i = preclaimOrder[k];
            enqueue(i, 0);
        }
        for (let b = 0; b <= maxBucket; b++) {
            const bucket = buckets.get(b);
            if (!bucket) continue;
            for (let q = 0; q < bucket.length; q++) {   // 処理中に同じ段へ追加されることがある
                const i = bucket[q];
                if (Math.floor(cost[i] * COST_SCALE) !== b || dist[i] >= marginPx) continue;
                const x = i % W, y = (i / W) | 0;
                for (let k = 0; k < 4; k++) {
                    const nx = x + DX4[k], ny = y + DY4[k];
                    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                    const j = ny * W + nx;
                    if (seed[j]) continue;
                    const nearness = Math.max(MIN_NEARNESS, validMask[j] ? bgDisp[i] / invDisp[j] : 0);
                    const c = cost[i] + nearness * nearness / extent[k][root[i]];
                    if (c >= cost[j]) continue;
                    const isForeground = validMask[j] === 1 && invDisp[j] > bgDisp[i] * (1 + jumpTol);
                    if (!holeMask[j] && !isForeground) continue;
                    if (dist[j] < 0) filledPx++;
                    dist[j] = dist[i] + 1;
                    inherit(j, i);
                    bgDisp[j] = bgDisp[i];
                    synth[j] = 1;
                    enqueue(j, c);
                }
            }
            buckets.delete(b);
        }
        if (filledPx === 0) {
            console.log('[Backfill] seeds found but nothing to fill', { seedCount });
            return null;
        }
        const synthList = new Int32Array(N);
        let synthListLen = 0;
        for (let i = 0; i < N; i++) if (synth[i]) synthList[synthListLen++] = i;

        // ---- 2b. 局所的な奥側優先 ----
        // 近い seed が勝ちやすいため、手前寄りの seed が細い帯として奥穴へ伸びることがある。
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
                    bgDisp[i] = bgDisp[j];
                    dist[i] = Math.min(marginPx, Math.max(0, dist[j]) + 1);
                    farPriorityOverrides++;
                }
            }
        }

        // ---- 2d. 割り当て境界の整形 ----
        // 種ごとに延びる距離が違うため、背景面どうしの境目が1px幅のギザギザになる。
        // 段差のある境目では手前から奥への細い筋に見えるので、3x3 の多数決でならす。
        {
            const SMOOTH_PASSES = 6;
            const next = new Int32Array(synthListLen);   // 引き継ぎ元の画素。-1 = 変更なし
            for (let p = 0; p < SMOOTH_PASSES; p++) {
                let changed = false;
                for (let s = 0; s < synthListLen; s++) {
                    const i = synthList[s], x = i % W, y = (i / W) | 0;
                    next[s] = -1;
                    let same = 0, other = -1, votes = 0;
                    for (let k = 0; k < 8; k++) {
                        const nx = x + DX8[k], ny = y + DY8[k];
                        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                        const j = ny * W + nx;
                        if (!synth[j] && !seed[j]) continue;
                        if (label[j] === label[i]) same++;
                        else if (votes === 0) { other = j; votes = 1; }
                        else votes += label[j] === label[other] ? 1 : -1;
                    }
                    if (votes > same) { next[s] = other; changed = true; }
                }
                if (!changed) break;
                for (let s = 0; s < synthListLen; s++) {
                    const j = next[s], i = synthList[s];
                    // 前景より手前になる面は引き継がない
                    if (j < 0 || (validMask[i] && !(invDisp[i] > bgDisp[j] * (1 + jumpTol)))) continue;
                    inherit(i, j);
                    bgDisp[i] = bgDisp[j];
                }
            }
        }

        // ---- 2c. 残り穴を最寄りリムで閉じる（黒穴を消す・奥へ出さない）----
        // margin 外に残った holeMask 画素が黒く残ると視差で穴が見える。層(synth∪seed)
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

        // ---- 3. 深度の補間 ----
        // 種の disparity を境界値にしたラプラス方程式を、背景面（ラベル）ごとに解く。
        // 3D の平面は disparity が画面座標の1次式なので、両側に見えている床や壁はそのまま再現できる。
        // 解は境界値の範囲を超えないため、見えている背景より手前へは伸びない。
        // 平面を当てはめて外挿すると、壁と床のように折れた面や輪郭際の誤差で手前へ大きく伸びる。
        const disp = new Float32Array(N);
        for (let i = 0; i < N; i++) if (seed[i] || synth[i]) disp[i] = bgDisp[i];
        solveLaplace(disp, synthList.subarray(0, synthListLen), synth, seed, label, W, H);
        for (let k = 0; k < synthListLen; k++) {
            const i = synthList[k];
            disp[i] = curtainCap(i, disp[i]);              // 前景の下では局所前景のすぐ裏まで
        }

        // 種ごと・向きごとの、延ばす向きと反対側へ段差なしで見えている幅（px）
        // 戻り値の [d][i] は、種 i を向き d へ延ばすときの幅
        function visibleExtent() {
            const out = [];
            for (let d = 0; d < 4; d++) {
                const run = new Int16Array(N);
                const step = -(DY4[d] * W + DX4[d]);
                for (let q = 0; q < N; q++) {
                    const i = step > 0 ? N - 1 - q : q;
                    if (!validMask[i]) continue;
                    run[i] = 1;
                    const nx = i % W - DX4[d], ny = ((i / W) | 0) - DY4[d];
                    if (nx < 0 || nx >= W || ny < 0 || ny >= H || !validMask[i + step]) continue;
                    const ratio = depth[i] / depth[i + step];
                    if (Math.max(ratio, 1 / ratio) <= 1 + jumpTol) run[i] = Math.min(marginPx, run[i + step] + 1);
                }
                out.push(run);
            }
            return out;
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
        // 初期値 = 割り当てで伝播した奥側エッジの中央値色（1e）。そのままでは種色を延長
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
            // 種までの距離が最短になるよう、隣の種を採用していく（割り当ては4近傍なので偏る）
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
                    const expect = seedDispRobust[r];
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
            holePreclaimPx,
            holePreclaimFilled,
            holePreclaimOverrides,
            farPriorityPx,
            farPriorityOverrides,
            labels: labelCount,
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

    // list の画素について、同じラベルの4近傍の平均になる値を求める（seed は固定、領域の外は勾配0）。
    // 広い間隔から順に均して大まかな形を作り、SOR で仕上げる
    function solveLaplace(value, list, synth, seed, label, W, H) {
        const n = list.length;
        const near = new Int32Array(n * 4);
        const relax = (spacing, passes, omega) => {
            for (let k = 0; k < n; k++) {
                const i = list[k], x = i % W, y = (i / W) | 0;
                for (let d = 0; d < 4; d++) {
                    const nx = x + DX4[d] * spacing, ny = y + DY4[d] * spacing;
                    const j = ny * W + nx;
                    const ok = nx >= 0 && nx < W && ny >= 0 && ny < H &&
                        (synth[j] || seed[j]) && label[j] === label[i];
                    near[k * 4 + d] = ok ? j : i;   // 外は自分自身 = 勾配0
                }
            }
            for (let p = 0; p < passes; p++) {
                for (let q = 0; q < n; q++) {
                    const k = p % 2 ? n - 1 - q : q, i = list[k];
                    if (seed[i]) continue;
                    let sum = 0, count = 0;
                    for (let d = k * 4; d < k * 4 + 4; d++) if (near[d] !== i) { sum += value[near[d]]; count++; }
                    if (count) value[i] += omega * (sum / count - value[i]);
                }
            }
        };
        for (let spacing = 64; spacing > 1; spacing /= 2) relax(spacing, 6, 1);
        relax(1, 60, 1.9);
        relax(1, 4, 1);
    }

    return { generate };
})();
