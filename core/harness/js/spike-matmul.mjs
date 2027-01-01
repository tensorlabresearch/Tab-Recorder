// W0.8 go/no-go spike (tr-ezy.9): Blood-generated matmul through the whole path vs ONNX Runtime
// WebGPU (the backend Transformers.js uses today), same device, same shapes, Node + Dawn.
// Usage: node core/harness/js/spike-matmul.mjs SPIKE_DIR   (SPIKE_DIR holds <tag>.{x,w,b}.bin,
// <tag>.onnx and shapes.json; see core/specs/harness.md "Spike inputs")
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { create, globals } from "webgpu";
import { runRaw } from "./harness-core.mjs";
import { relMaxErr } from "./trfx.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const dir = process.argv[2];
const shapes = JSON.parse(readFileSync(join(dir, "shapes.json"), "utf8"));
const REPS = 50;

Object.assign(globalThis, globals);
const gpu = create([]);
Object.defineProperty(globalThis.navigator, "gpu", { value: gpu, configurable: true });
const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize } });
const wasmBytes = readFileSync(join(root, "build/tr_harness.wasm"));
const bin = (tag, n) => { const b = readFileSync(join(dir, `${tag}.${n}.bin`)); return new Uint8Array(b.buffer, b.byteOffset, b.byteLength); };

async function blood(tag, m, k, n, variant, reps) {
  const inputs = { "in.x": bin(tag, "x"), "in.w": bin(tag, "w"), "in.b": bin(tag, "b") };
  return runRaw({ wasmBytes, inputs, device, spec: { op: "matmul_f32", m, k, n, variant, bias: true, reps } });
}

const require = createRequire(import.meta.url);
const ort = require(join(root, "node_modules/onnxruntime-web/dist/ort.webgpu.min.js"));
ort.env.wasm.numThreads = 1;
ort.env.logLevel = "error";

async function ortTime(tag, m, k, n) {
  const session = await ort.InferenceSession.create(readFileSync(join(dir, `${tag}.onnx`)), { executionProviders: ["webgpu"], preferredOutputLocation: "gpu-buffer" });
  const x = new Float32Array(bin(tag, "x").slice().buffer);
  const feeds = { x: new ort.Tensor("float32", x, [m, k]) };
  // GPU-resident input so per-run time excludes the host upload, like the Blood dispatch loop.
  const gpuX = device.createBuffer({ size: x.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
  let resident = false;
  const ortDevice = await ort.env.webgpu.device;
  if (ortDevice) {
    const buf = ortDevice.createBuffer({ size: x.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    ortDevice.queue.writeBuffer(buf, 0, x);
    feeds.x = ort.Tensor.fromGpuBuffer(buf, { dataType: "float32", dims: [m, k] });
    resident = true;
  }
  const first = await session.run(feeds);
  const y = new Float32Array(await first.y.getData(true));
  if (y.length !== m * n) throw new Error(`ORT output length ${y.length} != ${m * n}`);
  // session.run resolves once work is submitted, not finished, when outputs stay on the GPU:
  // drain the queue before stopping the clock.
  const outs = [];
  await ortDevice.queue.onSubmittedWorkDone();
  const t0 = performance.now();
  for (let i = 0; i < REPS; i++) outs.push(await session.run(feeds));
  await ortDevice.queue.onSubmittedWorkDone();
  const perRun = (performance.now() - t0) / REPS;
  for (const r of outs) r.y.dispose();
  await session.release();
  gpuX.destroy();
  return { perRun, y, resident };
}

const rows = [];
for (const [tag, [m, k, n]] of Object.entries(shapes)) {
  const flop = 2 * m * k * n;
  const one = await blood(tag, m, k, n, 1, 1);
  const many = await blood(tag, m, k, n, 1, REPS);
  const naive = await blood(tag, m, k, n, 0, REPS);
  const kmajor = await blood(tag, m, k, n, 2, REPS);
  const tiledPerDispatch = many.timings[1].gpuMs / REPS;
  const naivePerDispatch = naive.timings[1].gpuMs / REPS;
  const o = await ortTime(tag, m, k, n);
  rows.push({
    shape: `${tag} ${m}x${k}x${n}`,
    bloodErrVsCpu: relMaxErr(many.gpuOut, many.cpu).toExponential(1),
    bloodErrVsOrt: relMaxErr(many.gpuOut, o.y).toExponential(1),
    bloodTiled_ms: +tiledPerDispatch.toFixed(3),
    bloodTiled_GFLOPs: +(flop / tiledPerDispatch / 1e6).toFixed(0),
    bloodNaive_ms: +naivePerDispatch.toFixed(3),
    bloodKmajor_ms: +(kmajor.timings[1].gpuMs / REPS).toFixed(3),
    bloodKmajor_GFLOPs: +(flop / (kmajor.timings[1].gpuMs / REPS) / 1e6).toFixed(0),
    bloodKmajorErrVsCpu: relMaxErr(kmajor.gpuOut, kmajor.cpu).toExponential(1),
    bloodOneSubmit_ms: +one.timings[1].gpuMs.toFixed(3),
    ortPerRun_ms: +o.perRun.toFixed(3),
    ortResidentInput: o.resident,
    ort_GFLOPs: +(flop / o.perRun / 1e6).toFixed(0),
  });
  console.error(`done ${tag}`);
}
console.log(JSON.stringify({ adapter: `${adapter.info.vendor}/${adapter.info.architecture}`, reps: REPS, rows }, null, 1));
device.destroy();
process.exit(0);
