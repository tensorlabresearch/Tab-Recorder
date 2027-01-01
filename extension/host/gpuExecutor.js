// Generic WebGPU executor for Blood command streams (core/specs/command-stream.md, v1).
// Holds no model knowledge: Blood decides what runs, this file replays it.

const MAGIC = 0x53435254; // "TRCS"
const VERSION = 1;
const HEADER = 16;
const OP = { CreateBuffer: 1, UploadPack: 2, UploadInline: 3, CreatePipeline: 4, CreateBindGroup: 5, Dispatch: 6, CopyBuffer: 7, Readback: 8, Submit: 9, Destroy: 10 };
const FIXED = { 1: 16, 2: 32, 7: 32, 8: 24, 9: 4, 10: 4 };
const UPLOAD_CHUNK = 16 * 1024 * 1024;
export const GPU_ERR = { VALIDATION: 1, OOM: 2, DEVICE_LOST: 3, STREAM_REJECTED: 4 };

const pad4 = (n) => (n + 3) & ~3;

export class StreamError extends Error {}

/** Parse and validate a stream. Returns ops as plain objects; throws StreamError on any framing fault. */
export function parseStream(buf) {
  const bytes = new Uint8Array(buf);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = (m) => { throw new StreamError(m); };
  if (bytes.byteLength < HEADER || dv.getUint32(0, true) !== MAGIC) fail("bad magic");
  if (dv.getUint16(4, true) !== VERSION) fail("bad version");
  if (dv.getUint16(6, true) !== 0) fail("bad flags");
  const count = dv.getUint32(8, true);
  if (dv.getUint32(12, true) !== bytes.byteLength) fail("bad byte_len");
  const u64 = (o) => Number(dv.getBigUint64(o, true));
  const text = (o, n) => new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(o, o + n));
  const ops = [];
  let at = HEADER;
  for (let i = 0; i < count; i++) {
    if (at + 8 > bytes.byteLength) fail("overrun");
    const code = dv.getUint16(at, true);
    const n = dv.getUint32(at + 4, true);
    if (dv.getUint16(at + 2, true) !== 0) fail("reserved bits set");
    if (n < 8 || n % 4 || at + n > bytes.byteLength) fail("overrun");
    const p = at + 8;
    const len = n - 8;
    const need = (want) => { if (len !== want) fail(`op ${code}: payload ${len} != ${want}`); };
    if (FIXED[code] !== undefined) need(FIXED[code]);
    switch (code) {
      case OP.CreateBuffer: ops.push({ op: code, id: dv.getUint32(p, true), usage: dv.getUint32(p + 4, true), size: u64(p + 8) }); break;
      case OP.UploadPack: ops.push({ op: code, buf: dv.getUint32(p, true), pack: dv.getUint32(p + 4, true), dst: u64(p + 8), src: u64(p + 16), len: u64(p + 24) }); break;
      case OP.UploadInline: {
        const dlen = dv.getUint32(p + 4, true);
        need(16 + dlen);
        ops.push({ op: code, buf: dv.getUint32(p, true), dst: u64(p + 8), data: bytes.subarray(p + 16, p + 16 + dlen) });
        break;
      }
      case OP.CreatePipeline: {
        const en = dv.getUint32(p + 4, true);
        const wn = dv.getUint32(p + 8, true);
        need(12 + pad4(en) + pad4(wn));
        ops.push({ op: code, id: dv.getUint32(p, true), entry: text(p + 12, en), wgsl: text(p + 12 + pad4(en), wn) });
        break;
      }
      case OP.CreateBindGroup: {
        const k = dv.getUint32(p + 12, true);
        need(16 + 24 * k);
        const entries = [];
        for (let j = 0; j < k; j++) {
          const e = p + 16 + 24 * j;
          entries.push({ binding: dv.getUint32(e, true), buf: dv.getUint32(e + 4, true), offset: u64(e + 8), size: u64(e + 16) });
        }
        ops.push({ op: code, id: dv.getUint32(p, true), pipeline: dv.getUint32(p + 4, true), group: dv.getUint32(p + 8, true), entries });
        break;
      }
      case OP.Dispatch: {
        const k = dv.getUint32(p + 16, true);
        need(20 + 4 * k);
        const groups = [];
        for (let j = 0; j < k; j++) groups.push(dv.getUint32(p + 20 + 4 * j, true));
        ops.push({ op: code, pipeline: dv.getUint32(p, true), x: dv.getUint32(p + 4, true), y: dv.getUint32(p + 8, true), z: dv.getUint32(p + 12, true), groups });
        break;
      }
      case OP.CopyBuffer: ops.push({ op: code, src: dv.getUint32(p, true), dst: dv.getUint32(p + 4, true), srcOffset: u64(p + 8), dstOffset: u64(p + 16), len: u64(p + 24) }); break;
      case OP.Readback: ops.push({ op: code, buf: dv.getUint32(p, true), tag: dv.getUint32(p + 4, true), offset: u64(p + 8), len: u64(p + 16) }); break;
      case OP.Submit: ops.push({ op: code, fence: dv.getUint32(p, true) }); break;
      case OP.Destroy: ops.push({ op: code, id: dv.getUint32(p, true) }); break;
      default: fail(`unknown opcode ${code}`);
    }
    at += n;
  }
  if (at !== bytes.byteLength) fail("trailing bytes");
  if (ops.length && ops[ops.length - 1].op !== OP.Submit) fail("stream must end with Submit");
  return ops;
}

/**
 * @param {object} o
 * @param {GPUDevice} o.device
 * @param {(slot:number, offset:number, len:number) => Promise<ArrayBuffer>} [o.readPack]
 * @param {(tag:number, bytes:Uint8Array) => void} o.onReadback
 * @param {(fence:number, info:{gpuMs:number}) => void} o.onDone
 * @param {(code:number, message:string) => void} o.onError
 */
export function createGpuExecutor({ device, readPack, onReadback, onDone, onError }) {
  const res = new Map(); // id -> { kind, obj, pipeline? }
  let lost = false;
  device.lost?.then((info) => { lost = true; onError(GPU_ERR.DEVICE_LOST, info?.message ?? "device lost"); });

  const get = (id, kind) => {
    const r = res.get(id);
    if (!r || r.kind !== kind) throw new StreamError(`unknown ${kind} id ${id}`);
    return r.obj;
  };

  async function runSegment(ops) {
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    const uploads = [];
    const readbacks = [];
    const deferredDestroy = [];
    let encoder = null;
    let pass = null;
    const enc = () => (encoder ??= device.createCommandEncoder());
    const endPass = () => { if (pass) { pass.end(); pass = null; } };
    let fence = 0;
    for (const o of ops) {
      switch (o.op) {
        case OP.CreateBuffer: res.set(o.id, { kind: "buffer", obj: device.createBuffer({ size: o.size, usage: o.usage }) }); break;
        case OP.UploadInline: device.queue.writeBuffer(get(o.buf, "buffer"), o.dst, o.data); break;
        case OP.UploadPack: {
          const buf = get(o.buf, "buffer");
          uploads.push((async () => {
            for (let off = 0; off < o.len; off += UPLOAD_CHUNK) {
              const n = Math.min(UPLOAD_CHUNK, o.len - off);
              device.queue.writeBuffer(buf, o.dst + off, await readPack(o.pack, o.src + off, n));
            }
          })());
          break;
        }
        case OP.CreatePipeline: {
          const module = device.createShaderModule({ code: o.wgsl });
          const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: o.entry } });
          res.set(o.id, { kind: "pipeline", obj: pipeline });
          break;
        }
        case OP.CreateBindGroup: {
          const pipeline = get(o.pipeline, "pipeline");
          const entries = o.entries.map((e) => ({ binding: e.binding, resource: { buffer: get(e.buf, "buffer"), offset: e.offset, ...(e.size ? { size: e.size } : {}) } }));
          res.set(o.id, { kind: "bindgroup", obj: device.createBindGroup({ layout: pipeline.getBindGroupLayout(o.group), entries }) });
          break;
        }
        case OP.Dispatch: {
          pass ??= enc().beginComputePass();
          pass.setPipeline(get(o.pipeline, "pipeline"));
          o.groups.forEach((g, i) => pass.setBindGroup(i, get(g, "bindgroup")));
          pass.dispatchWorkgroups(o.x, o.y, o.z);
          break;
        }
        case OP.CopyBuffer: endPass(); enc().copyBufferToBuffer(get(o.src, "buffer"), o.srcOffset, get(o.dst, "buffer"), o.dstOffset, o.len); break;
        case OP.Readback: {
          endPass();
          const staging = device.createBuffer({ size: pad4(o.len), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
          enc().copyBufferToBuffer(get(o.buf, "buffer"), o.offset, staging, 0, pad4(o.len));
          readbacks.push({ tag: o.tag, len: o.len, staging });
          break;
        }
        case OP.Destroy: deferredDestroy.push(o.id); break;
        case OP.Submit: fence = o.fence; break;
        default: throw new StreamError(`unexpected op ${o.op}`);
      }
    }
    endPass();
    await Promise.all(uploads);
    const t0 = performance.now();
    if (encoder) device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    const gpuMs = performance.now() - t0;
    const validation = await device.popErrorScope();
    const oom = await device.popErrorScope();
    if (validation) throw Object.assign(new Error(validation.message), { gpuCode: GPU_ERR.VALIDATION });
    if (oom) throw Object.assign(new Error(oom.message), { gpuCode: GPU_ERR.OOM });
    for (const r of readbacks) {
      await r.staging.mapAsync(GPUMapMode.READ);
      const copy = new Uint8Array(r.staging.getMappedRange(0, pad4(r.len)).slice(0, r.len));
      r.staging.unmap();
      r.staging.destroy();
      onReadback(r.tag, copy);
    }
    for (const id of deferredDestroy) {
      const r = res.get(id);
      if (r?.kind === "buffer") r.obj.destroy();
      res.delete(id);
    }
    onDone(fence, { gpuMs });
    return { fence, gpuMs };
  }

  return {
    /** Execute one stream (an ArrayBuffer the caller owns). Resolves with per-segment timings. */
    async run(stream) {
      let ops;
      try {
        ops = parseStream(stream);
      } catch (e) {
        onError(GPU_ERR.STREAM_REJECTED, e.message);
        throw e;
      }
      const segments = [];
      let cur = [];
      for (const o of ops) {
        cur.push(o);
        if (o.op === OP.Submit) { segments.push(cur); cur = []; }
      }
      const timings = [];
      for (const seg of segments) {
        if (lost) throw new Error("device lost");
        try {
          timings.push(await runSegment(seg));
        } catch (e) {
          onError(e.gpuCode ?? GPU_ERR.VALIDATION, e.message);
          throw e;
        }
      }
      return timings;
    },
    /** Destroy every resource (engine teardown or after a trap). */
    destroyAll() {
      for (const r of res.values()) if (r.kind === "buffer") r.obj.destroy();
      res.clear();
    },
    resourceCount: () => res.size,
  };
}
