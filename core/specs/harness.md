# Spec: kernel harness (W0.7) and the matmul spike (W0.8)

Every WGSL kernel is checked three ways: against its Blood CPU op, against the golden fixture,
and for speed against ONNX Runtime WebGPU.

## Pieces

| Piece | Path | Role |
|---|---|---|
| `tr.harness` | `core/harness/` | Dev-only Blood wasm module (`trh_*` exports). It takes named inputs, builds the op's command stream with `tr.gpu` and computes the CPU reference with `tr.tensor`. |
| Executor | `extension/host/gpuExecutor.js` | The production command-stream executor (`command-stream.md`). The harness uses the same file the extension will. |
| Harness core | `core/harness/js/harness-core.mjs` | `runRaw` (raw inputs) and `runCase` (fixture, tolerance check). Works in both Node and the browser. |
| Runner | `core/harness/js/run.mjs` | `--backend node` (Dawn via the `webgpu` npm package, real GPU) or `--backend chrome` (Playwright headless Chrome, SwiftShader WebGPU) |
| Spike | `core/harness/js/spike-matmul.mjs` | Times Blood matmul variants against ORT WebGPU on the same device |

## Adding an op (Wave 2 agents)

1. In `tr.harness.trh_run`, add a match arm for the op name. It builds the stream from named
   inputs (`in.*`) and stores the CPU output as `cpu.<name>`.
2. Give the primary output readback tag `TAG_OUT` (1). Put setup in segment 0, the timed
   dispatches in segment 1, and the readback in segment 2. Destroy every resource in the last
   segment; the runner fails on leaks.
3. Add a shape entry to `run.mjs` and point it at the op's `ops/<op>/<case>.trfx` fixtures.
4. Acceptance:
   - `node core/harness/js/run.mjs --backend chrome --case ops/<op>/<case>` passes, which means
     GPU vs CPU and GPU vs fixture are within the `ops.md` tolerances and nothing leaks;
   - `--backend node` passes on a real GPU and reports GFLOP/s.

## Backends

- **Chrome (CI):** headless Chrome exposes a SwiftShader WebGPU adapter with
  `--enable-unsafe-webgpu`. It is slow but browser-faithful, and it catches WGSL validation and
  layout problems. The Linux runners have no GPU.
- **Node + Dawn (perf):** the same Dawn implementation Chrome uses, reaching the real GPU through
  Vulkan. On the dev box that is an NVIDIA L4 (Lovelace) with `shader-f16` and `subgroups`.
  Headless Chrome on Linux could not reach the L4; it fell back to SwiftShader.

## Spike inputs

`spike-matmul.mjs SPIKE_DIR` reads `<tag>.{x,w,b}.bin` (raw f32), `<tag>.onnx` (MatMul + Add
with Wᵀ as an initializer) and `shapes.json`. The Python snippet in `tr-ezy.9`'s notes generates
them. The ORT baseline:

- uses `onnxruntime-web` with the WebGPU EP, with GPU-resident input and output;
- submits 50 back-to-back runs;
- drains the queue before stopping the clock.

`session.run` resolves at submit time, not at completion, so without the drain the timing is
wrong.

## Spike result (2027-01-01, NVIDIA L4, Dawn, f32, 50 reps, ms per matmul)

| Shape (M×K×N) | Blood naive | Blood tiled v1 | Blood tiled v2 (k-major) | ORT WebGPU |
|---|---:|---:|---:|---:|
| Encoder QKV 1500×768×768 | 4.33 | 1.18 | **0.43** (4.1 TFLOP/s) | 0.60 (3.0) |
| Encoder FFN up 1500×768×3072 | 22.5 | 7.9 | 6.08 (1.2) | **1.53** (4.6) |
| Encoder FFN down 1500×3072×768 | 21.9 | 9.6 | 4.93 (1.4) | **0.89** (8.0) |
| Decoder FFN up 7×768×3072 | 0.16 | 0.25 | **0.14** (0.24) | 0.26 (0.13) |

Blood's output is **bitwise identical** to ORT's on every shape, and within 1.6e-6 relative of the
f64-accumulating CPU reference. In Chrome on SwiftShader, the same streams pass with 8e-7
relative error.

**Verdict: GO.** The whole path works end to end, and it is fast:

> Blood → generated WGSL → command stream → generic JS executor → GPU → readback

On the encoder FFN shapes the gap is in the kernel itself, not the architecture. One spike
iteration (conflict-free shared reads plus fma) gave a 2.7× speed-up, and the QKV and decoder
shapes already beat ORT. `tr-cal.1` owns closing the FFN gap: vec4 loads, larger register tiles,
and subgroup and f16 variants. The target is parity with ORT on all four shapes before the
Whisper swap gate (`tr-se0.2`).
