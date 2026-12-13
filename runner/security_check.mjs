#!/usr/bin/env node
// Security evaluation, part 1: correctness / zero-knowledge checks and memory residue,
// in Chrome, for each configuration (fresh browser per configuration).
//
//   node runner/security_check.mjs --circuit c1_16 --threads 1
//   node runner/security_check.mjs --circuit c1_16 --threads all --configs B1,ALL,ALL-Z
//
// Per configuration (web/security_worker.js, mode sec-check):
//   memory residue  after one proof, search every WASM memory of the page for 128 sampled
//                   private witness values, QAP values and H scalars
//   randomness      two proofs of the same witness differ and both verify
//   fixed r, s      with the blinding values fixed, the proof equals stock SnarkJS byte for byte
//   invalid witness a corrupted witness gives the same verdict as stock SnarkJS (rejected)
// Results: results/raw/security_checks.jsonl, results/raw/security_memory.jsonl
import path from "node:path";
import { runPage } from "./chrome_common.mjs";
import { CONFIGS, resolveConfig, browserFlags } from "./configs.mjs";
import { ROOT, parseArgs, appendJsonl, newBatchId } from "./common.mjs";

const a = parseArgs();
const circuit = a.circuit || "c1_16";
const threads = a.threads || "1";
const wanted = (a.configs || "B1,T5.1,T5.2,T5.3,T5.4,T4.1,T4.2,T3.1,T3.2,ALL,ALL-W,ALL-Z").split(",");
const configs = wanted.filter((id) => CONFIGS[id] && CONFIGS[id][threads]);
const batch = newBatchId();
let allOk = true;

for (const id of configs) {
  const { kernel, opt } = resolveConfig(id, threads);
  const flags = browserFlags(kernel);
  console.log(`=== ${id}  ${circuit}  threads=${threads}  kernel=${kernel || "-"}  opt=${opt || "-"}`);
  let res;
  try {
    res = await runPage({ mode: "sec-check", circuit, threads, kernel, opt, config: id }, { flags });
  } catch (e) {
    console.error(`FAILED ${id}: ${e.message}`);
    appendJsonl(path.join(ROOT, "results/raw/security_checks.jsonl"), [{ batch, config: id, circuit, threads, ok: false, error: String(e.message) }]);
    allOk = false;
    continue;
  }
  const s = res.security;
  for (const c of s.checks) console.log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.note ? "  " + c.note : ""}`);
  for (const r of s.residue) console.log(`  memory  ${r.source.padEnd(18)} ${r.family.padEnd(9)} ${String(r.distinct).padStart(3)}/${r.targets} values found (${r.copies} copies, ${(r.bytes / 1048576).toFixed(0)} MiB scanned)`);
  console.log(`${s.ok ? "ALL CHECKS PASSED" : "CHECK FAILED"}: ${id} ${circuit} threads=${threads} | ${res.browser}`);
  const when = new Date().toISOString();
  const common = { batch, when, config: id, circuit, threads, kernel, opt, kernel_info: s.kernel_info, browser: res.browser, browser_flags: flags.join(" ") };
  appendJsonl(path.join(ROOT, "results/raw/security_checks.jsonl"), [{ ...common, ok: s.ok, checks: s.checks, invalid: s.invalid, nWitness: s.nWitness, nPublic: s.nPublic }]);
  appendJsonl(path.join(ROOT, "results/raw/security_memory.jsonl"), s.residue.map((r) => ({ ...common, ...r })));
  if (!s.ok) allOk = false;
}
console.log(allOk ? "\nSECURITY CHECKS: all configurations passed" : "\nSECURITY CHECKS: at least one configuration FAILED");
process.exit(allOk ? 0 : 1);
