"""Upload one checked package, and only the exact bytes that were checked.

publish-package.py FOLDER SHA256 CHANNEL

swamp extension push reuses the package that swamp extension quality built, but silently builds
another when anything differs. So the folder must hold the checked package and no other, and a dry
run must leave it that way, before the real push starts. The registry's checksum is compared last.
"""
import hashlib
from pathlib import Path
import re
import runpy
import subprocess
import sys


def confirm(folder, digest, moment):
    packages = sorted((folder / ".swamp/cache/packages").glob("*/extension.tar.gz"))
    found = [hashlib.sha256(p.read_bytes()).hexdigest() for p in packages]
    if found != [digest]:
        raise SystemExit(f"Upload stopped {moment}: the package is not the one that was checked")


def push(folder, channel, *extra):
    subprocess.run(["swamp", "extension", "push", "manifest.yaml", "--channel", channel, "--yes",
                    "--no-telemetry", *extra], cwd=folder, check=True)


def main(folder, digest, channel):
    folder = Path(folder).resolve()
    if not re.fullmatch(r"[0-9a-f]{64}", digest) or channel not in ("rc", "beta"):
        raise SystemExit(__doc__)
    confirm(folder, digest, "before the dry run")
    push(folder, channel, "--dry-run")
    confirm(folder, digest, "after the dry run, before any upload")
    push(folder, channel)
    confirm(folder, digest, "after the upload, so inspect the registry now")
    plan = runpy.run_path(str(Path(__file__).with_name("release-plan.py")))
    published = runpy.run_path(str(Path(__file__).with_name("check-release.py")))["published"]
    if hashlib.sha256(published(*plan["manifest"](folder))).hexdigest() != digest:
        raise SystemExit("The registry holds a different package. Inspect it now")
    print("Uploaded package", digest)


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    main(*sys.argv[1:])
