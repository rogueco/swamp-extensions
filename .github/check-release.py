"""Last look at a package before it is uploaded or promoted. Private patterns are required.

check-release.py folder EXTENSION FOLDER SHA256   a release folder prepared by an earlier job
check-release.py registry EXTENSION               the published version named in EXTENSION/manifest.yaml

Patterns come from PRIVACY_PATTERNS. The publishing key is not needed here and must not be present.
"""
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.parse
import urllib.request

GITHUB = Path(__file__).resolve().parent
REGISTRY = "https://swamp-club.com/api/v1/extensions/"


def run(script, *args, cwd):
    # Only the privacy check may see the patterns.
    env = {k: v for k, v in os.environ.items() if k != "PRIVACY_PATTERNS" or script == "check-privacy.py"}
    if subprocess.run([sys.executable, "-I", GITHUB / script, *args], cwd=cwd, env=env).returncode:
        raise SystemExit("Release check blocked")


def inspect(name, package, tmp):
    run("check-files.py", "archive", name, package, cwd=tmp)
    with tarfile.open(package) as archive:
        archive.extractall(tmp / "unpacked", filter="data")
    run("check-privacy.py", "archive", "--require-patterns", cwd=tmp / "unpacked")


def folder(name, path, digest, tmp):
    path = Path(path).resolve()
    packages = list((path / ".swamp/cache/packages").glob("*/extension.tar.gz"))
    if [hashlib.sha256(p.read_bytes()).hexdigest() for p in packages] != [digest]:
        raise SystemExit("Release check blocked: this is not the package the earlier job checked")
    run("check-files.py", "stage", name, path, cwd=tmp)
    # Swamp sends manifest fields next to the package, so the folder is read as well.
    # Its paths match the repository's, which the reviewed synthetic test values are tied to.
    shutil.copytree(path, tmp / "stage" / name, symlinks=True, ignore=shutil.ignore_patterns(".swamp"))
    run("check-privacy.py", "archive", "--require-patterns", cwd=tmp / "stage")
    inspect(name, packages[0], tmp)


def published(name, version):
    """The exact public bytes of a version, checked against the registry's own checksum."""
    url = REGISTRY + urllib.parse.quote(name, safe="") + "@" + urllib.parse.quote(version, safe="")
    with urllib.request.urlopen(url + "/checksum", timeout=60) as response:
        checksum = json.load(response)["checksum"]
    with urllib.request.urlopen(url + "/download", timeout=120) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != checksum:
        raise SystemExit("Release check blocked: the download does not match the registry checksum")
    return data


def main(args, tmp):
    match args:
        case ["folder", name, path, digest]:
            folder(name, path, digest, tmp)
        case ["registry", name]:
            manifest = runpy.run_path(str(GITHUB / "release-plan.py"))["manifest"]
            package = tmp / "extension.tar.gz"
            package.write_bytes(published(*manifest(Path(name).resolve())))
            inspect(name, package, tmp)
        case _:
            raise SystemExit(__doc__)


if __name__ == "__main__":
    if os.environ.get("SWAMP_API_KEY"):
        raise SystemExit("Release check blocked: run it without the publishing key")
    with tempfile.TemporaryDirectory() as directory:
        main(sys.argv[1:], Path(directory).resolve())
