#!/usr/bin/env python3
"""Security evaluation: tables and figures.

    python analysis/analyze_security.py
    BROWSER=firefox python analysis/analyze_security.py     # the Firefox runs

Reads   results/raw/security_checks.jsonl   correctness / zero-knowledge checks  (runner/security_check.mjs)
        results/raw/security_memory.jsonl   memory residue after a proof         (runner/security_check.mjs)
        results/raw/sc_msm.jsonl            MSM timing on scalar classes          (runner/sidechannel.mjs --level msm)
        results/raw/sc_prove.jsonl          whole-proof timing, input classes     (runner/sidechannel.mjs --level prove)
        results/raw/security_overhead.jsonl ALL vs ALL-Z (zero-on-free) timing    (scripts/run_security.sh overhead)
        results/raw/security_deploy.jsonl   deployment settings                   (runner/deploy_check.mjs)
        results/raw/security_fix.jsonl      ALL vs ALL-S (capped-retry fix) timing (scripts/run_security.sh fix-cost)
        results/security_equal_dose_k*.csv  native: repeated-scalar share vs time  (scripts/run_security.sh fix-dose)
Writes  results/summary/security/*.csv and results/figures/security/F13..F16

Timing leakage test (TVLA style, as used for side-channel evaluation of crypto code):
  Welch's t between two classes of secret input; |t| > 4.5 means the difference is
  detectable with high confidence. An A/A control (the same class split in two halves,
  alternating in run order) shows the false-positive level of the setup.
  Detectable is not the same as exploitable: the effect size (difference in ms and %)
  is reported next to every t value, and compared with stock SnarkJS.
"""
from pathlib import Path
import json
import math
import os

import numpy as np
import pandas as pd
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

try:
    from scipy import stats
except ImportError:  # p-values fall back to the normal approximation
    stats = None

ROOT = Path(__file__).resolve().parents[1]
# BROWSER=firefox: reads results/raw/firefox/ and writes results/summary/firefox/security/ and
# results/figures/firefox/security/ (the Chrome outputs are never overwritten).
BR = os.environ.get("BROWSER", "chrome").lower()
RAW = ROOT / "results/raw" if BR == "chrome" else ROOT / "results/raw" / BR
OUT = ROOT / "results/summary/security" if BR == "chrome" else ROOT / "results/summary" / BR / "security"
FIGS = ROOT / "results/figures/security" if BR == "chrome" else ROOT / "results/figures" / BR / "security"
OUT.mkdir(parents=True, exist_ok=True)
FIGS.mkdir(parents=True, exist_ok=True)
RNG = np.random.default_rng(42)
N_BOOT = 10_000
TVLA = 4.5
INK, INK2, GRID = "#0b0b0b", "#52514e", "#e4e3df"
ALGO_COLOR = {"snarkjs": "#9b9a96", "ark": "#e87ba4", "ba": "#8e2a8c", "glv": "#5b1a6e", "ba-safe": "#1baf7a", "glv-safe": "#0d6b49"}
ALGO_NAME = {"snarkjs": "SnarkJS (B1)", "ark": "arkworks (T5.1)", "ba": "batch-affine (T5.3)", "glv": "BA + GLV (T5.4)",
             "ba-safe": "batch-affine, fixed (T5.3S)", "glv-safe": "BA + GLV, fixed (T5.4S)"}
ALGO_ORDER = ["snarkjs", "ark", "ba", "ba-safe", "glv", "glv-safe"]
CFG_COLOR = {"B1": "#9b9a96", "T5.1": "#e87ba4", "T5.3": "#8e2a8c", "T5.3S": "#1baf7a", "T5.4": "#5b1a6e", "ALL": "#2a78d6",
             "ALL-S": "#0d6b49", "ALL-W": "#123f7a", "ALL-Z": "#1baf7a"}
CFG_ORDER = ["B1", "T5.1", "T5.3", "T5.3S", "T5.4", "ALL", "ALL-S", "ALL-W", "ALL-Z"]
plt.rcParams.update({
    "font.size": 10, "axes.edgecolor": INK2, "axes.labelcolor": INK, "xtick.color": INK2,
    "ytick.color": INK2, "axes.spines.top": False, "axes.spines.right": False,
    "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.8, "axes.axisbelow": True,
    "legend.frameon": False, "figure.dpi": 110, "savefig.dpi": 200, "savefig.bbox": "tight",
})


def read_jsonl(name):
    f = RAW / name
    if not f.exists():
        return pd.DataFrame()
    rows = [json.loads(line) for line in f.read_text().splitlines() if line.strip()]
    return pd.DataFrame(rows)


def latest(df, keys):
    """Keep only the most recent batch of every group (re-runs replace earlier runs)."""
    if df.empty:
        return df
    last = df.groupby(keys)["batch"].transform("max")
    return df[df["batch"] == last].copy()


def save(df, name):
    df.to_csv(OUT / name, index=False)
    print(f"  table   results/summary/security/{name}  ({len(df)} rows)")


def savefig(fig, name):
    fig.savefig(FIGS / f"{name}.png")
    fig.savefig(FIGS / f"{name}.pdf")
    plt.close(fig)
    print(f"  figure  results/figures/security/{name}.png")


def welch(x, y):
    x, y = np.asarray(x, float), np.asarray(y, float)
    vx, vy = x.var(ddof=1) / len(x), y.var(ddof=1) / len(y)
    t = (x.mean() - y.mean()) / math.sqrt(vx + vy) if vx + vy > 0 else 0.0
    df = (vx + vy) ** 2 / (vx ** 2 / (len(x) - 1) + vy ** 2 / (len(y) - 1)) if vx + vy > 0 else len(x) + len(y) - 2
    if stats is not None:
        p = float(2 * stats.t.sf(abs(t), df))
    else:
        p = float(math.erfc(abs(t) / math.sqrt(2)))
    return t, p


def boot_ratio_ci(x, y):
    """95% bootstrap CI of median(x) / median(y)."""
    x, y = np.asarray(x, float), np.asarray(y, float)
    bx = np.median(RNG.choice(x, (N_BOOT, len(x))), axis=1)
    by = np.median(RNG.choice(y, (N_BOOT, len(y))), axis=1)
    r = bx / by
    return float(np.percentile(r, 2.5)), float(np.percentile(r, 97.5))


def aa_control(df, value, order="order"):
    """Split one class in two halves alternating in run order; return Welch t."""
    d = df.sort_values(order)
    a, b = d[value].values[0::2], d[value].values[1::2]
    if len(a) < 3 or len(b) < 3:
        return float("nan")
    return welch(a, b)[0]


# =============================================================== 1. checks ===
def checks():
    df = read_jsonl("security_checks.jsonl")
    if df.empty:
        print("  (no security_checks.jsonl yet)")
        return
    df = latest(df, ["config", "circuit", "threads"])
    rows = []
    for _, r in df.iterrows():
        if not isinstance(r.get("checks"), list):
            rows.append({"config": r.config, "circuit": r.circuit, "threads": r.threads, "check": "run", "ok": False, "note": r.get("error", "")})
            continue
        for c in r.checks:
            rows.append({"config": r.config, "circuit": r.circuit, "threads": r.threads, "check": c["name"], "ok": c["ok"], "note": c.get("note", "")})
    t = pd.DataFrame(rows)
    save(t, "security_checks.csv")
    s = t.groupby(["circuit", "threads", "config"]).agg(checks=("ok", "size"), passed=("ok", "sum")).reset_index()
    s["all_passed"] = s["checks"] == s["passed"]
    save(s, "security_checks_summary.csv")
    print(f"  checks: {int(s['passed'].sum())}/{int(s['checks'].sum())} passed across {len(s)} configuration runs")


# =============================================================== 2. memory ===
def memory():
    df = read_jsonl("security_memory.jsonl")
    if df.empty:
        print("  (no security_memory.jsonl yet)")
        return
    df = latest(df, ["config", "circuit", "threads"])
    df["found"] = df["distinct"].astype(str) + "/" + df["targets"].astype(str)
    df["share_found"] = df["distinct"] / df["targets"]
    df["mib_scanned"] = (df["bytes"] / 1048576).round(1)
    # On all cores stock SnarkJS computes inside separate Web Workers whose memories this
    # page cannot read, so a zero there is "not measured", not "clean".
    df["note"] = np.where((df["threads"] == "all") & (df["source"] == "snarkjs_engine"),
                          "SnarkJS worker memories not readable on all cores; only the main engine memory scanned", "")
    cols = ["circuit", "threads", "config", "kernel", "source", "family", "found", "share_found", "copies", "mib_scanned", "note"]
    t = df[cols].sort_values(["circuit", "threads", "config", "source", "family"])
    save(t, "memory_residue.csv")

    for (circ, thr), g in t.groupby(["circuit", "threads"]):
        g = g[g["source"].isin(["kernel", "snarkjs_engine"])]
        if g.empty:
            continue
        piv = g.pivot_table(index="config", columns=["source", "family"], values="share_found", aggfunc="max").fillna(0)
        order = [c for c in ["B1", "T5.1", "T5.2", "T5.3", "T5.4", "T4.1", "T4.2", "T3.1", "T3.2", "ALL", "ALL-W", "ALL-Z"] if c in piv.index]
        piv = piv.loc[order]
        fig, ax = plt.subplots(figsize=(max(6, 0.6 * len(order) + 3), 3.4))
        cols_ = list(piv.columns)
        w = 0.8 / max(1, len(cols_))
        palette = ["#e87ba4", "#8e2a8c", "#2a78d6", "#9b9a96", "#5a5955", "#1baf7a"]
        for i, col in enumerate(cols_):
            ax.bar(np.arange(len(order)) + (i - (len(cols_) - 1) / 2) * w, 100 * piv[col].values, w,
                   color=palette[i % len(palette)], label=f"{col[0]}: {col[1]}")
        ax.set_xticks(range(len(order)), order)
        ax.set_ylabel("sampled secret values\nstill in memory (%)")
        ax.set_ylim(0, 105)
        ax.set_title(f"Secret data left in WASM memory after one proof ({circ}, threads={thr})", fontsize=10, loc="left")
        ax.legend(fontsize=8, ncol=3, loc="upper left", bbox_to_anchor=(0, -0.12))
        savefig(fig, f"F15_memory_residue_{circ}_t{thr}")


# ============================================================ 3. MSM timing ===
def sc_msm():
    df = read_jsonl("sc_msm.jsonl")
    if df.empty:
        print("  (no sc_msm.jsonl yet)")
        return
    # latest run of each algorithm (the fix run adds ba-safe / glv-safe beside the earlier ones)
    df = latest(df, ["circuit", "n", "algo"])
    rows = []
    for (circ, n), g in df.groupby(["circuit", "n"]):
        for algo, ga in g.groupby("algo"):
            rnd = ga[ga["cls"] == "random"]["ms"].values
            aa = aa_control(ga[ga["cls"] == "random"], "ms")
            for cls, gc in ga.groupby("cls"):
                x = gc["ms"].values
                t, p = welch(x, rnd) if cls != "random" else (float("nan"), float("nan"))
                lo, hi = boot_ratio_ci(x, rnd) if cls != "random" else (1.0, 1.0)
                rows.append({
                    "circuit": circ, "n_points": n, "algo": algo, "class": cls, "samples": len(x),
                    "median_ms": np.median(x), "iqr_ms": np.percentile(x, 75) - np.percentile(x, 25),
                    "cv": x.std(ddof=1) / x.mean(), "ratio_to_random": np.median(x) / np.median(rnd),
                    "ratio_ci95_lo": lo, "ratio_ci95_hi": hi,
                    "diff_ms": np.median(x) - np.median(rnd), "welch_t": t, "p": p,
                    "detectable": bool(abs(t) > TVLA) if cls != "random" else False, "aa_t_random": aa,
                })
    t = pd.DataFrame(rows)
    save(t, "sc_msm.csv")

    # Does an optimised MSM depend on the secret MORE than SnarkJS does?
    # Compare each class's slowdown/speed-up relative to "random" with SnarkJS's.
    if "snarkjs" in set(t["algo"]):
        ref = t[t["algo"] == "snarkjs"].set_index(["circuit", "n_points", "class"])["ratio_to_random"]
        cmp_rows = []
        for _, r in t[t["algo"] != "snarkjs"].iterrows():
            k = (r.circuit, r.n_points, r["class"])
            if k in ref.index:
                rr = ref.loc[k]
                cmp_rows.append({"circuit": r.circuit, "n_points": r.n_points, "algo": r.algo, "class": r["class"],
                                 "ratio_to_random": r.ratio_to_random, "snarkjs_ratio_to_random": rr,
                                 "log2_spread_vs_snarkjs": abs(math.log2(r.ratio_to_random)) - abs(math.log2(rr))})
        cmp = pd.DataFrame(cmp_rows)
        save(cmp, "sc_msm_vs_snarkjs.csv")
        spread = t.groupby(["circuit", "n_points", "algo"]).apply(
            lambda g: pd.Series({"max_over_min_class_median": g["median_ms"].max() / max(g["median_ms"].min(), 1e-9),
                                 "fixed_vs_random_t": g.loc[g["class"] == "fixed", "welch_t"].iloc[0] if (g["class"] == "fixed").any() else float("nan"),
                                 "aa_t": g["aa_t_random"].iloc[0]}), include_groups=False).reset_index()
        save(spread, "sc_msm_summary.csv")

    for (circ, n), g in t.groupby(["circuit", "n_points"]):
        classes = [c for c in ["random", "fixed", "equal", "sparse", "small", "binary", "zero"] if c in set(g["class"])]
        algos = [a for a in ALGO_ORDER if a in set(g["algo"])]
        raw = df[(df["circuit"] == circ) & (df["n"] == n)]
        fig, ax = plt.subplots(figsize=(1.25 * len(classes) + 2, 3.6))
        w = 0.8 / len(algos)
        for i, a in enumerate(algos):
            med_r = np.median(raw[(raw.algo == a) & (raw.cls == "random")]["ms"])
            for j, c in enumerate(classes):
                y = raw[(raw.algo == a) & (raw.cls == c)]["ms"].values / med_r
                x = j + (i - (len(algos) - 1) / 2) * w + RNG.uniform(-w / 3, w / 3, len(y))
                ax.scatter(x, y, s=5, color=ALGO_COLOR[a], alpha=0.5, lw=0, label=ALGO_NAME[a] if j == 0 else None)
        ax.set_yscale("log")
        ax.axhline(1, color=INK2, lw=0.8, ls="--")
        ax.set_xticks(range(len(classes)), classes)
        ax.set_ylabel("MSM time / median of 'random'")
        ax.set_title(f"MSM time by secret-scalar class ({n} points, 1 thread)", fontsize=10, loc="left")
        ax.legend(fontsize=8, markerscale=3, ncol=2)
        savefig(fig, f"F13_sc_msm_{circ}_n{n}")


# ====================================================== 4. whole-proof timing ===
def sc_prove():
    df = read_jsonl("sc_prove.jsonl")
    if df.empty:
        print("  (no sc_prove.jsonl yet)")
        return
    df = df[df["verified"] == True]  # noqa: E712
    # latest run of each configuration (the fix run re-measures T5.3 and ALL beside T5.3S, ALL-S)
    df = latest(df, ["circuit", "threads", "config"])
    rows = []
    for (circ, thr, cfg), g in df.groupby(["circuit", "threads", "config"]):
        for metric in ["prove_ms", "msm_ms", "fft_ms", "qap_ms"]:
            fx = g[g["cls"] == "fixed"][metric].values
            aa = aa_control(g[g["cls"] == "fixed"], metric)
            for cls, gc in g.groupby("cls"):
                x = gc[metric].values
                t, p = welch(x, fx) if cls != "fixed" else (float("nan"), float("nan"))
                rows.append({"circuit": circ, "threads": thr, "config": cfg, "metric": metric, "class": cls, "samples": len(x),
                             "median_ms": np.median(x), "cv": x.std(ddof=1) / x.mean(),
                             "diff_ms_vs_fixed": np.median(x) - np.median(fx), "diff_pct_vs_fixed": 100 * (np.median(x) / np.median(fx) - 1),
                             "welch_t": t, "p": p, "detectable": bool(abs(t) > TVLA) if cls != "fixed" else False, "aa_t_fixed": aa})
    t = pd.DataFrame(rows)
    save(t, "sc_prove.csv")

    for (circ, thr), g in df.groupby(["circuit", "threads"]):
        cfgs = [c for c in CFG_ORDER if c in set(g["config"])]
        classes = [c for c in ["fixed", "random", "zeros"] if c in set(g["cls"])]
        fig, ax = plt.subplots(figsize=(1.3 * len(cfgs) + 2, 3.4))
        w = 0.8 / len(classes)
        shades = {"fixed": INK2, "random": "#2a78d6", "zeros": "#eda100"}
        for i, cls in enumerate(classes):
            for j, cfg in enumerate(cfgs):
                med_f = np.median(g[(g.config == cfg) & (g.cls == "fixed")]["prove_ms"])
                y = 100 * (g[(g.config == cfg) & (g.cls == cls)]["prove_ms"].values / med_f - 1)
                x = j + (i - (len(classes) - 1) / 2) * w + RNG.uniform(-w / 3, w / 3, len(y))
                ax.scatter(x, y, s=6, color=shades[cls], alpha=0.6, lw=0, label=cls if j == 0 else None)
        ax.axhline(0, color=INK2, lw=0.8, ls="--")
        ax.set_xticks(range(len(cfgs)), cfgs)
        ax.set_ylabel("prove time vs median of\nthe fixed input (%)")
        ax.set_title(f"Whole-proof time: fixed vs other secret inputs ({circ}, threads={thr})", fontsize=10, loc="left")
        ax.legend(fontsize=8, markerscale=3)
        savefig(fig, f"F14_sc_prove_{circ}_t{thr}")


# ========================================================= 5. wipe overhead ===
def overhead(raw="security_overhead.jsonl", other="ALL-Z", table="wipe_overhead.csv", fig_name="F16_wipe_overhead",
             title="Cost of wiping freed kernel memory (95% CI)"):
    df = read_jsonl(raw)
    if df.empty:
        print(f"  (no {raw} yet)")
        return
    df = df[(df["phase"] == "warm") & (df["verified"] == True)]  # noqa: E712
    df = latest(df, ["config", "circuit", "threads"])
    rows = []
    for (circ, thr), g in df.groupby(["circuit", "threads"]):
        a = g[g["config"] == "ALL"]["total_ms"].values
        z = g[g["config"] == other]["total_ms"].values
        if len(a) < 3 or len(z) < 3:
            continue
        lo, hi = boot_ratio_ci(z, a)
        t, p = welch(z, a)
        tag = other.replace("-", "")
        rows.append({"circuit": circ, "threads": thr, "ALL_median_ms": np.median(a), f"{tag}_median_ms": np.median(z),
                     "overhead_pct": 100 * (np.median(z) / np.median(a) - 1), "ratio_ci95_lo": lo, "ratio_ci95_hi": hi,
                     "welch_t": t, "p": p, "runs_ALL": len(a), f"runs_{tag}": len(z)})
    t = pd.DataFrame(rows)
    save(t, table)
    if not t.empty:
        fig, ax = plt.subplots(figsize=(5.5, 3))
        labels = [f"{r.circuit}\nthreads={r.threads}" for r in t.itertuples()]
        ax.bar(range(len(t)), t["overhead_pct"], color="#1baf7a")
        ax.errorbar(range(len(t)), t["overhead_pct"],
                    yerr=[t["overhead_pct"] - 100 * (t["ratio_ci95_lo"] - 1), 100 * (t["ratio_ci95_hi"] - 1) - t["overhead_pct"]],
                    fmt="none", ecolor=INK, capsize=3, lw=1)
        ax.axhline(0, color=INK2, lw=0.8)
        ax.set_xticks(range(len(t)), labels)
        ax.set_ylabel(f"{other} vs ALL (%)")
        ax.set_title(title, fontsize=10, loc="left")
        savefig(fig, fig_name)


# ===================================================== 7. repeated scalars ===
def dose():
    if BR != "chrome":
        print("  (repeated-scalar dose table is native, no browser: see the Chrome output)")
        return
    files = sorted((ROOT / "results").glob("security_equal_dose_k*.csv"))
    if not files:
        print("  (no results/security_equal_dose_k*.csv yet)")
        return
    for f in files:
        d = pd.read_csv(f)
        k = int(math.log2(d["n"].iloc[0]))
        piv = d.pivot_table(index="share_pct", columns="algo", values="ms")
        for a in [c for c in piv.columns if c != "ark"]:
            piv[f"{a}_vs_ark"] = piv[a] / piv["ark"]
        piv = piv.reset_index()
        save(piv.round(3), f"equal_dose_k{k}.csv")
        fig, ax = plt.subplots(figsize=(6.4, 3.6))
        for a in [x for x in ["ba", "glv", "ba-safe", "glv-safe"] if x in d["algo"].unique()]:
            sub = piv[["share_pct", f"{a}_vs_ark"]].dropna()
            ax.plot(sub["share_pct"].replace(0, 0.01), sub[f"{a}_vs_ark"], marker="o", color=ALGO_COLOR[a], label=ALGO_NAME[a],
                    ls="-" if "safe" in a else "--")
        ax.axhline(1, color=INK2, lw=0.8, ls=":")
        ax.set_xscale("log")
        ax.set_yscale("log")
        ax.set_xlabel("share of scalars repeating one large value (%; 0% shown at 0.01)")
        ax.set_ylabel("time / arkworks time")
        ax.set_title(f"Repeated scalars: batch-affine before and after the fix (2^{k} points, native)", fontsize=10, loc="left")
        ax.legend(fontsize=8)
        savefig(fig, f"F17_equal_dose_k{k}")


# ============================================================== 6. deploy ===
def deploy():
    df = read_jsonl("security_deploy.jsonl")
    if df.empty:
        print("  (no security_deploy.jsonl yet)")
        return
    df = latest(df, ["circuit", "isolated", "wide_flag"])
    rows = []
    for _, r in df.iterrows():
        row = {"isolated": r.isolated, "wide_flag": r.wide_flag, "picked": r.picked,
               "fallback_reasons": "; ".join(r.reasons), "fallback_proof_verifies": r.fallback_proof_verifies}
        for a in r.attempts:
            row[f"loads_{a['build']}"] = a["loaded"]
        rows.append(row)
    save(pd.DataFrame(rows), "deployment.csv")


if __name__ == "__main__":
    print(f"Security evaluation ({BR})")
    checks()
    memory()
    sc_msm()
    sc_prove()
    overhead()
    overhead(raw="security_fix.jsonl", other="ALL-S", table="fix_cost.csv", fig_name="F18_fix_cost",
             title="Cost of the capped-retry fix: ALL-S vs ALL (95% CI)")
    dose()
    deploy()
