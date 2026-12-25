// Convert MoGe's camera-space normals into a tangent-space RGB normal map.
// The tangent basis comes from the projected point map and its image UVs.
const NormalMap = (function () {
    // モデル解像度の法線を出力解像度へバイリニア拡大する
    function resample(normals, w, h, W, H) {
        if (w === W && h === H) return normals;
        const out = new Float32Array(W * H * 3);
        for (let y = 0; y < H; y++) {
            const sy = Math.min(h - 1, Math.max(0, (y + 0.5) * h / H - 0.5));
            const y0 = sy | 0, y1 = Math.min(h - 1, y0 + 1), fy = sy - y0;
            for (let x = 0; x < W; x++) {
                const sx = Math.min(w - 1, Math.max(0, (x + 0.5) * w / W - 0.5));
                const x0 = sx | 0, x1 = Math.min(w - 1, x0 + 1), fx = sx - x0;
                const a = (y0 * w + x0) * 3, b = (y0 * w + x1) * 3;
                const c = (y1 * w + x0) * 3, d = (y1 * w + x1) * 3, o = (y * W + x) * 3;
                for (let k = 0; k < 3; k++) {
                    out[o + k] = (normals[a + k] * (1 - fx) + normals[b + k] * fx) * (1 - fy) +
                        (normals[c + k] * (1 - fx) + normals[d + k] * fx) * fy;
                }
            }
        }
        return out;
    }

    // modelNormals: { data: Float32[h*w*3], width, height }（モデル解像度のカメラ空間法線）
    function create(modelNormals, cameraPoints, width, height, mask) {
        if (!modelNormals || !modelNormals.data) return null;
        const cameraNormals = resample(modelNormals.data, modelNormals.width, modelNormals.height, width, height);

        const pixels = new Uint8Array(width * height * 4);
        const valid = (index) => {
            if (index < 0 || index >= width * height || (mask && mask[index] === 0)) return false;
            const offset = index * 3;
            return Number.isFinite(cameraPoints[offset]) &&
                Number.isFinite(cameraPoints[offset + 1]) &&
                Number.isFinite(cameraPoints[offset + 2]);
        };
        const point = (index) => {
            const offset = index * 3;
            // Same camera-to-viewer rotation used by WorldPos.fromCameraPoints.
            return [-cameraPoints[offset], -cameraPoints[offset + 1], cameraPoints[offset + 2]];
        };
        const normalize = (value) => {
            const length = Math.hypot(value[0], value[1], value[2]);
            return length > 1e-8
                ? [value[0] / length, value[1] / length, value[2] / length]
                : null;
        };
        const subtract = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
        const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        const cross = (a, b) => [
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0]
        ];
        const neutral = (offset) => {
            pixels[offset] = 128;
            pixels[offset + 1] = 128;
            pixels[offset + 2] = 255;
            pixels[offset + 3] = 255;
        };
        const encode = (offset, normal) => {
            pixels[offset] = Math.round((normal[0] * 0.5 + 0.5) * 255);
            pixels[offset + 1] = Math.round((normal[1] * 0.5 + 0.5) * 255);
            pixels[offset + 2] = Math.round((normal[2] * 0.5 + 0.5) * 255);
            pixels[offset + 3] = 255;
        };

        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const index = y * width + x;
                const pixelOffset = index * 4;
                if (!valid(index)) {
                    neutral(pixelOffset);
                    continue;
                }

                // 深度段差の向こう側は別の面なので、接ベクトルの計算に使わない
                const z = cameraPoints[index * 3 + 2];
                const near = (j) => valid(j) && Math.abs(cameraPoints[j * 3 + 2] - z) <= 0.1 * z ? j : index;
                const left = x > 0 ? near(index - 1) : index;
                const right = x + 1 < width ? near(index + 1) : index;
                const up = y > 0 ? near(index - width) : index;
                const down = y + 1 < height ? near(index + width) : index;
                if (left === right || up === down) {
                    neutral(pixelOffset);
                    continue;
                }

                // U increases image-right; V increases image-up.
                let tangent = normalize(subtract(point(right), point(left)));
                const bitangentApprox = normalize(subtract(point(up), point(down)));
                const geometryNormal = tangent && bitangentApprox
                    ? normalize(cross(tangent, bitangentApprox))
                    : null;
                if (!tangent || !bitangentApprox || !geometryNormal) {
                    neutral(pixelOffset);
                    continue;
                }

                const normalOffset = index * 3;
                let predictedNormal = normalize([
                    -cameraNormals[normalOffset],
                    -cameraNormals[normalOffset + 1],
                    cameraNormals[normalOffset + 2]
                ]);
                if (!predictedNormal) {
                    neutral(pixelOffset);
                    continue;
                }
                if (dot(predictedNormal, geometryNormal) < 0) {
                    predictedNormal = predictedNormal.map(value => -value);
                }

                const tangentAlongNormal = dot(tangent, geometryNormal);
                tangent = normalize([
                    tangent[0] - geometryNormal[0] * tangentAlongNormal,
                    tangent[1] - geometryNormal[1] * tangentAlongNormal,
                    tangent[2] - geometryNormal[2] * tangentAlongNormal
                ]);
                if (!tangent) {
                    neutral(pixelOffset);
                    continue;
                }
                const bitangent = normalize(cross(geometryNormal, tangent));
                const tangentNormal = normalize([
                    dot(predictedNormal, tangent),
                    dot(predictedNormal, bitangent),
                    Math.max(0, dot(predictedNormal, geometryNormal))
                ]);
                if (tangentNormal) encode(pixelOffset, tangentNormal); else neutral(pixelOffset);
            }
        }

        return { data: pixels, width, height };
    }

    return { create };
})();
