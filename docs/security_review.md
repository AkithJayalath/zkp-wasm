# Security evaluation of the optimised prover

What changes for security when SnarkJS's QAP, NTT and MSM stages are replaced by the Rust
kernels (T3.x, T4.x, T5.x, ALL, ALL-W)? This file is the reasoning and code review. The
experiments are in `runner/security_check.mjs`, `runner/sidechannel.mjs` and
`runner/deploy_check.mjs`, and the results in `results/summary/security/`.

## 1. Threat model

- **The secret** is the witness: the private inputs and every internal wire value. The proof,
  public signals, proving key and verification key are public.
- **The prover** runs in the user's browser on the user's machine. The verifier is unchanged.
- **Attacker A1 (dishonest prover)** tries to make a false statement verify.
- **Attacker A2 (proof observer)** sees proofs and wants to learn the witness from them.
- **Attacker A3 (timing observer)** sees how long proving takes, for example a server that
  receives proofs, or a script that measures the time until the proof arrives.
- **Attacker A4 (later memory access)** can read the page's memory after the proof, for example
  through a later script injection or a malicious extension.
- **Out of scope:** power, electromagnetic and fault attacks, cache attacks from another
  process, and a compromised browser or OS. These need physical access or local code
  execution, which already gives full access to the secret.

## 2. Properties and why they hold

| Property | Attacker | Argument | Evidence |
|---|---|---|---|
| Soundness | A1 | It is a property of the verifier and the setup, which are unchanged. A different prover cannot make a false statement verify. | Same `vkey.json` and verifier. Corrupted witnesses are rejected exactly as by stock SnarkJS (`security_check`, invalid-witness checks). |
| Completeness | none | The kernels compute the same values as SnarkJS. | Byte-identical QAP/NTT outputs and equal MSM points (`chrome_check`, 90/90). With r and s fixed, the whole proof is byte-identical to stock SnarkJS (`security_check`, fixed r,s). |
| Zero-knowledge | A2 | It relies on the random blinding values r and s. They are drawn by SnarkJS (`curve.Fr.random()`, ChaCha seeded from `crypto.getRandomValues`) and added in the finalisation step, outside every kernel. | Code: `node_modules/snarkjs/src/groth16_prove.js.orig` lines 103–104; the instrumentation does not touch them. Two proofs of the same witness always differ (`security_check`, randomness check). |
| Security level | A1, A2 | Same curve (BN254), same parameters and same trusted setup. GLV and batch-affine compute the same group element by a different route. | Same zkey. Unit tests: every MSM algorithm equals arkworks on random, edge-case and adversarial scalars (`cargo test`). |
| Timing leakage | A3 | Section 3. | `sidechannel` (MSM level and whole proof) |
| Memory residue | A4 | Section 4. | `security_check` memory scan, ALL-Z |
| Memory safety | all | The kernels are Rust, run inside the same WASM sandbox as SnarkJS, and get no new capability. The only `unsafe` code is the zero-on-free allocator (about 20 lines). | `grep -rn unsafe kernels/src`, `cargo audit` |

## 3. Timing: where the code depends on secret values

The MSM scalars are witness values (A, B1, B2, C MSMs) or derived from them (H MSM). Any
branch or memory access that depends on a scalar can make proving time depend on the secret.

| Stage | Code | Data-dependent behaviour |
|---|---|---|
| S5, B1 | ffjavascript `multiExpAffine` (bucket method) | Bucket index taken from scalar bits (memory access); zero digits do no work. Expected, not reviewed line by line. |
| S5, T5.1 / T5.2 | arkworks `msm_bigint` (signed-digit Pippenger) | Same kind: bucket index = digit, zero digits skipped. |
| S5, T5.3 | `kernels/src/msm_ba.rs` | (1) `d == 0` skips the point. (2) A bucket collision inside a batch defers the point to another pass, so the number of passes depends on the digits. (3) A window whose largest digit is small (`used < 4*BATCH`) switches to projective additions. (4) Doubling and inverse cases in `flush` (`q.x != p.x`). (5) Bucket memory access indexed by digit. |
| S5, T5.4 | `msm_ba.rs`, `msm_ba_glv` | Everything in T5.3, plus: the number of windows comes from the largest bit length of the split halves (`maxbits`), so it depends on the scalars; sign of each half selects P or -P. |
| S4, T4.x | `coset_eval` (arkworks radix-2 FFT) | Control flow fixed by the domain size (public). Only field arithmetic touches values. Field multiply has a value-dependent final subtraction, as in SnarkJS's field code. |
| S3, T3.x | `build_abc`, `join_abc` | Loops and the T3.2 counting sort follow the coefficient layout from the proving key (public). Values only enter field operations. |
| Threads | rayon pool | Scheduling varies from run to run (noise), but not with the data. |
| ALL-W | wide-arithmetic builds | Same code and control flow, with one instruction replaced. |

So the bucket-method MSM is variable-time in SnarkJS and in every kernel; none of them is
designed to be constant-time. The question the experiment answers is **whether the new MSM
algorithms depend on the secret more than stock SnarkJS does**:

- **MSM level** (`--level msm`): the same bases (the zkey's H points), with seven classes of
  scalars: random, fixed, sparse, binary, small, equal and zero. Run on SnarkJS, T5.1, T5.3
  and T5.4, all interleaved in random order on 1 thread.
  - Fixed-vs-random (TVLA) tests whether the *values* of full-size scalars leak.
  - The other classes measure how much the *shape* of the witness (how many zeros, how
    large the values are) changes the time.
  - An A/A split of the random class gives the false-positive level.
- **Whole proof** (`--level prove`): real circuits with fixed vs random (and, for SHA-256, all-zero)
  inputs, comparing B1, T5.1, T5.3, T5.4 and ALL. All are interleaved, and every proof is verified.

### Finding and fix: repeated scalars make batch-affine quadratic

The timing evaluation found one behaviour that stock SnarkJS and arkworks do not have. A
batch may hold only one addition per bucket (the batch shares one inversion), so a point
whose bucket is already waiting is retried in the next pass. When many scalars repeat one
large value, every point targets the same bucket in a window, each pass places one
point, and each pass re-scans the waiting list: the window becomes O(n^2). Natively at
2^16 points, the slowdown against arkworks is 2.1x at 5% repeats, 20x at 20%, 121x at 50%
and 220x at 100% (`results/summary/security/equal_dose_k16.csv`). The small-window fallback
(`used < 4*BATCH`) hid it for T5.3 at 2^14 points; GLV doubles the points and hit it there.

**Fix (T5.3S, T5.4S, ALL-S, ALL-SW, ALL-SZ):** cap the retry passes at `MAX_RETRY = 2`.
Points still waiting go into a per-bucket projective total (ordinary mixed additions, no
one-per-batch rule), which `reduce_with` adds in. The window is O(n) again for any input,
and normal inputs never reach the cap, so they take exactly the T5.3 path. The unfixed
algorithms keep their measured code, so the RQ3/RQ4 results are unchanged.

## 4. Memory residue

WASM memory is not cleared when a buffer is freed. After a proof, a scan of every WASM memory
in the page (the kernel's, SnarkJS's single-thread engine and the circom witness calculator)
looks for 128 sampled private witness values, 128 QAP values (A) and 128 H scalars:

- **Stock SnarkJS** leaves witness and H-scalar values in its engine memory.
- **The kernels** leave copies in the kernel's memory: the glue's input copies, our buffers
  and arkworks temporaries.
- **ALL-Z** is ALL built with the `wipe` feature (`kernels/src/wipe_alloc.rs`). This global
  allocator zeroes every heap block before it is freed, which removes the kernel residue. Its
  cost is measured against ALL (`run_security.sh overhead`).
- **Not covered:**
  - The shadow stack (a few locals).
  - The JavaScript heap, which SnarkJS uses for the witness and the QAP vectors in every configuration.
  - SnarkJS's worker memories on all cores, which the page cannot read.

## 5. Deployment requirements

- **Thread pool (T4.2, T3.2, ALL).** Needs `SharedArrayBuffer`, so the page must be
  cross-origin isolated (`Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`).
  - Isolation came after Spectre and makes the page *more* isolated from other origins.
  - It also restricts which third-party resources the page can embed.
  - `pickBuild()` falls back to a single-threaded build when the page is not isolated.
- **Wide arithmetic (ALL-W).** Needs a browser flag today. Users should not be asked to
  enable experimental flags, so ALL is the deployable configuration. `pickBuild()` checks the
  build with `WebAssembly.validate` and falls back.
- **Supply chain.**
  - New Rust dependencies: arkworks 0.5, rayon, wasm-bindgen, wasm-bindgen-rayon and num-bigint.
  - Check them with `cargo audit` and `npm audit --omit=dev`.

## 6. Limitations

- One machine and one browser.
- Timing is measured from inside the page, which is the best case for an attacker; a remote
  observer sees much more noise.
- Detectable (|t| > 4.5) does not mean exploitable.
- Microarchitectural attacks are out of scope.
- Memory scanning samples 128 values per family, so it shows that residue is present, but
  cannot prove it is absent everywhere.
