#!/usr/bin/env bash
# Security evaluation (runbook 2, week 9). Run the steps one at a time or all together.
#
#   bash scripts/run_security.sh checks     # correctness / ZK checks + memory residue  (~20 min)
#   bash scripts/run_security.sh deploy     # isolation / wide-flag settings + fallback  (~2 min)
#   bash scripts/run_security.sh msm        # timing: MSM on scalar classes   [benchmark mode] (~1 h)
#   bash scripts/run_security.sh prove      # timing: whole proof, C1 and C2  [benchmark mode] (~2-3 h)
#   bash scripts/run_security.sh overhead   # ALL vs ALL-Z (memory wiping)    [benchmark mode] (~1 h)
#   bash scripts/run_security.sh all        # everything above, in that order
#
# Settings (environment): SEC_C1 (c1_16) SEC_C2 (c2_16) MSM_N (16384) MSM_SAMPLES (100)
#   PROVE_SAMPLES (50) OVER_SIZES ("16 18"). Logs: results/logs/security_*.log
set -uo pipefail
cd "$(dirname "$0")/.."
source ./config.sh

STEP="${1:?give a step: checks | deploy | msm | prove | overhead | all}"
SEC_C1="${SEC_C1:-c1_16}"; SEC_C2="${SEC_C2:-c2_16}"
MSM_N="${MSM_N:-16384}"; MSM_SAMPLES="${MSM_SAMPLES:-100}"; PROVE_SAMPLES="${PROVE_SAMPLES:-50}"
OVER_SIZES="${OVER_SIZES:-16 18}"
mkdir -p results/logs
LOG="results/logs/security_${STEP}_$(date +%Y%m%d_%H%M%S).log"
run() { echo "=== $(date +%T) $*" | tee -a "$LOG"; "$@" 2>&1 | grep -v '^\[chrome\]' | tee -a "$LOG"; return "${PIPESTATUS[0]}"; }

do_checks() {
  run node scripts/security_selftest.mjs --circuit "$SEC_C1"
  run node runner/security_check.mjs --circuit "$SEC_C1" --threads 1
  run node runner/security_check.mjs --circuit "$SEC_C1" --threads all
  run node runner/security_check.mjs --circuit "$SEC_C2" --threads 1 --configs B1,ALL,ALL-W,ALL-Z
}
do_deploy() { run node runner/deploy_check.mjs --circuit "$SEC_C1"; }
do_msm() { run node runner/sidechannel.mjs --level msm --circuit "$SEC_C1" --n "$MSM_N" --samples "$MSM_SAMPLES"; }
do_prove() {
  run node runner/sidechannel.mjs --level prove --circuit "$SEC_C1" --samples "$PROVE_SAMPLES" --classes fixed,random
  sleep "$COOLDOWN"
  run node runner/sidechannel.mjs --level prove --circuit "$SEC_C2" --samples "$PROVE_SAMPLES" --classes fixed,random,zeros
}
do_overhead() {
  # ALL and ALL-Z back to back in random order, written to their own file so the
  # RQ4 results in chrome_opt.jsonl are not touched.
  local jobs=()
  for k in $OVER_SIZES; do for t in 1 all; do for c in ALL ALL-Z; do jobs+=("$c $k $t"); done; done; done
  mapfile -t jobs < <(printf '%s\n' "${jobs[@]}" | shuf)
  for j in "${jobs[@]}"; do
    read -r c k t <<< "$j"
    run node runner/chrome_bench.mjs --config "$c" --circuit "c1_$k" --threads "$t" --runs "$(runs_for "$k")" --warmup "$WARMUP" --out security_overhead.jsonl
    sleep "$COOLDOWN"
  done
}

case "$STEP" in
  checks) do_checks ;;
  deploy) do_deploy ;;
  msm) do_msm ;;
  prove) do_prove ;;
  overhead) do_overhead ;;
  all) do_checks; do_deploy; do_msm; sleep "$COOLDOWN"; do_prove; sleep "$COOLDOWN"; do_overhead ;;
  *) echo "unknown step $STEP"; exit 2 ;;
esac
echo "Done $(date +%T). Next: python analysis/analyze_security.py" | tee -a "$LOG"
