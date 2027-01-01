// Kernel harness core (core/specs/harness.md). Runs in Node (Dawn) and in Chrome: given the
// harness wasm, a fixture and a GPUDevice, runs one case and checks GPU vs CPU vs fixture.
import { createGpuExecutor } from "../../../extension/host/gpuExecutor.js";
import { readTrfx, relMaxErr } from "./trfx.mjs";

const TAG_OUT = 1;

/** Run one case from raw inputs ({ "in.x": Uint8Array, ... }). Returns GPU and CPU outputs plus timings. */
export async function runRaw({ wasmBytes, inputs, device, spec }) {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const e = instance.exports;
  e.__wasm_call_ctors?.();
  const enc = new TextEncoder();
  const call = (fn, ...args) => {
    try {
      return fn(...args);
    } catch (err) {
      throw new Error(`wasm trap in harness: ${err.message}`);
    }
  };
  const withBytes = (data, f) => {
    const p = call(e.blood_alloc, Math.max(data.length, 1), 16) >>> 0;
    if (!p) throw new Error("blood_alloc failed");
    new Uint8Array(e.memory.buffer, p, data.length).set(data);
    try { return f(p, data.length); } finally { call(e.blood_free, p, Math.max(data.length, 1)); }
  };
  const readOut = (lenFn, getFn) => {
    const n = lenFn();
    if (n < 0) throw new Error(`harness error ${n}`);
    const p = call(e.blood_alloc, Math.max(n, 1), 16) >>> 0;
    const got = getFn(p, n);
    const copy = new Uint8Array(e.memory.buffer, p, n).slice();
    call(e.blood_free, p, Math.max(n, 1));
    if (got !== n) throw new Error(`short read ${got}/${n}`);
    return copy;
  };
  const errorText = (h) => new TextDecoder().decode(readOut(() => e.trh_error_len(h), (p, n) => e.trh_error(h, p, n)));

  const h = call(e.trh_new);
  if (h === 0n) throw new Error("trh_new failed");
  for (const [name, bytes] of Object.entries(inputs)) {
    withBytes(enc.encode(name), (np, nl) => withBytes(bytes, (dp, dl) => call(e.trh_input, h, np, nl, dp, dl)));
  }
  const rc = withBytes(enc.encode(JSON.stringify(spec)), (p, n) => call(e.trh_run, h, p, n));
  if (rc !== 0) throw new Error(`trh_run ${rc}: ${errorText(h)}`);
  const stream = readOut(() => e.trh_cmds_len(h), (p, n) => e.trh_cmds(h, p, n)).buffer;
  const cpu = new Float32Array(withBytes(enc.encode("cpu.y"), (np, nl) => readOut(() => e.trh_output_len(h, np, nl), (p, n) => e.trh_output(h, np, nl, p, n))).buffer);
  call(e.trh_free, h);

  let gpuOut = null;
  const errors = [];
  const exec = createGpuExecutor({
    device,
    onReadback: (tag, bytes) => { if (tag === TAG_OUT) gpuOut = new Float32Array(bytes.buffer); },
    onDone: () => {},
    onError: (code, msg) => errors.push(`${code}: ${msg}`),
  });
  const timings = await exec.run(stream);
  if (errors.length) throw new Error(errors.join("; "));
  return { gpuOut, cpu, timings, leakedResources: exec.resourceCount() };
}

/** Run one fixture case and check GPU vs CPU vs fixture (ops.md tolerances). */
export async function runCase({ wasmBytes, fixtureBytes, device, spec, tolerance = 1e-3, cpuTolerance = 1e-4 }) {
  const fx = readTrfx(fixtureBytes);
  const inputs = Object.fromEntries(Object.entries(fx).filter(([n]) => n.startsWith("in.")).map(([n, t]) => [n, t.bytes]));
  const { gpuOut, cpu, timings, leakedResources } = await runRaw({ wasmBytes, inputs, device, spec });
  const want = fx["out.y"].data;
  const gpuVsCpu = relMaxErr(gpuOut, cpu);
  const cpuVsFixture = relMaxErr(cpu, want);
  const gpuVsFixture = relMaxErr(gpuOut, want);
  const timedMs = timings[1]?.gpuMs ?? NaN;
  const flops = 2 * spec.m * spec.k * spec.n * spec.reps;
  return {
    spec,
    gpuVsCpu, cpuVsFixture, gpuVsFixture,
    pass: gpuVsCpu <= tolerance && cpuVsFixture <= cpuTolerance && gpuVsFixture <= tolerance,
    timedMs, gflops: flops / (timedMs * 1e6),
    leakedResources,
  };
}
