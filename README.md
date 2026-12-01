# Ultimate Assets Forge

**A local toolkit for turning game-art briefs into editable assets.** Author a JSON recipe yourself, let an agent write one, or run a trusted ComfyUI workflow. Generate sprites, atlases, tiles, GLBs and WAVs; review them in the browser; keep the recipe, the exact files and the checks that went with them.

**Website:** [Project overview][forge-site] · [Documentation in Portuguese][forge-manual] · [Benchmarks and results][forge-benchmarks]. The hosted site is read-only; asset generation and MCP run on your machine.

[Quick start](#quick-start) · [What you can make](#what-you-can-make) · [MCP and agent skills](#mcp-and-agent-skills) · [3D production](#3d-production) · [Quality and benchmarks](#quality-and-benchmarks)

![Three Forge examples: a playable 2D relay room with impact VFX, a brass survey lantern with an amber lens, and a skinned robot biped](docs/showcase/forge-showcase.webp)

*Actual Godot captures: the playable 2D kit, a textured Blender-authored benchmark prop, and the rigged biped. These use different workflows; the lantern is not an example of the procedural renderer.*

## Quick start

**Required:** Node.js 22 or newer and npm. No GPU, model weights, API key or game engine is required for the procedural demo.

```sh
npm ci
npm run demo -- --kind animation2d
npm start
```

Open **[the local Forge](http://127.0.0.1:4317/)**. The gallery shows the demo job. To generate a different asset, pick a category and load an example in Recipe mode. Run `npm run demo` without `--kind` to compile examples for all 12 categories. The gallery can step through frames, inspect pivots and event markers, preview audio and loops, and compare two jobs of the same category.

| Optional tool | Needed for |
| --- | --- |
| [Claude Code](https://code.claude.com/docs/) or [Codex CLI](https://developers.openai.com/codex/cli/) | Asking the Forge to call an authenticated model to author a recipe |
| [ComfyUI](https://github.com/Comfy-Org/ComfyUI) | Diffusion references, mesh reconstruction and PBR painting; each graph needs its own nodes and weights |
| [Blender](https://www.blender.org/) | GLB topology repair, decimation, skinning and retargeting |
| [Godot 4](https://godotengine.org/) | Import checks, playable demos and renderer measurements |

Jobs are written to `out/<job-id>/` by default. Each job records its state, brief, timing and artifact SHA-256 hashes in `job.json`. It also saves the recipe, or the ComfyUI plan and submitted graphs. Generate a new job to revise an asset; previous masters are not overwritten. Failed jobs can contain useful intermediate files, but those files are not approved deliverables.

## What you can make

| Category | Keys | Procedural delivery |
| --- | --- | --- |
| Sprites, HUD and 2D scenes | `sprite`, `hud`, `scene2d` | RGBA PNG and JSON with authored layers, pivots and applicable layout data |
| 2D motion and effects | `animation2d`, `vfx2d` | PNG atlas and JSON with frame rectangles, durations, pivot and events |
| Tile maps | `tiles` | PNG tileset plus an orthogonal Tiled JSON map |
| 3D meshes and scenes | `mesh`, `scene3d` | Self-contained GLB with named nodes, normals and PBR material parameters |
| 3D motion and effects | `animation3d`, `vfx3d` | GLB with rigid-node transform animation; see [3D production](#3d-production) for skeletal animation |
| Sound effects and music | `sfx`, `music` | Stereo PCM16 WAV at 48 kHz, cue data, level measurements and optional music loop metadata |

Browse the [2D](examples/visual.json), [3D](examples/spatial.json) and [audio](examples/audio.json) recipe collections. The procedural renderers interpret shapes, transforms, materials and synthesis instructions. A style label does not turn primitives into photorealism. A flat image from a diffusion graph is not a native atlas, HUD or tile map.

### From GLB to pixel art

![Animated proof: the four phases of a five-spoke wheel next to an araucaria tree, both rasterized from 3D](docs/showcase/glb-to-pixel.gif)

In the roadside art-bible study, two GLBs authored by Claude Code Opus 5.5 were rasterized in Three.js at **50 px per meter**, using a fixed orthographic camera and discrete material ramps. The wheel became four **32 × 32** frames with a fixed silhouette; the araucaria became a **76 × 86** sprite with six colors. Both PNG masters used binary alpha, and two fresh Chromium processes produced identical decoded pixels on the test host. This was a separate two-asset experiment, not a general Forge export command, a runtime test, or a full art-bible sign-off.

## MCP and agent skills

Start the Forge (`npm start`), then register its **stdio** MCP bridge in your client. Replace the path below with the **absolute** path to the checkout. If your setup uses a custom `FORGE_PORT`, set it to the same value in the Forge server and in the bridge.

```json
{
  "mcpServers": {
    "ultimate-assets-forge": {
      "command": "node",
      "args": ["/absolute/path/to/ultimate-assets-forge/src/mcp.mjs"],
      "env": { "FORGE_PORT": "4317" }
    }
  }
}
```

`npm run mcp --silent` also launches the bridge from the checkout without polluting protocol stdout. It supports MCP versions `2025-06-18` and `2025-11-25`. The browser and MCP share the same job history and GPU admission. Keep the HTTP app on loopback. Tool results contain metadata and local download URLs, not binary payloads.

| MCP tool | Use it to |
| --- | --- |
| `forge_catalog`, `forge_schema` | Discover categories, sample recipes, delivery contracts and review criteria |
| `forge_submit` | Submit a job asynchronously; save the returned ID |
| `forge_job`, `forge_jobs` | Read a job or list recent jobs; inspect status, reports, URLs and hashes |
| `forge_3d_create`, `forge_3d_get` | Create or read a checkpointed 3D item |
| `forge_3d_generate`, `forge_3d_review` | Run one stage or record an explicit decision on a reference image by SHA-256 |

Copy the **complete skill directories** to the agent's skills location (for example, `.claude/skills/` in Claude Code or `.agents/skills/` in Codex):

- [`forge-art-direction`](skills/forge-art-direction/SKILL.md) — turn an art bible into measurable briefs; select a route, compare variants at game scale, and hand off exact files.
- [`forge-3d-production`](skills/forge-3d-production/SKILL.md) — review an exact reference, preserve mesh and paint checkpoints, then prepare rigs and verify the result in the target engine.

Start with `forge_catalog({"kind":"sprite"})` and `forge_schema({"kind":"sprite"})`. Pass the object below **directly** to `forge_submit`, or save it as `request.json` and run `npm run forge -- run request.json`:

```json
{
  "brief": {
    "name": "amber-beacon",
    "kind": "sprite",
    "style": "pixel art",
    "seed": 42,
    "prompt": "An amber service beacon, readable at 16 px, with a transparent background.",
    "artBible": {
      "source": "Visual guide / Navigation lights",
      "excerpt": "Navigation lights are amber. Cool metals use a short petrol-green value ramp."
    }
  },
  "provider": "recipe",
  "delivery": "native",
  "recipe": {
    "width": 16,
    "height": 16,
    "pivot": { "x": 8, "y": 15 },
    "layers": [
      {
        "id": "body",
        "shapes": [
          { "type": "rect", "x": 4, "y": 5, "width": 8, "height": 10, "fill": "#183336" },
          { "type": "rect", "x": 5, "y": 4, "width": 6, "height": 2, "fill": "#366168" },
          { "type": "ellipse", "x": 5, "y": 6, "width": 6, "height": 5, "fill": "#DD8B31" },
          { "type": "rect", "x": 6, "y": 7, "width": 2, "height": 1, "fill": "#FFD079" }
        ]
      }
    ]
  }
}
```

Poll `forge_job({"id":"…"})` until `ready` or `failed`. If a submission times out, check history before resending; the client deadline does not prove the job stopped. The HTTP equivalents are `GET /api/agent/catalog`, `GET /api/agent/schema?kind=sprite`, `POST /api/jobs`, and `GET /api/jobs/:id`.

Send only the authorized excerpt (**4,000 characters** max); `source` is an optional **200-character** label, not a file path. The `recipe` compiler records the brief but does not interpret it; the author embeds the art direction in the recipe. Claude Code and Codex receive the excerpt as context. ComfyUI needs a `from: "prompt"` binding to apply it. The CLI may use remote inference and consume account quota.

### Choose who writes the recipe

| Route | Best fit |
| --- | --- |
| Agent authors JSON, then calls `forge_submit` with `provider: "recipe"` | The agent already has the art bible, references and review history, or needs more time on a complex asset |
| `provider: "claude"` or `"codex"` | The Forge should call an authenticated CLI to convert a brief into structured JSON |
| `provider: "comfy"` | An installed diffusion or reconstruction graph can supply richer concepts or geometry |

```sh
npm run forge -- schema animation2d
npm run forge -- generate --provider claude --kind sprite --name amber-beacon --style "pixel art" --seed 42 --prompt "A 64 by 64 amber service beacon, single object, transparent background"
npm run forge -- generate --provider codex --kind sfx --name metal-latch --seed 42 --prompt "An old latch opens with a dry click and a short metal creak"
```

Use `--model` to pin an available model. The Forge asks for structured data in a temporary workspace, disables tools for the internal Claude call, and requests a read-only Codex sandbox. It never runs model-authored code to compile recipes and does not silently switch providers. The default internal agent timeout is 180 seconds; use `--timeout` on the CLI or author the recipe client-side for longer work. In the art-bible trial, Opus 5.5 hit that limit on a roadside bar facade and wheel but delivered both when the Claude Code MCP client authored the recipes directly. A seed controls local sampling where supported; it does not make remote model calls deterministic.

## 3D production

### ComfyUI: reference → mesh → paint

Run ComfyUI on the same host. The default endpoint is `http://127.0.0.1:8188`; use `FORGE_COMFY_URL` or CLI `--comfy-url` to select another literal loopback origin. Only use graphs and custom nodes you trust: the Forge validates inputs and artifacts but does not sandbox ComfyUI nodes. The stdio bridge accepts custom graphs only if its operator sets `FORGE_MCP_ALLOW_CUSTOM_COMFY=1`; the built-in staged workflow does not require it.

1. **Reference:** create an item with `forge_3d_create`, generate candidates with `forge_3d_generate` (`stage: "reference"`), and review them at the intended scale. Approve the exact PNG hash with `forge_3d_review` (`decision: "approve"`), not the seed or candidate position.
2. **Mesh:** run `stage: "mesh"`. Check silhouette, topology, scale and pivot before spending time on paint. The reconstruction uses the approved PNG.
3. **Paint:** run `stage: "paint"`. It starts from the saved mesh and keeps both GLBs. Verify texture dimensions, UVs and the material under neutral light; requested resolution is not proof of delivered resolution.
4. **Resume:** use `forge_3d_get` to check state before resuming the same stage and seeds. Completed outputs are hash-checked and reused. An interrupted attempt resumes on its recorded ComfyUI origin; a different origin conflicts rather than silently submitting duplicate work. A completed paint stage is not an artistic approval.

```sh
npm run staged:3d -- --help
npm run forge -- generate --provider comfy --kind mesh --name amber-beacon-3d --seed 42 --prompt "A teal space beacon with an amber lens and a compact base" --plan examples/comfy-triposg.json
```

| Example plan | Expected output |
| --- | --- |
| [`comfy-sdxl.json`](examples/comfy-sdxl.json) | An SDXL reference image, not a transparent game sprite |
| [`comfy-triposg.json`](examples/comfy-triposg.json) | SDXL → BiRefNet masking → TripoSG geometry GLB |
| [`comfy-triposg-paint.json`](examples/comfy-triposg-paint.json) | The previous stages plus a Hunyuan3D Paint GLB; keep the base mesh if painting is unavailable |

Custom API-format plans declare `stages[]` with `id`, `workflow`, `outputs[]`, and optional `bindings[]`. Select outputs by node ID and history key. Bind `prompt` or `seed` to an existing node input; an `image` binding uploads the exact image selected from an earlier stage. A blank prompt without art-bible text leaves the workflow input unchanged. Typical wait limits are six minutes for a regular ComfyUI job or a staged reference/mesh, and twenty minutes for staged paint. The MCP staged call waits up to twenty-five minutes. Timeout is not a cancellation guarantee.

### Prepare a GLB for the engine

Use `prepare3d` for a separate output GLB and report. Options include triangle reduction, a bounds-drift limit, static topology repair, a texture edge cap, rigging, and material-based batching of skinned parts. Set `FORGE_BLENDER` or pass `--blender` if Blender is not on `PATH`. The texture-cap-only path does not reopen the scene in Blender.

```sh
# Replace the input paths with your own GLBs; output files must be new.
npm run forge -- prepare3d prop.glb --output out/prop-8k.glb --triangles 8000
npm run forge -- prepare3d prop.glb --output out/prop-repaired.glb --repair-topology
npm run forge -- prepare3d prop.glb --output out/prop-textures-512.glb --texture-max-edge 512
npm run forge -- pivot3d prop.glb --output out/prop-centered.glb
```

- **Geometry and textures:** the triangle count is a scene budget, not a per-mesh budget. `--max-drift` defaults to `0.08` of the source bounds diagonal. Topology repair is opt-in for triangulated static GLBs and reports defects it did not resolve. Review silhouettes and UV seams; check protected textures that remain above the requested cap.
- **Pivot:** `pivot3d` places the center of the geometry's base at the glTF origin without re-exporting binary mesh or texture data. Do not use it for rigs, animated or morphed models, or assets with an intentional gameplay anchor somewhere else.
- **Skin and clips:** see the [biped recipe](examples/biped.json), [rig](examples/biped-rig.json), and [clips](examples/biped-clips.json). The rig uses meters, glTF Y-up, and up to four normalized influences. To retarget, pass the target `--rig`, `--clips`, `--source-rig`, and an explicit `--joint-map` such as the [Scout joint map](examples/scout-map.json). It does not infer joint correspondences or transfer skin weights.
- **Batching:** `--batch-rig` consolidates compatible skinned parts by material. It is useful for reducing draw calls, not for parts the game needs to manipulate as separate nodes. Decimate before skinning instead of silently simplifying a finished rig.

### Test and play in Godot

```sh
# Set GODOT to the absolute executable path, or pass --godot to each command.
npm run preview:2d -- --capture
npm run preview:locomotion -- --terrain --capture
npm run preview:controller3d -- --capture
npm run test:godot -- --rigged biped-skinned.glb --mesh prop-8k.glb
```

For the 3D labs, also set `FORGE_BLENDER` or pass `--blender` as needed. On Windows, prefer the Godot `*_console.exe` executable for reports. Remove `--capture` to use an interactive demo:

- **2D relay room:** move with WASD or arrows and pulse with Space. The runnable [kit recipe](examples/playable2d.json) brings together tile collision, atlas playback, HUD, VFX and event-triggered audio.
- **Locomotion:** compare FK, foot IK and retargeted motion. Use `1` for walk, `2` for run, Space to pause, `M` for markers and `R` to reset. The terrain mode adds a ramp, platform and step. Its contact probes are not a proof of arbitrary character collisions.
- **3D controller:** drives a physics character with extracted root motion rather than translating a visual node directly. A `-loop` clip can declare a root delta; see the [root-motion clips](examples/biped-root-motion.json) and the [Godot driver](godot/locomotion/root_driver.gd).

`prepare:godot` creates a separate import project with LOD and a desktop VRAM texture profile. It leaves the master GLB unchanged. Use `--lods off` or `--textures lossless` when the target warrants it. The default LOD threshold is one pixel of projected size, not a fixed world distance. Check the native render on your target platform: smaller textures and fewer triangles do not guarantee higher FPS.

```sh
npm run prepare:godot -- --asset prop=prop.glb --output out/prop-godot
npm run prepare:godot -- --asset prop=prop.glb --output out/prop-godot-bench --benchmark --texture-asset prop
```

## Quality and benchmarks

### Know what passed

- **Native gate:** set `delivery: "native"` on a job to produce `quality.json`. It ties the decoded master and applicable sidecar to their hashes. Native 2D requires Forge metadata; a raw ComfyUI raster is only a reference. Native ComfyUI 3D/audio checks the compatible final-stage GLBs or PCM16 WAVs, not an earlier intermediate. A failing check blocks delivery; `partial` identifies unmeasured criteria.
- **Engine check:** import and exercise the exact master you plan to ship. Check placement after transforms, triangle/texture budgets, pivots, materials and actual motion or collision in the destination. A new GLB hash means a new artifact to verify.
- **Art review:** judge silhouette and readability at target size, listen in the gameplay mix, and check contact poses, anticipation, timing and seams in motion. Compare revisions against the same brief, views and playback. Keep the earlier version if a revision ties, regresses or fails a requirement. The technical gate does not rate art or certify rights.

The [benchmark dashboard](http://127.0.0.1:4317/benchmarks) reads reports from `out/benchmark/` (or the configured `FORGE_OUTPUT`). These reports and capture folders are generated locally, not bundled with a fresh checkout. When available, the dashboard can inspect GLBs, step atlas frames, play WAVs and compare native engine captures.

| Study | What it answers |
| --- | --- |
| [3D pipelines](http://127.0.0.1:4317/benchmarks/pipelines-3d) | Compare authored Blender props, ComfyUI geometry and PBR painting, topology repairs and independently checked delivery meshes |
| [Paired BlenderMCP](http://127.0.0.1:4317/benchmarks/blender-mcp) | Same briefs for Claude Code and Codex across realistic, low-poly and voxel assets; import results separated from blind art reviews |
| [Realistic 3D revisions](http://127.0.0.1:4317/benchmarks/realismo-3d) | See whether feedback-led revisions beat the best prior checkpoint after technical and blind visual checks |
| [Prompt and workflow comparison](http://127.0.0.1:4317/benchmarks/prompt-workflow) | Compare plain and expanded prompts across the 12 asset categories, and generalist versus specialist handoffs on a smaller test |

**What the local measurements changed:** the benchmark's skinned biped kept 2,497 triangles while batching reduced its draw calls from 31 to 6 per instance. A stronger crowd LOD did not reliably improve FPS. Expanded prompts improved 4 of 16 scored pairs, tied 7 and worsened 5; keep the original brief by default and change it to address an observed problem. The [validation notes](docs/validacao.md) and [reference audit](docs/referencias.md) (in Portuguese) document the conditions, measurements and limitations, including cases where a pipeline produced a useful reference but no production-ready master.

<details>
<summary><strong>Run or extend the benchmarks</strong></summary>

```sh
npm run bench:forge -- run --output out/benchmark/provider-local --repeat 2
npm run bench:quality -- --output out/benchmark/quality-local --strict
npm run bench:engine -- --asset prop=prop.glb --budgets examples/engine-budgets.json --output out/benchmark/engine-local
npm run bench:engine -- --asset original=biped-original.glb --asset batched=biped-skinned.glb --clip walk-loop --instances 12 --pose-time 0.30 --output out/benchmark/biped-local
npm run bench:crowd-lod -- --asset biped-skinned.glb --output out/benchmark/biped-lod-local --capture
npm run bench:comfy -- --stats out/benchmark/comfy-local.resources.json -- --output out/benchmark/comfy-local --task sprite --task mesh --licenses examples/benchmark-comfy-licenses.json
npm run bench:3d-pipelines
```

Use a new output root per run. Engine runs require Godot; crowd measurements require a graphics renderer. The animated engine comparison captures the same clip pose and camera across variants. Frame timing is end-to-end, not isolated GPU time. ComfyUI host RAM and device VRAM peaks are sampled, not precise process accounting.

- **Quality corpus:** use the [test matrix](examples/quality-benchmark.json) and [character/prop cases](examples/quality-subjects.json). A suite can use a bundled example, inline recipe or local master, with paths relative to the suite. Compare versions with the same `group`, brief and inspection profile. `--strict` returns exit code 2 for technical failures without deleting the report. Missing optional inputs stay unmeasured.
- **Art ratings:** copy the emitted `quality-ratings-template.json`, name the reviewer, and rate inspected cases with evidence. Publish via `npm run bench:quality -- rate --output out/benchmark/quality-local --ratings ratings.json`. Reports and masters are hash-checked. Keep provider labels out of imagery used for blind review.
- **Paired authoring:** use `node tools/blender-mcp-pairs.mjs --help` for the pinned BlenderMCP setup and [shared briefs](examples/blender-mcp-pairs.json). The [blind-review tool](tools/blender-mcp-blind.mjs) takes `prepare --packet DIR` to create anonymous captures and `merge --packet DIR --review FILE` to publish the reviews.
- **Checkpoint selection:** `node tools/publish-checkpoint-study.mjs --study comfy` or `--study realism` publishes the existing studies. For a separate chain use `node tools/promote-checkpoint.mjs --help`. Promotion binds the lineage, exact GLB verification and two reviews; later candidates must beat the best earlier version with the same reviewers. The output includes `best.glb` only when an eligible candidate exists.

</details>

## Configuration and tests

| Setting | Scope and default |
| --- | --- |
| `FORGE_OUTPUT` | Root for jobs, staged items and benchmark reports; defaults to `out` |
| `FORGE_PORT` | HTTP and MCP connection port; defaults to `4317` on `127.0.0.1` |
| `FORGE_COMFY_URL` | Local ComfyUI origin; defaults to `http://127.0.0.1:8188` |
| `FORGE_MCP_ALLOW_CUSTOM_COMFY` | Set to `1` only for trusted MCP clients and custom graphs; off by default |
| `FORGE_BLENDER` | Blender executable for 3D preparation and relevant benchmarks |
| `GODOT` | Absolute Godot executable path for import checks and labs |

The local HTTP server admits at most two active jobs, with only one ComfyUI job or staged GPU operation at a time. If the server is busy, use its status tools rather than resubmitting blindly.

```sh
npm test
node --test test/mcp.test.mjs test/delivery.test.mjs test/staged-3d.test.mjs
```

The focused tests exercise the stdio bridge, native gates and checkpoint recovery without model inference or GPU work. The full suite can conditionally run extra checks when external tools are configured. For the source, see [`src/`](src/), the web UI in [`public/`](public/), the lab scenes in [`godot/`](godot/), and the harnesses in [`tools/`](tools/).

## Published validation results

Use the [benchmark explorer][forge-benchmarks] to find a study, compare the same case and model across pipelines, and open its protocol, scores, captures or delivered assets. The [full collection][forge-collection] keeps the historical reports and their measurements. This repository contains the landing page and manual under [`website/`](website/); the benchmark site, datasets and large artifacts are published separately. Hosted evidence is a snapshot, not a live view of local jobs.

### Native pipelines: no ComfyUI

The [first native review][forge-native-first] covered 16 versions of the same discarded cup and four versions of a 2D motorcycle sprite. Noct 3D led the cup study at **1.84/2**. Noct 2D was the only pipeline in the motorcycle cohort; its visual mean was **1.78/2**, not a win against a 3D pipeline.

The [complex Overboard Tycoon review][forge-native-complex] tested **64 combinations** of four briefs, four pipeline variants and four models: GPT‑6.2‑Astra, GPT‑6.2‑SOL, Claude Fable 5.2 and Claude Opus 5.5. **55 deliveries** passed the technical gates and received **110 independent blind reviews** in total. A missing or failed delivery has no visual score.

| Asset | Technical passes out of 4 (Noct 3D / Gamejam / Mixar text / Mixar + image) | Highest visual mean, 0–2 | Models with a pass in all four variants |
| --- | --- | --- | ---: |
| Panama-hat guest | 4 / 3 / 4 / 3 | Gamejam, 1.83 | 3 |
| Modular waterslide | 4 / 4 / 4 / 4 | Mixar + image, 1.94 | 4 |
| Classic Cruiser | 1 / 4 / 4 / 3 | Mixar text, 1.63 | 1 |
| Modular pool deck | 4 / 2 / 4 / 3 | Mixar text, 2.00 | 2 |

Visual means above use only models that passed in **all four variants within that case**. The ship's visual comparison therefore covers only Astra; Gamejam and Mixar text both delivered technically valid ships with all four models. Three Noct ship attempts exceeded the authoring deadline. Noct's lead on the cup did not generalize to these four cases. The Mixar arms used its free MCP modeling tools, not hosted generation; the image arm gave the official reference to the authoring agent. These are static GLBs judged on the brief and standardized views, not proof of animation, collision, modular assembly or gameplay integration.

### Other verified workflows

- **Playable 2D and audio:** the Godot relay room exercised tile collisions, atlas frame events, HUD, VFX and SFX in the same input path. The music loop ran in-engine; this does not measure listening quality or output latency.
- **3D motion and import:** Godot checks covered GLB import and placement, FK versus foot IK on flat and uneven terrain, retargeted motions, and a root-motion controller that discarded movement blocked by a wall. The test terrain and rigs define the scope.
- **3D render budgets:** batching the skinned biped reduced draw calls from **31 to 6** at **2,497 triangles**. LOD reduced geometry without a reliable FPS gain across crowd sizes. The BC1 chest test reduced texture memory in Godot at the measured quality cost; it was not a mobile test.
- **Authoring and revisions:** the [BlenderMCP pairs][forge-blender] separate export, Godot import, pivot checks and blind review. In the [realism study][forge-realism], 21 deliveries imported; full technical approvals rose from **11 to 20** after the pivot check and correction. Feedback and added time were tested together, not independently.
- **ComfyUI and prompt design:** the [3D pipeline studies][forge-pipelines] include resuming from the same ComfyUI prompt ID and keeping an older checkpoint when a technically valid revision looked worse. In the [prompt experiment][forge-prompts], expanded prompts improved **4 of 16** scored pairs, tied 7 and worsened 5. Use a measured failure to decide what to revise.

See [`docs/validacao.md`](docs/validacao.md) for setups, measurements and limits, and [`docs/referencias.md`](docs/referencias.md) for upstream versions, evidence and license checks.

[forge-site]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/
[forge-manual]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/documentacao/
[forge-benchmarks]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/benchmarks/
[forge-collection]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/benchmarks/colecao/
[forge-native-first]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/benchmarks/native-pipelines?review=overboard-moto-blind-01
[forge-native-complex]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/benchmarks/native-pipelines?review=overboard-complex-blind-final-01
[forge-blender]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/benchmarks/blender-mcp
[forge-realism]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/benchmarks/realismo-3d
[forge-pipelines]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/benchmarks/pipelines-3d
[forge-prompts]: https://ultimate-assets-forge-site-2kfsxq-3c09f6-2-25-215-108.sslip.io/benchmarks/prompt-workflow

## Provenance and distribution

Before publishing an asset, review the rights to its art bible and input imagery, the generation provider's terms, and each model, weight and custom node in the graph. A local install or a permissive code license does not grant rights to all weights or outputs. [SDXL's terms](https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/blob/main/LICENSE.md) and [Hunyuan3D 2.1's community license](https://github.com/tencent-hunyuan/Hunyuan3D-2.1/blob/main/LICENSE) are different; the latter includes territorial restrictions. See the [benchmark license record](examples/benchmark-comfy-licenses.json) for the models used in those runs.
