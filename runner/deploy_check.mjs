#!/usr/bin/env node
// Security evaluation, part 3: deployment requirements.
// Runs the page in four settings and records which kernel builds can load:
//   isolated + wide flag | isolated, no flag | not isolated + flag | neither
// Chrome: the flag is --js-flags=--experimental-wasm-wide-arithmetic (off by default).
// Firefox: wide arithmetic is on by default since Firefox 155; "flag OFF" sets the pref
//   javascript.options.wasm_wide_arithmetic=false, i.e. a browser without the feature.
// "isolated" = served with COOP/COEP headers (needed for SharedArrayBuffer / the thread pool).
// In every setting pickBuild() (web/kernels/adapter.js) must fall back to a build that
// loads, and that build's proof must verify.
//
//   node runner/deploy_check.mjs --circuit c1_12
// Results: results/raw/security_deploy.jsonl
import { runPage } from "./chrome_common.mjs";
import { BROWSER, rawFile, parseArgs, appendJsonl, newBatchId } from "./common.mjs";
import { browserFlags } from "./configs.mjs";

const a = parseArgs();
const circuit = a.circuit || "c1_12";
const batch = newBatchId();
// the same flag the benchmarks use; WIDE_FLAG overrides it if a Chrome version renames it
const WIDE = process.env.WIDE_FLAG ? [process.env.WIDE_FLAG] : browserFlags("wide");
let ok = true;
for (const [isolated, flag] of [[true, true], [true, false], [false, true], [false, false]]) {
  process.env.NO_ISOLATION = isolated ? "0" : "1";
  console.log(`=== ${BROWSER} | cross-origin isolation ${isolated ? "ON " : "OFF"} | wide arithmetic ${flag ? "ON " : "OFF"}`);
  const res = await runPage({ mode: "sec-deploy", circuit, threads: "all" }, { flags: flag ? WIDE : [], wide: flag });
  const d = res.deploy;
  for (const t of d.attempts) console.log(`  ${t.build.padEnd(13)} ${t.loaded ? "loads (" + t.info + ")" : "does not load: " + t.error}`);
  console.log(`  fallback picks ${d.picked}${d.reasons.length ? " because: " + d.reasons.join("; ") : ""}; its proof verifies: ${d.fallback_proof_verifies}`);
  if (!d.fallback_proof_verifies) ok = false;
  appendJsonl(rawFile("security_deploy.jsonl"), [{ batch, when: new Date().toISOString(), circuit, isolated, wide_flag: flag, browser: res.browser, browser_flags: (res.flags || []).join(" "), ...d }]);
}
delete process.env.NO_ISOLATION;
console.log(ok ? "\nDEPLOYMENT CHECK: the fallback proved correctly in every setting" : "\nDEPLOYMENT CHECK FAILED");
process.exit(ok ? 0 : 1);
