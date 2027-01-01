// Verifies the core wasm module: zero imports, expected exports, ABI version, and size.
// Usage: node core/scripts/wasm-check.mjs build/tr_core.wasm
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const EXPECTED_ABI_VERSION = 1;
const path = process.argv[2] ?? "build/tr_core.wasm";
const bytes = readFileSync(path);
const module = await WebAssembly.compile(bytes);
const imports = WebAssembly.Module.imports(module);
const exports = WebAssembly.Module.exports(module).map((e) => e.name);

const failures = [];
if (imports.length) failures.push(`expected 0 imports, got ${imports.length}: ${imports.map((i) => `${i.module}.${i.name}`).join(", ")}`);
const REQUIRED = [
  "memory", "blood_alloc", "blood_free", "tr_abi_version", "tr_engine_new", "tr_engine_free",
  "tr_last_error_len", "tr_last_error", "tr_gpu_error", "tr_pack_index", "tr_pack_data", "tr_job_start", "tr_feed_pcm", "tr_step",
  "tr_cmds_len", "tr_cmds", "tr_gpu_readback", "tr_gpu_done", "tr_results_len", "tr_results",
];
for (const name of REQUIRED) {
  if (!exports.includes(name)) failures.push(`missing export ${name}`);
}
const { exports: e } = await WebAssembly.instantiate(module, {});
if (typeof e.__wasm_call_ctors === "function") e.__wasm_call_ctors();
const version = e.tr_abi_version?.();
if (version !== EXPECTED_ABI_VERSION) failures.push(`tr_abi_version() = ${version}, expected ${EXPECTED_ABI_VERSION}`);

// Exercise the handle + slice conventions from specs/abi.md the way the JS host will.
if (!failures.length) {
  const put = (data) => {
    const p = e.blood_alloc(data.length, 16) >>> 0;
    if (!p) throw new Error("blood_alloc failed");
    new Uint8Array(e.memory.buffer, p, data.length).set(data);
    return p;
  };
  const cfg = new TextEncoder().encode('{"device":{"kind":"cpu"}}');
  const cp = put(cfg);
  const h = e.tr_engine_new(cp, cfg.length);
  e.blood_free(cp, cfg.length);
  // Handles are opaque u64s and may be negative as BigInt: only 0n means failure.
  if (typeof h !== "bigint" || h === 0n) failures.push(`tr_engine_new returned ${h}`);
  else {
    const ERR_UNSUPPORTED = -6, ERR_BAD_HANDLE = -1, ERR_BUFFER_TOO_SMALL = -3;
    if (e.tr_step(h, 10) !== ERR_UNSUPPORTED) failures.push("tr_step stub should return ERR_UNSUPPORTED");
    const op = e.blood_alloc(256, 16) >>> 0;
    const need = e.tr_last_error_len(h);
    const n = e.tr_last_error(h, op, 256);
    if (need !== n) failures.push(`tr_last_error_len ${need} != ${n}`);
    const msg = n > 0 ? new TextDecoder().decode(new Uint8Array(e.memory.buffer, op, n)) : "";
    if (!msg.startsWith("tr_step")) failures.push(`tr_last_error gave ${n} "${msg}"`);
    if (e.tr_last_error(h, op, 2) !== ERR_BUFFER_TOO_SMALL) failures.push("needed-size protocol broken");
    e.blood_free(op, 256);
    if (e.tr_engine_free(h) !== 0) failures.push("tr_engine_free failed");
    if (e.tr_engine_free(h) !== ERR_BAD_HANDLE) failures.push("double free not detected");
  }
}

console.log(JSON.stringify({ path, bytes: bytes.length, gzip_bytes: gzipSync(bytes).length, imports: imports.length, exports }));
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
