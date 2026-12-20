//! Security evaluation: MSM time when a share of the scalars repeat one large value.
//! Compares arkworks (T5.1), batch-affine (T5.3), hardened batch-affine (T5.3S) and the
//! GLV pair (T5.4, T5.4S).  cargo run --release --example equal_dose [log2 n]
//! Prints CSV: n,share_pct,algo,ms
use ark_bn254::{Fr, G1Projective};
use ark_ec::{CurveGroup, VariableBaseMSM};
use ark_ff::{PrimeField, UniformRand};
use ark_std::{rand::Rng, test_rng};
use std::time::Instant;
use zkp_kernels::msm_ba;

fn main() {
    let logn: u32 = std::env::args().nth(1).and_then(|v| v.parse().ok()).unwrap_or(16);
    let skip_slow = std::env::var("SKIP_SLOW").is_ok();
    let mut rng = test_rng();
    let n = 1usize << logn;
    let g = G1Projective::rand(&mut rng);
    let mut acc = g;
    let proj: Vec<G1Projective> = (0..n).map(|_| { acc += g; acc }).collect();
    let bases = G1Projective::normalize_batch(&proj);
    let v = Fr::rand(&mut rng).into_bigint();
    println!("n,share_pct,algo,ms");
    for p in [0.0f64, 0.001, 0.01, 0.05, 0.2, 0.5, 1.0] {
        let ks: Vec<_> = (0..n).map(|_| if rng.gen::<f64>() < p { v } else { Fr::rand(&mut rng).into_bigint() }).collect();
        let want = G1Projective::msm_bigint(&bases, &ks);
        let algos: [(&str, fn(&[_], &[_]) -> G1Projective); 5] = [
            ("ark", |b, k| G1Projective::msm_bigint(b, k)),
            ("ba", msm_ba::msm_ba),
            ("ba-safe", msm_ba::msm_ba_safe),
            ("glv", msm_ba::msm_ba_glv),
            ("glv-safe", msm_ba::msm_ba_glv_safe),
        ];
        for (name, f) in algos {
            // the unfixed algorithms take minutes at high shares; SKIP_SLOW leaves them out
            if skip_slow && p >= 0.2 && (name == "ba" || name == "glv") { continue; }
            let t = Instant::now();
            let r = f(&bases, &ks);
            let ms = t.elapsed().as_secs_f64() * 1e3;
            assert_eq!(r, want, "{name} wrong at {p}");
            println!("{n},{},{name},{ms:.1}", p * 100.0);
        }
    }
}
