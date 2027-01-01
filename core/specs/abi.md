# Spec: `tr.abi` memory ABI (v1)

Status: reviewed draft (review 1 applied), owned by the coordinator. Implementers treat this as
read-only and send change requests to the coordinator.

`tr.abi` is the only package with `@export`, so every function the JS host can call is listed
here. The module is built with `--target wasm32-unknown-unknown --emit cdylib` and must have
**zero imports**. `core/scripts/wasm-check.mjs` enforces that and drives the conventions below
from JS.

## Constraints that shape this ABI (Blood 0.0.30, `blood guide ffi`, verified)

- `@export` functions are non-generic, have no `fails` and may not `needs` host services.
- Slices cross as `(ptr, len)` pairs. `[T]` is read-only, `mut [T]` is writable, and `(0, 0)`
  means empty. `len` counts **elements**, not bytes, and `ptr` must be aligned to the element
  size. Slices can't be returned, so every "give me bytes" call takes a JS-provided `mut [u8]`
  and returns a length.
- There are no mutable globals. Engine state lives in a `std.hot` box behind an opaque `u64`
  handle. In JS a `u64` is a `BigInt`:
  - Passing a Number throws a `TypeError`.
  - Handles may come back **negative**. Test them with `h !== 0n`, never `h > 0n`.
- Scratch memory comes from `blood_alloc(bytes, 16) >>> 0` (0 means failure, and the memory is
  not zeroed) and is returned with `blood_free(p, bytes)`. Call `__wasm_call_ctors()` once after
  instantiating, if it is exported.
- **A trap throws** (`WebAssembly.RuntimeError`) and poisons the instance: every later call
  throws too, including `blood_alloc`. See "Host obligations" for what the host must do.
- `memory.grow` detaches typed-array views, and any call may grow memory. So the host re-creates
  views after every call, and copies any output it still needs (such as a command stream) into a
  JS-owned `ArrayBuffer` **before** making the next call.

## Conventions

- All multi-byte values are little-endian. All text is UTF-8. Structured results are JSON.
- Return codes are `i32`. A value `>= 0` means success (often a byte count). A value `< 0` is an
  error from the table below, and `tr_last_error` then has a message.
- **Needed-size protocol.** If a `mut [u8]` output is too small, the call returns
  `ERR_BUFFER_TOO_SMALL` and writes nothing. Each output has a matching `*_len` export that
  returns the size to allocate.

| Code | Name | Meaning |
|---:|---|---|
| -1 | `ERR_BAD_HANDLE` | Unknown, freed or busy handle |
| -2 | `ERR_BAD_ARG` | Malformed argument (bad JSON, bad pack index, wrong length) |
| -3 | `ERR_BUFFER_TOO_SMALL` | Output slice too small; nothing written |
| -4 | `ERR_STATE` | Call not valid in the engine's current state |
| -5 | `ERR_OOM` | Allocation failed inside Blood |
| -6 | `ERR_UNSUPPORTED` | Feature, model or device capability not supported |
| -7 | `ERR_INTERNAL` | A bug, or a GPU failure reported through `tr_gpu_error` |

## Exports

| Export | Signature (Blood) | Purpose |
|---|---|---|
| `tr_abi_version` | `() -> u32` | Returns `ABI_VERSION` (1). The host refuses to run on a mismatch. |
| `tr_engine_new` | `(config: [u8]) -> u64` | Create an engine. Returns 0 **only** when out of memory. A bad config still returns a handle: the error is stored in the engine, and the next `tr_step` returns `ERR_BAD_ARG`. |
| `tr_engine_free` | `(h: u64) -> i32` | Drop the engine and everything it owns. The host then destroys that engine's GPU resources. |
| `tr_last_error_len` | `(h: u64) -> i32` | Size of the last error message in bytes. |
| `tr_last_error` | `(h: u64, mut out: [u8]) -> i32` | Copy the last error message. |
| `tr_pack_index` | `(h: u64, pack: u32, index: [u8]) -> i32` | Pass the **whole index** of a pack, bytes `[0, data_offset)` (spec: `pack.md`). `pack` is a slot number chosen by the host; it is also used in `UploadPack` ops and job JSON. |
| `tr_pack_data` | `(h: u64, pack: u32, offset: u64, bytes: [u8]) -> i32` | CPU fallback only: stream pack data bytes into wasm memory. Not used when there is a GPU. |
| `tr_job_start` | `(h: u64, job: [u8]) -> i32` | Start a job from JSON (below). Returns a job id `>= 1`. |
| `tr_feed_pcm` | `(h: u64, job: u32, pcm: [f32], last: u32) -> i32` | Append mono f32 PCM at the job's `sample_rate`. `last = 1` marks the end of input. |
| `tr_step` | `(h: u64, budget_ms: u32) -> i32` | Run CPU work until it blocks, produces output or uses up its budget. Returns a `STEP_*` status. |
| `tr_cmds_len` | `(h: u64) -> i32` | Size of the pending command stream. |
| `tr_cmds` | `(h: u64, mut out: [u8]) -> i32` | Copy the pending command stream (`command-stream.md`) and mark it handed off. |
| `tr_gpu_readback` | `(h: u64, tag: u32, bytes: [u8]) -> i32` | Deliver the bytes of one `Readback` op. |
| `tr_gpu_done` | `(h: u64, fence: u32) -> i32` | The segment ending in `Submit(fence)` has completed, and all its readbacks have been delivered. Called once per `Submit`, in stream order. |
| `tr_gpu_error` | `(h: u64, code: u32, msg: [u8]) -> i32` | Report a GPU failure (codes in `command-stream.md`). Blood then treats every GPU id as invalid and fails the running GPU jobs with `error` events. |
| `tr_results_len` | `(h: u64) -> i32` | Size of the pending results JSON. |
| `tr_results` | `(h: u64, mut out: [u8]) -> i32` | Copy and clear the pending results. |

Features other than the models (filters, transcript parsing, MP3 and other `tr.app` ports) get
their own exports in later ABI versions. They follow the same pattern: slices in, a `mut [u8]`
out, and an `i32` code returned.

### Step status (`tr_step` return value)

| Value | Name | Host action |
|---:|---|---|
| 0 | `STEP_IDLE` | Nothing to do until more PCM or a new job arrives. |
| 1 | `STEP_CMDS` | `tr_cmds`, execute it, deliver the readbacks, call `tr_gpu_done` per `Submit`. |
| 2 | `STEP_RESULTS` | `tr_results`. |
| 3 | `STEP_YIELD` | Budget used up: yield to the event loop, then call `tr_step` again. |
| 4 | `STEP_WAIT_GPU` | A command stream is outstanding. Call `tr_step` again after the next `tr_gpu_done`. |
| < 0 | error | See the error table. |

**Priority.** When both are pending, results come first: `STEP_RESULTS` is returned before
`STEP_CMDS`. A job's completion is a `done` event in the results, not a step status.

**Host loop.** Call `tr_step` until it returns `STEP_IDLE` or `STEP_WAIT_GPU`, handling
`CMDS`, `RESULTS` and `YIELD` along the way. Only one command stream is outstanding per engine.

## Engine config JSON (`tr_engine_new`)

The host requests the device with `requiredLimits` set to the adapter's maxima for the limits
listed here, and `requiredFeatures` set to whichever of `shader-f16` and `subgroups` the adapter
supports. It then reports the **granted** `device.limits` and `device.features`:

```json
{
  "device": {
    "kind": "webgpu",
    "features": ["shader-f16", "subgroups"],
    "limits": {
      "maxBufferSize": 268435456,
      "maxStorageBufferBindingSize": 268435456,
      "maxUniformBufferBindingSize": 65536,
      "maxStorageBuffersPerShaderStage": 8,
      "maxBindGroups": 4,
      "maxComputeWorkgroupStorageSize": 16384,
      "maxComputeInvocationsPerWorkgroup": 256,
      "maxComputeWorkgroupSizeX": 256,
      "maxComputeWorkgroupSizeY": 256,
      "maxComputeWorkgroupSizeZ": 64,
      "maxComputeWorkgroupsPerDimension": 65535,
      "minStorageBufferOffsetAlignment": 256,
      "minUniformBufferOffsetAlignment": 256
    }
  },
  "log_level": "warn"
}
```

`device.kind` is `"webgpu"` or `"cpu"`. Blood ignores fields it doesn't recognise. It must work
with the WebGPU default limits, splitting tensors as `command-stream.md` describes.

## Job JSON (`tr_job_start`)

```json
{ "kind": "transcribe", "models": { "whisper": 0 }, "sample_rate": 48000, "language": "en", "timestamps": true }
{ "kind": "diarize", "models": { "segmentation": 1, "embedding": 2 }, "sample_rate": 48000, "max_speakers": 8 }
```

The values in `models` are the pack slots passed to `tr_pack_index`. Each role requires a pack of
a given `model_kind` (`pack.md`): `whisper` → 1, `segmentation` → 2, `embedding` → 3,
`sortformer` → 4. Blood resamples internally to each model's rate.

## Results JSON (`tr_results`)

```json
{ "events": [
  { "job": 1, "type": "segment", "start": 0.00, "end": 3.52, "text": " Hello there.", "tokens": [50363, 18435, 612, 13] },
  { "job": 2, "type": "turn", "start": 0.00, "end": 3.40, "speaker": 0 },
  { "job": 1, "type": "progress", "done_s": 30.0 },
  { "job": 1, "type": "error", "code": -7, "message": "GPU device lost" },
  { "job": 1, "type": "done" }
] }
```

Times are seconds from the start of the job's input, as f64. Every job ends with exactly one
`done` event, after an `error` event if there was one.

## Host obligations

- Check `tr_abi_version() === 1` before anything else.
- Keep one `BigInt` handle per engine. Never share an engine across workers.
- Wrap **every** export call in `try/catch`. On any throw:
  - discard the instance;
  - destroy every GPU resource the instance's engines created;
  - report the failure;
  - optionally start a new instance, which means re-sending pack indexes and re-uploading weights.
- Allocate argument buffers with `blood_alloc`, free them after the call, and never keep a typed
  array view across a call.
- Execute command streams exactly as specified. The host never decides what to compute; Blood
  does.
