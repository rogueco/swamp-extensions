"""Print a user launch agent for a checked-out pricing repository."""
import plistlib
from pathlib import Path
import shutil
import sys

root = Path.cwd()
swamp = shutil.which("swamp")
if not swamp or not (root / ".swamp.yaml").is_file():
    sys.exit("Run in the configured pricing repository with swamp on PATH")
sys.stdout.buffer.write(plistlib.dumps({
    "Label": "com.rogueco.llm-pricing",
    "ProgramArguments": [swamp, "behavior", "run", "llm-pricing", "sync", "--json", "--no-telemetry"],
    "WorkingDirectory": str(root),
    "RunAtLoad": True,
    "StartInterval": 3600,
    "ProcessType": "Background",
    "StandardOutPath": str(root / ".swamp/pricing.log"),
    "StandardErrorPath": str(root / ".swamp/pricing-errors.log"),
}))
