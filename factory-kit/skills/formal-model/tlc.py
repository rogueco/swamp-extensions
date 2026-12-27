"""Run one approved, data-only model configuration outside the checkout."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

if not re.fullmatch(r"[1-9][0-9]*", os.getenv("FACTORY_FORMAL_REMAINING_MS", "")):
    sys.exit("Run TLC through the delivery budget.py wrapper")
root = Path.cwd() / "docs" / "formal"
if sys.argv[1:2] == ["--controller"]:
    controller = Path(__file__).resolve().parents[2]
    if controller.name in {".agents", ".claude", ".kiro", ".cursor"}:
        controller = controller.parent
    root = controller / "factory" / "formal"
    del sys.argv[1]
folder, module, config, expected, mode = sys.argv[1:6]
if not re.fullmatch(r"[a-z][a-z0-9-]{0,62}", folder) or not re.fullmatch(
        r"[A-Za-z][A-Za-z0-9_]*", module) or not re.fullmatch(
        r"(mutations/)?[A-Za-z0-9][A-Za-z0-9_-]*", config):
    sys.exit("Invalid model path")
base = root / folder
spec = base / (module + ".tla")
cfg = base / (config + ".cfg")
if any(p.resolve() != p or not p.is_file() for p in (spec, cfg)):
    sys.exit("Model or configuration missing or symlinked")
jar = next((p.resolve() for p in [
    Path(os.getenv("TLA2TOOLS_JAR") or "/nonexistent"),
    Path.home() / ".local/share/tla2tools/tla2tools.jar",
    Path.home() / "Library/Caches/factory-kit/tlc/v1.7.4/tla2tools.jar",
] if p.is_file()), None)
if not jar:
    sys.exit("Set TLA2TOOLS_JAR before running a registered model")
# A generic temporal violation can only identify a specific property when
# the configuration checks exactly one. Reject ambiguous declarations.
def checks(file):
    results = {"INVARIANT": [], "PROPERTY": []}
    current = None
    for row in file.read_text().splitlines():
        line = row.split(r"\*", 1)[0].strip()
        if not line:
            continue
        head, *names = line.split()
        if head in ("INVARIANT", "INVARIANTS"):
            current = "INVARIANT"
        elif head in ("PROPERTY", "PROPERTIES"):
            current = "PROPERTY"
        elif current and row[0].isspace() and head not in ("CONSTANTS", "CHECK_DEADLOCK", "SYMMETRY", "CONSTRAINT"):
            names.insert(0, head)
        else:
            current = None
        if current:
            results[current].extend(names)
    return results["INVARIANT"], results["PROPERTY"]


invariants, properties = checks(cfg)
if mode == "temporal" and (properties != [expected] or invariants):
    sys.exit("Expected exactly one temporal property")
if mode == "safety" and expected not in invariants:
    sys.exit("Expected invariant missing from mutation")
if mode == "intact":
    if not (properties or invariants):
        sys.exit("No intact checks declared")
    checked = set()
    for name in sys.argv[6:]:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", name):
            sys.exit("Invalid configuration")
        path = base / (name + ".cfg")
        if path.resolve() != path:
            sys.exit("Unexpected configuration path")
        safety, temporal = checks(path)
        checked.update(safety + temporal)
    if set(expected.split(",")) - checked:
        sys.exit("Mutation targets absent from intact configurations")
with tempfile.TemporaryDirectory(prefix="factory-tlc-") as work:
    shutil.copyfile(spec, Path(work) / spec.name)
    shutil.copyfile(cfg, Path(work) / "run.cfg")
    command = [os.getenv("JAVA") or "java", "-XX:+UseParallelGC", "-cp", str(jar),
               "tlc2.TLC", "-workers", "auto", "-metadir", "states",
               "-config", "run.cfg", spec.name]
    try:
        result = subprocess.run(command, cwd=work, timeout=min(900, int(os.environ["FACTORY_FORMAL_REMAINING_MS"]) / 1000))
    except subprocess.TimeoutExpired:
        sys.exit(124)
    sys.exit(result.returncode)
