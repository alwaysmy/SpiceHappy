#!/usr/bin/env python3
"""Self-test for tina_private_convert.py (synthetic data only, no vendor files).

Run:  python selftest.py
Exit: 0 all checks pass, 1 if any check fails.
"""

from __future__ import annotations

import importlib.util
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = HERE / "tina_private_convert.py"

spec = importlib.util.spec_from_file_location("tina_private_convert", TOOL)
tpc = importlib.util.module_from_spec(spec)
sys.modules["tina_private_convert"] = tpc
spec.loader.exec_module(tpc)

RESULTS: list[tuple[str, bool, str]] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    RESULTS.append((name, bool(cond), detail))


# ---------------------------------------------------------------------------
# Synthetic TINA libraries
# ---------------------------------------------------------------------------

TPS_LIB = """* synthetic TI-style TINA library (self-contained Y usage)
.Subckt Comp2InpAnd IN1+ IN1- IN2+ IN2- OUT GND
+ Params: RIN=1E12 DELAY=0 VOUTH=5 VOUTL=0 VTHRES1=0 VHYST1=0 VTHRES2=2.5 VHYST2=0
Y1 In1+ In1- In2+ In2- Out Gnd  _Comp
.Model _Comp COMP_GR_2INP (RIN={RIN} DELAY={DELAY} VOUTH={VOUTH} VOUTL={VOUTL} LOGICFUNC=0
+   VTHRES1={VTHRES1} VHYST1={VHYST1} VTHRES2={VTHRES2} VHYST2={VHYST2}  );
.Ends Comp2InpAnd
.ENDS
"""

MAIN_B_LIB = """* library that depends on the TINA_SMPSM B-class helper
.SUBCKT MODEL_A IN OUT
XU1 IN 0 OUT 0 COMPGNDREF PARAMS: VTHRES=1 VOUTH=5 VOUTL=0
.ENDS MODEL_A
"""

SMPSM_LIB = """* synthetic TINA_SMPSM.lib subset
.SUBCKT CompGndRef INP INM OUT GND
+ PARAMS: VTHRES=0 VOUTH=5 VOUTL=0 RIN=1E30
Y1 INP INM OUT GND _Comp
.MODEL _Comp COMP_GR (VTHRES={VTHRES} VOUTH={VOUTH} VOUTL={VOUTL} RIN={RIN})
.ENDS CompGndRef
.SUBCKT AmpliGndRef INP INM OUT GND
+ PARAMS: GAIN=1000 RIN=1E30 VOUTH=5 VOUTL=0
Y1 INP INM OUT GND _Amp
.MODEL _Amp AMPLI_GR (GAIN={GAIN} RIN={RIN} VOUTH={VOUTH} VOUTL={VOUTL})
.ENDS AmpliGndRef
.SUBCKT VCOBlock INP INM GND OUT
Y1 INP INM GND OUT VCO_
.MODEL VCO_ VCO (CENTFREQ=1E3)
.ENDS VCOBlock
"""

LOGICFUNC_LIB = """** bad LOGICFUNC
.SUBCKT BAD IN1+ IN1- IN2+ IN2- OUT GND
Y1 IN1+ IN1- IN2+ IN2- OUT GND _Comp
.MODEL _Comp COMP_GR_2INP (LOGICFUNC=3 VTHRES1=0 VTHRES2=0)
.ENDS BAD
"""

VSWITCH_LIB = """* VSWITCH model library
.SUBCKT SWMOD A B C D
S1 A B C D SWMOD_1
.MODEL SWMOD_1 VSWITCH (RON=800 ROFF=33MEG VON=2 VOFF=1)
.ENDS SWMOD
"""

VSWITCH_EXPR_LIB = """* parametric VSWITCH thresholds (cannot be translated)
.SUBCKT SWMOD A B C D
S1 A B C D SWMOD_1
.MODEL SWMOD_1 VSWITCH (RON=800 ROFF=33MEG VON={VONV} VOFF=1)
.ENDS SWMOD
"""


def write(tmp: Path, name: str, text: str) -> Path:
    path = tmp / name
    path.write_text(text, encoding="latin1")
    return path


# ---------------------------------------------------------------------------
# Checks
# ---------------------------------------------------------------------------


def main() -> int:
    # -- expression translation ------------------------------------------
    check(
        "IF -> ternary",
        tpc.translate_functions("IF ( V(a) > 1, 5, 0 )", "ngspice")
        == "((V(a) > 1) ? (5) : (0))",
        tpc.translate_functions("IF ( V(a) > 1, 5, 0 )", "ngspice"),
    )
    nested = tpc.translate_functions("IF(a, IF(b, 1, 0), 2)", "ngspice")
    check("nested IF -> nested ternary", nested.count("?") == 2, nested)
    check("pspice dialect keeps IF", tpc.translate_functions("IF(a,1,0)", "pspice") == "IF(a,1,0)")
    limit = tpc._rewrite_limit("LIMIT(x, 20U, -20U)")
    check("LIMIT -> order-insensitive clamp", "min(max(" in limit and "min((20U), (-20U))" in limit,
          limit)
    check("spice number M = milli", tpc.parse_spice_number("850M") == 0.85)
    check("spice number MEG", tpc.parse_spice_number("33MEG") == 33e6)
    check("spice number fraction", abs(tpc.parse_spice_number("166.667K") - 166667) < 1e-6)

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = Path(tmpdir)

        # -- full conversion of a Y-based model (PSpice dialect) ---------
        out, report = tpc.convert_file(
            write(tmp, "main.lib", TPS_LIB), "pspice", None, "reject-file"
        )
        check("Y model converts (status ok)", report.status == "ok", report.status)
        check("Y device replaced by X instance", out is not None and "X_TPC_Y1 In1+ In1- In2+ In2- Out Gnd _TPC_COMP2INP_GND" in out)
        check("private .MODEL removed", out is not None and ".MODEL _Comp COMP_GR_2INP" not in out)
        check("generated equivalent appended", out is not None and ".SUBCKT _TPC_COMP2INP_GND" in out)
        check("pspice dialect keeps IF in equivalent", out is not None and "IF(" in out)
        check("unmodelled DELAY reported as warning",
              any("DELAY" in w for w in report.warnings))

        # -- ngspice dialect of the same model ---------------------------
        out_ng, report_ng = tpc.convert_file(
            write(tmp, "main2.lib", TPS_LIB), "ngspice", None, "reject-file"
        )
        check("ngspice output uses ternary", out_ng is not None and " ? (" in out_ng and "IF(" not in out_ng)
        check("ngspice output strips PARAMS: from X lines",
              out_ng is not None and all("PARAMS:" not in line for line in out_ng.splitlines() if line.startswith("X")))

        # -- B-class helper inlining -------------------------------------
        smpsm = write(tmp, "TINA_SMPSM.lib", SMPSM_LIB)
        out_inline, report_inline = tpc.convert_file(
            write(tmp, "main3.lib", MAIN_B_LIB), "pspice", smpsm, "reject-file"
        )
        check("B-class helper inlined", out_inline is not None and ".SUBCKT CompGndRef" in out_inline)
        check("inlined helper converted (no Y device inside)", out_inline is not None and "Y1 INP INM OUT GND _Comp" not in out_inline)
        check("inlined list reported", "CompGndRef" in report_inline.inlined, str(report_inline.inlined))

        # -- fail-closed: VCO Y model -------------------------------------
        out_vco, report_vco = tpc.convert_file(
            write(tmp, "vco.lib", SMPSM_LIB), "pspice", None, "reject-file"
        )
        check("VCO model fails closed", report_vco.status == "failed" and out_vco is None)
        check("VCO blocker message mentions VCO",
              any("VCO" in e for e in report_vco.errors), str(report_vco.errors[:1]))

        # -- fail-closed: unknown LOGICFUNC value --------------------------
        out_logic, report_logic = tpc.convert_file(
            write(tmp, "logic.lib", LOGICFUNC_LIB), "pspice", None, "reject-file"
        )
        check("LOGICFUNC=3 fails closed", report_logic.status == "failed" and out_logic is None)
        check("LOGICFUNC blocker message",
              any("LOGICFUNC" in e for e in report_logic.errors))

        # -- VSWITCH translation (ngspice) ---------------------------------
        out_sw, report_sw = tpc.convert_file(
            write(tmp, "sw.lib", VSWITCH_LIB), "ngspice", None, "reject-file"
        )
        check("VSWITCH -> SW (ngspice)", out_sw is not None and "SW( VT=1.5 VH=1" in out_sw,
              out_sw or "")
        out_sw_expr, report_sw_expr = tpc.convert_file(
            write(tmp, "sw2.lib", VSWITCH_EXPR_LIB), "ngspice", None, "reject-file"
        )
        check("parametric VON fails closed in ngspice dialect",
              out_sw_expr is None and report_sw_expr.status == "failed")

        # -- reject-block mode writes partial file and exits 3 -------------
        out_part, report_part = tpc.convert_file(
            write(tmp, "vco2.lib", SMPSM_LIB), "pspice", None, "reject-block"
        )
        check("reject-block keeps convertible blocks",
              report_part.status == "partial" and out_part is not None)
        check("reject-block output has no VCO block", out_part is not None and ".SUBCKT VCOBlock" not in out_part)

    failed = [r for r in RESULTS if not r[1]]
    for name, ok, detail in RESULTS:
        print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  [{detail}]" if detail and not ok else ""))
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} checks passed")
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
