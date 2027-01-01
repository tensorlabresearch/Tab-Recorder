# Tab Recorder in Blood: rewrite plan

**Status:** planning, nothing started. **Date:** 2027-01-01.
**Blood:** pre-alpha `v0.0.30` (<https://github.com/anomalyco/blood>), not yet installed on this machine.

## Decisions so far

- **Shape:** a Blood core compiled to a `wasm32-unknown-unknown` module with no imports, plus a
  thin JavaScript host. JS keeps only what the browser requires: `chrome.*`, tab/mic capture,
  MediaRecorder, WebCodecs `AudioDecoder`, File System Access, the DOM UI, Gemini Nano, and
  submitting GPU work to `navigator.gpu`. Everything else (DSP, model runtime, decoding,
  diarization, transcript logic, filters, MP3) is Blood.
- **GPU:** Blood has no GPU code generation (`pkg/gpu` leaves the browser WebGPU driver out;
  `pkg/shader` only handles WGSL fragment shaders as data). So Blood **generates WGSL text**,
  specialised to the bundled model's fixed shapes, and writes a **command stream** into wasm
  memory. A generic JS executor (~300-500 lines) replays it.
- **Whisper:** `distil-small.en`, bundled in the extension package, no download. Weight
  precision is chosen by the quantisation gate (8-bit vs 5/4-bit, by WER against today's ORT
  output on a fixed eval set).
- **Speaker model:** replace WavLM. Bake-off between the two candidates below, both bundled.
- **Recording:** keep MediaRecorder webm/Opus and WebCodecs decode (thin JS). No Opus port.
- **MP3:** Blood encoder replaces lamejs; lamejs stays until the Blood one passes its gate.
- **Fixtures and packs (D1, 2027-01-01):** no Git LFS. The repo holds only manifests
  (`core/fixtures/manifest.json`: name, sha256, size, source). Files are fetched from a pinned
  source (a Hugging Face revision or a GitHub release asset) into `~/.cache/tab-recorder/` and
  verified by sha256 before use. The weight pack is built in CI by `tools/packer` from a pinned
  Hugging Face revision, and its sha256 goes in the manifest.
- **Bake-off recordings (D2, 2027-01-01):** 10 local recordings (≈66 min: a Zoom meeting, a
  screen recording, stand-up, animated TV, drama, two documentaries, three phone clips). Labels
  are agent-made silver references (see `core/specs/bakeoff-labels.md`), not human
  hand-labels. The audio and labels stay in the local cache, out of this public repo, and are
  complemented by the AMI/VoxConverse gold labels.

## Speaker model: candidates

| | pyannote Community-1 | Nemotron 3 Diarization |
|---|---|---|
| Type | Segmentation (SincNet + LSTM) + WeSpeaker ResNet34-LM embeddings + VBx clustering | End-to-end streaming Sortformer (FastConformer + Transformer) |
| Size | ≈1.5M + ≈6.6M params, ≈10-30 MB | ≈100M params, 400 MB fp32, ≈100 MB at 8-bit |
| Speakers | Unbounded (clustering) | Max 8 |
| Overlap | Yes (powerset segmentation) | Yes |
| Reported DER | 17.0% AMI (vendor); beats Nemotron on AMI per Baseten | 11.14 AMI SDM, 12.73 DIHARD III, 9.10 CALLHOME-2 (NVIDIA card, vs own baseline) |
| License | CC-BY-4.0 (attribution in notices) | OpenMDW-1.1 |
| Runtime fit | Tiny; likely runs entirely on CPU in Blood, leaving the GPU to Whisper and adding no new WGSL kernels. Gives per-speaker embeddings (enables cross-recording speaker naming later). | Needs conv subsampling, depthwise conv, relative-position attention kernels. Mel frontend already ported to JS (`2fe1ff8`); see `docs/nemotron-diarization-handoff.md`. |

**Lean:** Community-1 as the default (small, fast, CPU-only, no speaker cap). Nemotron only if the
bake-off shows a clear DER win on our own recordings. DiariZen was considered and dropped
(WavLM-based, 95-317M params, license unverified).

**Bake-off gate:** DER (no collar, overlap included) on 5-10 of our own recordings, hand-labelled,
plus an AMI/VoxConverse subset. Also record realtime factor and package size.

## Architecture

Blood workspace under `core/` (names provisional):

| Package | Role |
|---|---|
| `tr.abi` | The only `@export` surface: init, alloc/free, feed PCM, run job step, read results. Memory ABI spec lives here. |
| `tr.pack` | Weight pack format: header, tensor table, quant block layouts, embedded tokenizer and mel filters, sha256. |
| `tr.tensor` | Tensor descriptors plus **CPU reference ops** in Blood (the test oracle, and the no-WebGPU fallback). |
| `tr.gpu` | WGSL generators per op (shape-specialised) and the command-stream encoder. |
| `tr.dsp` | Resampler, Whisper log-mel, Kaldi fbank (for WeSpeaker), chunking/VAD. |
| `tr.whisper` | Encoder/decoder graphs, KV cache, decode loop (timestamp rules, suppression, greedy/beam), BPE tokenizer. |
| `tr.diar` | Bake-off candidates: segmentation + embedding + VBx, and Sortformer streaming state machine. |
| `tr.codec` | MP3 encoder. |
| `tr.app` | Ports of today's JS logic: filter expressions and autocomplete, transcript parser, diarised transcript, session merge, transcription chunks and health, summary file, utterance segmenter, job-queue state. |
| `tools/packer` | Native Blood CLI: pinned Hugging Face revision + sha256 → quantised, GPU-laid-out pack. |

JS host under `extension/host/`: wasm loader, GPU executor, audio bridge (AudioWorklet → PCM ring
in wasm memory), file I/O shims. `panel.js` calls into `tr.abi` instead of the current libs.

**Command stream:** a flat little-endian op list Blood writes into memory: `CreateBuffer`,
`Upload(pack offset|wasm ptr)`, `CreatePipeline(wgsl id)`, `BindGroup`, `Dispatch(x,y,z)`,
`Copy`, `Readback(ptr)`, `Fence`. About 10 op types, versioned. Pack bytes stream from
`chrome.runtime.getURL()` in chunks directly to GPU buffers, never held whole in wasm memory.

## How the work is verified

Parallel agents only work if every task has a mechanical pass/fail check it can run by itself.

1. **Golden fixtures.** A dev-only reference script runs the models (PyTorch/ONNX) on 3 short
   clips and dumps per-layer activations, tokens and segments into a simple binary format. Not
   shipped. Fetched at test time by sha256 (not in git).
2. **Two implementations per op.** The CPU op in Blood is checked against the fixtures; the WGSL
   kernel is checked against the CPU op in headless Chrome WebGPU (Playwright is already in the
   repo). This kernel harness is a Wave 0 deliverable.
3. **Tests before code for ports.** Each `tr.app` port starts by translating the module's vitest
   suite into Blood tests; the port is done when they pass.
4. **Perf gates.** Per-kernel GFLOP/s and end-to-end realtime factor, compared to today's
   Transformers.js/ORT run on the same machine.
5. **Quality gates.** WER (quantisation gate), DER (speaker bake-off), MP3 decoded-SNR vs LAME.

## Work breakdown

Waves; tasks within a wave are independent. Each task owns one package directory and touches
nothing else.

### Wave 0: contracts (serial, coordinator + strong model, ≈2-3 weeks)

Nothing fans out until this lands, or agents diverge.

- Install Blood, pin the version in `workspace.blood`, workspace skeleton, CI (`blood check`,
  `blood test`, `blood lint`, wasm build, size report).
- Specs with stub signatures: `tr.abi` memory ABI, pack format, command stream, op catalogue (name,
  shapes, dtypes, layout, tolerance) for every op both models need.
- Fixture generator and fixture fetcher.
- Kernel harness (Blood CPU op vs WGSL kernel in headless Chrome).
- Spike: one tiled matmul through the whole path, timed against ORT. **Go/no-go point.**
- `BLOOD-NOTES.md`: language pitfalls, seeded from the Blood skill; agents append findings via PR.

### Wave 1: leaves (≈15-20 agents in parallel)

- CPU reference ops, one agent per family: matmul f32/f16; quantised matmul per block format;
  layernorm; softmax; GELU; conv1d; attention with KV cache; embedding gather; conv2d + folded
  batchnorm; LSTM; SincNet.
- DSP: resampler; Whisper log-mel (port `melSpectrogram.js`); Kaldi fbank; chunking/VAD.
- Tokenizer: BPE decode, special and timestamp tokens.
- Packer: safetensors reader; quantisers (one agent per format); pack writer.
- `tr.app` ports: one agent per module listed above; `embeddingCluster.js` becomes VBx.
- JS host: GPU executor; wasm loader; audio bridge.
- MP3 encoder as a short pipeline: filterbank/MDCT → quantisation/Huffman → bitstream (each
  gated by decoding with a reference decoder).

### Wave 2: GPU kernels (≈8-12 agents)

One agent per op: WGSL generator in `tr.gpu`, verified against its `tr.tensor` CPU op, then tuned
for distil-small.en's fixed dims (d_model 768, 12 heads). Matmul and quantised matmul get two
agents racing variants; keep the faster one.

### Wave 3: model assembly (≈4-5 agents)

Whisper encoder; decoder + decode loop; Community-1 pipeline; Sortformer pipeline. Each verified
layer by layer against the fixtures.

### Wave 4: integration and gates (≈3-4 agents + coordinator)

Swap Transformers.js out of the panel and workers; quantisation gate; speaker bake-off; perf
tuning; CPU fallback wiring for machines without WebGPU.

### Wave 5: cleanup

Delete model download/cache/picker code and `extension/lib/transformersJs/`; drop Hugging Face
`host_permissions`; update README, PRIVACY.md and third-party notices (Whisper MIT,
distil-whisper MIT, CC-BY / OpenMDW attribution).

## Running the agents

- **Implementers:** DeepSeek V4.1 Flash through OpenCode (`mm-gateway/DeepSeek-V4.1-Flash-1017-heretic`
  on mm-ai, or `opencode/deepseek-v4.1-flash-free`), one T3 delegate per task, each in its own git
  worktree and branch (T3 batches up to 20).
- **Blood is new to every model.** It postdates training data, so each task brief tells the agent
  to load the Blood skill (`skills/blood/SKILL.md` in the Blood repo) and read `BLOOD-NOTES.md`
  first, and to use `blood pkg search` / `blood map` before writing helpers. Tight
  test loops matter more than usual.
- **Coordinator and reviewers:** a stronger model owns Wave 0, reviews every merge, and does Wave 3-4
  assembly. Reviews will be the real bottleneck, not implementation.
- **Task card** (one per task, tracked with beads so waves become dependencies):
  goal; owned directory; contract and fixture references; acceptance commands; explicitly out of
  scope; size budget. A card that can't name its acceptance command isn't ready to hand out.
- **Contracts are read-only for implementers.** A needed change goes back to the coordinator as a
  request; the coordinator updates the spec and notifies dependants.
- **Merge gate:** `blood check && blood test && blood lint`, fixture and harness tests, reviewer
  approval; the coordinator merges serially.
- **Concurrency:** start at 6-8 concurrent agents. mm-ai has recent resets and length-limited
  responses in gateway reports; raise the count only if throughput holds.
- **Version pin:** no Blood upgrades mid-wave; upgrade between waves with `blood rewrite`.

## Timeline

Critical path: Wave 0 (2-3 wk) → tuned matmul CPU+WGSL (3-4 wk) → Whisper assembly (3-4 wk) →
integration and quantisation gate (2-3 wk) ≈ **3-4 months to the Whisper swap**. Speaker model, app
ports and MP3 run alongside. **Whole rewrite ≈ 5-7 months wall clock** with agents (vs 8-11 solo),
assuming review keeps pace.

## Open questions

- Chrome on Linux without WebGPU: how much to invest in the CPU fallback's speed?
- Do Chrome Web Store updates ship diffs, or the whole package each release? Affects release
  cadence with a ~100-200 MB package.
