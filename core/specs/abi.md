# Spec: `tr.abi` memory ABI (v1)

Status: draft, owned by the coordinator. Implementers treat this as read-only; change requests go
to the coordinator.

`tr.abi` is the only package with `@export`. Everything the JS host can call is listed here. The
module is built with `--target wasm32-unknown-unknown --emit cdylib` and must have **zero imports**
(`core/scripts/wasm-check.mjs` enforces this).

## Constraints that shape this ABI (Blood 0.0.30, from `blood guide ffi`)

- `@export` functions are non-generic, have no `fails`, and may not `needs` host services.
- Slices cross as `(ptr, len)` pairs: `[T]` is read-only, `mut [T]` is writable, and `(0, 0)` means
  empty. **Slices can't be returned**, so every "give me bytes" call takes a JS-provided
  `mut [u8]` and returns a length.
- Blood has **no mutable globals**. Engine state lives in a `std.hot` box behind an opaque `u64`
  handle (`try_box_new` / `try_with_box_mut` / `try_box_drop`). In JS a `u64` is a `BigInt`.
- Scratch memory for arguments: `blood_alloc(n, 16) >>> 0` (0 means failure; memory is not
  zeroed) and `blood_free(p, n)`. Call `__wasm_call_ctors()` once after instantiation if it is
  exported.
- After any trap the instance is dead: framed exports refuse re-entry. The host throws the instance
  away and re-creates it (the pack index and weights are re-uploaded).
- `memory.grow` detaches JS typed-array views, so the host re-creates views after every call.

## Conventions

- All multi-byte values are little-endian.
- Return codes are `i32`: `>= 0` means success (often a byte count), `< 0` is an error from the
  table below. After an error, `tr_last_error` returns a UTF-8 message.
- "Needed size" protocol: when a `mut [u8]` output is too small, the call returns
  `ERR_BUFFER_TOO_SMALL` and writes nothing. `tr_*_len` tells the host how much to allocate first.
- All text is UTF-8. Structured results are JSON (small and infrequent, so JSON is fine).

| Code | Name | Meaning |
|---:|---|---|
| -1 | `ERR_BAD_HANDLE` | Unknown, freed or busy handle |
| -2 | `ERR_BAD_ARG` | Malformed argument (bad JSON, bad pack header, wrong length) |
| -3 | `ERR_BUFFER_TOO_SMALL` | Output slice too small; nothing written |
| -4 | `ERR_STATE` | Call not valid in the engine's current state |
| -5 | `ERR_OOM` | Allocation failed inside Blood |
| -6 | `ERR_UNSUPPORTED` | Feature, model or device capability not supported |
| -7 | `ERR_INTERNAL` | Bug; message in `tr_last_error` |

## Exports

| Export | Signature (Blood) | Purpose |
|---|---|---|
| `tr_abi_version` | `() -> u32` | Returns `ABI_VERSION` (1). Host refuses to run on mismatch. |
| `tr_engine_new` | `(config: [u8]) -> u64` | Create an engine from a JSON config. Returns a handle, or 0 on failure. |
| `tr_engine_free` | `(h: u64) -> i32` | Drop the engine and everything it owns. |
| `tr_last_error` | `(h: u64, mut out: [u8]) -> i32` | Copy the last error message; returns bytes written. `h = 0` reads the error from a failed `tr_engine_new`. |
| `tr_pack_index` | `(h: u64, pack: u32, header: [u8]) -> i32` | Give Blood a pack's header and tensor table (spec: `pack.md`). `pack` is the slot number the host will use in `UploadPack` ops. |
| `tr_pack_data` | `(h: u64, pack: u32, offset: u64, bytes: [u8]) -> i32` | CPU fallback only: stream pack bytes into wasm memory. Not used when a GPU is present. |
| `tr_job_start` | `(h: u64, job: [u8]) -> i32` | Start a job from a JSON job description (below). Returns the job id. |
| `tr_feed_pcm` | `(h: u64, job: u32, pcm: [f32], final: u32) -> i32` | Append mono f32 PCM at the job's declared sample rate. `final = 1` marks end of input. |
| `tr_step` | `(h: u64, budget_ms: u32) -> i32` | Run CPU work until it blocks, finishes or uses up its budget. Returns a `STEP_*` status. |
| `tr_cmds_len` | `(h: u64) -> i32` | Size of the pending command stream in bytes. |
| `tr_cmds` | `(h: u64, mut out: [u8]) -> i32` | Copy the pending command stream (spec: `command-stream.md`) and mark it handed off. |
| `tr_gpu_readback` | `(h: u64, tag: u32, bytes: [u8]) -> i32` | Deliver the bytes of one `Readback` op. |
| `tr_gpu_done` | `(h: u64, fence: u32) -> i32` | Report that every op up to and including `Fence(fence)` finished and all its readbacks were delivered. |
| `tr_results_len` | `(h: u64) -> i32` | Size of the pending results JSON. |
| `tr_results` | `(h: u64, mut out: [u8]) -> i32` | Copy and clear pending results. |

Non-model features (filters, transcript parsing, the MP3 encoder and other `tr.app` ports) get
their own exports in later ABI versions. Each follows the same pattern: slices in, a `mut [u8]`
out, and an `i32` code returned.

### Step status (`tr_step` return value)

| Value | Name | Host action |
|---:|---|---|
| 0 | `STEP_IDLE` | Nothing to do; wait for more PCM or a new job. |
| 1 | `STEP_CMDS` | Fetch the command stream with `tr_cmds`, execute it, deliver readbacks, call `tr_gpu_done`. |
| 2 | `STEP_RESULTS` | Fetch results with `tr_results`. |
| 3 | `STEP_YIELD` | Budget used up; call `tr_step` again after yielding to the event loop. |
| 4 | `STEP_DONE` | The job finished; final results are pending. |
| < 0 | error | See the error table. |

The host loop is: `feed` → `step` until the status is `IDLE` or `DONE`, handling `CMDS` and
`RESULTS` as they come. Only one command stream is outstanding at a time. Blood does not produce
another until `tr_gpu_done` reports the previous stream's last fence.

## Engine config JSON (`tr_engine_new`)

```json
{
  "device": {
    "kind": "webgpu",
    "features": ["shader-f16", "subgroups"],
    "limits": {
      "maxStorageBufferBindingSize": 134217728,
      "maxBufferSize": 268435456,
      "maxComputeWorkgroupStorageSize": 16384,
      "maxComputeInvocationsPerWorkgroup": 256,
      "maxComputeWorkgroupSizeX": 256,
      "maxComputeWorkgroupsPerDimension": 65535,
      "minStorageBufferOffsetAlignment": 256
    }
  },
  "log_level": "warn"
}
```

`device.kind` is `"webgpu"` or `"cpu"`. Fields Blood doesn't recognise are ignored.

## Job JSON (`tr_job_start`)

```json
{ "kind": "transcribe", "model": 0, "sample_rate": 16000, "language": "en", "timestamps": true }
{ "kind": "diarize", "model": 1, "sample_rate": 16000, "max_speakers": 8 }
```

`model` is the pack slot passed to `tr_pack_index`. Input PCM must already be at
`sample_rate`; Blood resamples internally to each model's rate.

## Results JSON (`tr_results`)

An object with an `events` array, in order:

```json
{ "events": [
  { "job": 1, "type": "segment", "start": 0.00, "end": 3.52, "text": " Hello there.", "tokens": [50363, 18435, 612, 13] },
  { "job": 2, "type": "turn", "start": 0.00, "end": 3.40, "speaker": 0 },
  { "job": 1, "type": "progress", "done_s": 30.0 },
  { "job": 1, "type": "done" }
] }
```

Times are seconds from the start of the job's input, as `f64`.

## JS host obligations

- Check `tr_abi_version() === 1` before anything else.
- Keep a `BigInt` handle per engine. Never share an engine between workers.
- Allocate argument buffers with `blood_alloc`, free them after the call, and re-read
  `memory.buffer` after every call.
- Execute command streams exactly as specified. The host never decides what to compute; Blood
  does.
