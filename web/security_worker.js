/* Security evaluation of the optimised prover, in the browser (Chrome or Firefox; classic Web Worker).
 *
 * Started by web/bench_page.js for any mode that starts with "sec":
 *   sec-check   correctness and zero-knowledge checks + memory residue scan, one configuration
 *   sec-msm     timing side channel, MSM level: SnarkJS vs the three kernel MSM algorithms
 *               on controlled scalar classes (fixed vs random, sparse, binary, ...)
 *   sec-prove   timing side channel, whole proof: fixed vs random circuit inputs, for
 *               several configurations interleaved in random order
 *   sec-deploy  what happens without cross-origin isolation / without the wide flag,
 *               and whether the build fallback (pickBuild) still proves correctly
 *
 * The benchmark worker (bench_worker.js) is not touched; this worker reuses the same
 * instrumented SnarkJS bundle and kernel adapter.
 */
/* global snarkjs */
const MODE = new URL(self.location.href).searchParams.get("mode") || "";

// sec-check only: remember every WebAssembly.Memory created in this worker (SnarkJS's
// single-thread field engine, the circom witness calculator, the threaded kernel's shared
// memory) so they can be scanned for leftover secret data after the proof.
self.__mems = [];
if (MODE === "sec-check") {
  const Orig = WebAssembly.Memory;
  const Rec = function Memory(desc) {
    const m = new Orig(desc);
    self.__mems.push({ m, stack: String(new Error().stack) });
    return m;
  };
  Rec.prototype = Orig.prototype;
  WebAssembly.Memory = Rec;
}

importScripts("/node_modules/snarkjs/build/snarkjs.js"); // the instrumented bundle

const post = (type, data) => self.postMessage({ type, ...data });
const log = (msg) => post("progress", { msg });
let lib = null, adapter = null;

async function libs() {
  if (!lib) lib = await import("/web/security_lib.js");
  if (!adapter) adapter = await import("/web/kernels/adapter.js");
  return { lib, adapter };
}
async function fetchBytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
async function fetchJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}
async function loadCircuit(name) {
  const base = `/build/${name}`;
  const [zkeyBytes, wasmBytes, input, vkey, meta] = await Promise.all([
    fetchBytes(`${base}/${name}.zkey`), fetchBytes(`${base}/${name}_js/${name}.wasm`),
    fetchJson(`${base}/input.json`), fetchJson(`${base}/vkey.json`), fetchJson(`${base}/meta.json`),
  ]);
  return { name, zkeyBytes, wasmBytes, input, vkey, meta };
}
const poolSize = (threads) => (threads === "1" ? 1 : navigator.hardwareConcurrency);
const proveOpts = (threads) => (threads === "1" ? { singleThread: true } : {});
const sumStages = (prefix) => (self.__zkbStages.list || []).filter(([n]) => n.startsWith(prefix)).reduce((a, [, ms]) => a + ms, 0);

async function witness(c, input) {
  const w = { type: "mem" };
  await snarkjs.wtns.calculate(input, { type: "mem", data: c.wasmBytes }, w);
  return new Uint8Array(w.data);   // the .wtns file bytes
}
async function prove(c, wtnsBytes, threads, opt) {
  self.__zkOpt = opt;
  try {
    return await snarkjs.groth16.prove({ type: "mem", data: c.zkeyBytes }, { type: "mem", data: wtnsBytes }, undefined, proveOpts(threads));
  } finally {
    self.__zkOpt = undefined;
  }
}
const proofKey = (p) => JSON.stringify([p.pi_a, p.pi_b, p.pi_c]);

// ===========================================================================
// sec-check
// ===========================================================================
async function runCheck(cfg) {
  const { lib, adapter } = await libs();
  const threads = cfg.threads;
  const c = await loadCircuit(cfg.circuit);
  let kernel = null;
  if (cfg.kernel) kernel = await adapter.loadKernel(cfg.kernel, { threads: poolSize(threads) });
  const opt = kernel ? adapter.optFlags(kernel, cfg.opt) : undefined;
  const label = cfg.params.config || (kernel ? `${cfg.kernel}:${cfg.opt}` : "B1");
  log(`sec-check ${label} on ${c.name}, threads=${threads}${kernel ? `, kernel ${kernel.info}` : ""}`);

  const wtns = await witness(c, c.input);
  const W = lib.parseWtns(wtns);
  const checks = [];
  const add = (name, ok, note = "") => { checks.push({ name, ok: !!ok, note }); log(`  ${ok ? "PASS" : "FAIL"}  ${name}${note ? "  " + note : ""}`); };

  // ---- 1. memory residue: one proof, then look for its secrets in every WASM memory ----
  self.__zkDump = {};
  const first = await prove(c, wtns, threads, opt);
  const dump = self.__zkDump;
  self.__zkDump = undefined;
  const nPublic = first.publicSignals.length;
  const u8 = (b) => (b instanceof Uint8Array ? b : b.slice(0, b.byteLength));
  const families = {
    witness: lib.pickTargets(wtns, { offset: W.offset, count: W.nWitness, first: nPublic + 1, max: 128 }),
    qap_A: dump.A_T ? lib.pickTargets(u8(dump.A_T), { count: u8(dump.A_T).byteLength / 32, max: 128 }) : [],
    h_scalars: dump.Podd_T ? lib.pickTargets(u8(dump.Podd_T), { count: u8(dump.Podd_T).byteLength / 32, max: 128 }) : [],
  };
  const memories = [];
  const seen = new Set();
  const addMem = (source, buffer) => { if (buffer && !seen.has(buffer)) { seen.add(buffer); memories.push({ source, buffer }); } };
  if (kernel) addMem("kernel", kernel.memoryBuffer());
  for (const { m, stack } of self.__mems) {
    const src = /zkp_kernels/.test(stack) ? "kernel" : /builder|WitnessCalculator/.test(stack) ? "witness_calculator" : "snarkjs_engine";
    addMem(src, m.buffer);
  }
  const residue = [];
  for (const { source, buffer } of memories) {
    for (const [family, targets] of Object.entries(families)) {
      if (!targets.length) continue;
      const r = lib.scanForTargets(buffer, targets);
      residue.push({ source, family, ...r });
    }
  }
  const agg = {};
  for (const r of residue) {
    const k = `${r.source}/${r.family}`;
    agg[k] = agg[k] || { source: r.source, family: r.family, distinct: 0, copies: 0, targets: r.targets, bytes: 0, memories: 0 };
    agg[k].distinct = Math.max(agg[k].distinct, r.distinct);
    agg[k].copies += r.copies;
    agg[k].bytes += r.bytes;
    agg[k].memories++;
  }
  const residueRows = Object.values(agg);
  for (const r of residueRows) log(`  memory ${r.source.padEnd(18)} ${r.family.padEnd(9)} ${r.distinct}/${r.targets} found (${r.copies} copies) in ${(r.bytes / 1048576).toFixed(0)} MiB`);

  // ---- 2. randomness is active: two ordinary proofs differ and both verify ----
  const second = await prove(c, wtns, threads, opt);
  add("proof 1 verifies", await snarkjs.groth16.verify(c.vkey, first.publicSignals, first.proof));
  add("proof 2 verifies", await snarkjs.groth16.verify(c.vkey, second.publicSignals, second.proof));
  add("two proofs of the same witness differ (fresh r, s each time)", proofKey(first.proof) !== proofKey(second.proof));

  // ---- 3. fixed r, s: the optimised prover must give the stock proof byte for byte ----
  const curve = threads === "1" ? self.__zkbBn128ST : self.curve_bn128;
  if (!curve) throw new Error("curve not found after proving");
  const Fr = curve.Fr;
  const seq = [Fr.e("1234567890123456789012345678901234567890"), Fr.e("9876543210987654321098765432109876543210")];
  let k = 0;
  Fr.random = () => seq[k++ % 2];   // test hook on this curve object only; removed below
  let pB1, pK;
  try {
    k = 0; pB1 = await prove(c, wtns, threads, undefined);
    k = 0; pK = await prove(c, wtns, threads, opt);
  } finally {
    delete Fr.random;
  }
  add("fixed r,s: proof identical to stock SnarkJS (pi_a, pi_b, pi_c)", proofKey(pB1.proof) === proofKey(pK.proof));
  add("fixed r,s: public signals identical", JSON.stringify(pB1.publicSignals) === JSON.stringify(pK.publicSignals));
  add("fixed r,s: proof verifies", await snarkjs.groth16.verify(c.vkey, pK.publicSignals, pK.proof));
  const third = await prove(c, wtns, threads, opt);
  add("randomness restored after the test hook", proofKey(third.proof) !== proofKey(pK.proof));

  // ---- 4. invalid witness: the optimised prover must not produce a verifying proof ----
  const corrupt = [["first private witness value", nPublic + 1], ["last witness value", W.nWitness - 1]];
  const invalid = [];
  for (const [what, idx] of corrupt) {
    const bad = lib.corruptWitness(wtns, idx);
    const pb = await prove(c, bad, threads, undefined);
    const vb = await snarkjs.groth16.verify(c.vkey, pb.publicSignals, pb.proof);
    const pk2 = await prove(c, bad, threads, opt);
    const vk = await snarkjs.groth16.verify(c.vkey, pk2.publicSignals, pk2.proof);
    invalid.push({ what, index: idx, stock_verifies: vb, config_verifies: vk });
    add(`invalid witness (${what}): same verdict as stock SnarkJS`, vb === vk, `stock=${vb} optimised=${vk}`);
  }
  add("invalid witness (first private value): proof rejected", invalid[0].config_verifies === false);

  return {
    security: {
      circuit: c.name, config: label, kernel: cfg.kernel || "", kernel_info: kernel ? kernel.info : "", opt: cfg.opt || "",
      threads, nWitness: W.nWitness, nPublic, checks, invalid, residue: residueRows,
      ok: checks.every((x) => x.ok), cross_origin_isolated: self.crossOriginIsolated,
    },
  };
}

// ===========================================================================
// sec-msm: MSM timing on controlled scalar classes (1 thread)
// ===========================================================================
async function runMsm(cfg) {
  const { lib, adapter } = await libs();
  const p = cfg.params;
  const c = await loadCircuit(cfg.circuit);
  const H = lib.zkeySection(c.zkeyBytes, 9);              // H points: G1 affine, 64 bytes each
  const avail = H.byteLength / 64;
  const n = Math.min(Number(p.n || 16384), avail);
  const bases = H.slice(0, n * 64);
  const samples = Number(p.samples || 100);
  const classes = (p.classes || lib.SCALAR_CLASSES.join(",")).split(",");
  const algos = (p.algos || "snarkjs,ark,ba,glv").split(",");
  const warm = Number(p.warmup || 3);

  const curve = await snarkjs.curves.getCurveFromName("bn128", { singleThread: true });
  const kernel = await adapter.loadKernel(cfg.kernel || "plain", { threads: 1 });
  log(`sec-msm: n=${n} points (zkey H section of ${c.name}), ${samples} samples x ${classes.length} classes x ${algos.length} algorithms, kernel ${kernel.info}`);
  const run = (algo, s) => (algo === "snarkjs" ? curve.G1.multiExpAffine(bases, s) : kernel.msmWith("G1", bases, s, algo));

  const fixedVec = lib.makeScalars("random", n);
  // correctness on every class first (kernel result = SnarkJS result), untimed
  const correct = {};
  for (const cls of classes) {
    const s = lib.makeScalars(cls, n, fixedVec);
    const ref = await curve.G1.multiExpAffine(bases, s);
    for (const a of algos.filter((x) => x !== "snarkjs")) {
      correct[`${a}/${cls}`] = curve.G1.eq(ref, await run(a, s));
    }
  }
  const bad = Object.entries(correct).filter(([, ok]) => !ok).map(([k]) => k);
  log(bad.length ? `CORRECTNESS FAILED: ${bad.join(", ")}` : "all algorithms agree with SnarkJS on every class");

  for (const a of algos) for (let i = 0; i < warm; i++) await run(a, lib.makeScalars("random", n));

  const plan = [];
  for (const a of algos) for (const cls of classes) for (let i = 0; i < samples; i++) plan.push([a, cls]);
  lib.shuffle(plan);
  const records = [];
  let done = 0;
  for (const [algo, cls] of plan) {
    const s = lib.makeScalars(cls, n, fixedVec);          // generated outside the timer
    const t = performance.now();
    await run(algo, s);
    const ms = performance.now() - t;
    records.push({ algo, cls, ms, order: done, n });
    if (++done % 200 === 0) log(`${done}/${plan.length}`);
  }
  return { records, meta: { n, samples, classes, algos, correct, kernel_info: kernel.info } };
}

// ===========================================================================
// sec-prove: whole-proof timing, fixed vs random inputs, configurations interleaved
// ===========================================================================
async function runProve(cfg) {
  const { lib, adapter } = await libs();
  const p = cfg.params;
  const threads = cfg.threads;
  const c = await loadCircuit(cfg.circuit);
  const items = JSON.parse(p.items);                       // [{config, kernel, opt}]
  const builds = [...new Set(items.map((x) => x.kernel).filter(Boolean))];
  if (builds.length > 1) throw new Error(`sec-prove needs one kernel build for all configurations, got ${builds.join(", ")}`);
  const kernel = builds.length ? await adapter.loadKernel(builds[0], { threads: poolSize(threads) }) : null;
  const optOf = (it) => (it.kernel ? adapter.optFlags(kernel, it.opt) : undefined);
  const samples = Number(p.samples || 50);
  const classes = (p.classes || "fixed,random").split(",");
  const warm = Number(p.warmup || 2);
  log(`sec-prove ${c.name} threads=${threads}: ${items.map((x) => x.config).join(", ")} x ${classes.join("/")} x ${samples}${kernel ? `, kernel ${kernel.info}` : ""}`);

  const fixedW = await witness(c, c.input);
  for (const it of items) for (let i = 0; i < warm; i++) await prove(c, fixedW, threads, optOf(it));

  const plan = [];
  for (const it of items) for (const cls of classes) for (let i = 0; i < samples; i++) plan.push([it, cls]);
  lib.shuffle(plan);
  const records = [];
  let done = 0;
  for (const [it, cls] of plan) {
    const input = lib.makeInput(cls, c.input);
    // Every class takes exactly the same path: the witness is computed right before each
    // proof, also for "fixed". (Reusing one precomputed fixed witness made the other classes
    // run straight after a fresh witness calculation, a procedure difference, not a secret one.)
    const t0 = performance.now();
    const w = await witness(c, input);
    const witness_ms = performance.now() - t0;
    const t1 = performance.now();
    const r = await prove(c, w, threads, optOf(it));
    const prove_ms = performance.now() - t1;
    const rec = { protocol: 2, config: it.config, cls, prove_ms, witness_ms, msm_ms: sumStages("S5_"), qap_ms: sumStages("S3_"), fft_ms: sumStages("S4_"), order: done };
    rec.verified = await snarkjs.groth16.verify(c.vkey, r.publicSignals, r.proof);
    records.push(rec);
    if (++done % 25 === 0) log(`${done}/${plan.length}`);
  }
  return { records, meta: { samples, classes, items, kernel_info: kernel ? kernel.info : "" } };
}

// ===========================================================================
// sec-deploy: behaviour without isolation / without the wide flag, and the fallback
// ===========================================================================
async function runDeploy(cfg) {
  const { adapter } = await libs();
  const c = await loadCircuit(cfg.circuit);
  const out = { cross_origin_isolated: self.crossOriginIsolated, shared_array_buffer: typeof SharedArrayBuffer !== "undefined", attempts: [] };
  const loaded = {};   // a module's thread pool can only be started once, so reuse loaded builds
  for (const b of ["threads", "wide", "threads-wide", "plain"]) {
    try {
      const k = await adapter.loadKernel(b, { threads: poolSize(b.includes("threads") ? "all" : "1") });
      loaded[b] = k;
      out.attempts.push({ build: b, loaded: true, info: k.info });
    } catch (e) {
      out.attempts.push({ build: b, loaded: false, error: String(e.message || e).slice(0, 200) });
    }
  }
  const pick = await adapter.pickBuild("threads-wide");
  out.picked = pick.build;
  out.reasons = pick.reasons;
  const kernel = loaded[pick.build] || (await adapter.loadKernel(pick.build, { threads: poolSize(pick.build.includes("threads") ? "all" : "1") }));
  const w = await witness(c, c.input);
  const threads = pick.build.includes("threads") ? "all" : "1";
  const r = await prove(c, w, threads, adapter.optFlags(kernel, cfg.opt || "qap,ntt,msm:ba"));
  out.fallback_proof_verifies = await snarkjs.groth16.verify(c.vkey, r.publicSignals, r.proof);
  for (const a of out.attempts) log(`  ${a.build.padEnd(13)} ${a.loaded ? "loads" : "FAILS: " + a.error}`);
  log(`  pickBuild -> ${pick.build}${pick.reasons.length ? " (" + pick.reasons.join("; ") + ")" : ""}; proof verifies: ${out.fallback_proof_verifies}`);
  return { deploy: out };
}

self.onmessage = async (ev) => {
  try {
    const cfg = ev.data;
    const fn = { "sec-check": runCheck, "sec-msm": runMsm, "sec-prove": runProve, "sec-deploy": runDeploy }[cfg.mode];
    if (!fn) throw new Error(`unknown security mode ${cfg.mode}`);
    post("done", await fn(cfg));
  } catch (e) {
    post("error", { message: String((e && e.stack) || e) });
  }
};
post("ready", {});
