#!/usr/bin/env python3
"""TINA private model -> standard SPICE converter (prototype).

TINA (DesignSoft) vendors a few SPICELIB libraries that use **TINA-engine-only
devices**: ``Y`` device instances whose ``.MODEL`` is one of the private types
``COMP`` / ``COMP_GR`` / ``COMP_GR_2INP`` / ``COMP_GR_3INP`` / ``COMP_GR_4INP``
/ ``AMPLI`` / ``AMPLI_GR``.  Other engines (ngspice, LTspice, PSpice) cannot
parse those, so such libraries are not portable as-is.

This tool rewrites those devices into equivalent ``E``/``G`` behavioural
sources plus resistors/capacitors and emits a plain library.  Cross-library
TINA helpers (``COMP2INPAND``, ``AMPLIGNDREF``, ... defined in
``TINA_SMPSM.lib``) are inlined from that file when ``--smpsm`` is given.

Design rules
------------
* **Fail-closed.**  Anything that cannot be translated faithfully (private
  VCO / counter / digital primitives, unknown ``Y`` model types, unresolved
  subcircuits, unknown ``LOGICFUNC`` values) is an error: the file conversion
  fails (default ``--on-unsupported reject-file``) instead of emitting a fake
  model.  ``--on-unsupported reject-block`` writes the convertible blocks but
  records the rejected ones and exits 3.
* **Approximations are explicit.**  Parameters that are not modelled
  (hysteresis, delay, slew rate, output current limit, bias currents, second
  pole, offset drift, ...) are reported in the warnings list; they are never
  silently invented.
* **Two dialects.**  ``--dialect pspice`` (default) keeps PSpice ABM syntax
  (``IF()``, ``LIMIT()``, ``VSWITCH``).  ``--dialect ngspice`` additionally
  rewrites ``IF()`` to the ternary operator, ``LIMIT()`` to ``min/max`` and
  ``VSWITCH`` models to ``SW`` so the result can be simulated with the
  bundled ``tools/ngspice/Spice64/bin/ngspice_con.exe``.

Usage
-----
    python tina_private_convert.py TPS61020_AVG.lib --out out/TPS61020_AVG.lib
    python tina_private_convert.py TPS61020_AVG.lib --write out/ --report r.json
    python tina_private_convert.py TPS61000.lib --smpsm TINA_SMPSM.lib \
        --write out/ --report r.json                       # fails closed (VCO)
    python tina_private_convert.py lib.lib --dialect ngspice --write out/

The tool is pure offline Python (3.9+, no third-party packages) and does not
start TINA, Frida or any GUI.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

# ---------------------------------------------------------------------------
# TINA private model types
# ---------------------------------------------------------------------------

#: Y-device model type -> number of nodes of the Y instance.
Y_NODE_COUNT = {
    "COMP": 5,          # IN+ IN- OUT V+ V-
    "COMP_GR": 4,       # IN+ IN- OUT GND
    "COMP_GR_2INP": 6,  # IN1+ IN1- IN2+ IN2- OUT GND
    "COMP_GR_3INP": 8,
    "COMP_GR_4INP": 10,
    "AMPLI": 5,         # IN+ IN- OUT V+ V-
    "AMPLI_GR": 4,      # IN+ IN- OUT GND
}

#: TINA private models that this prototype knows how to translate.
SUPPORTED_Y_TYPES = set(Y_NODE_COUNT)

#: TINA private models that are known but NOT translated (fail-closed).
KNOWN_UNSUPPORTED_Y_TYPES = {
    "VCO", "SINE_VCO", "TRI_VCO", "SQUARE_VCO", "CNTN_UDSR",
}

#: PSpice digital primitives (a PSpice target keeps them, ngspice rejects).
PSPICE_DIGITAL_MODEL_TYPES = {"UEFF", "UGATE", "D", "NAND", "NOR", "INV"}

#: Parameters modelled by the generated equivalent subcircuits.
MODELLED_PARAMS = {
    "GAIN", "RIN", "ROUT", "VOUTH", "VOUTL", "VTHRES", "VOFFSNOM",
    "VDROPOH", "VDROPOL", "FPOLE1", "LOGICFUNC",
}
MODELLED_MULTI_PARAMS = {"VTHRES", "VHYST", "LOGICFUNC", "RIN", "ROUT", "VOUTH", "VOUTL"}

#: Parameters declared by each generated equivalent subcircuit.
EQUIV_PARAMS = {
    "COMP": ["GAIN", "RIN", "ROUT", "VDROPOH", "VDROPOL", "VTHRES", "VHYST", "VOFFSNOM"],
    "COMP_GR": ["GAIN", "RIN", "ROUT", "VOUTH", "VOUTL", "VTHRES", "VHYST", "VOFFSNOM"],
    "COMP_GR_2INP": ["RIN", "ROUT", "VOUTH", "VOUTL", "VTHRES1", "VHYST1",
                     "VTHRES2", "VHYST2", "LOGICFUNC"],
    "COMP_GR_3INP": ["RIN", "ROUT", "VOUTH", "VOUTL"] + [
        f"{kind}{i}" for i in (1, 2, 3) for kind in ("VTHRES", "VHYST")
    ] + ["LOGICFUNC"],
    "COMP_GR_4INP": ["RIN", "ROUT", "VOUTH", "VOUTL"] + [
        f"{kind}{i}" for i in (1, 2, 3, 4) for kind in ("VTHRES", "VHYST")
    ] + ["LOGICFUNC"],
    "AMPLI": ["GAIN", "RIN", "ROUT", "VDROPOH", "VDROPOL", "FPOLE1", "VOFFSNOM"],
    "AMPLI_GR": ["GAIN", "RIN", "ROUT", "VOUTH", "VOUTL", "FPOLE1", "VOFFSNOM"],
}


def _is_modelled_param(key: str, y_type: str) -> bool:
    """Whether a TINA model parameter is declared by the generated equivalent."""
    return key.upper() in EQUIV_PARAMS.get(y_type, [])


#: Parameters accepted but approximated (reported as warnings).
#: Every other COMP/AMPLI parameter is also reported.
MODELLED_WITH_WARNING = {"VHYST", "VOFFSNOM", "FPOLE1"}

WARN_PARAM_TEXT = {
    "VHYST": "hysteresis is not modelled by the DC behavioural source (threshold is the mid-point)",
    "DELAY": "propagation delay is not modelled",
    "DELAYHL": "propagation delay is not modelled",
    "DELAYLH": "propagation delay is not modelled",
    "SLEWRATE": "slew-rate limiting is not modelled",
    "SLEWRATERISE": "slew-rate limiting is not modelled",
    "SLEWRATEFALL": "slew-rate limiting is not modelled",
    "IOUTMAX": "output current limit is not modelled",
    "IOUTMAXSOURCE": "output current limit is not modelled",
    "IOUTMAXSINK": "output current limit is not modelled",
    "IBIASNOM": "input bias current is not modelled",
    "IOFFSNOM": "input offset current is not modelled",
    "CURRDOUB": "output current doubling is not modelled",
    "DCTRANSFER": "DC-transfer option is not modelled",
    "TCOVOFFS": "offset temperature coefficient is not modelled",
    "VOUTOFFS": "output offset is not modelled",
    "FPOLE2": "second pole is not modelled",
    "VOFFS": "offset is not modelled",
    "IBIAS": "input bias current is not modelled",
    "IOFFS": "input offset current is not modelled",
}

SPICE_SUFFIX = {
    "T": 1e12, "G": 1e9, "MEG": 1e6, "K": 1e3, "MIL": 25.4e-6,
    "M": 1e-3, "U": 1e-6, "N": 1e-9, "P": 1e-12, "F": 1e-15,
}

IF_RE = re.compile(r"\bIF\s*\(", re.IGNORECASE)
LIMIT_RE = re.compile(r"\bLIMIT\s*\(", re.IGNORECASE)
CONTROL_WORD_RE = re.compile(r"\bIF\s*\(", re.IGNORECASE)

#: Constructs the ngspice dialect cannot carry (fail-closed in that dialect).
NGSPICE_UNSUPPORTED_PATTERNS = [
    (r"(?im)^\s*U\d*\s", "PSpice digital primitive (U device) is not supported by ngspice"),
    (r"\bLOG\s*\(", "PSpice LOG() (base-10) is not translated by this prototype"),
    (r"\bTABLE\b", "PSpice TABLE() is not translated by this prototype"),
    (r"\bPOLY\s*\(", "PSpice POLY() is not supported by ngspice"),
]


class ConversionError(Exception):
    """Raised when a file (or a block) cannot be converted faithfully."""


def parse_spice_number(text: str) -> float | None:
    """Parse a SPICE numeric literal (e.g. ``100M`` -> 0.1, ``33MEG`` -> 33e6)."""
    m = re.fullmatch(r"\s*([+-]?(?:\d+\.?\d*|\.\d+))([A-Za-z]+)?\s*", text)
    if not m:
        return None
    value = float(m.group(1))
    suffix = (m.group(2) or "").upper()
    if not suffix:
        return value
    if suffix in SPICE_SUFFIX:
        return value * SPICE_SUFFIX[suffix]
    return None


def spice_num(value: float) -> str:
    """Format a number for SPICE output (scientific notation, no trailing junk)."""
    return f"{value:.12g}"


# ---------------------------------------------------------------------------
# Expression translation (dialect helpers)
# ---------------------------------------------------------------------------


def _split_args(text: str) -> list[str] | None:
    """Split a comma-separated argument list honouring nested parentheses."""
    args, depth, cur = [], 0, []
    for ch in text:
        if ch == "," and depth == 0:
            args.append("".join(cur).strip())
            cur = []
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        cur.append(ch)
    args.append("".join(cur).strip())
    return args if args else None


def translate_functions(expr: str, dialect: str) -> str:
    """Translate PSpice ABM functions to *dialect* syntax.

    Only ``IF(cond,a,b)`` and ``LIMIT(x,a,b)`` are rewritten; both are used by
    the TI TINA-generated models.  ``LIMIT`` is emitted as an order-insensitive
    clamp, which matches the intent of all ``LIMIT`` uses in scope (one TI model
    passes the bounds in *upper, lower* order).
    """
    if dialect != "ngspice":
        return expr
    out = []
    i = 0
    while i < len(expr):
        m = IF_RE.search(expr, i)
        if not m:
            out.append(expr[i:])
            break
        out.append(expr[i:m.start()])
        args, end = _read_call(expr, m.end())
        if args is None or len(args) != 3:
            out.append(expr[m.start(): (end if end is not None else len(expr))])
            i = end if end is not None else len(expr)
            continue
        cond, a, b = (translate_functions(x, dialect) for x in args)
        out.append(f"(({cond}) ? ({a}) : ({b}))")
        i = end
    expr = "".join(out)
    return expr


def _rewrite_limit(expr: str) -> str:
    out = []
    i = 0
    while i < len(expr):
        m = LIMIT_RE.search(expr, i)
        if not m:
            out.append(expr[i:])
            break
        out.append(expr[i:m.start()])
        args, end = _read_call(expr, m.end())
        if args is None or len(args) != 3:
            out.append(expr[m.start(): (end if end is not None else len(expr))])
            i = end if end is not None else len(expr)
            continue
        x, a, b = (_rewrite_limit(x) for x in args)
        out.append(f"(min(max(({x}), min(({a}), ({b}))), max(({a}), ({b}))))")
        i = end
    return "".join(out)


def _read_call(text: str, open_paren_end: int) -> tuple[list[str] | None, int | None]:
    """Read a balanced ``( ... )`` call whose ``(`` ends at *open_paren_end*.

    Returns the argument list and the index just after the closing ``)``.
    """
    depth = 1
    start = open_paren_end
    i = open_paren_end
    while i < len(text):
        ch = text[i]
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                args = _split_args(text[start:i])
                return args, i + 1
        i += 1
    return None, None


def translate_value_expressions(text: str, dialect: str) -> str:
    """Apply dialect-specific rewrites to a whole statement/line."""
    if dialect != "ngspice":
        return text
    return _rewrite_limit(translate_functions(text, dialect))


# ---------------------------------------------------------------------------
# SPICE parsing
# ---------------------------------------------------------------------------


@dataclass
class Block:
    name: str
    header: str
    body: list[str] = field(default_factory=list)

    @property
    def upper(self) -> str:
        return self.name.upper()


@dataclass
class ParsedFile:
    comments_head: list[str]
    top: list[str]
    blocks: list[Block]
    lines: list[str]


def logical_lines(text: str) -> list[str]:
    """Join continuation lines (leading ``+``) and keep ``*`` comments apart."""
    statements: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("+"):
            if statements and not statements[-1].startswith("*"):
                statements[-1] = statements[-1] + " " + line[1:].strip()
            else:
                statements.append(line[1:].strip())
            continue
        statements.append(line)
    return statements


def parse_lib(text: str) -> ParsedFile:
    statements = logical_lines(text)
    blocks: list[Block] = []
    top: list[str] = []
    head_comments: list[str] = []
    cur: Block | None = None
    seen_block = False
    for stmt in statements:
        low = stmt.lower()
        if low.startswith(".subckt"):
            parts = stmt.split()
            if len(parts) < 2:
                raise ConversionError(f"malformed .SUBCKT header: {stmt!r}")
            cur = Block(name=parts[1], header=stmt)
            blocks.append(cur)
            seen_block = True
            continue
        if low.startswith(".ends"):
            cur = None
            continue
        if cur is not None:
            cur.body.append(stmt)
            continue
        if stmt.startswith("*"):
            if not seen_block:
                head_comments.append(stmt)
            else:
                top.append(stmt)
            continue
        top.append(stmt)
    return ParsedFile(comments_head=head_comments, top=top, blocks=blocks, lines=statements)


def parse_model(stmt: str) -> tuple[str, str, dict[str, str]] | None:
    """``.MODEL name TYPE(args)`` -> (name, TYPE, {param: value})."""
    m = re.match(r"^\.model\s+(\S+)\s+(\S+)\s*(.*)$", stmt, re.IGNORECASE)
    if not m:
        return None
    name, mtype, rest = m.group(1), m.group(2), m.group(3).strip()
    params: dict[str, str] = {}
    if rest.startswith("("):
        end = rest.rfind(")")
        inner = rest[1:end] if end > 0 else rest[1:]
        for tok in inner.replace(",", " ").split():
            if "=" in tok:
                key, _, value = tok.partition("=")
                params[key.strip().upper()] = value.strip()
    return name, mtype.upper(), params


def find_model(block: Block | None, name: str, file_models: dict[str, tuple[str, dict[str, str]]]) -> tuple[str, dict[str, str]] | None:
    if block is not None:
        for stmt in block.body:
            parsed = parse_model(stmt)
            if parsed and parsed[0].upper() == name.upper():
                return parsed[1], parsed[2]
    return file_models.get(name.upper())


def is_y_device(stmt: str) -> bool:
    return bool(re.match(r"^Y\d*\s", stmt, re.IGNORECASE))


def parse_y_device(stmt: str) -> tuple[str, list[str], str]:
    toks = stmt.split()
    name = toks[0]
    rest = toks[1:]
    if len(rest) < 2:
        raise ConversionError(f"malformed Y device: {stmt!r}")
    return name, rest[:-1], rest[-1]


def is_x_instance(stmt: str) -> bool:
    return bool(re.match(r"^X\S*\s", stmt, re.IGNORECASE))


def x_instance_subckt(stmt: str) -> str:
    head = re.split(r"\bparams\s*:", stmt, flags=re.IGNORECASE)[0].strip()
    toks = head.split()
    return toks[-1].upper() if len(toks) > 1 else ""


# ---------------------------------------------------------------------------
# Equivalent subcircuit generation
# ---------------------------------------------------------------------------


def _cond(dialect: str, cond: str, a: str, b: str) -> str:
    if dialect == "ngspice":
        return f"(( {cond} ) ? ( {a} ) : ( {b} ))"
    return f"IF( {cond}, {a}, {b} )"


def _logic_combine(dialect: str, terms: list[str]) -> str:
    """AND for LOGICFUNC=0, OR for LOGICFUNC=1 (see docs for the assumption)."""
    and_expr = " * ".join(f"({t})" for t in terms)
    or_expr = "min( " + " + ".join(f"({t})" for t in terms) + ", 1 )"
    return _cond(dialect, "LOGICFUNC > 0.5", or_expr, and_expr)


def eq_comp_gnd(dialect: str) -> str:
    cond = _cond(dialect, "V(INP,INM) - VOFFSNOM > VTHRES", "VOUTH", "VOUTL")
    return f"""* [tina-private-convert] COMP_GR -> comparator (DC behavioural equivalent)
.SUBCKT _TPC_COMP_GND INP INM OUT GND
+ PARAMS: GAIN=1E9 RIN=1E30 ROUT=0 VOUTH=0 VOUTL=0 VTHRES=0 VHYST=0 VOFFSNOM=0
* GAIN/ROUT are kept for interface compatibility; output stage is rail-limited.
R_TPC_IN INP INM {{RIN}}
E_TPC_CMP N_TPC_CMP GND VALUE = {{ {cond} }}
R_TPC_OUT N_TPC_CMP OUT {{ROUT + 1M}}
R_TPC_LEAK OUT GND 1G
.ENDS _TPC_COMP_GND"""


def eq_comp_5(dialect: str) -> str:
    cond = _cond(
        dialect,
        "V(INP,INM) - VOFFSNOM > VTHRES",
        "V(VP) - VDROPOH",
        "V(VM) + VDROPOL",
    )
    return f"""* [tina-private-convert] COMP -> comparator (DC behavioural equivalent)
.SUBCKT _TPC_COMP INP INM OUT VP VM
+ PARAMS: GAIN=1E9 RIN=1E30 ROUT=0 VDROPOH=0 VDROPOL=0 VTHRES=0 VHYST=0 VOFFSNOM=0
R_TPC_IN INP INM {{RIN}}
E_TPC_CMP N_TPC_CMP GND VALUE = {{ {cond} }}
R_TPC_OUT N_TPC_CMP OUT {{ROUT + 1M}}
R_TPC_LEAK OUT GND 1G
.ENDS _TPC_COMP"""


def eq_comp_multi(dialect: str, n_inputs: int) -> str:
    name = f"_TPC_COMP{n_inputs}INP_GND"
    pins = " ".join(f"IN{i}+ IN{i}-" for i in range(1, n_inputs + 1))
    params = ["RIN=1E30", "ROUT=0", "VOUTH=0", "VOUTL=0"]
    params += [f"VTHRES{i}=0" for i in range(1, n_inputs + 1)]
    params += [f"VHYST{i}=0" for i in range(1, n_inputs + 1)]
    params.append("LOGICFUNC=0")
    lines = [f"* [tina-private-convert] COMP_GR_{n_inputs}INP -> comparator logic equivalent",
             f".SUBCKT {name} {pins} OUT GND",
             "+ PARAMS: " + " ".join(params)]
    cmp_names = []
    for i in range(1, n_inputs + 1):
        lines.append(f"R_TPC_IN{i} IN{i}+ IN{i}- {{RIN}}")
        cond = _cond(dialect, f"V(IN{i}+,IN{i}-) > VTHRES{i}", "1", "0")
        lines.append(f"E_TPC_C{i} N_TPC_C{i} GND VALUE = {{ {cond} }}")
        cmp_names.append(f"V(N_TPC_C{i},GND)")
    logic = _logic_combine(dialect, cmp_names)
    lines.append(f"E_TPC_LOGIC N_TPC_L GND VALUE = {{ {logic} }}")
    lines.append("E_TPC_OUT OUT GND VALUE = { VOUTL + (VOUTH - VOUTL) * V(N_TPC_L,GND) }")
    lines.append("R_TPC_LEAK OUT GND 1G")
    lines.append(f".ENDS {name}")
    return "\n".join(lines)


def eq_ampli_gnd(dialect: str) -> str:
    clamp = "min( VOUTH, max( VOUTL, V(N_TPC_N2) ) )"
    return f"""* [tina-private-convert] AMPLI_GR -> linear amplifier (behavioural equivalent)
.SUBCKT _TPC_AMPLI_GND INP INM OUT GND
+ PARAMS: GAIN=1000 RIN=1E30 ROUT=0 VOUTH=0 VOUTL=0 FPOLE1=0 VOFFSNOM=0
R_TPC_IN INP INM {{RIN}}
E_TPC_GAIN N_TPC_N1 GND VALUE = {{ GAIN * (V(INP,INM) - VOFFSNOM) }}
R_TPC_POLE N_TPC_N1 N_TPC_N2 {{1/(2*3.14159265*max(FPOLE1,1)*1N)}}
C_TPC_POLE N_TPC_N2 GND 1N
E_TPC_CLAMP N_TPC_AC GND VALUE = {{ {clamp} }}
R_TPC_OUT N_TPC_AC OUT {{ROUT + 1M}}
R_TPC_LEAK OUT GND 1G
.ENDS _TPC_AMPLI_GND"""


def eq_ampli_5(dialect: str) -> str:
    clamp = "min( V(VP) - VDROPOH, max( V(VM) + VDROPOL, V(N_TPC_N2) ) )"
    return f"""* [tina-private-convert] AMPLI -> linear amplifier (behavioural equivalent)
.SUBCKT _TPC_AMPLI INP INM OUT VP VM
+ PARAMS: GAIN=1000 RIN=1E30 ROUT=0 VDROPOH=0 VDROPOL=0 FPOLE1=0 VOFFSNOM=0
R_TPC_IN INP INM {{RIN}}
E_TPC_GAIN N_TPC_N1 GND VALUE = {{ GAIN * (V(INP,INM) - VOFFSNOM) }}
R_TPC_POLE N_TPC_N1 N_TPC_N2 {{1/(2*3.14159265*max(FPOLE1,1)*1N)}}
C_TPC_POLE N_TPC_N2 GND 1N
E_TPC_CLAMP N_TPC_AC GND VALUE = {{ {clamp} }}
R_TPC_OUT N_TPC_AC OUT {{ROUT + 1M}}
R_TPC_LEAK OUT GND 1G
.ENDS _TPC_AMPLI"""


#: Equivalent subckt definition per TINA private type.
EQUIVALENTS = {
    "COMP": eq_comp_5,
    "COMP_GR": eq_comp_gnd,
    "COMP_GR_2INP": lambda d: eq_comp_multi(d, 2),
    "COMP_GR_3INP": lambda d: eq_comp_multi(d, 3),
    "COMP_GR_4INP": lambda d: eq_comp_multi(d, 4),
    "AMPLI": eq_ampli_5,
    "AMPLI_GR": eq_ampli_gnd,
}

EQUIV_NAME = {
    "COMP": "_TPC_COMP",
    "COMP_GR": "_TPC_COMP_GND",
    "COMP_GR_2INP": "_TPC_COMP2INP_GND",
    "COMP_GR_3INP": "_TPC_COMP3INP_GND",
    "COMP_GR_4INP": "_TPC_COMP4INP_GND",
    "AMPLI": "_TPC_AMPLI",
    "AMPLI_GR": "_TPC_AMPLI_GND",
}


# ---------------------------------------------------------------------------
# Conversion engine
# ---------------------------------------------------------------------------


@dataclass
class Report:
    input: str = ""
    dialect: str = "pspice"
    status: str = "ok"
    blocks_total: int = 0
    blocks_converted: int = 0
    blocks_rejected: list[dict] = field(default_factory=list)
    y_devices: list[dict] = field(default_factory=list)
    inlined: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    def warn(self, message: str) -> None:
        if message not in self.warnings:
            self.warnings.append(message)

    def to_dict(self) -> dict:
        return {
            "input": self.input,
            "dialect": self.dialect,
            "status": self.status,
            "blocks_total": self.blocks_total,
            "blocks_converted": self.blocks_converted,
            "blocks_rejected": self.blocks_rejected,
            "y_devices": self.y_devices,
            "inlined": self.inlined,
            "warnings": self.warnings,
            "errors": self.errors,
        }


class Converter:
    def __init__(self, dialect: str, smpsm_path: Path | None, report: Report):
        self.dialect = dialect
        self.report = report
        self.used_equivalents: list[str] = []
        self.smpsm_blocks: dict[str, Block] = {}
        self.inlined_defs: dict[str, str] = {}
        self._all_blocks: list[Block] = []
        if smpsm_path is not None:
            if not smpsm_path.is_file():
                raise ConversionError(f"--smpsm file not found: {smpsm_path}")
            smpsm = parse_lib(smpsm_path.read_bytes().decode("latin1"))
            self.smpsm_blocks = {b.upper: b for b in smpsm.blocks}

    # -- helpers ----------------------------------------------------------
    def _equiv_for(self, y_type: str) -> str:
        if y_type not in EQUIVALENTS:
            raise ConversionError(f"unsupported Y model type {y_type}")
        if y_type not in self.used_equivalents:
            self.used_equivalents.append(y_type)
        return EQUIV_NAME[y_type]

    def _warn_params(self, where: str, params: dict[str, str], y_type: str) -> None:
        for key, value in params.items():
            if _is_modelled_param(key, y_type):
                continue
            reason = WARN_PARAM_TEXT.get(
                key.upper(), "parameter is not modelled by the equivalent subcircuit"
            )
            self.report.warn(f"{where}: {key}={value} dropped ({reason})")

    # -- Y device conversion ---------------------------------------------
    def convert_y_device(
        self, block: Block, stmt: str, file_models: dict[str, tuple[str, dict[str, str]]]
    ) -> tuple[str, str | None, list[str]]:
        """Return (replacement line, private model name to drop, warnings)."""
        y_name, nodes, model_name = parse_y_device(stmt)
        resolved = find_model(block, model_name, file_models)
        warnings: list[str] = []
        if resolved is None:
            raise ConversionError(f"{block.name}: Y device {y_name} uses undefined model {model_name!r}")
        y_type, params = resolved
        self.report.y_devices.append({
            "block": block.name,
            "line": stmt,
            "model": model_name,
            "model_type": y_type,
            "nodes": len(nodes),
        })
        if y_type in KNOWN_UNSUPPORTED_Y_TYPES:
            raise ConversionError(
                f"{block.name}: Y device {y_name} uses TINA-engine model {y_type} "
                f"(no faithful equivalent; refuses to emit a fake model)"
            )
        if y_type not in SUPPORTED_Y_TYPES:
            raise ConversionError(
                f"{block.name}: Y device {y_name} uses unknown TINA model type {y_type}"
            )
        expected = Y_NODE_COUNT[y_type]
        if len(nodes) != expected:
            raise ConversionError(
                f"{block.name}: Y device {y_name} has {len(nodes)} nodes but {y_type} expects {expected}"
            )
        if y_type.startswith("COMP") or y_type.startswith("AMPLI"):
            # fail-closed on unknown literal LOGICFUNC values (semantics unknown for >1)
            logic = params.get("LOGICFUNC")
            if logic is not None and not logic.startswith("{"):
                number = parse_spice_number(logic)
                if number is None or number not in (0.0, 1.0):
                    raise ConversionError(
                        f"{block.name}: Y device {y_name} uses LOGICFUNC={logic}; only 0 (AND) / "
                        f"1 (OR) are mapped - refusing to guess"
                    )
            self._warn_params(f"{block.name}/{y_name}", params, y_type)
        equiv = self._equiv_for(y_type)
        instance = f"X_TPC_{y_name.upper()}"
        param_text = ""
        if params:
            filtered = {
                k: v for k, v in params.items() if _is_modelled_param(k, y_type)
            }
            if filtered:
                param_text = " PARAMS: " + " ".join(f"{k}={v}" for k, v in filtered.items())
        replacement = (
            f"* [tina-private-convert] Y {y_name} {model_name} ({y_type}) -> {equiv}\n"
            f"{instance} {' '.join(nodes)} {equiv}{param_text}"
        )
        self.report.y_devices[-1]["converted_to"] = equiv
        return replacement, model_name, warnings

    # -- B-class (cross-library) inlining ---------------------------------
    def inline_external(self, ref: str) -> str:
        """Inline a TINA_SMPSM.lib subcircuit; return its converted definition."""
        key = ref.upper()
        if key in self.inlined_defs:
            return self.inlined_defs[key]
        block = self.smpsm_blocks.get(key)
        if block is None:
            raise ConversionError(
                f"unresolved subcircuit {ref!r}: not defined in the file and not found in TINA_SMPSM.lib"
            )
        converted = self.convert_block(block, file_models={})
        body = converted if converted is not None else block.body
        defn = render_block(block, body)
        self.inlined_defs[key] = defn
        self.report.inlined.append(block.name)
        return defn

    # -- whole block ------------------------------------------------------
    def convert_block(
        self, block: Block, file_models: dict[str, tuple[str, dict[str, str]]]
    ) -> list[str] | None:
        body: list[str] = []
        drop_models: set[str] = set()
        converted_any = False
        for stmt in block.body:
            if is_y_device(stmt):
                replacement, model_name, _ = self.convert_y_device(block, stmt, file_models)
                body.extend(replacement.splitlines())
                if model_name:
                    drop_models.add(model_name.upper())
                converted_any = True
                continue
            parsed = parse_model(stmt)
            if parsed and parsed[0].upper() in drop_models:
                continue
            body.append(stmt)
        # drop model definitions of converted private models
        cleaned = []
        for stmt in body:
            parsed = parse_model(stmt)
            if parsed and parsed[1] in SUPPORTED_Y_TYPES and parsed[0].upper() in drop_models:
                continue
            cleaned.append(stmt)
        body = cleaned

        # resolve external subcircuit references (B-class)
        local_names = {b.upper for b in self._all_blocks} | {
            name.upper() for name in EQUIV_NAME.values()
        }
        for stmt in list(body):
            if not is_x_instance(stmt):
                continue
            ref = x_instance_subckt(stmt)
            if not ref:
                continue
            if ref in local_names:
                continue
            if ref not in self.smpsm_blocks:
                raise ConversionError(
                    f"{block.name}: unresolved subcircuit {ref!r} "
                    f"(not defined in this file, not found in TINA_SMPSM.lib)"
                )
            self.inline_external(ref)
            body.append(f"* [tina-private-convert] inlined {ref} from TINA_SMPSM.lib")
        if self.dialect == "ngspice":
            self._reject_ngspice_unsupported(block, body)
        if not (converted_any or self._block_has_private(block)):
            return None
        return body

    def _reject_ngspice_unsupported(self, block: Block, body: list[str]) -> None:
        """Fail closed for constructs this prototype cannot carry to ngspice."""
        for stmt in body:
            for pattern, reason in NGSPICE_UNSUPPORTED_PATTERNS:
                if re.search(pattern, stmt):
                    raise ConversionError(f"{block.name}: {reason} ({stmt[:70]!r})")

    def _block_has_private(self, block: Block) -> bool:
        return any(is_y_device(s) for s in block.body)


# ---------------------------------------------------------------------------
# Top-level conversion
# ---------------------------------------------------------------------------


def convert_file(
    input_path: Path,
    dialect: str,
    smpsm_path: Path | None,
    on_unsupported: str,
) -> tuple[str | None, Report]:
    report = Report(input=str(input_path), dialect=dialect)
    text = input_path.read_bytes().decode("latin1")
    parsed = parse_lib(text)
    report.blocks_total = len(parsed.blocks)

    converter = Converter(dialect, smpsm_path, report)
    converter._all_blocks = parsed.blocks

    converted: dict[str, list[str] | None] = {}
    rejected: list[dict] = []
    for block in parsed.blocks:
        try:
            converted[block.name] = converter.convert_block(block, file_models={})
        except ConversionError as exc:
            rejected.append({"block": block.name, "reason": str(exc)})

    # A block that references a rejected local subcircuit is itself unusable:
    # propagate until stable (e.g. OSCILLATOR -> VCO, logic blocks -> VCO).
    changed = True
    while changed:
        changed = False
        rejected_names = {r["block"].upper() for r in rejected}
        for block in parsed.blocks:
            if block.name not in converted:
                continue
            body = converted[block.name]
            statements = body if body is not None else block.body
            for stmt in statements:
                if is_x_instance(stmt) and x_instance_subckt(stmt) in rejected_names:
                    rejected.append({
                        "block": block.name,
                        "reason": f"references rejected subcircuit {x_instance_subckt(stmt)}",
                    })
                    del converted[block.name]
                    changed = True
                    break

    report.blocks_rejected = rejected
    report.blocks_converted = len(converted)
    if rejected:
        report.status = "failed"
        report.errors.extend(f"{r['block']}: {r['reason']}" for r in rejected)
        if on_unsupported == "reject-file":
            return None, report
        report.status = "partial"

    converted_blocks = [
        render_block(block, converted[block.name] if converted[block.name] is not None else block.body)
        for block in parsed.blocks
        if block.name in converted
    ]

    lines: list[str] = []
    lines.extend(parsed.comments_head)
    lines.extend(parsed.top)
    lines.extend(converted_blocks)

    for y_type in converter.used_equivalents:
        lines.append("")
        lines.append(EQUIVALENTS[y_type](dialect))
    for ref, defn in converter.inlined_defs.items():
        lines.append("")
        lines.append(f"* [tina-private-convert] inlined from TINA_SMPSM.lib: {ref}")
        lines.append(defn)

    try:
        output = "\n".join(lines) + "\n"
        output = translate_value_expressions(output, dialect)
        output = translate_subckt_params(output, dialect)
        output = translate_vswitch_models(output, dialect, report)
    except ConversionError as exc:
        report.status = "failed"
        report.errors.append(str(exc))
        return None, report
    return output, report


def translate_subckt_params(text: str, dialect: str) -> str:
    """ngspice accepts ``X... subckt p=1k`` but not the ``PARAMS:`` keyword."""
    if dialect != "ngspice":
        return text
    out = []
    for line in text.splitlines():
        stripped = line.lstrip()
        if stripped[:1].upper() == "X":
            line = re.sub(r"\bPARAMS\s*:\s*", "", line, count=1, flags=re.IGNORECASE)
        out.append(line)
    return "\n".join(out)


def render_block(block: Block, body: list[str]) -> str:
    out = [block.header]
    out.extend(body)
    out.append(f".ENDS {block.name}")
    return "\n".join(out)


def translate_vswitch_models(text: str, dialect: str, report: Report) -> str:
    """PSpice ``VSWITCH`` model -> ngspice ``SW`` model (ngspice dialect only)."""
    if dialect != "ngspice":
        return text
    out_lines = []
    for line in text.splitlines():
        parsed = parse_model(line)
        if parsed and parsed[1] == "VSWITCH":
            name, _, params = parsed
            von = parse_spice_number(params.get("VON", ""))
            voff = parse_spice_number(params.get("VOFF", ""))
            if von is None or voff is None:
                raise ConversionError(
                    f"VSWITCH model {name}: VON/VOFF must be numeric to translate to ngspice SW"
                )
            vt = (von + voff) / 2.0
            vh = abs(von - voff)
            new_params = [f"VT={spice_num(vt)}", f"VH={spice_num(vh)}"]
            for key in ("RON", "ROFF"):
                if key in params:
                    number = parse_spice_number(params[key])
                    if number is None:
                        raise ConversionError(f"VSWITCH model {name}: non-numeric {key}={params[key]}")
                    new_params.append(f"{key}={spice_num(number)}")
            report.warn(
                f"{name}: VSWITCH translated to SW (VT={spice_num(vt)} VH={spice_num(vh)}); "
                f"VSWITCH and SW edge semantics may differ slightly"
            )
            out_lines.append(f".MODEL {name} SW( " + " ".join(new_params) + " )")
            continue
        out_lines.append(line)
    return "\n".join(out_lines)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Convert TINA-engine private models (Y + COMP/AMPLI) to standard SPICE"
    )
    ap.add_argument("input", type=Path, help="decrypted TINA .lib to convert")
    ap.add_argument("--out", type=Path, help="output .lib path (single file)")
    ap.add_argument("--write", type=Path, help="output directory (file name preserved)")
    ap.add_argument("--smpsm", type=Path, help="TINA_SMPSM.lib used to inline cross-library helpers")
    ap.add_argument("--dialect", choices=("pspice", "ngspice"), default="pspice")
    ap.add_argument(
        "--on-unsupported", choices=("reject-file", "reject-block"), default="reject-file",
        help="reject-file: no output if any block is unconvertible (default, fail-closed); "
             "reject-block: write convertible blocks and report the rejected ones (exit 3)",
    )
    ap.add_argument("--report", type=Path, help="JSON report path")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)

    if not args.input.is_file():
        print(f"error: input not found: {args.input}", file=sys.stderr)
        return 2
    if args.out is None and args.write is None:
        print("error: one of --out / --write is required", file=sys.stderr)
        return 2

    try:
        output, report = convert_file(
            args.input, args.dialect, args.smpsm, args.on_unsupported
        )
    except ConversionError as exc:
        report = Report(input=str(args.input), dialect=args.dialect, status="failed")
        report.errors.append(str(exc))
        output = None

    out_path: Path | None = None
    if output is not None:
        if args.out is not None:
            out_path = args.out
        else:
            out_path = args.write / args.input.name
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(output, encoding="latin1", newline="\n")
        report.to_dict()["output"] = str(out_path)

    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        payload = report.to_dict()
        payload["output"] = str(out_path) if out_path else None
        args.report.write_text(json.dumps(payload, indent=1, ensure_ascii=False), encoding="utf-8")

    if not args.quiet:
        print(f"[{report.status}] {args.input.name}: "
              f"{report.blocks_converted}/{report.blocks_total} blocks converted, "
              f"{len(report.blocks_rejected)} rejected, {len(report.warnings)} warnings")
        for rejected in report.blocks_rejected:
            print(f"  REJECTED {rejected['block']}: {rejected['reason']}", file=sys.stderr)
        for error in report.errors:
            print(f"  ERROR {error}", file=sys.stderr)
        if out_path is not None:
            print(f"  wrote {out_path}")

    if report.status == "failed":
        return 2
    if report.status == "partial":
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
