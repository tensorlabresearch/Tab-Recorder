"""Golden fixture generator for the Blood core (dev-only, never shipped).

Writes TRFX files (core/specs/fixtures.md) plus manifest.json into OUT_DIR:
  ops/<op>.trfx        seeded random inputs + numpy float64 reference outputs, one per catalogue op
  whisper/<clip>.trfx  distil-small.en per-layer activations, tokens and segments
  diar/<clip>.trfx     WeSpeaker ResNet34 fbank + embedding (segmentation needs gated access)
  audio/<clip>.trfx    16 kHz mono f32 PCM of the 3 clips

Inputs are public: LibriSpeech (hf-internal-testing/librispeech_asr_dummy, CC-BY-4.0) and
jfk.flac from openai/whisper (public domain). All sources are pinned by revision. Runs on CPU in
fp32 with one thread, so a re-run on the same machine gives identical bytes.

Usage: python -I gen_fixtures.py OUT_DIR [--skip-models]
"""
import hashlib, io, json, pathlib, struct, sys, urllib.request

import numpy as np

OUT = pathlib.Path(sys.argv[1])
SKIP_MODELS = "--skip-models" in sys.argv

WHISPER_REPO, WHISPER_REV = "distil-whisper/distil-small.en", "9e4a67ca4569c30be43a3fe7fba1621e504f0093"
LS_REPO, LS_REV = "hf-internal-testing/librispeech_asr_dummy", "5be91486e11a2d616f4ec5db8d3fd248585ac07a"
JFK_URL = "https://raw.githubusercontent.com/openai/whisper/86098128c0b4f24f0e2aa2994de830614b474227/tests/jfk.flac"
JFK_SHA256 = None  # filled in on first run and then pinned in manifest.json sources
WESPEAKER_REPO, WESPEAKER_REV = "pyannote/wespeaker-voxceleb-resnet34-LM", "837717ddb9ff5507820346191109dc79c958d614"
SEGMENTATION_REPO, SEGMENTATION_REV = "pyannote/segmentation-3.0", "e66f3d3b9eb0873085418a7b813d3b369bf160bb"

DTYPE = {np.dtype("float32"): 1, np.dtype("float16"): 2, np.dtype("int32"): 3, np.dtype("uint8"): 4}
MAGIC, VERSION = 0x58465254, 1  # "TRFX"


# --------------------------------------------------------------------------- TRFX writer
def pad(b: bytearray, n: int):
    while len(b) % n:
        b.append(0)


def write_trfx(path: pathlib.Path, tensors: dict):
    """tensors: name -> np.ndarray (f32/f16/i32, rank 0-4). Scalars are stored as rank-1 [1]."""
    b = bytearray(struct.pack("<IIII", MAGIC, VERSION, len(tensors), 0))
    meta = {}
    for name, a in tensors.items():
        a = np.ascontiguousarray(a)
        if a.ndim == 0:
            a = a.reshape(1)
        assert a.dtype in DTYPE, (name, a.dtype)
        assert 1 <= a.ndim <= 4, (name, a.shape)
        nb = name.encode()
        shape = list(a.shape) + [1] * (4 - a.ndim)
        b += struct.pack("<IIII4QQ", len(nb), DTYPE[a.dtype], a.ndim, 0, *shape, a.nbytes)
        b += nb
        pad(b, 8)
        raw = a.astype(a.dtype.newbyteorder("<"), copy=False).tobytes()
        b += raw
        pad(b, 8)
        meta[name] = {"dtype": a.dtype.name, "shape": list(a.shape), "sha256": hashlib.sha256(raw).hexdigest()}
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(bytes(b))
    return {"bytes": len(b), "sha256": hashlib.sha256(b).hexdigest(), "tensors": meta}


MANIFEST = {"format": "trfx/1", "sources": {}, "files": {}}


def emit(rel: str, tensors: dict):
    MANIFEST["files"][rel] = write_trfx(OUT / rel, tensors)
    print(f"{rel}: {len(tensors)} tensors, {MANIFEST['files'][rel]['bytes']} bytes", flush=True)


# --------------------------------------------------------------------------- audio
def load_clips():
    import soundfile as sf
    import pyarrow.parquet as pq
    from huggingface_hub import hf_hub_download

    p = hf_hub_download(LS_REPO, "clean/validation-00000-of-00001.parquet", repo_type="dataset", revision=LS_REV)
    rows = pq.read_table(p).to_pylist()
    ls = []
    for r in rows[:12]:
        pcm, sr = sf.read(io.BytesIO(r["audio"]["bytes"]), dtype="float32")
        assert sr == 16000
        ls.append(pcm)
    jfk_bytes = urllib.request.urlopen(JFK_URL).read()
    MANIFEST["sources"]["jfk.flac"] = {"url": JFK_URL, "sha256": hashlib.sha256(jfk_bytes).hexdigest()}
    MANIFEST["sources"]["librispeech"] = {"repo": LS_REPO, "revision": LS_REV, "rows": "0-11"}
    jfk, sr = sf.read(io.BytesIO(jfk_bytes), dtype="float64")
    if jfk.ndim == 2:
        jfk = jfk.mean(-1)
    if sr != 16000:
        from math import gcd
        from scipy.signal import resample_poly
        g = gcd(16000, sr)
        jfk = resample_poly(jfk, 16000 // g, sr // g)
    jfk = jfk.astype(np.float32)
    gap = np.zeros(8000, np.float32)  # 0.5 s
    c1 = ls[0]
    c2 = np.concatenate([x for u in ls[1:5] for x in (u, gap)])[: 30 * 16000]
    c3 = np.concatenate([ls[5], gap, jfk, gap, ls[6]])
    return {"c1": c1, "c2": c2, "c3": c3}


# --------------------------------------------------------------------------- op references
def f32(a):
    return np.asarray(a, np.float32)


def gelu_erf(x):
    from math import erf, sqrt
    v = np.vectorize(lambda t: 0.5 * t * (1.0 + erf(t / sqrt(2.0))))
    return v(x.astype(np.float64))


def q8b32(w):
    """Quantise per pack.md Q8B32: blocks of 32 along the last dim, f16 scale, x = q * s."""
    blocks = w.reshape(*w.shape[:-1], -1, 32).astype(np.float64)
    amax = np.abs(blocks).max(-1, keepdims=True)
    s = (amax / 127.0).astype(np.float16)
    sf = s.astype(np.float64)
    q = np.where(sf > 0, np.round(blocks / np.where(sf > 0, sf, 1)), 0).clip(-127, 127).astype(np.int8)
    deq = (q.astype(np.float64) * sf).reshape(w.shape)
    packed = q.reshape(*w.shape[:-1], -1).view(np.int32) if q.size % 4 == 0 else None
    return packed, s.reshape(*w.shape[:-1], -1), deq


def q4b32(w):
    """Quantise per pack.md Q4B32: unsigned nibbles (q - 8), 8 per u32 low nibble first, f16 scale."""
    blocks = w.reshape(*w.shape[:-1], -1, 32).astype(np.float64)
    amax = np.abs(blocks).max(-1, keepdims=True)
    s = (amax / 7.0).astype(np.float16)
    sf = s.astype(np.float64)
    q = (np.where(sf > 0, np.round(blocks / np.where(sf > 0, sf, 1)), 0).clip(-8, 7) + 8).astype(np.uint32)
    deq = ((q.astype(np.float64) - 8) * sf).reshape(w.shape)
    q = q.reshape(*w.shape[:-1], -1, 8)
    packed = np.zeros(q.shape[:-1], np.uint32)
    for i in range(8):
        packed |= q[..., i] << np.uint32(4 * i)
    return packed.view(np.int32), s.reshape(*w.shape[:-1], -1), deq


def gen_ops():
    rng = np.random.default_rng(20270101)
    r = lambda *s: f32(rng.standard_normal(s))

    def linear_case(M, K, N):
        x, w, b = r(M, K), r(N, K) * (1.0 / float(np.sqrt(K))), r(N)
        return x, w, b, f32(x.astype(np.float64) @ w.astype(np.float64).T + b)

    cases = {}
    for tag, (M, K, N) in {"small": (3, 64, 40), "whisper_qkv": (1500, 768, 768), "whisper_ffn": (7, 768, 3072)}.items():
        x, w, b, y = linear_case(M, K, N)
        cases[f"matmul_f32/{tag}"] = {"in.x": x, "in.w": w, "in.b": b, "out.y": y}
        w16 = w.astype(np.float16)
        cases[f"matmul_f16/{tag}"] = {"in.x": x, "in.w": w16, "in.b": b,
                                      "out.y": f32(x.astype(np.float64) @ w16.astype(np.float64).T + b)}
        for qn, fn in (("q8b32", q8b32), ("q4b32", q4b32)):
            packed, s, deq = fn(w)
            cases[f"qmatmul_{qn}/{tag}"] = {"in.x": x, "in.w_quants": packed, "in.w_scales": s, "in.b": b,
                                           "out.y": f32(x.astype(np.float64) @ deq.T + b)}

    x, g, be = r(5, 768), r(768), r(768)
    xd = x.astype(np.float64)
    mu, var = xd.mean(-1, keepdims=True), xd.var(-1, keepdims=True)
    cases["layernorm/whisper"] = {"in.x": x, "in.gamma": g, "in.beta": be, "param.eps": f32([1e-5]),
                                  "out.y": f32((xd - mu) / np.sqrt(var + 1e-5) * g + be)}

    x = r(12, 50) * 4
    e = np.exp(x.astype(np.float64) - x.max(-1, keepdims=True))
    cases["softmax_rows/plain"] = {"in.x": x, "out.y": f32(e / e.sum(-1, keepdims=True))}
    mask = np.tril(np.ones((12, 50), bool), k=38)  # causal: c <= r + offset, offset = 38
    xm = np.where(mask, x.astype(np.float64), -np.inf)
    em = np.exp(xm - xm.max(-1, keepdims=True))
    cases["softmax_rows/causal"] = {"in.x": x, "param.offset": np.int32([38]), "out.y": f32(em / em.sum(-1, keepdims=True))}
    xd = x.astype(np.float64)
    cases["log_softmax/plain"] = {"in.x": x, "out.y": f32(xd - xd.max(-1, keepdims=True) - np.log(np.exp(xd - xd.max(-1, keepdims=True)).sum(-1, keepdims=True)))}

    x = f32(np.linspace(-6, 6, 4097))
    cases["gelu_erf/sweep"] = {"in.x": x, "out.y": f32(gelu_erf(x))}
    cases["leaky_relu/sweep"] = {"in.x": x, "param.slope": f32([0.01]), "out.y": f32(np.where(x > 0, x, 0.01 * x.astype(np.float64)))}
    a, b = r(9, 768), r(768)
    cases["add_bias/rows"] = {"in.x": a, "in.b": b, "out.y": f32(a.astype(np.float64) + b)}

    def conv1d(x, w, b, stride, padding):
        cin, t = x.shape
        cout, _, k = w.shape
        xp = np.pad(x.astype(np.float64), ((0, 0), (padding, padding)))
        tout = (t + 2 * padding - k) // stride + 1
        y = np.empty((cout, tout))
        for i in range(tout):
            y[:, i] = np.tensordot(w.astype(np.float64), xp[:, i * stride:i * stride + k], axes=([1, 2], [0, 1]))
        return y + b[:, None]

    for tag, (cin, t, cout, k, s, p) in {"whisper_conv1": (80, 300, 768, 3, 1, 1), "whisper_conv2": (768, 300, 768, 3, 2, 1), "small": (4, 33, 6, 5, 3, 0)}.items():
        x, w, b = r(cin, t), r(cout, cin, k) * 0.05, r(cout)
        cases[f"conv1d/{tag}"] = {"in.x": x, "in.w": w, "in.b": b, "param.stride": np.int32([s]), "param.pad": np.int32([p]),
                                  "out.y": f32(conv1d(x, w, b, s, p))}

    V, D = 512, 768
    E, ids = r(V, D), np.int32(rng.integers(0, V, 9))
    cases["embed_gather/small"] = {"in.table": E, "in.ids": ids, "out.y": E[ids]}
    P, xx = r(40, 64), r(5, 64)
    cases["pos_add/offset"] = {"in.x": xx, "in.table": P, "param.offset": np.int32([17]), "out.y": f32(xx.astype(np.float64) + P[17:22])}
    h = r(D)
    logits = h.astype(np.float64) @ E.astype(np.float64).T
    sup = np.int32([3, 7, int(np.argmax(logits))])
    lm = logits.copy()
    lm[sup] = -np.inf
    cases["logits_argmax/suppress"] = {"in.x": h, "in.table": E, "in.suppress": sup, "out.logits": f32(logits),
                                       "out.argmax": np.int32([int(np.argmax(lm))])}

    def attention(q, k, v, causal, offset=0):
        s = np.einsum("hqd,hkd->hqk", q.astype(np.float64), k.astype(np.float64)) / np.sqrt(q.shape[-1])
        if causal:
            Lq, Lk = s.shape[1:]
            s = np.where(np.tril(np.ones((Lq, Lk), bool), k=offset), s, -np.inf)
        p = np.exp(s - s.max(-1, keepdims=True))
        p /= p.sum(-1, keepdims=True)
        return np.einsum("hqk,hkd->hqd", p, v.astype(np.float64))

    q, k, v = r(12, 4, 64), r(12, 24, 64), r(12, 24, 64)
    cases["attention/decoder_self_causal"] = {"in.q": q, "in.k": k, "in.v": v, "param.causal": np.int32([1]), "param.offset": np.int32([20]),
                                              "out.o": f32(attention(q, k, v, True, 20))}
    q, k, v = r(12, 3, 64), r(12, 1500, 64), r(12, 1500, 64)
    cases["attention/cross"] = {"in.q": q, "in.k": k, "in.v": v, "param.causal": np.int32([0]), "out.o": f32(attention(q, k, v, False))}
    cache, new = r(12, 32, 64), r(12, 3, 64)
    upd = cache.copy()
    upd[:, 10:13] = new
    cases["kv_append/at10"] = {"in.cache": cache, "in.new": new, "param.at": np.int32([10]), "out.cache": upd}

    def conv2d(x, w, b, stride, relu):
        cin, H, W = x.shape
        cout, k = w.shape[0], w.shape[2]
        p = (k - 1) // 2  # 1 for 3x3, 0 for 1x1 (ops.md)
        xp = np.pad(x.astype(np.float64), ((0, 0), (p, p), (p, p)))
        Ho, Wo = (H + 2 * p - k) // stride + 1, (W + 2 * p - k) // stride + 1
        y = np.empty((cout, Ho, Wo))
        for i in range(Ho):
            for j in range(Wo):
                y[:, i, j] = np.tensordot(w.astype(np.float64), xp[:, i * stride:i * stride + k, j * stride:j * stride + k], axes=([1, 2, 3], [0, 1, 2]))
        y += b[:, None, None]
        return np.maximum(y, 0) if relu else y

    x, w, b = r(32, 20, 30), r(64, 32, 3, 3) * 0.05, r(64)
    cases["conv2d_bnfold/s2_relu"] = {"in.x": x, "in.w": w, "in.b": b, "param.stride": np.int32([2]), "param.relu": np.int32([1]),
                                      "out.y": f32(conv2d(x, w, b, 2, True))}
    w1 = r(64, 32, 1, 1) * 0.1
    cases["conv2d_bnfold/k1_s2_shortcut"] = {"in.x": x, "in.w": w1, "in.b": b, "param.stride": np.int32([2]), "param.relu": np.int32([0]),
                                             "out.y": f32(conv2d(x, w1, b, 2, False))}
    x = r(8, 10, 37)
    xf = x.reshape(80, 37).astype(np.float64)
    cases["stats_pool/small"] = {"in.x": x, "out.y": f32(np.concatenate([xf.mean(-1), xf.std(-1, ddof=1)]))}
    wt = f32(rng.uniform(0, 1, 37))
    wd = wt.astype(np.float64)
    v1 = wd.sum() + 1e-8
    mean = (xf * wd).sum(-1) / v1
    var = (((xf - mean[:, None]) ** 2) * wd).sum(-1) / (v1 - (wd ** 2).sum() / v1 + 1e-8)
    cases["stats_pool/weighted"] = {"in.x": x, "in.w": wt, "out.y": f32(np.concatenate([mean, np.sqrt(var)]))}

    def lstm_dir(x, Wih, Whh, bih, bhh, reverse):
        H = Whh.shape[1]
        h, c = np.zeros(H), np.zeros(H)
        out = np.zeros((x.shape[0], H))
        order = range(x.shape[0] - 1, -1, -1) if reverse else range(x.shape[0])
        sig = lambda z: 1 / (1 + np.exp(-z))
        for t in order:
            g = Wih @ x[t] + bih + Whh @ h + bhh
            i, f, gg, o = np.split(g, 4)  # PyTorch gate order i, f, g, o
            c = sig(f) * c + sig(i) * np.tanh(gg)
            h = sig(o) * np.tanh(c)
            out[t] = h
        return out

    T, Din, H = 25, 60, 128
    x = r(T, Din)
    lstm = {"in.x": x}
    cur = x.astype(np.float64)
    for layer in range(4):
        din = cur.shape[1]
        outs = []
        for d, rev in (("fwd", False), ("bwd", True)):
            Wih, Whh, bih, bhh = r(4 * H, din) * 0.1, r(4 * H, H) * 0.1, r(4 * H) * 0.1, r(4 * H) * 0.1
            lstm.update({f"in.l{layer}.{d}.w_ih": Wih, f"in.l{layer}.{d}.w_hh": Whh, f"in.l{layer}.{d}.b_ih": bih, f"in.l{layer}.{d}.b_hh": bhh})
            outs.append(lstm_dir(cur, *(a.astype(np.float64) for a in (Wih, Whh, bih, bhh)), rev))
        cur = np.concatenate(outs, -1)
    lstm["out.y"] = f32(cur)
    cases["lstm_bidir/4layer"] = lstm

    x = r(6, 40)
    xd = x.astype(np.float64)
    cases["instance_norm_1d/small"] = {"in.x": x, "in.gamma": r(6), "in.beta": r(6), "param.eps": f32([1e-5])}
    c = cases["instance_norm_1d/small"]
    c["out.y"] = f32((xd - xd.mean(-1, keepdims=True)) / np.sqrt(xd.var(-1, keepdims=True) + 1e-5) * c["in.gamma"][:, None] + c["in.beta"][:, None])
    x = r(6, 40)
    cases["maxpool1d/k3s3"] = {"in.x": x, "param.k": np.int32([3]), "param.stride": np.int32([3]),
                               "out.y": x[:, :39].reshape(6, 13, 3).max(-1)}

    for name, t in cases.items():
        emit(f"ops/{name}.trfx", t)


# --------------------------------------------------------------------------- Whisper
def gen_whisper(clips):
    import torch
    from transformers import WhisperForConditionalGeneration, WhisperProcessor

    torch.set_num_threads(1)
    torch.use_deterministic_algorithms(True)
    MANIFEST["sources"]["whisper"] = {"repo": WHISPER_REPO, "revision": WHISPER_REV, "file": "model.fp32.safetensors"}
    proc = WhisperProcessor.from_pretrained(WHISPER_REPO, revision=WHISPER_REV)
    # variant="fp32" loads model.fp32.safetensors; the default model.safetensors is fp16 (pack.md).
    model = WhisperForConditionalGeneration.from_pretrained(WHISPER_REPO, revision=WHISPER_REV, variant="fp32", torch_dtype=torch.float32).eval()
    assert next(model.parameters()).dtype == torch.float32
    enc, dec = model.model.encoder, model.model.decoder
    for name, pcm in clips.items():
        t = {"in.pcm": f32(pcm)}
        feats = proc(pcm, sampling_rate=16000, return_tensors="pt").input_features
        t["mel"] = f32(feats[0].numpy())
        cap = {}
        hooks = [enc.conv1.register_forward_hook(lambda m, i, o: cap.__setitem__("enc.conv1_gelu", torch.nn.functional.gelu(o))),
                 enc.conv2.register_forward_hook(lambda m, i, o: cap.__setitem__("enc.conv2_gelu", torch.nn.functional.gelu(o)))]
        with torch.no_grad():
            eo = enc(feats, output_hidden_states=True)
        for h in hooks:
            h.remove()
        t["enc.conv1_gelu"] = f32(cap["enc.conv1_gelu"][0].numpy())
        t["enc.conv2_gelu"] = f32(cap["enc.conv2_gelu"][0].numpy())
        for i, hs in enumerate(eo.hidden_states):  # 0 = after pos add, i = after layer i
            t[f"enc.hidden.{i}"] = f32(hs[0].numpy())
        t["enc.out"] = f32(eo.last_hidden_state[0].numpy())
        with torch.no_grad():
            gen = model.generate(feats, return_timestamps=True, num_beams=1, do_sample=False, max_new_tokens=440)
            toks = gen[0].tolist()
            t["tokens.timestamps"] = np.int32(toks)
            gen2 = model.generate(feats, return_timestamps=False, num_beams=1, do_sample=False, max_new_tokens=440)
            t["tokens.plain"] = np.int32(gen2[0].tolist())
            prefix = gen2[:, :4]
            do = dec(input_ids=prefix, encoder_hidden_states=eo.last_hidden_state, output_hidden_states=True)
            for i, hs in enumerate(do.hidden_states):
                t[f"dec.prefix.hidden.{i}"] = f32(hs[0].numpy())
            logits = model.proj_out(do.last_hidden_state)
            t["dec.prefix.logits_last"] = f32(logits[0, -1].numpy())
        t["text.plain"] = np.frombuffer(proc.decode(gen2[0], skip_special_tokens=True).encode(), np.uint8).copy()
        emit(f"whisper/{name}.trfx", t)


# --------------------------------------------------------------------------- diarizer parts
def gen_diar(clips):
    import torch
    from pyannote.audio import Model

    torch.set_num_threads(1)
    token = (pathlib.Path.home() / ".cache/huggingface/token").read_text().strip()
    emb = Model.from_pretrained(WESPEAKER_REPO, revision=WESPEAKER_REV, token=token).eval()
    MANIFEST["sources"]["wespeaker"] = {"repo": WESPEAKER_REPO, "revision": WESPEAKER_REV}
    for name, pcm in clips.items():
        t = {"in.pcm": f32(pcm)}
        wav = torch.from_numpy(pcm)[None, None]
        with torch.no_grad():
            fb = emb.compute_fbank(wav)
            t["fbank"] = f32(fb[0].numpy())
            t["embedding"] = f32(emb(wav)[0].numpy())
        try:
            seg = Model.from_pretrained(SEGMENTATION_REPO, revision=SEGMENTATION_REV, token=token).eval()
            with torch.no_grad():
                t["segmentation.logp"] = f32(seg(wav[..., :160000])[0].numpy())
            MANIFEST["sources"]["segmentation"] = {"repo": SEGMENTATION_REPO, "revision": SEGMENTATION_REV}
        except Exception as e:  # gated repo without accepted terms
            print("segmentation skipped:", type(e).__name__, flush=True)
        emit(f"diar/{name}.trfx", t)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    gen_ops()
    clips = load_clips()
    for n, pcm in clips.items():
        emit(f"audio/{n}.trfx", {"pcm": f32(pcm)})
    if not SKIP_MODELS:
        gen_whisper(clips)
        gen_diar(clips)
    (OUT / "manifest.json").write_text(json.dumps(MANIFEST, indent=1, sort_keys=True) + "\n")
    print("wrote", OUT / "manifest.json")
