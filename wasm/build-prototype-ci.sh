#!/usr/bin/env bash
# Build the WASM sparse solver prototype with the symbolic-reuse ABI on a Linux
# CI runner (emsdk installed by mymindstorm/setup-emsdk). Mirrors
# wasm/build-symbolic-prototype.ps1 but without Windows/cmd dependencies.
#
# Output: wasm/proto/dist/sparse_solver.mjs + sparse_solver.wasm
# It never touches wasm/dist or wasm/PINS.json.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
python3 - "$root" <<'PY'
import json
import os
import shlex
import subprocess
import sys

root = sys.argv[1]
pins = json.load(open(os.path.join(root, "wasm", "PINS.json"), encoding="utf-8"))
src = os.path.join(root, pins["build"]["source"])
eigen = os.path.join(root, "wasm", "third_party", "eigen")
out = os.path.join(root, "wasm", "proto", "dist", "sparse_solver.mjs")
os.makedirs(os.path.dirname(out), exist_ok=True)

new_exports = "_slu_analyze_c,_slu_factor_c,_slu_pattern_n_c,_slu_pattern_nnz_c"
flags = []
for flag in pins["build"]["flags"]:
    if flag.startswith("-sEXPORTED_FUNCTIONS="):
        flag = flag + "," + new_exports
    flags.append(flag)

cmd = ["em++", src, "-I", eigen, *flags, "-o", out]
print("build:", " ".join(shlex.quote(part) for part in cmd), flush=True)
subprocess.run(cmd, check=True)

for name in ("sparse_solver.mjs", "sparse_solver.wasm"):
    path = os.path.join(os.path.dirname(out), name)
    if not os.path.isfile(path):
        raise SystemExit(f"missing artifact: {path}")
    print(f"artifact: {name} {os.path.getsize(path)} bytes", flush=True)
PY

node --input-type=module -e "const m = await import('file://' + process.argv[1]); console.log('module load ok, exports:', ['default'].filter(k => k in m).join(','))" "$root/wasm/proto/dist/sparse_solver.mjs" || true
