// Helpers for the security evaluation (web/security_worker.js, runner/security_*.mjs).
// Plain functions with no browser-only APIs except crypto.getRandomValues, so the same
// module also runs in Node (scripts/security_selftest.mjs).
//
// File formats (iden3 binary files, little-endian):
//   header   4-byte magic ("wtns" / "zkey"), u32 version, u32 number of sections
//   section  u32 id, u64 size, then `size` bytes of data

export const N8 = 32;
const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n; // BN254 scalar field

function readSections(u8, magic) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const m = String.fromCharCode(...u8.subarray(0, 4));
  if (m !== magic) throw new Error(`not a ${magic} file (magic "${m}")`);
  const n = dv.getUint32(8, true);
  const sections = {};
  let p = 12;
  for (let i = 0; i < n; i++) {
    const id = dv.getUint32(p, true);
    const size = Number(dv.getBigUint64(p + 4, true));
    (sections[id] = sections[id] || []).push({ offset: p + 12, size });
    p += 12 + size;
  }
  return { dv, sections };
}

/** Witness file -> { n8, nWitness, offset } (offset = byte offset of witness value 0). */
export function parseWtns(u8) {
  const { dv, sections } = readSections(u8, "wtns");
  const h = sections[1][0];
  const n8 = dv.getUint32(h.offset, true);
  const nWitness = dv.getUint32(h.offset + 4 + n8, true);
  return { n8, nWitness, offset: sections[2][0].offset };
}

/** Bytes of one zkey section (e.g. 9 = H points, G1 affine, 64 bytes each). */
export function zkeySection(u8, id) {
  const { sections } = readSections(u8, "zkey");
  const s = sections[id] && sections[id][0];
  if (!s) throw new Error(`zkey has no section ${id}`);
  return u8.subarray(s.offset, s.offset + s.size);
}

/** Copy of a witness file with element `index` changed (lowest bit flipped). */
export function corruptWitness(u8, index) {
  const w = parseWtns(u8);
  if (index < 0 || index >= w.nWitness) throw new Error(`witness index ${index} out of range`);
  const out = u8.slice();
  out[w.offset + index * w.n8] ^= 1;
  return out;
}

// ---------------------------------------------------------------- randomness ---

export function randomBytes(n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  return out;
}

/** Uniform random integers below 2^252 (< r), 32 bytes LE each. */
function fullScalars(n) {
  const b = randomBytes(n * N8);
  for (let i = 0; i < n; i++) b[i * N8 + 31] &= 0x0f;
  return b;
}

export const SCALAR_CLASSES = ["random", "fixed", "sparse", "binary", "small", "equal", "zero"];

/**
 * MSM scalars for the timing experiment. Classes:
 *   random  uniform below 2^252, fresh every sample (TVLA "random" class)
 *   fixed   one uniform vector, the same every sample (TVLA "fixed" class)
 *   sparse  90% zeros, the rest uniform (like a witness with many unused wires)
 *   binary  each scalar 0 or 1 (like SHA-256's bit witness)
 *   small   uniform below 2^32 (counters, lengths, small integers)
 *   equal   every scalar the same uniform value (worst case for bucket collisions)
 *   zero    all zero
 * `fixedVec` is the vector reused by the "fixed" class.
 */
export function makeScalars(cls, n, fixedVec) {
  switch (cls) {
    case "random": return fullScalars(n);
    case "fixed": return fixedVec.slice();
    case "sparse": {
      const out = new Uint8Array(n * N8);
      const pick = randomBytes(n * 2);
      const full = fullScalars(n);
      for (let i = 0; i < n; i++) {
        if (((pick[2 * i] | (pick[2 * i + 1] << 8)) % 10) === 0) out.set(full.subarray(i * N8, (i + 1) * N8), i * N8);
      }
      return out;
    }
    case "binary": {
      const out = new Uint8Array(n * N8);
      const bits = randomBytes(n);
      for (let i = 0; i < n; i++) out[i * N8] = bits[i] & 1;
      return out;
    }
    case "small": {
      const out = new Uint8Array(n * N8);
      const r = randomBytes(n * 4);
      for (let i = 0; i < n; i++) out.set(r.subarray(i * 4, i * 4 + 4), i * N8);
      return out;
    }
    case "equal": {
      const one = fullScalars(1);
      const out = new Uint8Array(n * N8);
      for (let i = 0; i < n; i++) out.set(one, i * N8);
      return out;
    }
    case "zero": return new Uint8Array(n * N8);
    default: throw new Error(`unknown scalar class ${cls}`);
  }
}

function randomFieldDecimal() {
  const b = randomBytes(N8);
  let v = 0n;
  for (let i = N8 - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
  return (v % R).toString();
}

/**
 * Circuit inputs for the end-to-end timing experiment, shaped like the circuit's own
 * input.json. Classes: "fixed" (input.json itself), "random" (fresh every sample),
 * "zeros" (every value 0). Arrays of "0"/"1" (SHA-256 message bits) get random bits;
 * any other value gets a random field element.
 */
export function makeInput(cls, template) {
  if (cls === "fixed") return template;
  const conv = (v) => {
    if (Array.isArray(v)) {
      const bits = v.every((x) => x === "0" || x === "1" || x === 0 || x === 1);
      if (bits) {
        const r = randomBytes(v.length);
        return v.map((_, i) => (cls === "zeros" ? "0" : String(r[i] & 1)));
      }
      return v.map(conv);
    }
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, conv(x)]));
    return cls === "zeros" ? "0" : randomFieldDecimal();
  };
  if (cls !== "random" && cls !== "zeros") throw new Error(`unknown input class ${cls}`);
  return conv(template);
}

export function shuffle(a) {
  const r = new Uint32Array(a.length);
  crypto.getRandomValues(r);
  for (let i = a.length - 1; i > 0; i--) {
    const j = r[i] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ----------------------------------------------------------- memory residue ---

/** True if a 32-byte value has enough entropy to be searched for (not 0, 1 or a small int). */
function highEntropy(v) {
  let nz = 0;
  for (let i = 8; i < N8; i++) if (v[i] !== 0) nz++;
  return nz >= 12;
}

/**
 * Pick up to `max` distinct, high-entropy 32-byte values from `buf` (a list of 32-byte
 * elements starting at byte `offset`, `count` elements, from element `first` on).
 * Spread evenly so the sample covers the whole vector.
 */
export function pickTargets(buf, { offset = 0, count, first = 0, max = 128 }) {
  const out = [];
  const seen = new Set();
  const step = Math.max(1, Math.floor((count - first) / (max * 4)));
  for (let i = first; i < count && out.length < max; i += step) {
    const v = buf.subarray(offset + i * N8, offset + (i + 1) * N8);
    if (v.length < N8 || !highEntropy(v)) continue;
    const key = Array.from(v.subarray(0, 16)).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v.slice());
  }
  return out;
}

/**
 * Count how many of `targets` (32-byte values) occur anywhere in `buffer`
 * (ArrayBuffer or SharedArrayBuffer), at any 4-byte aligned position.
 * A 2^24-bit filter on the first word keeps the scan to one pass at memory speed.
 */
export function scanForTargets(buffer, targets) {
  const len = buffer.byteLength - (buffer.byteLength % 4);
  const u32 = new Uint32Array(buffer, 0, len / 4);
  const u8 = new Uint8Array(buffer, 0, len);
  const filter = new Uint8Array(1 << 21);
  const byFirst = new Map();
  targets.forEach((t, idx) => {
    const w = t[0] | (t[1] << 8) | (t[2] << 16) | (t[3] << 24);
    const h = (w >>> 0) & 0xffffff;
    filter[h >> 3] |= 1 << (h & 7);
    const k = w >>> 0;
    if (!byFirst.has(k)) byFirst.set(k, []);
    byFirst.get(k).push(idx);
  });
  const found = new Uint8Array(targets.length);
  let hits = 0;
  for (let i = 0; i + 8 <= u32.length; i++) {
    const w = u32[i];
    const h = w & 0xffffff;
    if (!(filter[h >> 3] & (1 << (h & 7)))) continue;
    const cand = byFirst.get(w >>> 0);
    if (!cand) continue;
    const p = i * 4;
    for (const idx of cand) {
      const t = targets[idx];
      let eq = true;
      for (let j = 4; j < N8; j++) if (u8[p + j] !== t[j]) { eq = false; break; }
      if (eq) { if (!found[idx]) found[idx] = 1; hits++; }
    }
  }
  return { distinct: found.reduce((a, b) => a + b, 0), copies: hits, targets: targets.length, bytes: buffer.byteLength };
}
