// moge3.js — MoGe-3 の疎ボクセル改良（Self-Guided Sparse Volumetric Refinement）の CPU 側。
//
// MoGe-3 は本体グラフが (x/z, y/z, log z) の粗い点マップを出し、リファイナが log z の
// 補正量を数回予測する。リファイナの ONNX は「どのボクセルが隣か」を表で受け取るので、
// ここで毎回その表を作る。点マップは1画素1ボクセルの高さ場なので、ハッシュは使わず、
// 列 (y,x) ごとに z 昇順で並べて隣接列を突き合わせる。
//
// 参照: moge/model/v3.py（_voxelize, forward）、export_moge3.py（入力の定義）

const MoGe3 = (function () {
    const Z_BINS = 256;  // log z の1あたりのボクセル数（モデル側で固定）
    const LEVELS = 5;    // 1/1 〜 1/16
    const OUT_PX = 16;   // 本体出力の1トークンあたり画素数

    // int64 テンソル用。値は 0 以上なので下位32bitだけ書けばよい（BigInt の生成を避ける）
    function int64(n) {
        const big = new BigInt64Array(n);
        return { big, lo: new Int32Array(big.buffer) }; // lo[i*2] が下位語（リトルエンディアン）
    }

    // 3x3x3 の隣接表。無い隣は n（末尾に足されるゼロ行）を指す。
    // tap の順は (dy,dx,dz) の辞書順
    function neighbors({ W, H, n, start, z }) {
        const { big, lo } = int64(n * 27);
        for (let i = 0; i < n * 27; i++) lo[i * 2] = n;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
            const a0 = start[y * W + x], a1 = start[y * W + x + 1];
            for (let dy = -1; dy <= 1; dy++) {
                const yy = y + dy; if (yy < 0 || yy >= H) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    const xx = x + dx; if (xx < 0 || xx >= W) continue;
                    const b1 = start[yy * W + xx + 1], tap = (dy + 1) * 9 + (dx + 1) * 3 + 1;
                    let b = start[yy * W + xx];
                    for (let a = a0; a < a1; a++) {
                        while (b < b1 && z[b] < z[a] - 1) b++;
                        for (let c = b; c < b1 && z[c] <= z[a] + 1; c++) {
                            lo[(a * 27 + tap + z[c] - z[a]) * 2] = c;
                        }
                    }
                }
            }
        }
        return big;
    }

    // 2x2x2 をまとめた粗い段と、親子の対応表
    function coarsen({ W, H, n, start, z }) {
        const cw = (W + 1) >> 1, ch = (H + 1) >> 1;
        const cstart = new Int32Array(cw * ch + 1), cz = new Int32Array(n);
        const parents = int64(n), count = new Float32Array(n), child = new Int32Array(n * 8);
        const ptr = new Int32Array(4), end = new Int32Array(4);
        let m = 0;
        for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
            cstart[y * cw + x] = m;
            for (let k = 0; k < 4; k++) {
                const fx = x * 2 + (k & 1), fy = y * 2 + (k >> 1), ok = fx < W && fy < H;
                ptr[k] = ok ? start[fy * W + fx] : 0;
                end[k] = ok ? start[fy * W + fx + 1] : 0;
            }
            for (; ;) {
                let lowest = Infinity;
                for (let k = 0; k < 4; k++) if (ptr[k] < end[k]) lowest = Math.min(lowest, z[ptr[k]] >> 1);
                if (lowest === Infinity) break;
                let c = 0;
                for (let k = 0; k < 4; k++) while (ptr[k] < end[k] && z[ptr[k]] >> 1 === lowest) {
                    parents.lo[ptr[k] * 2] = m;
                    child[m * 8 + c++] = ptr[k]++;
                }
                cz[m] = lowest;
                count[m++] = c;
            }
        }
        cstart[cw * ch] = m;
        const children = int64(m * 8);
        for (let i = 0; i < m; i++) for (let c = 0; c < 8; c++) {
            children.lo[(i * 8 + c) * 2] = c < count[i] ? child[i * 8 + c] : n;
        }
        return {
            grid: { W: cw, H: ch, n: m, start: cstart, z: cz },
            parents: parents.big, children: children.big, counts: count.slice(0, m)
        };
    }

    // coords: Float32[W*H*3] = (x/z, y/z, log z)、encoder: Float32[tokens*channels]
    // 戻り値: { 入力名: { type, data, dims } }
    function buildFeeds(coords, W, H, encoder, channels) {
        const n = W * H, z = new Int32Array(n), start = new Int32Array(n + 1);
        let zMin = Infinity;
        for (let i = 0; i < n; i++) {
            // 公式は torch.round（偶数丸め）だが、差が出るのはちょうど .5 のときだけ
            z[i] = Math.round(coords[i * 3 + 2] * Z_BINS);
            if (z[i] < zMin) zMin = z[i];
            start[i] = i;
        }
        start[n] = n;
        for (let i = 0; i < n; i++) z[i] -= zMin;

        const feeds = {
            feats: { type: 'float32', data: coords, dims: [n, 3] },
            encoder: { type: 'float32', data: encoder, dims: [encoder.length / channels, channels] }
        };
        let grid = { W, H, n, start, z };
        for (let level = 0; level < LEVELS; level++) {
            feeds['neighbors' + level] = { type: 'int64', data: neighbors(grid), dims: [grid.n, 27] };
            if (level === LEVELS - 1) break;
            const c = coarsen(grid);
            feeds['parents' + level] = { type: 'int64', data: c.parents, dims: [grid.n] };
            feeds['children' + level] = { type: 'int64', data: c.children, dims: [c.grid.n, 8] };
            feeds['counts' + level] = { type: 'float32', data: c.counts, dims: [c.grid.n, 1] };
            grid = c.grid;
        }
        // 最も粗い段の (y,x) は ViT のトークンと1対1
        const index = int64(grid.n);
        for (let c = 0; c < grid.W * grid.H; c++) {
            for (let i = grid.start[c]; i < grid.start[c + 1]; i++) index.lo[i * 2] = c;
        }
        feeds.encoder_index = { type: 'int64', data: index.big, dims: [grid.n] };
        return feeds;
    }

    // [C, n] → [n, C]
    function channelsLast(src, C, n) {
        const out = new Float32Array(src.length);
        for (let c = 0; c < C; c++) for (let i = 0, o = c * n; i < n; i++) out[i * C + c] = src[o + i];
        return out;
    }

    // base: 本体グラフの出力（{data,dims} の辞書）
    // refine: async feeds => Float32Array（log z の補正量）
    // 戻り値は MoGe-2 の ONNX 出力と同じ形
    async function decode(base, aspect, steps, refine) {
        const [, C, th, tw] = base.features.dims, W = tw * OUT_PX, H = th * OUT_PX, n = W * H;
        const coords = channelsLast(base.coords.data, 3, n);
        const encoder = channelsLast(base.features.data, C, tw * th);
        for (let s = 0; s < steps; s++) {
            const update = await refine(buildFeeds(coords.slice(), W, H, encoder, C));
            for (let i = 0; i < n; i++) coords[i * 3 + 2] += update[i];
        }

        const normal = channelsLast(base.normals.data, 3, n), mask = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const z = Math.exp(coords[i * 3 + 2]);
            coords[i * 3] *= z; coords[i * 3 + 1] *= z; coords[i * 3 + 2] = z;
            mask[i] = 1 / (1 + Math.exp(-base.mask_logits.data[i]));
            const l = Math.hypot(normal[i * 3], normal[i * 3 + 1], normal[i * 3 + 2]) || 1;
            normal[i * 3] /= l; normal[i * 3 + 1] /= l; normal[i * 3 + 2] /= l;
        }
        return {
            points: coords, normal, mask,
            metricScale: Number(base.metric_scale.data[0]), width: W, height: H, aspect
        };
    }

    return { buildFeeds, decode };
})();
