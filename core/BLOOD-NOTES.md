# Blood notes for agents

Read this before writing Blood in `core/`. It holds what we learned the hard way; append to it
(via your PR) when you hit something new. Keep entries short: the symptom, then the fix.

## Setup

- Toolchain: Blood `0.0.30`, pinned in `core/workspace.blood`. Install:
  `curl -fsSL https://raw.githubusercontent.com/anomalyco/blood/v0.0.30/tools/install/install.sh -o /tmp/blood-install.sh && sh /tmp/blood-install.sh --version 0.0.30`,
  then `export PATH="$HOME/.blood/bin:$PATH"`.
- Language reference: the agent skill installed with the toolchain at
  `~/.blood/toolchains/v0.0.30/share/skill/SKILL.md`. Read it once. Do not dump `references/*.md`
  or `blood guide <topic>` upfront; grep the section you need.
- wasm builds need `wasm-ld`. On Ubuntu it is versioned: `export BLOOD_WASM_LD=/usr/bin/wasm-ld-18`.
- Run everything from `core/`: `blood check`, `blood test [pkg]`, `blood lint`.
- Build the module: `blood build tr.abi --release --target wasm32-unknown-unknown --emit cdylib -o ../build/tr_core.wasm`,
  then `node scripts/wasm-check.mjs ../build/tr_core.wasm` (must report 0 imports).

## Workspace rules

- Each package's `namespace` equals its `name` in `package.blood` (`tr.tensor` → `namespace tr.tensor`).
- Every library package keeps `caps: []`. Only `tools/packer` (native CLI) has host caps.
- Tests go in a sibling `*_tests.blood` file with the same `namespace`.
- Only `tr.abi` has `@export`s. Every exported symbol must also be listed in
  `abi/package.blood` under `ffi: Ffi { symbols: [...] }`.
- Before writing any helper: `blood pkg search <kw>` and `blood map --sig 'std.*<kw>*'`.

## Syntax pitfalls seen so far

| Symptom | Fix |
|---|---|
| `syntax_error: unsupported item` on `pub let X: u32 = 1` | Module constants are `pub const X: u32 = 1u32` |
| `blood test` exits 2 | No tests matched the target; check the package name or `-k` filter |
| `` `self` is not a name here `` | Methods name their receiver like any parameter: `pub fn Encoder.submit(mut e: Encoder, fence: u32)` |
| `convention_mismatch` on a `std.hot.try_with_box_mut` closure | Write `std.hot.try_with_box_mut<Engine, i32>(h) { mut e => ... }` (explicit type args, `mut` binder) |
| `unhandled_failure` on `v.set(i, x)` | `Vec.set` fails `NotFound`: use `v.set(i, x)?` (in tests too) |
| `lint[unmarked_copy]` on an error enum | Add `@derive(Copy)` to fieldless enums |
| Need raw byte I/O | `std.bytes.load_u32_le(bytes, at)` / `Bytes.push_u32_le` / `Bytes.put_u32_le(at, v)`; `Bytes.into_vec(move b)` |
| Many `@export`s | `ffi: Ffi { symbols: ["tr_*"] }` (trailing `*` is allowed) |

## Runtime facts

- wasm32 is single-threaded (`Tasks.width() == 1`). Don't design around parallel CPU tasks in the browser.
- SIMD128 is on by default for wasm32.
- On **wasm**, a trap throws `WebAssembly.RuntimeError` and poisons the instance: every later call
  throws too, including `blood_alloc`. Native `cdylib`/`staticlib` exports instead return 0 and set
  `blood_last_trap_code()`. The JS host wraps every call in try/catch and discards the instance.
- `blood_alloc(n, align)` / `blood_free(p, n)` are exported automatically once an `@export` takes a slice.
  `u64` params and returns are `BigInt` in JS; passing a Number throws `TypeError`, and handles can
  be negative BigInts, so test with `!== 0n`. `[T]` params are two args: `(ptr, len)`, where `len`
  counts elements.
- `tr.abi` keeps engine state in `std.hot.try_box_new` behind a `u64` handle (no mutable globals);
  `core/scripts/wasm-check.mjs` exercises that from JS.
