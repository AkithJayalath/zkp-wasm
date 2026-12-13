#!/usr/bin/env node
// Security evaluation, part 3: deployment requirements.
// Runs the page in four settings and records which kernel builds can load:
//   isolated + wide flag | isolated, no flag | not isolated + flag | neither
// "isolated" = served with COOP/COEP headers (needed for SharedArrayBuffer / the thread pool).
// In every setting pickBuild() (web/kernels/adapter.js) must fall back to a build that
// loads, and that build's proof must verify.
//
//   node runner/deploy_check.mjs --circuit c1_12
// Results: results/raw/security_deploy.jsonl
import path from "node:path";
import { runPage } from "./chrome_common.mjs";
import { ROOT, parseArgs, appendJsonl, newBatchId } from "./common.mjs";
import { browserFlags } from "./configs.mjs";

const a = parseArgs();
const circuit = a.circuit || "c1_12";
const batch = newBatchId();
// the same flag the benchmarks use; WIDE_FLAG overrides it if a Chrome version renames it
const WIDE = process.env.WIDE_FLAG ? [process.env.WIDE_FLAG] : browserFlags("wide");
let ok = true;
for (const [isolated, flag] of [[true, true], [true, false], [false, true], [false, false]]) {
  process.env.NO_ISOLATION = isolated ? "0" : "1";
  console.log(`=== cross-origin isolation ${isolated ? "ON " : "OFF"} | wide-arithmetic flag ${flag ? "ON " : "OFF"}`);
  const res = await runPage({ mode: "sec-deploy", circuit, threads: "all" }, { flags: flag ? WIDE : [] });
  const d = res.deploy;
  for (const t of d.attempts) console.log(`  ${t.build.padEnd(13)} ${t.loaded ? "loads (" + t.info + ")" : "does not load: " + t.error}`);
  console.log(`  fallback picks ${d.picked}${d.reasons.length ? " because: " + d.reasons.join("; ") : ""}; its proof verifies: ${d.fallback_proof_verifies}`);
  if (!d.fallback_proof_verifies) ok = false;
  appendJsonl(path.join(ROOT, "results/raw/security_deploy.jsonl"), [{ batch, when: new Date().toISOString(), circuit, isolated, wide_flag: flag, browser: res.browser, ...d }]);
}
delete process.env.NO_ISOLATION;
console.log(ok ? "\nDEPLOYMENT CHECK: the fallback proved correctly in every setting" : "\nDEPLOYMENT CHECK FAILED");
process.exit(ok ? 0 : 1);
