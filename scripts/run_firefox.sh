#!/usr/bin/env bash
# Cross-browser replication: every browser experiment of the project, repeated in Firefox
# (runbook 2, week 10). Same circuits, sizes, thread settings, run counts and cool-downs as
# Chrome. Native results (Rapidsnark, native kernels) are browser-independent and reused.
#
#   bash scripts/run_firefox.sh install    # download Mozilla's release Firefox into tools/browsers   (~1 min)
#   bash scripts/run_firefox.sh smoke      # does everything load and verify in Firefox?               (~10 min)
#   bash scripts/run_firefox.sh rq1        # B1 (stock SnarkJS), C1 2^12-2^18, 1 + all  [benchmark mode] (~1.5 h)
#   bash scripts/run_firefox.sh rq1-20     # B1 at 2^20                                 [benchmark mode] (~2-3 h)
#   bash scripts/run_firefox.sh rq3        # T5.1-T3.2, 2^12-2^18                       [benchmark mode] (~5-6 h)
#   bash scripts/run_firefox.sh rq3-20     # T5.1-T3.2 at 2^20                          [benchmark mode] (~9-11 h)
#   bash scripts/run_firefox.sh rq4        # ALL, ALL-W, 2^12-2^20                      [benchmark mode] (~3-4 h)
#   bash scripts/run_firefox.sh c2         # generality: B1 + ALL on C2 (SHA-256) 2^16, 2^18 [benchmark mode] (~1 h)
#   bash scripts/run_firefox.sh micro      # per-operation benchmark (plain, wide, simd)  [benchmark mode] (~5 min)
#   bash scripts/run_firefox.sh security   # security evaluation + fix in Firefox        [benchmark mode] (~8-9 h)
#   bash scripts/run_firefox.sh chrome-now # Chrome B1 + ALL at 2^16/2^18 again, same week as Firefox [benchmark mode] (~1 h)
#
# Firefox results: results/raw/firefox/ (Chrome files in results/raw/ are never written).
# The chrome-now step writes results/raw/browsers_chrome_now.jsonl only (RQ3/RQ4 Chrome data untouched).
# Analysis afterwards:
#   BROWSER=firefox python analysis/analyze.py; BROWSER=firefox python analysis/analyze.py c2_
#   BROWSER=firefox python analysis/analyze_rq34.py; BROWSER=firefox python analysis/analyze_rq34.py c2_
#   BROWSER=firefox python analysis/analyze_security.py
#   python analysis/analyze_browsers.py
set -uo pipefail
cd "$(dirname "$0")/.."
source ./config.sh
export BROWSER=firefox

STEP="${1:?give a step: install | smoke | rq1 | rq1-20 | rq3 | rq3-20 | rq4 | c2 | micro | security | chrome-now}"
mkdir -p results/logs
LOG="results/logs/firefox_${STEP}_$(date +%Y%m%d_%H%M%S).log"
FF_VERSION="${FF_VERSION:-stable}"
RQ3_CONFIGS="T5.1 T5.2 T5.3 T5.4 T4.1 T4.2 T3.1 T3.2"

say() { echo "$*" | tee -a "$LOG"; }
ff_path() { node -e "import('./runner/chrome_common.mjs').then(m=>console.log(m.firefoxPath())).catch(e=>{console.error(e.message);process.exit(1)})"; }

case "$STEP" in
  install)
    # Mozilla's official release build (not a snap, not a patched automation build).
    npx --yes @puppeteer/browsers install "firefox@${FF_VERSION}" --path tools/browsers 2>&1 | tee -a "$LOG"
    FF="$(ff_path)" || exit 1
    say "Firefox: $FF"
    "$FF" --version 2>&1 | tee -a "$LOG"
    ;;

  smoke)
    FF="$(ff_path)" || exit 1
    say "Firefox: $FF ($("$FF" --version 2>/dev/null))"
    fail=0
    check() { say "=== $(date +%T) $*"; "$@" 2>&1 | grep -v '^\[firefox\]' | tee -a "$LOG"; [ "${PIPESTATUS[0]}" -eq 0 ] || { fail=1; say "!!! FAILED: $*"; }; }
    # 1. stock SnarkJS proves and verifies (3 runs, small circuit)
    check node runner/chrome_bench.mjs --circuit c1_12 --threads all --runs 3 --warmup 1 --out smoke.jsonl
    # 2. every kernel build gives the same buffers and a valid proof as stock SnarkJS
    for t in 1 all; do
      for c in T5.1 T5.2 T5.3 T5.4 T4.1 T3.1 ALL ALL-W ALL-S ALL-SZ; do check node runner/chrome_check.mjs --circuit c1_12 --config "$c" --threads "$t"; done
    done
    for c in T4.2 T3.2; do check node runner/chrome_check.mjs --circuit c1_12 --config "$c" --threads all; done
    # 3. which builds load, and does the fallback prove (writes the Firefox deployment table)
    check node runner/deploy_check.mjs --circuit c1_12
    if [ "$fail" -eq 0 ]; then say "SMOKE TEST PASSED: Firefox runs every configuration. Next: bench mode on, then rq1."
    else say "SMOKE TEST FAILED: see $LOG before any long run."; exit 1; fi
    ;;

  rq1)    bash scripts/run_rq1.sh firefox 2>&1 | tee -a "$LOG" ;;
  rq1-20) SIZES="20" bash scripts/run_rq1.sh firefox 2>&1 | tee -a "$LOG" ;;
  rq3)    bash scripts/run_rq34.sh $RQ3_CONFIGS 2>&1 | tee -a "$LOG" ;;
  rq3-20) SIZES="20" bash scripts/run_rq34.sh $RQ3_CONFIGS 2>&1 | tee -a "$LOG" ;;
  rq4)    SIZES="12 14 16 18 20" bash scripts/run_rq34.sh ALL ALL-W 2>&1 | tee -a "$LOG" ;;
  c2)
    PREFIX=c2 SIZES="16 18" bash scripts/run_rq1.sh firefox 2>&1 | tee -a "$LOG"
    PREFIX=c2 SIZES="16 18" bash scripts/run_rq34.sh ALL 2>&1 | tee -a "$LOG"
    ;;
  micro)
    say "=== $(date +%T) micro (plain, wide, simd)"
    node runner/chrome_micro.mjs --builds plain,wide,simd --iters "${ITERS:-10000000}" --reps "${REPS:-10}" 2>&1 | grep -v '^\[firefox\]' | tee -a "$LOG"
    ;;
  security)
    # every browser step of weeks 9 and 9b (fix-dose is native and is skipped)
    for s in checks deploy msm prove overhead fix-checks fix-msm fix-prove fix-cost; do
      bash scripts/run_security.sh "$s" 2>&1 | tee -a "$LOG"
      sleep "$COOLDOWN"
    done
    ;;
  chrome-now)
    # Chrome again in the same week as Firefox, so a Chrome-vs-Firefox difference cannot be
    # an OS / driver / Chrome-update difference since the October runs. Own file only.
    export BROWSER=chrome
    jobs=()
    for k in 16 18; do for t in 1 all; do for c in B1 ALL; do jobs+=("$c $k $t"); done; done; done
    mapfile -t jobs < <(printf '%s\n' "${jobs[@]}" | shuf)
    for j in "${jobs[@]}"; do
      read -r c k t <<< "$j"
      say "=== $(date +%T) chrome $c c1_$k threads=$t"
      node runner/chrome_bench.mjs --config "$c" --circuit "c1_$k" --threads "$t" --runs "$(runs_for "$k")" --warmup "$WARMUP" --out browsers_chrome_now.jsonl 2>&1 | grep -v '^\[chrome\]' | tee -a "$LOG"
      sleep "$COOLDOWN"
    done
    ;;
  *) echo "unknown step $STEP"; exit 2 ;;
esac
say "Done $(date +%T) ($STEP). Log: $LOG"
