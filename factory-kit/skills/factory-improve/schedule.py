"""Print a per-user macOS LaunchAgent plist for this Swamp repository."""
from pathlib import Path
import os
import plistlib
import shutil
import sys

if __name__ == "__main__":
    root = Path.cwd().resolve()
    swamp = shutil.which("swamp")
    if not swamp or not (root / "factory-improve.json").exists():
        sys.exit("Run from a configured Swamp repo with swamp on PATH")
    path = os.pathsep.join([str(Path(sys.executable).parent), str(Path(swamp).parent),
                            str(Path.home() / ".swamp/deno"), "/usr/bin", "/bin"])
    sys.stdout.buffer.write(plistlib.dumps(dict(
        Label="com.rogueco.factory-improve",
        ProgramArguments=["/bin/sh", str(Path(__file__).resolve().with_name("tick.sh"))],
        WorkingDirectory=str(root), StartInterval=1800, RunAtLoad=True,
        ProcessType="Background", EnvironmentVariables={"PATH": path},
        StandardOutPath=str(root / ".swamp/improvement.log"),
        StandardErrorPath=str(root / ".swamp/improvement-errors.log"))))
