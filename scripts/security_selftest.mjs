#!/usr/bin/env node
// Quick self-test of web/security_lib.js in Node (no browser), before the Chrome runs.
//   node scripts/security_selftest.mjs --circuit c1_12
import fs from "node:fs";
import path from "node:path";
import * as L from "../web/security_lib.js";
import { ROOT, parseArgs, circuitFiles, readJson } from "../runner/common.mjs";

const a = parseArgs();
const circuit = a.circuit || "c1_12";
const f = circuitFiles(circuit);
let ok = true;
const check = (name, pass, note = "") => { console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}${note ? "  " + note : ""}`); if (!pass) ok = false; };
const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const toBig = (u8, off) => { let v = 0n; for (let i = 31; i >= 0; i--) v = (v << 8n) | BigInt(u8[off + i]); return v; };

// witness file
const wtnsFile = fs.existsSync(path.join(f.dir, "witness.wtns")) ? path.join(f.dir, "witness.wtns") : null;
if (wtnsFile) {
  const w = new Uint8Array(fs.readFileSync(wtnsFile));
  const W = L.parseWtns(w);
  const meta = readJson(f.meta);
  check("wtns parsed: n8 = 32", W.n8 === 32);
  check("wtns parsed: witness count = nVars", W.nWitness === meta.nVars, `${W.nWitness} vs ${meta.nVars}`);
  check("witness[0] = 1", toBig(w, W.offset) === 1n);
  const bad = L.corruptWitness(w, 2);
  let diff = 0;
  for (let i = 0; i < w.length; i++) if (w[i] !== bad[i]) diff++;
  check("corruptWitness changes exactly one byte", diff === 1);
  const t = L.pickTargets(w, { offset: W.offset, count: W.nWitness, first: 2, max: 64 });
  check("pickTargets finds high-entropy witness values", t.length > 0, `${t.length} picked`);
  const s = L.scanForTargets(w.slice().buffer, t);
  check("scanForTargets finds every target in the witness file itself", s.distinct === t.length, `${s.distinct}/${t.length}`);
  const z = L.scanForTargets(new ArrayBuffer(1 << 20), t);
  check("scanForTargets finds nothing in zeroed memory", z.distinct === 0);
} else {
  console.log(`  (no ${circuit}/witness.wtns; witness checks skipped)`);
}

// zkey H section
const zk = new Uint8Array(fs.readFileSync(f.zkey));
const H = L.zkeySection(zk, 9);
check("zkey H section is a whole number of G1 points", H.byteLength % 64 === 0, `${H.byteLength / 64} points`);

// scalar classes
const n = 1000;
const fixed = L.makeScalars("random", n);
for (const cls of L.SCALAR_CLASSES) {
  const s = L.makeScalars(cls, n, fixed);
  let maxv = 0n, zeros = 0;
  for (let i = 0; i < n; i++) { const v = toBig(s, i * 32); if (v > maxv) maxv = v; if (v === 0n) zeros++; }
  const expect = { random: maxv < R && zeros < 5, fixed: maxv < R && s.every((x, i) => x === fixed[i]), sparse: zeros > 800 && zeros < 980,
    binary: maxv === 1n, small: maxv < 2n ** 32n && maxv > 0n, equal: zeros === 0 && s.subarray(0, 32).every((x, i) => x === s[32 + i]), zero: zeros === n }[cls];
  check(`scalar class ${cls.padEnd(6)} has the intended shape`, expect, `max < 2^${maxv.toString(2).length}, zeros ${zeros}`);
}

// input classes
const input = readJson(f.input);
const rnd = L.makeInput("random", input);
check("random input has the same keys as input.json", JSON.stringify(Object.keys(rnd)) === JSON.stringify(Object.keys(input)));
check("random input differs from input.json", JSON.stringify(rnd) !== JSON.stringify(input));
console.log(ok ? "SELFTEST PASSED" : "SELFTEST FAILED");
process.exit(ok ? 0 : 1);
