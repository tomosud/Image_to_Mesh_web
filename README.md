# Image to Mesh Web

Image to Mesh Web converts a single browser-supported image into an interactive 3D mesh using MoGe-3 or MoGe-2. Inference, geometry processing, viewing, and export run locally in your browser.

**[Open Image to Mesh Web](https://tomosud.github.io/Image_to_Mesh_web/)**

> **Non-commercial use only.** The source code is MIT, but the model weights the app downloads are licensed under CC BY-NC-SA 4.0. See [License](#license).





https://github.com/user-attachments/assets/2bca6cc5-9767-4a25-8ad2-66199f2c8c7b




## Features

- Single-image depth and 3D geometry estimation with MoGe-3 (sharp outlines and thin structures) or the lighter MoGe-2
- WebGPU inference, with automatic WASM fallback for MoGe-2 ViT-B / ViT-S
- High-resolution depth, capped at 2048 px on the long edge, whose object outlines follow the image
- Each outline pixel is assigned to one surface instead of being averaged, so no stretched skirts between foreground and background
- Textured mesh, point-cloud, wireframe, and unlit display modes
- Optional display-side polygon reduction using meshoptimizer in a Web Worker
- Progress HUD for inference, depth post-processing, mesh generation, backfill, and polygon reduction
- Estimated source-camera view
- Three-point horizontal-plane direction adjustment
- Adjustable masking and depth-edge handling
- Depth EXR, tangent-space normal map PNG, aligned World Position EXR, OBJ ZIP, GLB, and PNG export
- Local browser processing; input images are not uploaded

## Requirements

- Current Google Chrome or Microsoft Edge
- A WebGPU-capable GPU. Required for MoGe-3 and MoGe-2 ViT-L, recommended for the others
- Internet access for the first model and library download
- A browser-supported input image such as JPG, PNG, WebP, AVIF, GIF, or BMP
- HTTPS or a local HTTP server. Module workers used by polygon reduction do not work from `file://`

MoGe-3 and MoGe-2 ViT-L require several GB of GPU and system memory. Use MoGe-2 ViT-B or ViT-S if loading or inference fails.

## GitHub Pages Compatibility

The app is designed for static hosting and works on GitHub Pages.

- All application files are static HTML, CSS, JavaScript, and model/library downloads
- `js/reduce_worker.js` is loaded as a same-origin module worker with a relative URL
- The worker imports `js/vendor/meshopt_simplifier.js` with a relative dynamic import
- meshoptimizer's WASM payload is embedded in the vendored JavaScript file, so no extra `.wasm` MIME configuration is required
- HTTPS on GitHub Pages satisfies browser requirements for WebGPU and module workers

The same module-worker behavior is why local use must go through `run.bat` or another HTTP server instead of opening the file directly.

## Quick Start

1. Drop an image onto the page, or click the drop area.
2. Wait for the model download and inference to finish.
3. Inspect the geometry:

   - Left drag: rotate
   - Mouse wheel: zoom
   - Right drag: pan

4. Adjust the model, quality, mask, or edge settings as needed.
5. Use the download buttons to export geometry or maps.

The first run is slower because the selected model must be downloaded. Model files are stored in the browser cache for later sessions.

To process a different image, click **Another Image**. The page reloads to release ONNX, WebGPU, mesh, and image memory. The selected model and cached model file are retained.

## Horizontal Grid and Camera Rotation

The initial camera uses the focal length estimated by the model and opens from the input image's front-facing composition.

For tabletop scenes or images shot from above, the default image-up axis may not match the scene's real horizontal plane. Use **Adjust Horizontal Grid** to define it manually:

1. Click **Adjust Horizontal Grid**. The current horizontal grid appears.
2. Select three well-spaced points on the same horizontal surface.
3. Check the preview grid and yellow up/front arrow.
4. Click **Use This Grid** to apply it, or **Cancel** to discard it.

The order of the three points does not matter. The selected points define the horizontal direction only. The scene origin, grid display position, and Maya-style orbit pivot stay at the initial source-camera target.

**Reset View** restores the estimated source-camera position, source-camera up axis, and initial target. If a horizontal grid is active, only the aligned export normal changes; the camera target and orbit pivot stay at the initial target.

Camera navigation follows Maya-style mouse chords:

- `Alt + Left drag`: orbit/tumble around the current pivot
- `Alt + Middle drag`: pan/track
- `Alt + Right drag`: slow dolly
- Mouse wheel: slow dolly
- `W/A/S/D`: parallel move relative to the current view
- `Shift` / `Ctrl`: parallel move up / down

## Inference and Geometry Settings

### Model

| Model | Recommended use | Download |
|---|---|---:|
| MoGe-3 ViT-L | Best outlines, thin structures and flat surfaces. WebGPU only; default when WebGPU is available | 1.5 GB |
| MoGe-2 ViT-L | WebGPU only | 1.3 GB |
| MoGe-2 ViT-B | Balanced quality and memory use; default without WebGPU | 420 MB |
| MoGe-2 ViT-S | Lowest memory use and fastest loading | 140 MB |

Changing the model requires **Recompute** and runs inference again. The last successfully used model is restored on the next visit.

### Quality (`num_tokens`)

Controls the internal inference resolution.

- Range: `1200`–`2500`
- Default: `1800`
- Higher values can preserve more detail but need more time and memory
- Changing this setting requires **Recompute** and runs inference again

### High-Res Depth

Brings the metric depth from the model's resolution to the input image resolution before mesh generation, world positions, backfill, and exports.

- The long edge is capped at `2048` px
- Smooth surfaces are interpolated in inverse depth, which keeps flat surfaces flat
- Object outlines follow the image colors (see Edge Threshold)
- When off, the mesh uses the model's resolution

### Edge Threshold

How large a relative depth change counts as an edge.

Around an edge, a model's depth is a blend of the near and the far surface and belongs to neither. Instead of keeping or averaging that blend, the app collects the candidate surfaces near each edge pixel (near, far, or sky) and picks exactly one, using the original depth and the pixel color. The mesh is then split between the two sides; the splitting test uses a fixed `0.10` relative depth jump.

- Range: `0.0001`–`1.000`
- Default: `0.050`
- Lower values treat more places as edges
- `1.000` displays as `Off` and disables edge handling and mesh splitting

The setting is applied automatically when the slider is released. Model inference is not repeated.

### Sky / Masked Area

The model marks sky, transparent/reflective surfaces, and uncertain regions as invalid. This selector decides what happens to those pixels. Changes are applied immediately without rerunning inference.

- **Sky Backdrop** (default): keeps the masked pixels and places them on a flat plane far behind the scene, at `max(2 × deepest valid depth, 100 m)`. The original image colors are used, so the sky becomes a natural matte-painting backdrop. The boundary against foreground geometry is handled by the normal edge handling and splitting.
- **Apply Mask OFF**: keeps the model's raw predicted depth for masked pixels. The sky may appear at an arbitrary distance (the model has no supervision there).
- **Apply Mask ON**: removes the masked regions entirely, leaving holes.

Invalid or non-positive depth values still cannot form geometry in the OFF mode.

### Fill Occlusion

Backfill creates a second background layer behind depth-edge silhouettes.

- **Fill Margin** is measured as a percentage of the original image long edge
- Range: `0.5%` to `50%`
- Default: `25%`
- The UI also shows the equivalent processing-grid pixel distance in parentheses after an image is loaded
- Colors spread from the background, and fine background texture is mirrored into the fill so it does not look flat
- Increasing the value extends both the backfill mesh area and its generated texture farther behind foreground silhouettes
- **Backfill Parallax Cut** controls only the backfill mesh face cut. It is a multiplier of scene median disparity, default `0.50x`
- Higher values keep more backfill connected; lower values cut foreground-facing smears more aggressively
- **Backfill Front Clamp** limits generated disparity relative to the assigned background edge, default `1.00x`
- **Backfill Far Clamp** limits generated depth relative to the assigned background edge, default `4.0x`
- **Backfill Hole Preclaim** pre-claims black hole pixels from edge seeds with deeper labels winning collisions, default `3px`; set `0` to disable
- **Backfill Far Priority** lets deeper labels locally override nearer labels after BFS, default `12px`; set `0` to disable

### Small Component Faces

Removes isolated connected face islands after depth-edge cutting.

- Default: `64` faces
- Applies to both the main mesh and the backfill mesh
- Set `0` to keep all isolated islands
- Higher values remove larger detached fragments

### Reduce Polygons

When **Reduce Polygons** is enabled, the viewer keeps the full generated mesh first, then reduces the displayed mesh asynchronously in a module Web Worker. OBJ and GLB export use the currently displayed geometry, so reduced display geometry is exported as reduced geometry.

- Default: on
- Target ratio: `5%` of source indices, subject to the error limit
- Error limit: `0.02` in the adaptive screen/disparity simplification space
- UVs and original vertex positions are preserved for retained vertices; the adaptive screen/disparity coordinates are used only to choose which triangles are removed
- Main mesh and backfill boundaries are smoothed before simplification
- Fill B is reduced but skips the boundary smoothing pass
- If the worker or meshoptimizer fails to initialize, polygon reduction is disabled and the full-resolution display remains usable

Reduction needs an HTTP(S) origin because it uses `js/reduce_worker.js` as a module worker. GitHub Pages and `run.bat` satisfy this requirement; opening `index.html` directly with `file://` does not.

## Display Controls

- **Points Only**: switch between triangle mesh and point cloud
- **Point Size**: set point size in screen pixels
- **Unlit**: show image colors without scene lighting
- **No Color**: hide the source-image color
- **Wireframe**: show mesh triangle edges
- **Reduce Polygons**: asynchronously simplify the displayed mesh and exported OBJ/GLB geometry
- **Reset View**: restore the estimated source-camera view
- **Set Orbit Center** or `F`: click a visible mesh point to make it the orbit target while preserving the current viewing angle
- **W/A/S/D** and **Shift/Ctrl**: keyboard parallel movement
- **Adjust Horizontal Grid**: set the aligned export plane direction from three points while keeping the initial orbit pivot
- **Show Capture Frame**: preview the square PNG export region
- **UI OFF / UI ON**: hide or restore interface panels

## Downloads

| Button | Output |
|---|---|
| Original | Original input image file |
| Depth (EXR) | 32-bit FLOAT camera depth in the `Y` channel |
| Model Depth (EXR) | 32-bit FLOAT depth at the model's own resolution, before edge handling and upscaling |
| Normal Map (PNG) | RGB tangent-space normal map generated from the model's normals |
| Aligned WorldPos (EXR) | 32-bit FLOAT positions with `R=X`, `G=Y`, and `B=Z` |
| Backfill WorldPos (EXR) | 32-bit FLOAT positions for the generated occlusion backfill layer |
| Backfill Texture (PNG) | Texture generated for the occlusion backfill layer |
| OBJ + Textures (ZIP) | ZIP containing OBJ, MTL, source-image texture PNG, tangent-space normal map PNG, and Backfill texture PNG when Backfill exists |
| Scene GLB | Textured mesh with estimated source and current viewer cameras |
| PNG (2048) | Current view rendered to a transparent 2048×2048 PNG |

When a horizontal grid is confirmed, Aligned WorldPos EXR, OBJ ZIP, and Scene GLB use that coordinate system:

- Initial source-camera target: origin
- Selected horizontal direction: `Y=0`
- Selected up/normal direction: `+Y`

Scene GLB contains:

- `AlignedMesh`
- `EstimatedSourceCamera`
- `CurrentViewCamera`
- Source-image texture and tangent-space normal map
- GLB materials use the source/backfill color textures as emissive maps, with black base color and metallic set to `1.0`

OBJ ZIP uses the same source-image texture and tangent-space normal map as the GLB. When Backfill exists, the OBJ also contains a `BackfillMesh` object and the ZIP includes its Backfill texture PNG. When Fill B exists, OBJ and GLB also include a `FillBMesh` object with its generated texture.

If **Reduce Polygons** is enabled and reduction has completed, OBJ ZIP and Scene GLB export the reduced displayed geometry. Export waits for a pending reduction pass before packaging the files.

Depth EXR remains in the original camera-depth coordinate system.

## Troubleshooting

### The model does not load

- Update Chrome or Edge.
- Close other GPU-heavy tabs and applications.
- Select MoGe-2 ViT-B or ViT-S.
- Reload the page and try again.

### Inference stops or does not return

- Reduce Quality (`num_tokens`).
- Select a smaller model.
- Reduce the source-image resolution.
- Click **Another Image** between images so the page can release GPU and inference memory.

### Long surfaces stretch across depth boundaries

- Lower **Edge Threshold**.
- Use MoGe-3 if your GPU can run it.
- Set **Sky / Masked Area** to Sky Backdrop or Apply Mask ON.
- Increase Quality if memory permits.

### Too much geometry is missing or split apart

- Raise **Edge Threshold**.
- Set Edge Threshold to `Off` for no edge handling and splitting.
- Set **Sky / Masked Area** to Apply Mask OFF if the validity mask removes useful areas.

### Polygon reduction does not run

- Use GitHub Pages or a local HTTP server. Module workers do not run from `file://`.
- Update Chrome or Edge.
- Reload the page to clear stale cached worker scripts.
- If the worker or meshoptimizer initialization fails, the app keeps working with full-resolution geometry.

### Rotation feels tilted or uses the wrong axis

Use **Adjust Horizontal Grid** and select three points on a real horizontal surface such as a floor, table, or plate.

### Shape or distance is inaccurate

Single-image geometry is inherently ambiguous. Transparent objects, mirrors, thin structures, textureless surfaces, strong blur, and extreme wide-angle images may produce inaccurate results.

## Run Locally

Use a local HTTP server instead of opening `index.html` through `file://`.

On Windows, run `run.bat`. It opens the server in your browser and automatically
uses the next available port if `8000` is busy. The default URL is:

```text
http://localhost:8000/
```

Or start a server manually:

```powershell
cd Image_to_Mesh_web
python -m http.server 8000
```

Press `Ctrl+C` in the server terminal to stop it.

## Privacy

Input images and generated geometry remain in the browser. Network access is used to load application libraries and download the selected model. Exported files are generated locally.

## License

**The app as a whole is for non-commercial use only**, because of the model weights it downloads.

### Source code

The source code in this repository is released under the [MIT License](LICENSE).

### Model weights

No weights are stored in this repository; the browser downloads them on first use.

- MoGe-3 and MoGe-2 are by Microsoft and the MoGe authors: [microsoft/MoGe](https://github.com/microsoft/MoGe). The code is MIT (its DINOv2 modules: Apache License 2.0).
- The pretrained **weights** are licensed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/): attribution, non-commercial, share-alike.
- The app uses community ONNX conversions, pinned to a fixed revision, because no official ONNX files are publicly available at the moment. The license above applies to them whatever label the mirror shows.
  - MoGe-3 ViT-L: [bukuroo/MoGe3-ONNX](https://huggingface.co/bukuroo/MoGe3-ONNX)
  - MoGe-2: [ViT-S](https://huggingface.co/ShaderError/perspectra-moge-2-vits-normal-onnx), [ViT-B](https://huggingface.co/ShaderError/perspectra-moge-2-vitb-normal-onnx), [ViT-L](https://huggingface.co/ShaderError/perspectra-moge-2-vitl-normal-onnx) (unmodified copies of the authors' former release)
- The weights were trained on datasets with their own terms, several of them non-commercial or research-only. See the [official model card](https://huggingface.co/microsoft/moge-3-vitl).

> This model was made using the Waymo Open Dataset, provided by Waymo LLC under the Waymo Dataset License Agreement for Non-Commercial Use, available at https://waymo.com/open/terms, and your access and use of such work are governed by the terms and conditions therein.

### Method credits

- Edge handling is an independent implementation inspired by the idea of [MDA: Modeling Depth Ambiguity](https://biansy000.github.io/mda-site/) (Bian et al., [arXiv:2606.02552](https://arxiv.org/abs/2606.02552)). No MDA code or weights are used.

### Third-party libraries

- [three.js](https://github.com/mrdoob/three.js) 0.188.0 (jsDelivr) — MIT License
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) 1.31.1 (jsDelivr) — MIT License
- [meshoptimizer](https://github.com/zeux/meshoptimizer) (`js/vendor/meshopt_simplifier.js`) — MIT License, Copyright (c) 2016-2026 Arseny Kapoulkine
