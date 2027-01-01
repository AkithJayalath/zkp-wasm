#!/usr/bin/env python3
"""Cross-browser comparison: Chrome vs Firefox, for every experiment of the project.

Run the per-browser analyses first, so the summary tables are current:
    python analysis/analyze.py;           python analysis/analyze.py c2_
    python analysis/analyze_rq34.py;      python analysis/analyze_rq34.py c2_
    python analysis/analyze_security.py
    BROWSER=firefox python analysis/analyze.py;      BROWSER=firefox python analysis/analyze.py c2_
    BROWSER=firefox python analysis/analyze_rq34.py; BROWSER=firefox python analysis/analyze_rq34.py c2_
    BROWSER=firefox python analysis/analyze_security.py
then
    python analysis/analyze_browsers.py

Reads   results/summary/...            Chrome tables      (rq1_overhead, rq2_stages, rq3/rq4_speedup, security/)
        results/summary/firefox/...    Firefox tables     (same names)
        results/raw/chrome.jsonl, results/raw/firefox/firefox.jsonl   B1 runs, for the Firefox/Chrome ratio CI
        results/raw/browsers_chrome_now.jsonl   Chrome re-run in the Firefox week (scripts/run_firefox.sh chrome-now)
Writes  results/summary/browsers/*.csv and results/figures/browsers/F19..F21

Questions answered:
  RQ1  Is the browser-vs-native overhead similar in both browsers?       browsers_rq1_overhead*.csv, F19
  RQ2  Is the same stage (S5 MSM) responsible in both?                   browsers_rq2_stages*.csv, F21
  RQ3/4 Do the techniques give the same speed-ups in both?               browsers_rq34_speedup*.csv, F20
        and do they rank the same way? (Spearman rank correlation)       browsers_rank_agreement.csv
  Security: do the checks, memory and timing results hold in both?      browsers_security.csv
  Drift: is Chrome today still where it was in the original runs?        browsers_chrome_now.csv
Same statistics as the other scripts: latest batch, warm runs with a verified proof,
medians with 95% bootstrap confidence intervals.
"""
from pathlib import Path
import json

import numpy as np
import pandas as pd
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

try:
    from scipy.stats import spearmanr
except ImportError:
    spearmanr = None

ROOT = Path(__file__).resolve().parents[1]
SUM = ROOT / "results/summary"
RAW = ROOT / "results/raw"
OUT = SUM / "browsers"
FIGS = ROOT / "results/figures/browsers"
OUT.mkdir(parents=True, exist_ok=True)
FIGS.mkdir(parents=True, exist_ok=True)
BROWSERS = ["chrome", "firefox"]
NAME = {"chrome": "Chrome", "firefox": "Firefox"}
COLOR = {"chrome": "#1baf7a", "firefox": "#7048e8"}
THREAD_LABEL = {"1": "1 thread", "all": "all cores"}
RNG = np.random.default_rng(42)
N_BOOT = 10_000
TVLA = 4.5
INK, INK2, GRID = "#0b0b0b", "#52514e", "#e4e3df"
plt.rcParams.update({
    "font.size": 10, "axes.edgecolor": INK2, "axes.labelcolor": INK, "xtick.color": INK2,
    "ytick.color": INK2, "axes.spines.top": False, "axes.spines.right": False,
    "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.8, "axes.axisbelow": True,
    "legend.frameon": False, "figure.dpi": 110, "savefig.dpi": 200, "savefig.bbox": "tight",
})


# ---------------------------------------------------------------- helpers ---
def summary_dir(br, family="c1"):
    d = SUM if br == "chrome" else SUM / br
    return d if family == "c1" else d / family


def read_csv(path):
    try:
        return pd.read_csv(path) if path.exists() else pd.DataFrame()
    except pd.errors.EmptyDataError:   # a table with no rows (e.g. no RQ3 runs for C2)
        return pd.DataFrame()


def read_jsonl(path):
    if not path.exists():
        return pd.DataFrame()
    return pd.DataFrame([json.loads(x) for x in path.read_text().splitlines() if x.strip()])


def boot_median(x):
    x = np.asarray(x, float)
    return np.median(x[RNG.integers(0, len(x), size=(N_BOOT, len(x)))], axis=1)


def ci(s):
    return np.percentile(s, [2.5, 97.5])


def warm_b1(df, prefix):
    """Latest batch per (circuit, threads), warm runs with a verified proof."""
    if df.empty:
        return df
    df = df[df["circuit"].str.startswith(prefix)].copy()
    if "config" in df:
        df = df[df["config"].isna() | (df["config"] == "B1")]
    df["threads"] = df["threads"].astype(str)
    df = df[df["batch"] == df.groupby(["circuit", "threads"])["batch"].transform("max")]
    return df[(df["phase"] == "warm") & (df["verified"] == True)]  # noqa: E712


def save(df, name):
    p = OUT / name
    df.to_csv(p, index=False)
    print(f"  table   {p.relative_to(ROOT)}  ({len(df)} rows)")


def savefig(fig, name):
    fig.savefig(FIGS / f"{name}.png")
    fig.savefig(FIGS / f"{name}.pdf")
    plt.close(fig)
    print(f"  figure  results/figures/browsers/{name}.png")


def missing(what, br):
    print(f"  (no {NAME[br]} {what} yet: run the {NAME[br]} analysis first)")


# ===================================================================== RQ1 ===
def rq1(family="c1"):
    prefix = family + "_"
    parts = []
    for br in BROWSERS:
        ov = read_csv(summary_dir(br, family) / "rq1_overhead.csv")
        if ov.empty:
            missing(f"{family} rq1_overhead.csv", br)
            continue
        ov = ov[(ov.metric == "total_ms") & (ov.comparison == f"{br}/native")]
        parts.append(ov[["k", "threads", "median_b_ms", "median_a_ms", "ratio", "ci95_lo", "ci95_hi"]].rename(columns={
            "median_b_ms": "native_ms", "median_a_ms": f"{br}_ms", "ratio": f"{br}_over_native",
            "ci95_lo": f"{br}_ci95_lo", "ci95_hi": f"{br}_ci95_hi"}))
    if len(parts) < 2:
        return pd.DataFrame()
    t = parts[0].merge(parts[1].drop(columns="native_ms"), on=["k", "threads"], how="outer")
    t["threads"] = t["threads"].astype(str)
    # Firefox / Chrome, stock SnarkJS, from the raw runs (bootstrap CI)
    c = warm_b1(read_jsonl(RAW / "chrome.jsonl"), prefix)
    f = warm_b1(read_jsonl(RAW / "firefox" / "firefox.jsonl"), prefix)
    rows = []
    for _, r in t.iterrows():
        xc = c[(c.k == r.k) & (c.threads == r.threads)]["total_ms"].to_numpy() if not c.empty else []
        xf = f[(f.k == r.k) & (f.threads == r.threads)]["total_ms"].to_numpy() if not f.empty else []
        if len(xc) and len(xf):
            lo, hi = ci(boot_median(xf) / boot_median(xc))
            rows.append({"firefox_over_chrome": np.median(xf) / np.median(xc), "ff_vs_ch_ci95_lo": lo, "ff_vs_ch_ci95_hi": hi})
        else:
            rows.append({"firefox_over_chrome": r.get("firefox_ms", np.nan) / r.get("chrome_ms", np.nan),
                         "ff_vs_ch_ci95_lo": np.nan, "ff_vs_ch_ci95_hi": np.nan})
    t = pd.concat([t.reset_index(drop=True), pd.DataFrame(rows)], axis=1).sort_values(["threads", "k"])
    save(t, f"browsers_rq1_overhead{'' if family == 'c1' else '_' + family}.csv")
    return t


def fig_rq1(t):
    if t.empty:
        return
    fig, axes = plt.subplots(1, 2, figsize=(10, 3.8), sharey=True)
    for ax, th in zip(axes, ["1", "all"]):
        g = t[t.threads == th].sort_values("k")
        for br in BROWSERS:
            y = g[f"{br}_over_native"]
            err = [y - g[f"{br}_ci95_lo"], g[f"{br}_ci95_hi"] - y]
            ax.errorbar(2 ** g.k, y, yerr=err, marker="o", markersize=5, linewidth=2, capsize=3, color=COLOR[br], label=NAME[br])
        ax.set_xscale("log", base=2)
        ax.set_xlabel("FFT domain size")
        ax.set_title(THREAD_LABEL[th], loc="left", color=INK)
        ax.axhline(1, color=INK2, linewidth=0.8)
    axes[0].set_ylabel("browser time ÷ native time")
    axes[0].legend()
    fig.suptitle("RQ1 in both browsers · overhead of stock SnarkJS vs Rapidsnark (95% CI)", x=0.01, y=1.03, ha="left", fontweight="bold", color=INK)
    savefig(fig, "F19_browsers_overhead")


# ===================================================================== RQ2 ===
def rq2(family="c1"):
    parts = []
    for br in BROWSERS:
        st = read_csv(summary_dir(br, family) / "rq2_stages.csv")
        if st.empty:
            missing(f"{family} rq2_stages.csv", br)
            continue
        st = st[st["compare"] == f"{br} vs native"]
        parts.append(st[["k", "threads", "stage", "native_ms", f"{br}_ms", "ratio", "added_ms", "share_of_added"]].rename(columns={
            "ratio": f"{br}_over_native", "added_ms": f"{br}_added_ms", "share_of_added": f"{br}_share_of_added"}))
    if len(parts) < 2:
        return pd.DataFrame()
    t = parts[0].merge(parts[1].drop(columns="native_ms"), on=["k", "threads", "stage"], how="outer")
    t["threads"] = t["threads"].astype(str)
    save(t, f"browsers_rq2_stages{'' if family == 'c1' else '_' + family}.csv")
    return t


def fig_rq2(t):
    if t.empty:
        return
    k = int(t.k.max())
    fig, axes = plt.subplots(1, 2, figsize=(10, 3.8), sharey=True)
    for ax, th in zip(axes, ["1", "all"]):
        g = t[(t.k == k) & (t.threads == th)]
        x = np.arange(len(g))
        for i, br in enumerate(BROWSERS):
            ax.bar(x + (i - 0.5) * 0.38, g[f"{br}_over_native"], width=0.38, color=COLOR[br], label=NAME[br])
        ax.set_xticks(x, [s.split(" ", 1)[0] for s in g.stage])
        ax.axhline(1, color=INK2, linewidth=0.8)
        ax.set_title(f"{THREAD_LABEL[th]} · 2^{k}", loc="left", color=INK)
    axes[0].set_ylabel("browser stage time ÷ native")
    axes[0].legend()
    fig.suptitle("RQ2 in both browsers · per-stage overhead vs Rapidsnark", x=0.01, y=1.03, ha="left", fontweight="bold", color=INK)
    savefig(fig, f"F21_browsers_stage_overhead_k{k}")


# =================================================================== RQ3/4 ===
def rq34(family="c1"):
    parts = []
    for br in BROWSERS:
        frames = [read_csv(summary_dir(br, family) / f"{n}_speedup.csv") for n in ("rq3", "rq4")]
        sp = pd.concat([f for f in frames if not f.empty], ignore_index=True) if any(not f.empty for f in frames) else pd.DataFrame()
        if sp.empty:
            missing(f"{family} rq3/rq4_speedup.csv", br)
            continue
        cols = {"b1_ms": f"{br}_b1_ms", "opt_ms": f"{br}_opt_ms", "speedup": f"{br}_speedup",
                "ci95_lo": f"{br}_ci95_lo", "ci95_hi": f"{br}_ci95_hi", "gap_closure_G": f"{br}_G"}
        keep = ["config", "k", "threads", "stage"] + [c for c in cols if c in sp]
        parts.append(sp[keep].rename(columns=cols))
    if len(parts) < 2:
        return pd.DataFrame()
    t = parts[0].merge(parts[1], on=["config", "k", "threads", "stage"], how="outer")
    t["threads"] = t["threads"].astype(str)
    t["firefox_minus_chrome"] = t["firefox_speedup"] - t["chrome_speedup"]
    # a technique "transfers" if both browsers show a gain (CI above 1) or neither does
    t["same_verdict"] = (t["chrome_ci95_lo"] > 1) == (t["firefox_ci95_lo"] > 1)
    save(t, f"browsers_rq34_speedup{'' if family == 'c1' else '_' + family}.csv")
    return t


def rank_agreement(t):
    """Do the techniques rank the same in both browsers? Spearman rho over configurations."""
    if t.empty or spearmanr is None:
        return pd.DataFrame()
    rows = []
    for (k, th, stage), g in t.dropna(subset=["chrome_speedup", "firefox_speedup"]).groupby(["k", "threads", "stage"]):
        if len(g) >= 4:
            rho, p = spearmanr(g.chrome_speedup, g.firefox_speedup)
            rows.append({"k": k, "threads": th, "stage": stage, "configs": len(g), "spearman_rho": rho, "p": p,
                         "best_chrome": g.loc[g.chrome_speedup.idxmax(), "config"],
                         "best_firefox": g.loc[g.firefox_speedup.idxmax(), "config"]})
    r = pd.DataFrame(rows)
    save(r, "browsers_rank_agreement.csv")
    return r


def fig_rq34(t):
    if t.empty:
        return
    e = t[t.stage == "End to end"]
    for k in sorted(e.k.unique())[-2:]:   # the two largest sizes
        fig, axes = plt.subplots(1, 2, figsize=(11, 4.2), sharex=True)
        for ax, th in zip(axes, ["1", "all"]):
            g = e[(e.k == k) & (e.threads == th)].sort_values("config")
            y = np.arange(len(g))
            for i, br in enumerate(BROWSERS):
                v = g[f"{br}_speedup"]
                err = [v - g[f"{br}_ci95_lo"], g[f"{br}_ci95_hi"] - v]
                ax.barh(y + (i - 0.5) * 0.38, v, height=0.38, xerr=err, color=COLOR[br], label=NAME[br], capsize=2)
            ax.set_yticks(y, g.config)
            ax.axvline(1, color=INK2, linewidth=0.8)
            ax.set_title(f"{THREAD_LABEL[th]} · 2^{int(k)}", loc="left", color=INK)
            ax.set_xlabel("end-to-end speed-up vs B1 (same browser)")
        axes[0].legend(loc="lower right")
        fig.suptitle("RQ3/RQ4 in both browsers · speed-up of each technique (95% CI)", x=0.01, y=1.03, ha="left", fontweight="bold", color=INK)
        savefig(fig, f"F20_browsers_speedup_k{int(k)}")


# ================================================================ security ===
def security():
    rows = []
    for br in BROWSERS:
        d = summary_dir(br) / "security"
        add = lambda item, value, note="": rows.append({"browser": br, "item": item, "value": value, "note": note})  # noqa: E731
        ch = read_csv(d / "security_checks_summary.csv")
        if ch.empty:
            missing("security tables", br)
            continue
        add("checks passed", f"{int(ch.passed.sum())}/{int(ch.checks.sum())}", f"{len(ch)} configuration runs")
        add("configurations failing a check", int((~ch.all_passed.astype(bool)).sum()))
        mem = read_csv(d / "memory_residue.csv")
        if not mem.empty:
            m = mem[(mem.circuit == mem.circuit.iloc[0]) & (mem.threads.astype(str) == "1")]
            for cfg in ["B1", "ALL", "ALL-Z", "ALL-SZ"]:
                g = m[m.config == cfg]
                if len(g):
                    worst = g.loc[g.share_found.idxmax()]
                    add(f"memory: most values left, {cfg}", worst.found, f"{worst.source}/{worst.family}")
        msm = read_csv(d / "sc_msm.csv")
        if not msm.empty:
            for algo, g in msm.groupby("algo"):
                fx = g[g["class"] == "fixed"]
                eq = g[g["class"] == "equal"]
                if len(fx):
                    add(f"MSM fixed vs random |t|, {algo}", round(float(fx.welch_t.abs().max()), 2), f"leak if > {TVLA}")
                if len(eq):
                    add(f"MSM equal / random, {algo}", round(float(eq.ratio_to_random.iloc[0]), 2), "time ratio")
        pr = read_csv(d / "sc_prove.csv")
        if not pr.empty:
            p = pr[(pr.metric == "prove_ms") & (pr["class"] == "random")]
            for (circ, cfg), g in p.groupby(["circuit", "config"]):
                add(f"proof fixed vs random |t|, {circ} {cfg}", round(float(g.welch_t.abs().max()), 2), f"leak if > {TVLA}")
        dep = read_csv(d / "deployment.csv")
        for _, r in dep.iterrows():
            add(f"deploy: isolation {'on' if r.isolated else 'off'}, wide {'on' if r.wide_flag else 'off'}",
                f"picks {r.picked}, proof verifies: {r.fallback_proof_verifies}")
        for name, label in [("wipe_overhead.csv", "ALL-Z vs ALL"), ("fix_cost.csv", "ALL-S vs ALL")]:
            o = read_csv(d / name)
            if not o.empty and "overhead_pct" in o:
                add(f"cost, {label} (%)", f"{o.overhead_pct.min():+.2f} to {o.overhead_pct.max():+.2f}", f"{len(o)} size/thread settings")
    t = pd.DataFrame(rows)
    if t.empty:
        return t
    wide = t.pivot_table(index="item", columns="browser", values="value", aggfunc="first").reset_index()
    order = {it: i for i, it in enumerate(dict.fromkeys(t["item"]))}
    wide = wide.sort_values("item", key=lambda s: s.map(order))
    save(wide, "browsers_security.csv")
    return wide


# =================================================================== drift ===
def chrome_now():
    now = read_jsonl(RAW / "browsers_chrome_now.jsonl")
    if now.empty:
        print("  (no browsers_chrome_now.jsonl: run scripts/run_firefox.sh chrome-now for the same-week Chrome check)")
        return pd.DataFrame()
    now["threads"] = now["threads"].astype(str)
    now = now[now["batch"] == now.groupby(["config", "circuit", "threads"])["batch"].transform("max")]
    now = now[(now.phase == "warm") & (now.verified == True)]  # noqa: E712
    old_b1 = warm_b1(read_jsonl(RAW / "chrome.jsonl"), "c1_")
    opt = read_jsonl(RAW / "chrome_opt.jsonl")
    ff_b1 = warm_b1(read_jsonl(RAW / "firefox" / "firefox.jsonl"), "c1_")
    ff_opt = read_jsonl(RAW / "firefox" / "firefox_opt.jsonl")

    def latest_cfg(df, cfg, circ, th):
        if df.empty:
            return np.array([])
        g = df[(df.config == cfg) & (df.circuit == circ) & (df.threads.astype(str) == th)]
        g = g[g.batch == g.batch.max()] if len(g) else g
        return g[(g.phase == "warm") & (g.verified == True)]["total_ms"].to_numpy()  # noqa: E712

    rows = []
    for (cfg, circ, th), g in now.groupby(["config", "circuit", "threads"]):
        x = g.total_ms.to_numpy()
        if cfg == "B1":
            o = old_b1[(old_b1.circuit == circ) & (old_b1.threads == th)]["total_ms"].to_numpy()
            fx = ff_b1[(ff_b1.circuit == circ) & (ff_b1.threads == th)]["total_ms"].to_numpy() if not ff_b1.empty else np.array([])
        else:
            o, fx = latest_cfg(opt, cfg, circ, th), latest_cfg(ff_opt, cfg, circ, th)
        row = {"config": cfg, "circuit": circ, "threads": th, "chrome_now_ms": np.median(x)}
        if len(o):
            lo, hi = ci(boot_median(x) / boot_median(o))
            row.update({"chrome_original_ms": np.median(o), "now_over_original": np.median(x) / np.median(o),
                        "ci95_lo": lo, "ci95_hi": hi, "within_5pct": abs(np.median(x) / np.median(o) - 1) <= 0.05})
        if len(fx):
            lo, hi = ci(boot_median(fx) / boot_median(x))
            row.update({"firefox_ms": np.median(fx), "firefox_over_chrome_now": np.median(fx) / np.median(x),
                        "ff_ci95_lo": lo, "ff_ci95_hi": hi})
        rows.append(row)
    t = pd.DataFrame(rows).sort_values(["config", "circuit", "threads"])
    save(t, "browsers_chrome_now.csv")
    return t


# ==================================================================== main ===
def versions():
    for br, f in [("chrome", RAW / "chrome_opt.jsonl"), ("firefox", RAW / "firefox" / "firefox_opt.jsonl")]:
        d = read_jsonl(f)
        if not d.empty and "browser" in d:
            print(f"  {NAME[br]:8s} {', '.join(sorted(d.browser.dropna().unique()))}")


if __name__ == "__main__":
    print("Cross-browser comparison (Chrome vs Firefox)")
    versions()
    t1 = rq1()
    fig_rq1(t1)
    rq1("c2")
    t2 = rq2()
    fig_rq2(t2)
    t34 = rq34()
    ra = rank_agreement(t34)
    fig_rq34(t34)
    c2 = rq34("c2")
    sec = security()
    chrome_now()

    print("\nHeadlines")
    if not t1.empty:
        for th in ["1", "all"]:
            g = t1[t1.threads == th]
            print(f"  RQ1 {THREAD_LABEL[th]:9s}: Chrome {g.chrome_over_native.min():.2f}-{g.chrome_over_native.max():.2f}x native, "
                  f"Firefox {g.firefox_over_native.min():.2f}-{g.firefox_over_native.max():.2f}x native; "
                  f"Firefox/Chrome {g.firefox_over_chrome.min():.2f}-{g.firefox_over_chrome.max():.2f}")
    if not t2.empty:
        for br in BROWSERS:
            top = t2.loc[t2.groupby(["k", "threads"])[f"{br}_share_of_added"].idxmax()]
            stages = top.stage.value_counts()
            print(f"  RQ2 {NAME[br]:8s}: largest share of the added time is {stages.index[0]} in {stages.iloc[0]}/{len(top)} settings")
    if not t34.empty:
        e = t34[(t34.stage == "End to end") & t34.config.isin(["ALL", "ALL-W"])].sort_values(["config", "threads", "k"])
        for _, r in e.iterrows():
            print(f"  RQ4 {r.config:5s} 2^{int(r.k)} {THREAD_LABEL[r.threads]:9s}: Chrome {r.chrome_speedup:.2f}x, Firefox {r.firefox_speedup:.2f}x")
        same = t34[t34.stage == "End to end"].same_verdict
        print(f"  RQ3/4 same verdict (gain / no gain) in both browsers: {int(same.sum())}/{len(same)} configuration settings")
    if not ra.empty:
        r = ra[ra.stage == "End to end"]
        print(f"  RQ3/4 rank agreement (Spearman rho, end to end): {r.spearman_rho.min():.2f} to {r.spearman_rho.max():.2f}")
    if not sec.empty:
        for _, r in sec[sec["item"].str.startswith(("checks passed", "MSM equal / random, glv"))].iterrows():
            print(f"  Security {r['item']}: Chrome {r.get('chrome', '-')}, Firefox {r.get('firefox', '-')}")
