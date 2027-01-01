# Spec: GPU command stream (v1)

Status: reviewed draft (review 1 applied), owned by the coordinator. Implementers treat it as
read-only.

Blood decides all GPU work and encodes it as a flat byte stream. The JS executor
(`extension/host/gpuExecutor.js`, about 300-500 lines) replays that stream against
`navigator.gpu`. The executor holds no model knowledge: any change to what is computed is a
change in Blood.

## Framing

All values are little-endian. Every op starts on a 4-byte boundary.

```
StreamHeader (16 B):
  u32 magic      = "TRCS" (0x53435254)
  u16 version    = 1
  u16 flags      = 0
  u32 op_count
  u32 byte_len   // including the header

Op:
  u16 opcode
  u16 reserved   = 0
  u32 op_bytes   // whole op including this 8-byte header; a multiple of 4
  ...payload     // exact size per opcode, below
```

**The executor rejects the whole stream** if it finds any of these, in which case it executes
nothing and calls `tr_gpu_error(h, 4, msg)`:

- wrong magic or version;
- non-zero flags or reserved fields;
- a `byte_len` that doesn't match the stream;
- an op that overruns the stream;
- an unknown opcode;
- an `op_bytes` that doesn't match the opcode's payload size.

## Resource ids

Blood assigns all ids: `u32`, non-zero. Buffers, pipelines and bind groups share one namespace.
Resources persist on the JS side until `Destroy` or engine teardown. Weights, pipelines and the
KV cache are created once and reused by later streams.

## Opcodes

"(pad)" means zero bytes up to the next multiple of 4. Sizes are payload sizes, excluding the
8-byte op header.

| Op | Code | Payload | Size |
|---|---:|---|---|
| `CreateBuffer` | 1 | `u32 id, u32 usage, u64 size` | 16 |
| `UploadPack` | 2 | `u32 buf, u32 pack, u64 dst_offset, u64 src_offset, u64 len` | 32 |
| `UploadInline` | 3 | `u32 buf, u32 len, u64 dst_offset, bytes[len]` | 16 + len |
| `CreatePipeline` | 4 | `u32 id, u32 entry_len, u32 wgsl_len, entry[entry_len] (pad), wgsl[wgsl_len] (pad)` | 12 + pad4(entry_len) + pad4(wgsl_len) |
| `CreateBindGroup` | 5 | `u32 id, u32 pipeline, u32 group, u32 n, n × {u32 binding, u32 buf, u64 offset, u64 size}` | 16 + 24n |
| `Dispatch` | 6 | `u32 pipeline, u32 x, u32 y, u32 z, u32 n, n × u32 bind_group` | 20 + 4n |
| `CopyBuffer` | 7 | `u32 src, u32 dst, u64 src_offset, u64 dst_offset, u64 len` | 32 |
| `Readback` | 8 | `u32 buf, u32 tag, u64 offset, u64 len` | 24 |
| `Submit` | 9 | `u32 fence` | 4 |
| `Destroy` | 10 | `u32 id` | 4 |

### Executor semantics

- **`CreateBuffer`:** `device.createBuffer({ size, usage })`. `usage` is a `GPUBufferUsage`
  bitmask.
- **`UploadPack`:** copy `len` bytes of pack slot `pack`, starting at `src_offset`, into `buf` at
  `dst_offset`.
  - Read the pack as `blob = await (await fetch(url)).blob()` once per slot, then
    `blob.slice(a, b).arrayBuffer()` per chunk (≤ 16 MiB).
  - Don't use HTTP Range requests or a body reader.
  - Write each chunk with `queue.writeBuffer`.
- **`UploadInline`:** `queue.writeBuffer(buf, dst_offset, bytes)`. Used for mel frames, token ids
  and uniforms.
- **`CreatePipeline`:** `createShaderModule`, then `createComputePipelineAsync({ layout: "auto",
  compute: { module, entryPoint } })`. Blood deduplicates WGSL and entry points.
- **`CreateBindGroup`:** `createBindGroup({ layout: pipeline.getBindGroupLayout(group), entries })`.
  `size = 0` means "from `offset` to the end of the buffer".
- **`Dispatch`:** inside the current compute pass, `setPipeline`, then `setBindGroup(i, …)` for
  `i in 0..n-1`, then `dispatchWorkgroups(x, y, z)`.
- **`CopyBuffer`:** `copyBufferToBuffer`, outside any compute pass.
- **`Readback`:** encode, at this position, a copy of the range into a fresh staging buffer
  (`MAP_READ | COPY_DST`, size rounded up to a multiple of 4). After the segment completes,
  `mapAsync` it, copy out `len` bytes, call `tr_gpu_readback(h, tag, bytes)`, then destroy the
  staging buffer.
- **`Submit`:** end the segment (lifecycle below).
- **`Destroy`:** destroy the buffer, or drop the pipeline or bind group. The executor defers the
  actual destruction until the current segment's work is done.

## Segments and encoder lifecycle

A stream is a sequence of **segments**, each ending in `Submit(fence)`. The last op of every
stream is a `Submit`. For each segment, the executor:

1. Processes ops in order.
   - `Create*`, `Upload*` and `Destroy` act on the device or queue directly.
   - The first `Dispatch`, `CopyBuffer` or `Readback` lazily creates a `GPUCommandEncoder`.
   - `Dispatch` opens a compute pass if none is open.
   - `CopyBuffer`, `Readback` and `Submit` end any open pass.
2. On `Submit`, **awaits every pending `UploadPack` chunk of the segment**, so every
   `writeBuffer` has been issued. Then it finishes the encoder, if one exists, and calls
   `queue.submit`.
3. Awaits `queue.onSubmittedWorkDone()`, maps and delivers the segment's readbacks, then calls
   `tr_gpu_done(h, fence)`.
4. Starts the next segment only after step 3. Segments are not pipelined in v1.

**Fences** strictly increase within an engine. They are never 0, and never `0xFFFFFFFF`, which
is reserved.

## Ordering rule

`queue.writeBuffer` takes effect on the queue timeline **before** any command buffer submitted
after it. Combined with step 2 above, this gives three rules within one segment:

1. Every upload in the segment lands before any dispatch or copy in the segment runs, whatever
   their order in the stream.
2. A dispatch may read the output of an earlier dispatch in the same segment, because commands
   run in encoded order.
3. An upload that must land **after** a dispatch has to go in a later segment. Alternatively,
   Blood writes that value to a distinct buffer region. The encoder in `tr.gpu` enforces this;
   the executor does not check it.

## Alignment and validity rules (Blood guarantees; the executor may assert)

- `UploadPack`, `UploadInline`, `CopyBuffer`, `Readback`: every offset and `len` is a multiple
  of 4. `UploadInline` data is zero-padded by the encoder to a multiple of 4, and `len` records
  the padded length.
- `CreateBuffer.size` is a multiple of 4.
- Bind group entries:
  - `offset` is a multiple of `minStorageBufferOffsetAlignment` (storage bindings) or
    `minUniformBufferOffsetAlignment` (uniform bindings);
  - the effective size is a multiple of 4 and ≤ `maxStorageBufferBindingSize` or
    `maxUniformBufferBindingSize`;
  - `size = 0` is used only when the rest of the buffer fits that limit.
- With `layout: "auto"`, a bind group is valid only with the pipeline it was created from.
  Blood binds only bindings that the entry point statically uses.

### Usage flags

`tr.gpu.USAGE_*` mirrors `GPUBufferUsage`:

| Flag | Value |
|---|---|
| `MAP_READ` | 0x1 |
| `MAP_WRITE` | 0x2 |
| `COPY_SRC` | 0x4 |
| `COPY_DST` | 0x8 |
| `UNIFORM` | 0x40 |
| `STORAGE` | 0x80 |

Blood never sets `MAP_*`. Buffers that receive uploads or copies include `COPY_DST`. Sources of
`CopyBuffer` or `Readback` include `COPY_SRC`.

### Limits

Blood gets the granted limits in the engine config (`abi.md`) and never exceeds them:

- A workgroup count above `maxComputeWorkgroupsPerDimension` becomes a 2-D or 3-D grid, with the
  linear index rebuilt in WGSL. For example, 12×1500×1500 attention scores need more than 65535
  workgroups in one dimension.
- A tensor bigger than `maxStorageBufferBindingSize` or `maxBufferSize` is split into row ranges
  across several buffers. An example is the f32 token embedding: 51864×768×4 ≈ 152 MiB against a
  128 MiB default. Kernels that read it (`embed_gather`, `logits_argmax`) are tiled over those
  ranges.
- No pipeline binds more than `maxStorageBuffersPerShaderStage` storage buffers or more than
  `maxBindGroups` groups.
- `enable f16;` is emitted only when `shader-f16` was granted.

## Errors at run time

The executor wraps each segment in `pushErrorScope("validation")` and
`pushErrorScope("out-of-memory")`, and it listens to `device.lost`. On any error it stops
executing and calls `tr_gpu_error(h, code, message)`:

| Code | Meaning |
|---:|---|
| 1 | Validation error |
| 2 | Out of memory |
| 3 | Device lost |
| 4 | Stream rejected (framing, above) |

After `tr_gpu_error`, all GPU ids are invalid on both sides. Running GPU jobs fail with an
`error` event followed by `done`. The host may create a new device and a new engine.

## Stub API (`tr.gpu`, implemented)

```
Encoder.new() -> Encoder
Encoder.{create_buffer, upload_pack, upload_inline, create_pipeline, create_bind_group,
         dispatch, copy_buffer, readback, submit, destroy}(mut e, ...)
Encoder.finish(move e) -> Vec<u8>
decode(stream: [u8]) -> Vec<Op> fails { StreamError }   // typed, field-level decode
```

Acceptance for `tr.gpu` includes round-trip tests: encode, decode, and compare every field. The
JS executor has its own vitest suite that replays streams produced by the Blood encoder, checked
in as small binary fixtures, against a mock device. Those fixtures must obey the usage and
alignment rules above.
