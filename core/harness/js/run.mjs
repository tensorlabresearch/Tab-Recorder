// Kernel harness runner (core/specs/harness.md).
// Usage: node core/harness/js/run.mjs --backend node|chrome [--case ops/matmul_f32/small] [--variant 1] [--reps 1]
// Needs $TR_FIXTURES (node core/scripts/fetch-fixtures.mjs) and build/tr_harness.wasm.
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const { values: a } = parseArgs({
  options: {
    backend: { type: "string", default: "node" },
    case: { type: "string", multiple: true },
    variant: { type: "string", default: "1" },
    reps: { type: "string", default: "1" },
    wasm: { type: "string", default: join(root, "build/tr_harness.wasm") },
  },
});
const fixtures = process.env.TR_FIXTURES;
if (!fixtures) throw new Error("set TR_FIXTURES (node core/scripts/fetch-fixtures.mjs)");
const SHAPES = { small: [3, 64, 40], whisper_qkv: [1500, 768, 768], whisper_ffn: [7, 768, 3072] };
const cases = a.case ?? ["ops/matmul_f32/small", "ops/matmul_f32/whisper_ffn", "ops/matmul_f32/whisper_qkv"];
const wasmBytes = readFileSync(a.wasm);

function specFor(rel) {
  const [, op, tag] = rel.split("/");
  const [m, k, n] = SHAPES[tag];
  return { op, m, k, n, variant: Number(a.variant), bias: true, reps: Number(a.reps) };
}

async function runNode() {
  const { create, globals } = await import("webgpu");
  Object.assign(globalThis, globals);
  const gpu = create([]);
  const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  const device = await adapter.requestDevice({
    requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize },
  });
  const { runCase } = await import("./harness-core.mjs");
  const out = [];
  for (const rel of cases) {
    const fixtureBytes = readFileSync(join(fixtures, `${rel}.trfx`));
    out.push({ backend: `node-dawn ${adapter.info.vendor}/${adapter.info.architecture}`, case: rel, ...(await runCase({ wasmBytes, fixtureBytes: fixtureBytes.buffer.slice(fixtureBytes.byteOffset, fixtureBytes.byteOffset + fixtureBytes.byteLength), device, spec: specFor(rel) })) });
  }
  device.destroy();
  return out;
}

async function runChrome() {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--enable-unsafe-webgpu"] });
  const page = await browser.newPage();
  const files = {
    "/harness-core.mjs": join(here, "harness-core.mjs"),
    "/trfx.mjs": join(here, "trfx.mjs"),
    "/extension/host/gpuExecutor.js": join(root, "extension/host/gpuExecutor.js"),
  };
  await page.route("http://harness.localhost/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>harness</title>" });
    if (url.pathname === "/tr_harness.wasm") return route.fulfill({ contentType: "application/wasm", body: wasmBytes });
    if (url.pathname.startsWith("/fixtures/")) return route.fulfill({ contentType: "application/octet-stream", body: readFileSync(join(fixtures, url.pathname.slice("/fixtures/".length))) });
    // harness-core imports "../../../extension/host/gpuExecutor.js" relative to /core/harness/js/
    const mapped = url.pathname.replace(/^\/core\/harness\/js/, "");
    const f = files[mapped] ?? files[url.pathname];
    if (f) return route.fulfill({ contentType: "text/javascript", body: readFileSync(f) });
    return route.fulfill({ status: 404, body: "not found" });
  });
  await page.goto("http://harness.localhost/");
  const out = await page.evaluate(async ({ cases, specs }) => {
    const { runCase } = await import("/core/harness/js/harness-core.mjs");
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize } });
    const wasmBytes = await (await fetch("/tr_harness.wasm")).arrayBuffer();
    const res = [];
    for (let i = 0; i < cases.length; i++) {
      const fixtureBytes = await (await fetch(`/fixtures/${cases[i]}.trfx`)).arrayBuffer();
      res.push({ backend: `chrome ${adapter.info.vendor}/${adapter.info.architecture}`, case: cases[i], ...(await runCase({ wasmBytes, fixtureBytes, device, spec: specs[i] })) });
    }
    return res;
  }, { cases, specs: cases.map(specFor) });
  await browser.close();
  return out;
}

const results = a.backend === "chrome" ? await runChrome() : await runNode();
for (const r of results) {
  console.log(JSON.stringify({ backend: r.backend, case: r.case, variant: r.spec.variant, reps: r.spec.reps, pass: r.pass,
    gpuVsCpu: r.gpuVsCpu.toExponential(2), cpuVsFixture: r.cpuVsFixture.toExponential(2), gpuVsFixture: r.gpuVsFixture.toExponential(2),
    timedMs: Number(r.timedMs.toFixed(3)), gflops: Number(r.gflops.toFixed(1)), leaked: r.leakedResources }));
}
process.exit(results.every((r) => r.pass && r.leakedResources === 0) ? 0 : 1);
