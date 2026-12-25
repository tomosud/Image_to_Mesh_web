// inference.js — onnxruntime-web による MoGe-3 / MoGe-2 推論
// 出力は中間結果のみ: points(affine point map), normal, mask, metric_scale。
// 後処理(focal/shift復元・再投影・metric適用)は moge_post.js で実施する。

const Inference = (function () {
    // 配布元はリビジョン固定（後から中身が変わらないように）。
    // 重みはすべて CC BY-NC-SA 4.0（非商用）。詳細は README の License。
    const MOGE2 = (size, rev) => ({
        url: `https://huggingface.co/ShaderError/perspectra-moge-2-${size}-normal-onnx/resolve/${rev}/model.onnx`,
        // 旧配布元（削除済み）と同一ファイルなので、保存済みのキャッシュをそのまま使えるキーにする
        key: `https://huggingface.co/Ruicheng/moge-2-${size}-normal-onnx/resolve/main/model.onnx`
    });
    const MOGE3 = 'https://huggingface.co/bukuroo/MoGe3-ONNX/resolve/10c5a4025053e475e78692da4d1ef1d6c6e9ee9f/';

    const MODELS = {
        moge3: {
            label: 'MoGe-3 ViT-L',
            cache: 'moge3-vitl-onnx-cache-v1',
            webgpuOnly: true, // 約1.5GB。WASM のヒープには載らない
            files: {
                graph: { url: MOGE3 + 'moge3_vitl_base.onnx' },
                weights: { url: MOGE3 + 'moge3_vitl_base.onnx_data', path: 'moge3_vitl_base.onnx_data' },
                refiner: { url: MOGE3 + 'moge3_vitl_refiner.onnx' }
            }
        },
        vits: {
            label: 'MoGe-2 ViT-S',
            cache: 'moge2-vits-onnx-cache-v1',
            files: { graph: MOGE2('vits', '38874aa32f6ede2a6c361f6e8ae83abd3484e631') }
        },
        vitb: {
            label: 'MoGe-2 ViT-B',
            cache: 'moge2-vitb-onnx-cache-v1',
            files: { graph: MOGE2('vitb', '99bdf1e1d20c392056c3710119056ba6155f787d') }
        },
        vitl: {
            label: 'MoGe-2 ViT-L',
            cache: 'moge2-vitl-onnx-cache-v1',
            webgpuOnly: true,
            files: { graph: MOGE2('vitl', '3ee5e47801bc70996f1c0e4390683380a740a3b0') }
        }
    };
    let currentModelKey = 'vitb';

    const DECODER_PX = 16;  // デコーダ出力の1トークンあたりの画素数
    const PATCH_PX = 14;    // ViT のパッチ
    const REFINE_STEPS = 3; // MoGe-3 の改良回数（公式の既定値）
    let session = null;
    let refiner = null;
    let loadedModelKey = null;
    let activeProvider = null;

    function releaseSessions() {
        for (const s of [session, refiner]) {
            if (s) Promise.resolve(s.release()).catch((e) => console.warn('Failed to release a session:', e));
        }
        session = refiner = loadedModelKey = activeProvider = null;
    }

    function setModel(key) {
        if (!MODELS[key]) return;
        if (key !== currentModelKey) releaseSessions();
        currentModelKey = key;
    }

    // 1ファイルを Cache から取得、無ければ fetch + 保存。onBytes には受信済みバイト数を渡す
    async function fetchFile({ url, key = url }, cacheName, onBytes) {
        let cache = null;
        try {
            cache = await caches.open(cacheName);
            const cached = await cache.match(key);
            if (cached) return new Uint8Array(await cached.arrayBuffer());
        } catch (e) {
            // Cache API 不可環境はそのまま fetch にフォールバック
            console.warn('Cache API unavailable:', e);
        }

        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`Failed to download the model: HTTP ${resp.status}`);
        const total = Number(resp.headers.get('content-length')) || 0;
        // 1GB を超えるので、サイズが分かるなら最初に確保して二重持ちを避ける
        let bytes = new Uint8Array(total || 1 << 24);
        let received = 0;
        const reader = resp.body.getReader();
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (received + value.length > bytes.length) {
                const grown = new Uint8Array(Math.max(bytes.length * 2, received + value.length));
                grown.set(bytes.subarray(0, received));
                bytes = grown;
            }
            bytes.set(value, received);
            received += value.length;
            onBytes(received, total);
        }
        if (total && received !== total) throw new Error('The model download was interrupted');
        bytes = bytes.subarray(0, received);

        if (cache) {
            try {
                await cache.put(key, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));
            } catch (e) { console.warn('Failed to cache the model:', e); }
        }
        return bytes;
    }

    // モデルを構成する全ファイル。進捗は合計で出す
    async function fetchModel(model, onProgress) {
        const names = Object.keys(model.files), progress = {};
        const out = {};
        if (onProgress) onProgress({ phase: 'cache', ratio: 1 });
        await Promise.all(names.map(async (name) => {
            out[name] = await fetchFile(model.files[name], model.cache, (received, total) => {
                progress[name] = { received, total };
                const all = Object.values(progress);
                const sum = (k) => all.reduce((s, p) => s + p[k], 0);
                if (onProgress) onProgress({
                    phase: 'download', received: sum('received'), total: sum('total'),
                    ratio: sum('total') ? sum('received') / sum('total') : 0
                });
            });
        }));
        return out;
    }

    async function loadModel(onProgress) {
        if (session && loadedModelKey === currentModelKey) return session;
        const model = MODELS[currentModelKey], modelKey = currentModelKey;

        // ort wasm の取得元（CDN）
        ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';

        // WebGPUはAPIの存在だけでなく、secure contextとadapter取得まで確認する。
        const webgpu = await detectWebGPU();
        if (onProgress) onProgress({ phase: 'capability', provider: 'webgpu', ...webgpu });
        if (model.webgpuOnly && !webgpu.available) {
            throw new Error(`${model.label} needs WebGPU (${webgpu.reason}).\nPlease select MoGe-2 ViT-B instead.`);
        }
        const providers = webgpu.available ? ['webgpu'] : [];
        if (!model.webgpuOnly) providers.push('wasm');

        const files = await fetchModel(model, onProgress);

        let lastErr = null;
        for (const provider of providers) {
            const options = { executionProviders: [provider], graphOptimizationLevel: 'all' };
            try {
                if (onProgress) onProgress({ phase: 'session', provider });
                session = await ort.InferenceSession.create(files.graph, files.weights
                    ? { ...options, externalData: [{ path: model.files.weights.path, data: files.weights }] }
                    : options);
                if (files.refiner) {
                    // 隣接表は int64。ORT の既定では int64 の Gather（約600個）が CPU に割り当てられるので、GPU で扱わせる
                    refiner = await ort.InferenceSession.create(files.refiner, {
                        ...options, extra: { 'ep.webgpuexecutionprovider.enableInt64': '1' }
                    });
                }
                loadedModelKey = modelKey;
                activeProvider = provider;
                console.log('MoGe ONNX session created with EP:', provider, 'model:', modelKey, 'inputs:', session.inputNames, 'outputs:', session.outputNames);
                return session;
            } catch (e) {
                console.warn(`Execution provider ${provider} failed:`, e);
                if (provider === 'webgpu' && providers.length > 1 && onProgress) {
                    onProgress({
                        phase: 'fallback',
                        from: 'webgpu',
                        to: 'wasm',
                        reason: e && e.message ? e.message : String(e)
                    });
                }
                releaseSessions();
                lastErr = e;
            }
        }
        throw new Error('Failed to create an ONNX session: ' + (lastErr ? lastErr.message : 'unknown')
            + (model.webgpuOnly ? '\nThe GPU may not have enough memory. Please try MoGe-2 ViT-B.' : ''));
    }

    async function detectWebGPU() {
        if (!window.isSecureContext) {
            return { available: false, reason: 'WebGPU requires HTTPS or localhost' };
        }
        if (!navigator.gpu) {
            return { available: false, reason: 'The WebGPU API is not available in this browser' };
        }
        try {
            const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
            if (!adapter) {
                return { available: false, reason: 'No compatible GPU adapter was found' };
            }
            return { available: true, reason: '' };
        } catch (e) {
            return {
                available: false,
                reason: e && e.message ? e.message : 'Failed to acquire a GPU adapter'
            };
        }
    }

    // 1軸のアンチエイリアス付きバイキュービック（公式の前処理と同じ）の寄与表。
    // canvas の縮小は大きな写真で画素を読み飛ばし、細い輪郭や細部がモデルに届かない
    function resampleWeights(src, dst) {
        const scale = src / dst, stretch = Math.max(1, scale), radius = 2 * stretch;
        const cubic = (x) => {
            x = Math.abs(x);
            if (x < 1) return (1.5 * x - 2.5) * x * x + 1;
            return x < 2 ? ((-0.5 * x + 2.5) * x - 4) * x + 2 : 0;
        };
        return Array.from({ length: dst }, (_, i) => {
            const center = (i + 0.5) * scale;
            const from = Math.max(0, Math.round(center - radius)), to = Math.min(src, Math.round(center + radius));
            const w = new Float32Array(to - from);
            let sum = 0;
            for (let j = from; j < to; j++) sum += w[j - from] = cubic((j + 0.5 - center) / stretch);
            for (let j = 0; j < w.length; j++) w[j] /= sum;
            return { from, w };
        });
    }

    // imageData: ImageData (任意解像度) → NCHW Float32 [1,3,inH,inW]
    // 正規化（ImageNet）はグラフ内で行われるので、RGB を 0..1 のまま渡す
    function preprocess({ data, width: W, height: H }, inW, inH) {
        const cols = resampleWeights(W, inW), rows = resampleWeights(H, inH);
        const out = new Float32Array(3 * inH * inW);
        const tmp = new Float32Array(inW * H);
        for (let c = 0; c < 3; c++) {
            for (let y = 0; y < H; y++) for (let x = 0; x < inW; x++) {
                const { from, w } = cols[x];
                let v = 0;
                for (let k = 0, j = (y * W + from) * 4 + c; k < w.length; k++, j += 4) v += w[k] * data[j];
                tmp[y * inW + x] = v;
            }
            for (let y = 0; y < inH; y++) {
                const { from, w } = rows[y], o = (c * inH + y) * inW;
                for (let k = 0; k < w.length; k++) {
                    const j = (from + k) * inW, f = w[k] / 255;
                    for (let x = 0; x < inW; x++) out[o + x] += f * tmp[j + x];
                }
                for (let x = 0; x < inW; x++) out[o + x] = Math.max(0, Math.min(1, out[o + x]));
            }
        }
        return out;
    }

    // モデルへ渡す画像サイズ。
    // MoGe-2: ViT 用のリサイズはグラフ内で行われるので、縦横比を元画像に合わせることを優先する。
    //   トークン格子の倍数に丸めると比が最大数%ずれ、復元される形がその分ゆがむ。
    //   デコーダ出力は 16px/トークンなので、その解像度で受け取って細部を捨てない。
    // MoGe-3: グラフはトークン格子ちょうどの画像を受け取り、本来の縦横比は別の入力で渡す。
    function computeInputSize(origW, origH, numTokens, modelKey = currentModelKey) {
        const aspect = origW / origH;
        if (modelKey === 'moge3') {
            return {
                inW: Math.round(Math.sqrt(numTokens * aspect)) * PATCH_PX,
                inH: Math.round(Math.sqrt(numTokens / aspect)) * PATCH_PX
            };
        }
        const long = Math.round(Math.sqrt(numTokens * Math.max(aspect, 1 / aspect)) * DECODER_PX);
        return aspect >= 1
            ? { inW: long, inH: Math.max(1, Math.round(long / aspect)) }
            : { inW: Math.max(1, Math.round(long * aspect)), inH: long };
    }

    // imageData → 生の MoGe 出力
    // 戻り値: { points: Float32[H*W*3], normal, mask: Float32[H*W],
    //          metricScale: number, width: W, height: H, aspect: 元画像の縦横比 }
    async function run(imageData, numTokens = 1800, onProgress) {
        if (!session) throw new Error('The model is not loaded');
        const aspect = imageData.width / imageData.height;
        const { inW, inH } = computeInputSize(imageData.width, imageData.height, numTokens, loadedModelKey);
        const image = new ort.Tensor('float32', preprocess(imageData, inW, inH), [1, 3, inH, inW]);

        if (loadedModelKey === 'moge3') {
            const base = await session.run({ image, aspect_ratio: new ort.Tensor('float32', [aspect], []) });
            let step = 0;
            return MoGe3.decode(base, aspect, REFINE_STEPS, async (feeds) => {
                if (onProgress) onProgress(++step, REFINE_STEPS);
                const tensors = {};
                for (const [name, f] of Object.entries(feeds)) tensors[name] = new ort.Tensor(f.type, f.data, f.dims);
                return (await refiner.run(tensors)).update.data;
            });
        }

        const out = await session.run({
            image, num_tokens: new ort.Tensor('int64', BigInt64Array.of(BigInt(numTokens)), [])
        });
        return {
            points: out.points.data, normal: out.normal.data, mask: out.mask.data,
            metricScale: Number(out.metric_scale.data[0]), width: inW, height: inH, aspect
        };
    }

    function getActiveProvider() {
        return activeProvider;
    }

    return { loadModel, run, preprocess, computeInputSize, setModel, detectWebGPU, getActiveProvider, MODELS };
})();
