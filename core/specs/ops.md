# Spec: op catalogue (v1)

Status: draft, owned by the coordinator. Implementers treat this as read-only.

Every op both models need has:

- one **CPU reference** in `tr.tensor`, checked against golden fixtures
- one **WGSL generator** in `tr.gpu`, checked against the CPU op by the kernel harness

Shapes are written outermost first, and all tensors are row-major unless noted. The `ops.md`
"Id" is the name used in fixtures, task cards and harness output.

## Tolerances

| Check | Metric | Pass |
|---|---|---|
| CPU op vs fixture (f32 weights) | max abs err / max abs ref | ≤ 1e-4 |
| WGSL vs CPU op, f32 accumulate | max abs err / max abs ref | ≤ 1e-3 |
| WGSL vs CPU op, f16 storage or accumulate | max abs err / max abs ref | ≤ 1e-2 |
| Quantised matmul vs CPU dequant-then-matmul | max abs err / max abs ref | ≤ 1e-3 |
| End-to-end Whisper | token sequence | exact match with the fixture on all 3 clips (f32); WER gate for quantised |
| End-to-end diarizer | DER vs reference pipeline output | ≤ 0.5 percentage points absolute |

The "max abs ref" denominator is floored at 1e-6. Integer and argmax outputs must match exactly.

## Model configs (pinned)

### Whisper: `distil-whisper/distil-small.en` @ `9e4a67ca4569c30be43a3fe7fba1621e504f0093`

d_model 768 · 12 encoder layers · **4 decoder layers** · 12 heads (head_dim 64) · FFN 3072 ·
vocab 51864 · 80 mel bins · audio ctx 1500 (30 s → 3000 mel frames → conv stride 2) · text ctx
448 · GELU (erf) · pre-LN · tied output embedding · no embedding scale.

### Community-1: `pyannote/speaker-diarization-community-1` (revision pinned by the fixture generator)

- **Segmentation** (PyanNet): SincNet front end → 4-layer bidirectional LSTM (hidden 128) → 2
  linear layers (128) → 7-class powerset log-softmax. Input: 10 s chunks at 16 kHz.
- **Embedding**: WeSpeaker ResNet34 with 80-dim Kaldi fbank input → 256-dim embedding.
- **Clustering**: VBx with PLDA (CPU only, `tr.diar`).

The fixture generator confirms these dims from the checkpoint, and the coordinator corrects this
section if they differ.

### Sortformer (conditional on the bake-off): `nvidia/diar_streaming_sortformer_4spk-v2` family

Ops are added only if it wins. The likely list is the FastConformer encoder (conv subsampling,
relative-position MHSA, depthwise conv module) and the transformer encoder. See `tr-cal.7`.

## Ops

| Id | Signature | Used by | Notes |
|---|---|---|---|
| `matmul_f32` | `x[M,K] · W[N,K]ᵀ + b[N] → y[M,N]` | all linears | `W` in `LINEAR_NK` layout. Bias optional. |
| `matmul_f16` | as above, `W` f16, f32 accumulate | all linears | Needs `shader-f16`. The CPU reference converts f16 to f32. |
| `qmatmul_q8b32` | as above, `W` is `Q8B32` | all linears | Dequantise inside the kernel; never materialise `W` as f32. |
| `qmatmul_q4b32` | as above, `W` is `Q4B32` | all linears | Only if the gate picks 4-bit. |
| `layernorm` | `x[M,D], γ[D], β[D], eps → y[M,D]` | Whisper | eps = 1e-5. Two-pass mean/var in f32. |
| `softmax_rows` | `x[R,C] → y[R,C]` | attention | Subtract the row max first. An optional causal mask uses column limit `c ≤ r + offset`. |
| `gelu_erf` | elementwise | Whisper FFN, conv stem | Exact erf form. The WGSL uses an erf approximation with max error ≤ 1e-6. |
| `add` / `add_bias` | elementwise, with broadcast over rows | residuals | Usually fused into the producing kernel; a standalone op exists for the harness. |
| `conv1d` | `x[Cin,T], W[Cout,Cin,K], b[Cout], stride, pad → y[Cout,T']` | Whisper stem (k3 s1 p1, k3 s2 p1), SincNet | `CONV1D_OIK`. |
| `embed_gather` | `E[V,D], ids[L] → y[L,D]` | Whisper decoder | |
| `pos_add` | `x[T,D] + P[T0+T,D][T0:]` | Whisper | Encoder sinusoids come from the pack; the decoder uses a learned table plus an offset. |
| `attention` | `q[H,Lq,dh], k[H,Lk,dh], v[H,Lk,dh], causal, scale → o[H,Lq,dh]` | Whisper self- and cross-attention | scale = 1/√64. May be split into QKᵀ → softmax → ·V. A fused flash-style kernel is a Wave 2 tuning target. |
| `kv_append` | `cache[H,Lmax,dh], new[H,L,dh], at → cache` | Whisper decoder | In-place write at position `at`. |
| `logits_argmax` | `x[D] · Eᵀ → (argmax id, logit)`; optional top-k | Whisper decode | Suppress-token mask applied before the argmax. Timestamp rules are CPU-side in `tr.whisper`. |
| `log_softmax` | `x[C] → y[C]` | Whisper timestamp rules, segmentation | |
| `conv2d_bnfold` | `x[Cin,H,W], W[Cout,Cin,3,3], b, stride → y` plus optional ReLU | ResNet34 | `CONV2D_OIHW_BNFOLD`. CPU only unless the bake-off shows the embedding is a bottleneck. |
| `stats_pool` | `x[C,F,T] → [mean ‖ std]` over T | ResNet34 | |
| `lstm_bidir` | `x[T,Din] → y[T,2H]`, 4 layers | segmentation | CPU only (sequential; 128 hidden is small). |
| `sincnet` | raw waveform `[N] → [60,T']` | segmentation | Parametric sinc filters computed from the pack's low and band parameters at load, then `conv1d` + abs + maxpool + instance norm + leaky ReLU. |
| `instance_norm_1d` | `x[C,T] → y[C,T]` | SincNet | |
| `maxpool1d` | `x[C,T], k, stride → y` | SincNet | |
| `leaky_relu` | elementwise, slope 0.01 | SincNet | |

### DSP (in `tr.dsp`, CPU only)

| Id | Signature | Notes |
|---|---|---|
| `resample` | `pcm f32 @ rate_in → pcm f32 @ 16000` | Windowed-sinc. Matches `extension/lib/` behaviour within 1e-4 RMS on the test clips. |
| `whisper_log_mel` | `pcm[480000] → mel[80,3000]` | Port of `melSpectrogram.js`: n_fft 400, hop 160, Hann, Slaney filters from the pack, log10, clamp to max-8, (x+4)/4. |
| `kaldi_fbank` | `pcm → fbank[T,80]` | WeSpeaker settings from `FBANK_PARAMS`, including dither 0 and CMN. |
| `chunk` | `pcm → windows` | 30 s Whisper windows with a seek pointer; 10 s segmentation windows with a step set by the pipeline. |

## Placement (first cut)

| Model part | Device | Why |
|---|---|---|
| Whisper encoder (≈80% of FLOPs) | GPU | Large matmuls |
| Whisper decoder step | GPU, one command stream per token; CPU decode rules | Small matmuls, but 4 layers × vocab 51864 logits |
| Segmentation | CPU (Blood, SIMD128) | ≈1.5 M params; the LSTM is sequential |
| ResNet34 embeddings | CPU first, GPU if slow | ≈6.6 M params, conv-heavy |
| VBx | CPU | Tiny linear algebra |
