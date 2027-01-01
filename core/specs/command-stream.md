# Spec: GPU command stream (v1)

Status: draft, owned by the coordinator. Implementers treat this as read-only.

Blood decides all GPU work and encodes it as a flat byte stream. The JS executor
(`extension/host/gpuExecutor.js`, ≈300-500 lines) replays the stream against `navigator.gpu`.
The executor contains no model knowledge. Any change to what is computed is a Blood change.

## Framing

All values are little-endian. Every op starts on a 4-byte boundary.

```
StreamHeader (16 B):
  u32 magic      = "TRCS"
  u16 version    = 1
  u16 flags      = 0
  u32 op_count
  u32 byte_len   // including the header

Op:
  u16 opcode
  u16 reserved   = 0
  u32 op_bytes   // whole op including this 8-byte header, padded to a multiple of 4
  ...payload
```

The executor must reject a stream if the magic or version is wrong, if `byte_len` doesn't match,
if an op overruns the stream, or if it sees an unknown opcode. It reports the failure back
through `tr_gpu_done` with fence `0xFFFFFFFF`, and Blood surfaces it as `ERR_INTERNAL`.

## Resource ids

Blood assigns every id (`u32`, non-zero). Buffer, pipeline and bind group ids share one
namespace. Resources live on the JS side until a `Destroy` op or `tr_engine_free`. Weights,
pipelines and the KV cache are created once and reused by every later stream.

## Opcodes

| Op | Code | Payload | Executor action |
|---|---:|---|---|
| `CreateBuffer` | 1 | `u32 id, u32 usage, u64 size` | `device.createBuffer({size, usage})`. `usage` is a WebGPU `GPUBufferUsage` bitmask. |
| `UploadPack` | 2 | `u32 buf, u32 pack, u64 dst_offset, u64 src_offset, u64 len` | Copy `len` bytes from pack slot `pack` at `src_offset` into `buf` at `dst_offset`. The executor may split the copy into chunks and stream it (`fetch` Range or a body reader), then `queue.writeBuffer`. |
| `UploadInline` | 3 | `u32 buf, u32 len, u64 dst_offset, bytes[len]` (padded to 4) | `queue.writeBuffer(buf, dst_offset, bytes)`. Used for mel frames, token ids and uniforms. |
| `CreatePipeline` | 4 | `u32 id, u32 entry_len, u32 wgsl_len, entry[entry_len], wgsl[wgsl_len]` (each padded to 4) | `createShaderModule` + `createComputePipeline({layout: "auto"})`. Blood deduplicates the WGSL. |
| `CreateBindGroup` | 5 | `u32 id, u32 pipeline, u32 group, u32 n, n × {u32 binding, u32 buf, u64 offset, u64 size}` | `createBindGroup` with `pipeline.getBindGroupLayout(group)`. `size = 0` means the whole buffer. |
| `Dispatch` | 6 | `u32 pipeline, u32 x, u32 y, u32 z, u32 n, n × u32 bind_group` | Inside the current compute pass: `setPipeline`, set bind groups `0..n-1`, `dispatchWorkgroups(x, y, z)`. |
| `CopyBuffer` | 7 | `u32 src, u32 dst, u64 src_offset, u64 dst_offset, u64 len` | Ends the current compute pass, then `copyBufferToBuffer`. |
| `Readback` | 8 | `u32 buf, u32 tag, u64 offset, u64 len` | Copy the range to a staging buffer with `MAP_READ`. After submit, map it and call `tr_gpu_readback(h, tag, bytes)`. |
| `Submit` | 9 | `u32 fence` | Finish the encoder and `queue.submit`. Once the queue has drained (`onSubmittedWorkDone`) and every readback in this segment has been delivered, call `tr_gpu_done(h, fence)`. |
| `Destroy` | 10 | `u32 id` | Destroy the buffer, or drop the pipeline or bind group. |

A stream is a series of **segments**, and each segment ends with a `Submit`. The last op of
every stream is a `Submit`.

## Ordering rule (important)

`queue.writeBuffer` runs on the queue timeline **before** the command buffer submitted after it.
So, within one segment:

1. Every `UploadPack` / `UploadInline` in the segment takes effect before any `Dispatch` or
   `CopyBuffer` in that segment, whatever its position in the stream.
2. If a dispatch must read data that an earlier dispatch in the **same** segment produced, that
   is fine: the commands run in encoded order.
3. If an upload must land **after** a dispatch, for example overwriting a uniform that a previous
   dispatch read, Blood ends the segment with `Submit` first. It can also write each value to a
   distinct buffer region, which is cheaper. The encoder in `tr.gpu` enforces this rule; the
   executor does not check it.

## Limits

Blood receives the adapter's limits and features in the engine config (`abi.md`). It never
emits:

- a workgroup count above `maxComputeWorkgroupsPerDimension`
- a binding above `maxStorageBufferBindingSize`
- an offset that isn't a multiple of `minStorageBufferOffsetAlignment`
- `enable f16;` unless `shader-f16` is present

## Stub API (`tr.gpu`)

```
pub const MAGIC: u32
pub const VERSION: u16 = 1
pub struct Encoder { ... }   // appends ops to a Bytes buffer
Encoder.new() -> Encoder
Encoder.create_buffer(mut self, id: u32, usage: u32, size: u64)
Encoder.upload_pack(mut self, buf: u32, pack: u32, dst_offset: u64, src_offset: u64, len: u64)
Encoder.upload_inline(mut self, buf: u32, dst_offset: u64, bytes: [u8])
Encoder.create_pipeline(mut self, id: u32, entry: str, wgsl: str)
Encoder.create_bind_group(mut self, id: u32, pipeline: u32, group: u32, entries: [Binding])
Encoder.dispatch(mut self, pipeline: u32, x: u32, y: u32, z: u32, groups: [u32])
Encoder.copy_buffer(mut self, src: u32, dst: u32, src_offset: u64, dst_offset: u64, len: u64)
Encoder.readback(mut self, buf: u32, tag: u32, offset: u64, len: u64)
Encoder.submit(mut self, fence: u32)
Encoder.destroy(mut self, id: u32)
Encoder.finish(move self) -> Vec<u8>   // writes the header
pub fn decode(stream: [u8]) -> Vec<Op> fails { StreamError }   // used by tests and the harness
```

A decoder lives next to the encoder, and round-trip tests (encode → decode → equal) are part of
`tr.gpu`'s acceptance. The JS executor has its own vitest suite that replays streams produced by
the Blood encoder (checked in as tiny binary fixtures) against a mock device.
