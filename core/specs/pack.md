# Spec: weight pack format `.trpk` (v1)

Status: draft, owned by the coordinator. Implementers treat this as read-only.

One pack holds one model: its weights, plus the small host-side blobs it needs (tokenizer, mel
filters, VBx parameters). Packs ship inside the extension (`extension/models/*.trpk`). The
extension reads them with `fetch(chrome.runtime.getURL(...))`. In the GPU path, tensor bytes
stream straight into GPU buffers and never sit whole in wasm memory.

`tools/packer` writes packs and `tr.pack` reads them. Both sides test against the same golden
pack in `core/fixtures/manifest.json`.

## Layout

All integers are little-endian. Every offset is absolute from byte 0 of the file.

```
+--------------------+ 0
| Header (64 B)      |
+--------------------+ 64
| Section table      |  n_sections × 32 B
+--------------------+
| Meta JSON          |  UTF-8, section kind META
| Tensor table       |  section kind TENSORS
| Host blobs ...     |  section kind BLOB (tokenizer, mel filters, ...)
+--------------------+ data_offset (aligned to 4096)
| Tensor data        |  each extent aligned to 256 B
+--------------------+ file end
```

Everything before `data_offset` is the **index**. The host reads the index (typically < 2 MB)
and passes it to `tr_pack_index`. Tensor data is only ever touched through `UploadPack`
command-stream ops (GPU) or `tr_pack_data` (CPU fallback).

### Header (64 bytes)

| Offset | Type | Field | Value |
|---:|---|---|---|
| 0 | `[u8; 4]` | magic | `"TRPK"` |
| 4 | `u32` | version | `1` |
| 8 | `u32` | header_bytes | `64` |
| 12 | `u32` | n_sections | |
| 16 | `u64` | index_bytes | `= data_offset` |
| 24 | `u64` | data_offset | multiple of 4096 |
| 32 | `u64` | data_bytes | |
| 40 | `u32` | model_kind | `1` Whisper, `2` pyannote segmentation, `3` WeSpeaker ResNet, `4` Sortformer |
| 44 | `u32` | flags | reserved, 0 |
| 48 | `[u8; 16]` | index_digest | first 16 bytes of the SHA-256 of bytes `[64, data_offset)` |

### Section entry (32 bytes)

| Offset | Type | Field |
|---:|---|---|
| 0 | `u32` | kind: `1` META, `2` TENSORS, `3` BLOB |
| 4 | `u32` | name_id: for BLOB, one of the blob ids below; otherwise 0 |
| 8 | `u64` | offset |
| 16 | `u64` | bytes |
| 24 | `u64` | reserved, 0 |

### META section

A UTF-8 JSON object. Required keys:

```json
{
  "format": "trpk/1",
  "model": "distil-whisper/distil-small.en",
  "source": { "repo": "distil-whisper/distil-small.en", "revision": "9e4a67ca4569c30be43a3fe7fba1621e504f0093", "file": "model.safetensors", "sha256": "…" },
  "config": { "d_model": 768, "encoder_layers": 12, "decoder_layers": 4, "heads": 12, "ffn": 3072, "vocab": 51864, "n_mels": 80, "n_audio_ctx": 1500, "n_text_ctx": 448 },
  "quant": "q8b32",
  "packer": "tr.packer 0.1.0"
}
```

`config` holds whatever the model's graph builder needs. Its keys are defined per model_kind in
`ops.md`.

### TENSORS section

`n_tensors: u32`, then `n_tensors` fixed-size records of 96 bytes, then a string pool.

| Offset | Type | Field |
|---:|---|---|
| 0 | `u32` | name_offset (into the string pool) |
| 4 | `u32` | name_len |
| 8 | `u32` | dtype (table below) |
| 12 | `u32` | rank (1-4) |
| 16 | `[u64; 4]` | shape, outermost first; unused dims are 1 |
| 48 | `u64` | data_offset (absolute; for quantised dtypes, the quants extent) |
| 56 | `u64` | data_bytes |
| 64 | `u64` | scales_offset (quantised dtypes only, else 0) |
| 72 | `u64` | scales_bytes |
| 80 | `u32` | layout (table below) |
| 84 | `[u8; 12]` | reserved, 0 |

Tensor names use the Hugging Face / PyTorch state-dict names after transformation, e.g.
`model.encoder.layers.0.self_attn.q_proj.weight`. Records are sorted by name so lookup can use
binary search.

### dtypes

| Id | Name | Element | Notes |
|---:|---|---|---|
| 1 | `F32` | 4 B | |
| 2 | `F16` | 2 B | IEEE half |
| 3 | `I32` | 4 B | |
| 16 | `Q8B32` | 1 B + scale | Blocks of 32 along the last dim. Quants: `i8`, row-major. Scales: one `f16` per block in a separate extent. `x = q * s`. |
| 17 | `Q4B32` | ½ B + scale | Blocks of 32 along the last dim. Quants: unsigned nibbles packed 8 per `u32`, low nibble first. Scales: one `f16` per block, separate extent. `x = (q - 8) * s`. |
| 18 | `Q5B32` | reserved | Added only if the quantisation gate selects 5-bit. |

Quantised tensors keep **quants and scales in separate extents**, each 256-byte aligned. WGSL
then reads both as plain `array<u32>` storage buffers with no unaligned struct access. The last
dimension must be a multiple of 32. The packer pads and records the padded shape.

### layouts

| Id | Name | Meaning |
|---:|---|---|
| 0 | `ROW_MAJOR` | C order over `shape` |
| 1 | `LINEAR_NK` | Linear weight `[N out, K in]`, K contiguous (PyTorch order); kernels compute `y = x · Wᵀ` |
| 2 | `CONV1D_OIK` | `[out, in, kernel]` |
| 3 | `CONV2D_OIHW_BNFOLD` | conv2d `[out, in, h, w]` with batchnorm folded into weight and bias by the packer |

### BLOB ids

| Id | Name | Content |
|---:|---|---|
| 1 | `TOKENIZER_VOCAB` | `u32 n`, then for each token `u16 len` + UTF-8 bytes (byte-level BPE, GPT-2 byte mapping already undone) |
| 2 | `TOKENIZER_SPECIAL` | JSON: special token ids (sot, eot, no_timestamps, timestamp_begin, suppress lists) from `generation_config.json` |
| 3 | `MEL_FILTERS` | `f32[n_mels][n_fft/2+1]`, the Whisper (Slaney) filterbank |
| 4 | `FBANK_PARAMS` | JSON: Kaldi fbank settings for WeSpeaker |
| 5 | `VBX_PLDA` | `f32` arrays with a JSON header: PLDA mean, transform and psi for VBx |

## Integrity

- At build time, the packer records the sha256 of the whole file in
  `core/fixtures/manifest.json`, and CI rebuilds and compares.
- At run time, the host checks `index_digest` before calling `tr_pack_index`. It does not hash
  the data: the store package is already signed, and hashing ~150 MB on every start costs too
  much. `tr.pack` re-checks that every tensor extent falls inside `[data_offset, file end)` and is
  256-byte aligned.

## Stub API (`tr.pack`)

```
pub const MAGIC: u32        // "TRPK" read as little-endian u32
pub const VERSION: u32 = 1
pub fn parse_index(index: [u8]) -> Index fails { PackError }
Index.tensor(name: str) -> TensorInfo fails { NotFound }
Index.blob(id: u32) -> [u8] fails { NotFound }
Index.meta() -> str
```
