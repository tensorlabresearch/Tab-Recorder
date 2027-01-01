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
for (const name of ["memory", "tr_abi_version"]) {
  if (!exports.includes(name)) failures.push(`missing export ${name}`);
}
const { exports: e } = await WebAssembly.instantiate(module, {});
if (typeof e.__wasm_call_ctors === "function") e.__wasm_call_ctors();
const version = e.tr_abi_version?.();
if (version !== EXPECTED_ABI_VERSION) failures.push(`tr_abi_version() = ${version}, expected ${EXPECTED_ABI_VERSION}`);

console.log(JSON.stringify({ path, bytes: bytes.length, gzip_bytes: gzipSync(bytes).length, imports: imports.length, exports }));
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
