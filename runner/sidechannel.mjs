#!/usr/bin/env node
// Security evaluation, part 2: timing side channel (does proving time depend on the secret?).
//
// MSM level (controlled scalars, 1 thread, SnarkJS vs the three kernel MSM algorithms):
//   node runner/sidechannel.mjs --level msm --circuit c1_16 --n 16384 --samples 100
// Whole proof (fixed vs random circuit inputs, configurations interleaved, 1 thread):
//   node runner/sidechannel.mjs --level prove --circuit c1_16 --samples 50
//   node runner/sidechannel.mjs --level prove --circuit c2_16 --samples 50 --classes fixed,random,zeros
//
// Every sample is timed in a random order (classes and algorithms/configurations
// interleaved), so slow drift of the machine cannot look like a class difference.
// Results: results/raw/sc_msm.jsonl, results/raw/sc_prove.jsonl (analysis/analyze_security.py)
import path from "node:path";
import { runPage } from "./chrome_common.mjs";
import { resolveConfig, browserFlags } from "./configs.mjs";
import { ROOT, parseArgs, appendJsonl, newBatchId, median } from "./common.mjs";

const a = parseArgs();
const level = a.level || "msm";
const circuit = a.circuit || "c1_16";
const batch = newBatchId();
const when = new Date().toISOString();

function welch(x, y) {
  const m = (v) => v.reduce((s, t) => s + t, 0) / v.length;
  const va = (v, mu) => v.reduce((s, t) => s + (t - mu) ** 2, 0) / (v.length - 1);
  const mx = m(x), my = m(y);
  return (mx - my) / Math.sqrt(va(x, mx) / x.length + va(y, my) / y.length);
}

if (level === "msm") {
  const params = { mode: "sec-msm", circuit, threads: "1", kernel: a.kernel || "plain", n: a.n || "16384", samples: a.samples || "100" };
  if (a.classes) params.classes = a.classes;
  if (a.algos) params.algos = a.algos;
  const res = await runPage(params);
  const { meta } = res;
  const recs = res.records.map((r) => ({ batch, when, circuit, browser: res.browser, kernel_info: meta.kernel_info, ...r }));
  appendJsonl(path.join(ROOT, "results/raw/sc_msm.jsonl"), recs);
  const bad = Object.entries(meta.correct).filter(([, ok]) => !ok);
  console.log(bad.length ? `CORRECTNESS FAILED for ${bad.map(([k]) => k).join(", ")}` : "correctness: every algorithm equals SnarkJS on every class");
  console.log(`\nMSM n=${meta.n}, ${meta.samples} samples per cell (median ms; t = Welch t against "random"; |t| > 4.5 = detectable difference)`);
  for (const algo of meta.algos) {
    const rnd = recs.filter((r) => r.algo === algo && r.cls === "random").map((r) => r.ms);
    const row = meta.classes.map((cls) => {
      const xs = recs.filter((r) => r.algo === algo && r.cls === cls).map((r) => r.ms);
      return `${cls} ${median(xs).toFixed(1)}${cls === "random" ? "" : ` (t=${welch(xs, rnd).toFixed(1)})`}`;
    });
    console.log(`  ${algo.padEnd(8)} ${row.join("  ")}`);
  }
} else if (level === "prove") {
  const threads = a.threads || "1";
  const ids = (a.configs || "B1,T5.1,T5.3,T5.4,ALL").split(",");
  const items = ids.map((id) => ({ config: id, ...resolveConfig(id, threads) }));
  const flags = [...new Set(items.flatMap((it) => browserFlags(it.kernel)))];
  const params = { mode: "sec-prove", circuit, threads, items: JSON.stringify(items), samples: a.samples || "50" };
  if (a.classes) params.classes = a.classes;
  const res = await runPage(params, { flags });
  const recs = res.records.map((r) => ({ batch, when, circuit, threads, browser: res.browser, kernel_info: res.meta.kernel_info, ...r }));
  appendJsonl(path.join(ROOT, "results/raw/sc_prove.jsonl"), recs);
  console.log(`all proofs verified: ${recs.every((r) => r.verified)}`);
  console.log(`\n${circuit} threads=${threads}: median prove time (ms), fixed vs other input classes (Welch t; |t| > 4.5 = detectable)`);
  for (const id of ids) {
    const fx = recs.filter((r) => r.config === id && r.cls === "fixed").map((r) => r.prove_ms);
    const row = res.meta.classes.map((cls) => {
      const xs = recs.filter((r) => r.config === id && r.cls === cls).map((r) => r.prove_ms);
      return `${cls} ${median(xs).toFixed(1)}${cls === "fixed" ? "" : ` (t=${welch(xs, fx).toFixed(1)})`}`;
    });
    console.log(`  ${id.padEnd(6)} ${row.join("  ")}`);
  }
} else {
  console.error("--level must be msm or prove");
  process.exit(2);
}
