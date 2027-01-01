// Minimal TRFX v1 reader (core/specs/fixtures.md), browser- and Node-compatible.
const DT = { 1: Float32Array, 2: Uint16Array, 3: Int32Array, 4: Uint8Array };
export function readTrfx(buf) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x58465254 || dv.getUint32(4, true) !== 1) throw new Error("not TRFX v1");
  const n = dv.getUint32(8, true);
  const out = {};
  let at = 16;
  for (let i = 0; i < n; i++) {
    const nameLen = dv.getUint32(at, true);
    const dtype = dv.getUint32(at + 4, true);
    const rank = dv.getUint32(at + 8, true);
    const shape = [];
    for (let d = 0; d < rank; d++) shape.push(Number(dv.getBigUint64(at + 16 + 8 * d, true)));
    const nbytes = Number(dv.getBigUint64(at + 48, true));
    const name = new TextDecoder().decode(new Uint8Array(buf, at + 56, nameLen));
    const dataAt = (at + 56 + nameLen + 7) & ~7;
    const bytes = new Uint8Array(buf.slice(dataAt, dataAt + nbytes));
    out[name] = { dtype, shape, bytes, data: new DT[dtype](bytes.buffer) };
    at = (dataAt + nbytes + 7) & ~7;
  }
  return out;
}

/** ops.md tolerance metric: max|a-b| / max(max|b|, 1e-6). */
export function relMaxErr(a, b) {
  let num = 0;
  let den = 1e-6;
  for (let i = 0; i < b.length; i++) {
    num = Math.max(num, Math.abs(a[i] - b[i]));
    den = Math.max(den, Math.abs(b[i]));
  }
  return num / den;
}
