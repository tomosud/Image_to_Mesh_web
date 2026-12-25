// depth_modes.js — 深度の高解像度化とエッジ処理を1パスで行う（混合分布デコード）
//
// 考え方は MDA (Bian et al., "Modeling Depth Ambiguity", arXiv:2606.02552) に基づく自前実装:
// 物体の縁の画素は手前/奥のどちらの面か曖昧で、1つの深度に平均すると、どちらの面でもない
// 空中の点（flying point）になる。そこで縁の画素には深度の「仮説」を複数持たせ、
// 平均せずに1つだけ選ぶ。空（mask=0）も独立した仮説として同じ選択に参加する。
//
// MDA は学習済みヘッドが仮説を出すが、MoGe は1画素1深度しか出さないため、
// 仮説は周囲の台地（安定した面）から作る。
//   1. buildHypotheses（モデル解像度）: 窓が1枚の平面で説明できる画素は仮説1つ = 元の値。
//      説明できない画素（縁）は窓内の深度分布の山（台地）と両端を仮説とし、それぞれ
//      disparity 平面と平均色を持つ
//   2. decode（出力解像度）: 縁以外は disparity のバイリニア補間。縁は「元の深度への近さ +
//      色の近さ」が最良の仮説を1つ選び、その平面を評価する
//
// 3D平面は画面座標に対し disparity(1/z) がアフィンなので、斜めの面でも階段にならない。
const DepthModes = (function () {
    const K = 5;                // 1画素あたりの最大仮説数（台地2 + 最前 + 最奥 + 空）
    const R = 5;                // 仮説を集める窓半径（モデル px）
    const MODE_WIDTH = 0.06;    // 1つの山とみなす log depth の幅
    const CONF_TOL = 0.015;     // 3x3 内の log depth 変化がこれを超えるとランプ途中とみなし重みを下げる
    const MIN_MASS = 0.06;      // 山として認める最小の重み比率
    const MIN_CONF = 0.02;      // 山が台地であるために必要な conf の最大値。ランプ途中の山を捨てる
    const PRIOR = 6;            // 元の深度への近さの重み
    const COLOR_CAP = 4;        // 色コストの上限。PRIOR より小さいので台地では色が勝てない
    const COLOR_VAR = 0.0025;   // 色分散の下限（0..1 の RGB）
    const STRIDE = 8;           // 仮説: a, b, c（disparity 平面）, logDepth, r, g, b, colorVar

    const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

    function targetSize(imageWidth, imageHeight, maxLongEdge) {
        const scale = Math.min(1, maxLongEdge / Math.max(imageWidth, imageHeight));
        return {
            width: Math.max(1, Math.round(imageWidth * scale)),
            height: Math.max(1, Math.round(imageHeight * scale))
        };
    }

    // 画像を w×h の RGBA へ面積平均/バイリニアで縮小（同サイズならそのまま）
    function resizeImage(image, w, h) {
        if (image.width === w && image.height === h) return image.data;
        const src = document.createElement('canvas');
        src.width = image.width;
        src.height = image.height;
        src.getContext('2d').putImageData(
            image instanceof ImageData ? image : new ImageData(image.data, image.width, image.height), 0, 0);
        const dst = document.createElement('canvas');
        dst.width = w;
        dst.height = h;
        const ctx = dst.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(src, 0, 0, w, h);
        return ctx.getImageData(0, 0, w, h).data;
    }

    // depth: Float32[w*h] metric / solid: Uint8[w*h] 1=実ジオメトリ 0=空・無効
    // rgb: RGBA[w*h] / edgeTol: Edge Threshold
    // 戻り値: { count: Uint8[w*h]（0=縁ではない）, hyp: Float32[slots*K*STRIDE], slot: Int32[w*h], sky: Uint8 }
    function buildHypotheses(depth, solid, rgb, w, h, edgeTol) {
        const N = w * h;
        const logD = new Float32Array(N);
        const disp = new Float32Array(N);
        for (let i = 0; i < N; i++) {
            if (!solid[i]) continue;
            logD[i] = Math.log(depth[i]);
            disp[i] = 1 / depth[i];
        }

        // 台地らしさ: 3x3 内の深度変化が小さいほど 1 に近い。ランプ途中の画素は小さくなる
        const conf = new Float32Array(N);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const i = y * w + x;
                if (!solid[i]) continue;
                let lo = logD[i], hi = lo;
                for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) {
                    for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) {
                        const j = ny * w + nx;
                        if (!solid[j]) continue;
                        if (logD[j] < lo) lo = logD[j];
                        if (logD[j] > hi) hi = logD[j];
                    }
                }
                const s = (hi - lo) / CONF_TOL;
                conf[i] = 1 / (1 + s * s);
            }
        }

        const slot = new Int32Array(N).fill(-1);
        const edges = [];
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                if (isAmbiguous(x, y)) {
                    slot[y * w + x] = edges.length;
                    edges.push(y * w + x);
                }
            }
        }

        const count = new Uint8Array(edges.length);
        const sky = new Uint8Array(edges.length); // 1=最後の仮説が空
        const hyp = new Float32Array(edges.length * K * STRIDE);
        const maxS = (2 * R + 1) * (2 * R + 1);
        const idx = new Int32Array(maxS);
        const wgt = new Float64Array(maxS);
        for (let e = 0; e < edges.length; e++) collect(e);
        return { slot, count, sky, hyp, edgeCount: edges.length };

        // 窓を1枚の disparity 平面で説明できないなら縁。傾いた面は縁と判定しない
        function isAmbiguous(x, y) {
            const c = solid[y * w + x];
            let n = 0, sd = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxd = 0, syd = 0;
            const x0 = Math.max(0, x - R), x1 = Math.min(w - 1, x + R);
            const y0 = Math.max(0, y - R), y1 = Math.min(h - 1, y + R);
            let lo = Infinity, hi = -Infinity;
            for (let ny = y0; ny <= y1; ny++) {
                for (let nx = x0; nx <= x1; nx++) {
                    const j = ny * w + nx;
                    if (solid[j] !== c) return true; // 空と実ジオメトリの境界
                    if (!c) continue;
                    if (logD[j] < lo) lo = logD[j];
                    if (logD[j] > hi) hi = logD[j];
                    const dx = nx - x, dy = ny - y, d = disp[j];
                    n++; sd += d; sx += dx; sy += dy;
                    sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
                    sxd += dx * d; syd += dy * d;
                }
            }
            if (!c || hi - lo < edgeTol) return false;
            const p = solvePlane(n, sx, sy, sxx, syy, sxy, sd, sxd, syd, 0);
            for (let ny = y0; ny <= y1; ny++) {
                for (let nx = x0; nx <= x1; nx++) {
                    const d = disp[ny * w + nx];
                    if (Math.abs(p[0] * (nx - x) + p[1] * (ny - y) + p[2] - d) > d * edgeTol * 0.5) return true;
                }
            }
            return false;
        }

        // 窓内の深度分布から重い山を順に取り出し、仮説として書き込む
        function collect(e) {
            const x = edges[e] % w, y = (edges[e] / w) | 0;
            const members = [];
            const skyMembers = [];
            let total = 0;
            for (let ny = Math.max(0, y - R); ny <= Math.min(h - 1, y + R); ny++) {
                for (let nx = Math.max(0, x - R); nx <= Math.min(w - 1, x + R); nx++) {
                    const j = ny * w + nx;
                    const g = Math.exp(-((nx - x) ** 2 + (ny - y) ** 2) / 8);
                    if (solid[j]) {
                        members.push({ j, l: logD[j], w: g * conf[j] });
                        total += g * conf[j];
                    } else skyMembers.push({ j, w: g });
                }
            }
            members.sort((a, b) => a.l - b.l);
            const all = members;
            const last = all.length - 1;
            const found = []; // 採用した仮説の [最小, 最大] log depth
            const add = (from, to, list) => {
                writeHypothesis(e, found.length, x, y, list.slice(from, to + 1), true);
                found.push([list[from].l, list[to].l]);
            };
            let rest = members;
            for (let tries = 0; tries < 4 && rest.length && found.length < 2; tries++) {
                // 幅 MODE_WIDTH の区間のうち重みが最大のものが山
                let best = -1, b0 = 0, b1 = 0, sum = 0;
                for (let a = 0, b = 0; b < rest.length; b++) {
                    sum += rest[b].w;
                    while (rest[b].l - rest[a].l > MODE_WIDTH) sum -= rest[a++].w;
                    if (sum > best) { best = sum; b0 = a; b1 = b; }
                }
                if (best < MIN_MASS * total) break;
                let flat = 0;
                for (let m = b0; m <= b1; m++) flat = Math.max(flat, conf[rest[m].j]);
                if (flat >= MIN_CONF) add(b0, b1, rest);
                const lo = rest[b0].l - MODE_WIDTH, hi = rest[b1].l + MODE_WIDTH;
                rest = rest.filter((m) => m.l < lo || m.l > hi);
            }
            // 細い物体は台地を持たない。ぼけは深度を背景側へ引くだけなので、窓内で最も手前
            // （隙間なら最も奥）の値がその面の最良の推定になる。窓を共有するため値も揃う
            if (all.length) {
                const covers = (l) => found.some(([lo, hi]) => l > lo - MODE_WIDTH && l < hi + MODE_WIDTH);
                if (!covers(all[0].l)) {
                    let to = 0;
                    while (to < last && all[to + 1].l - all[0].l <= MODE_WIDTH / 2) to++;
                    add(0, to, all);
                }
                // 空が窓にあるとき、最も奥の値は空へ引かれたランプなので使わない
                if (!skyMembers.length && !covers(all[last].l)) {
                    let from = last;
                    while (from > 0 && all[last].l - all[from - 1].l <= MODE_WIDTH / 2) from--;
                    add(from, last, all);
                }
            }
            let k = found.length;
            if (skyMembers.length) {
                writeHypothesis(e, k++, x, y, skyMembers, false);
                sky[e] = 1;
            }
            count[e] = k;
        }

        function writeHypothesis(e, k, x, y, list, hasDepth) {
            let n = 0, r = 0, g = 0, b = 0, q = 0, l = 0;
            let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sd = 0, sxd = 0, syd = 0;
            for (const m of list) {
                const c = m.j * 4, v = m.w;
                const cr = rgb[c] / 255, cg = rgb[c + 1] / 255, cb = rgb[c + 2] / 255;
                n += v; r += v * cr; g += v * cg; b += v * cb;
                q += v * (cr * cr + cg * cg + cb * cb);
                if (!hasDepth) continue;
                const dx = m.j % w - x, dy = ((m.j / w) | 0) - y, d = disp[m.j];
                l += v * m.l;
                sx += v * dx; sy += v * dy; sxx += v * dx * dx; syy += v * dy * dy; sxy += v * dx * dy;
                sd += v * d; sxd += v * dx * d; syd += v * dy * d;
            }
            const o = (e * K + k) * STRIDE;
            if (hasDepth) {
                const p = solvePlane(n, sx, sy, sxx, syy, sxy, sd, sxd, syd, n * 0.5);
                hyp[o] = p[0]; hyp[o + 1] = p[1]; hyp[o + 2] = p[2]; hyp[o + 3] = l / n;
            }
            r /= n; g /= n; b /= n;
            hyp[o + 4] = r; hyp[o + 5] = g; hyp[o + 6] = b;
            hyp[o + 7] = Math.max(0, (q / n - r * r - g * g - b * b) / 3) + COLOR_VAR;
        }
    }

    // 重み付き最小二乗 d = a*x + b*y + c。ridge は支持点が偏ったときに傾きを 0 へ寄せる
    function solvePlane(n, sx, sy, sxx, syy, sxy, sd, sxd, syd, ridge) {
        const mx = sx / n, my = sy / n, md = sd / n;
        const cxx = sxx - n * mx * mx + ridge, cyy = syy - n * my * my + ridge, cxy = sxy - n * mx * my;
        const cxd = sxd - n * mx * md, cyd = syd - n * my * md;
        const det = cxx * cyy - cxy * cxy;
        if (!(det > 1e-9)) return [0, 0, md];
        const a = (cxd * cyy - cyd * cxy) / det, b = (cyd * cxx - cxd * cxy) / det;
        return [a, b, md - a * mx - b * my];
    }

    // 戻り値: { depth: Float32[W*H]（空・無効は 0）, mask: Uint8[W*H] 1=実ジオメトリ, ambiguous }
    function decode(depth, solid, w, h, guide, W, H, field) {
        const outDepth = new Float32Array(W * H);
        const outMask = new Uint8Array(W * H);
        let ambiguous = 0;

        // 3x3 すべてが縁でない実ジオメトリの画素では、滑らかな補間を使える
        const interior = new Uint8Array(w * h);
        const disp = new Float32Array(w * h);
        for (let i = 0; i < disp.length; i++) disp[i] = solid[i] ? 1 / depth[i] : 0;
        if (field) {
            for (let y = 1; y < h - 1; y++) {
                for (let x = 1; x < w - 1; x++) {
                    let ok = 1;
                    for (let k = 0; k < 9 && ok; k++) {
                        const j = (y - 1 + ((k / 3) | 0)) * w + x - 1 + k % 3;
                        if (!solid[j] || field.slot[j] >= 0) ok = 0;
                    }
                    interior[y * w + x] = ok;
                }
            }
        }

        for (let y = 0; y < H; y++) {
            const sy = clamp((y + 0.5) * h / H - 0.5, 0, h - 1);
            const y0 = Math.min(sy | 0, Math.max(0, h - 2)), y1 = Math.min(h - 1, y0 + 1), fy = sy - y0;
            for (let x = 0; x < W; x++) {
                const sx = clamp((x + 0.5) * w / W - 0.5, 0, w - 1);
                const x0 = Math.min(sx | 0, Math.max(0, w - 2)), x1 = Math.min(w - 1, x0 + 1), fx = sx - x0;
                const o = y * W + x;

                // 元の深度（disparity 補間）と、空の割合
                let d = 0, ws = 0;
                for (let k = 0; k < 4; k++) {
                    const j = (k & 2 ? y1 : y0) * w + (k & 1 ? x1 : x0);
                    if (!solid[j]) continue;
                    const v = (k & 1 ? fx : 1 - fx) * (k & 2 ? fy : 1 - fy);
                    d += v / depth[j];
                    ws += v;
                }
                const nx = fx > 0.5 ? x1 : x0, ny = fy > 0.5 ? y1 : y0;
                const e = field ? field.slot[ny * w + nx] : -1;
                if (e < 0) {
                    if (field && interior[ny * w + nx]) {
                        outDepth[o] = 1 / spline(disp, w, nx, ny, sx - nx, sy - ny);
                        outMask[o] = 1;
                        continue;
                    }
                    const isSolid = field ? ws > 0 : solid[ny * w + nx];
                    if (isSolid && ws > 0) { outDepth[o] = ws / d; outMask[o] = 1; }
                    continue;
                }

                ambiguous++;
                const count = field.count[e], base = e * K * STRIDE;
                const finite = count - field.sky[e];
                const l0 = ws > 0 ? Math.log(ws / d) : 0;
                let near = Infinity, far = -Infinity;
                for (let k = 0; k < finite; k++) {
                    const l = field.hyp[base + k * STRIDE + 3];
                    if (l < near) near = l;
                    if (l > far) far = l;
                }
                const gap = Math.max(far - near, 1e-3);
                const r = guide[o * 4] / 255, g = guide[o * 4 + 1] / 255, b = guide[o * 4 + 2] / 255;
                let best = 0, bestCost = Infinity;
                for (let k = 0; k < count; k++) {
                    const q = base + k * STRIDE;
                    const dr = r - field.hyp[q + 4], dg = g - field.hyp[q + 5], db = b - field.hyp[q + 6];
                    const color = Math.min(COLOR_CAP, (dr * dr + dg * dg + db * db) / (2 * field.hyp[q + 7]));
                    const isSky = k >= finite;
                    const prior = isSky ? ws : (1 - ws) + (ws > 0 ? ws * Math.min(1, Math.abs(l0 - field.hyp[q + 3]) / gap) : 0);
                    const cost = PRIOR * prior + color;
                    if (cost < bestCost) { bestCost = cost; best = k; }
                }
                if (best >= finite) continue; // 空を選択
                const q = base + best * STRIDE;
                const l = field.hyp[q + 3];
                const v = field.hyp[q] * (sx - nx) + field.hyp[q + 1] * (sy - ny) + field.hyp[q + 2];
                // 平面の外挿が山の幅を超えないように制限
                outDepth[o] = 1 / clamp(v, Math.exp(-l - MODE_WIDTH), Math.exp(-l + MODE_WIDTH));
                outMask[o] = 1;
            }
        }
        return { depth: outDepth, mask: outMask, ambiguous };
    }

    // 2次Bスプライン（3x3）。バイリニアの折れ目と画素単位のノイズを出さず、平面は厳密に保つ
    function spline(a, w, x, y, dx, dy) {
        const wx0 = 0.5 * (0.5 - dx) ** 2, wx1 = 0.75 - dx * dx, wx2 = 0.5 * (0.5 + dx) ** 2;
        const i = y * w + x;
        const row = (j) => wx0 * a[j - 1] + wx1 * a[j] + wx2 * a[j + 1];
        return 0.5 * (0.5 - dy) ** 2 * row(i - w) + (0.75 - dy * dy) * row(i) + 0.5 * (0.5 + dy) ** 2 * row(i + w);
    }

    // post: MogePost.process の戻り値 / image: ImageData（元解像度）
    // opts: { highRes, maxLongEdge, edgeTol（>=1 で縁処理 Off）, useMask }
    // 戻り値: post と同じ形（depth / mask / width / height を置き換え）
    function process(post, image, opts) {
        const { width: w, height: h, depth } = post;
        const { width: W, height: H } = opts.highRes
            ? targetSize(image.width, image.height, opts.maxLongEdge || 2048)
            : { width: w, height: h };

        const solid = new Uint8Array(w * h);
        for (let i = 0; i < solid.length; i++) {
            solid[i] = depth[i] > 0 && Number.isFinite(depth[i]) && (!opts.useMask || post.mask[i]) ? 1 : 0;
        }
        const field = opts.edgeTol < 1
            ? buildHypotheses(depth, solid, resizeImage(image, w, h), w, h, opts.edgeTol)
            : null;
        const out = decode(depth, solid, w, h, field ? resizeImage(image, W, H) : null, W, H, field);
        console.log('[DepthModes]', {
            size: `${w}x${h} -> ${W}x${H}`, edgeModelPx: field ? field.edgeCount : 0, edgePx: out.ambiguous
        });
        return { ...post, depth: out.depth, mask: out.mask, width: W, height: H };
    }

    return { process, targetSize, buildHypotheses, decode };
})();
