"""Inspect or install Factory Kit's pinned Betterleaks CLI on this controller."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile

VERSION = "2.0.3"
# Official release archive and extracted executable, respectively.
PINS = {
    "darwin_arm64": ("66b4ee570aeb0a8183503c89f39c5f619a526756ddc07ceaf67e7903754b7fce",
                     "1da6e503b2355f256c781cbaf74ddc9afb92413acf8c6123710b77b7af324474"),
    "darwin_x64": ("3a6dd8b2ccef0d6afedb5cffa32b5fcdafd19dda249f4df6a7366ab3f3c364a4",
                   "44f29b65d05e2c246322cbe9aa7ee6397719f9e91a3d90155387f716f1a558a5"),
    "linux_arm64": ("8790663ed57553f56aa8b750773c745fc900a5bf88055a224317fea37f096927",
                    "1f1b00e5a4088d0a931f84ed1e784d78299ad736fcecdf45ac83e201bf0db204"),
    "linux_x64": ("08300905d9c526a19712779ba05084a734ed9fdcc633da72a8ec4a708a6ba2ac",
                  "180e4c18aa5f556b4b8e25c900840370bced8b6775105de9b84b20ef7f96b171"),
    "windows_arm64": ("c53585ba82ebcf6e04a02e9e0fa79b9742038c8d64d0449659c2ab3559aa95be",
                      "e4bcab82a972df1ec9cfebe3117ff4f3a64ede2dcb215574d7799dfbdc03c273"),
    "windows_x64": ("16a54819cfa171e42f71ff2814ae88c4bd6d29761b53d2c62b0d0b50f059b2f6",
                    "9eb36b93bae80b4b8da45aae107b036837a08e8f2cf2ca9cca517ebb82fdeaf1"),
}
WINDOWS = os.name == "nt"
NAME = "betterleaks.exe" if WINDOWS else "betterleaks"
FLAGS = ["stdin", "--silent", "--redact", "--no-allow-signatures", "--validate=false",
         "--analyze=false", "--exit-code=42", "--log-level=error"]

# A go.sum line, alone or in a patch. Its checksum is public once Go's database returns the same line.
GO_SUM = re.compile(rb"^([ +-]?)(([\w.~/-]+) (v[\w.+-]+?)(?:/go\.mod)?)( h1:[A-Za-z0-9+/]{43}=)(?=\r?$)", re.M)
GO_DATABASE = "sum.golang.org"


def target():
    arch = platform.machine().lower()
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64"}.get(arch, arch)
    return platform.system().lower() + "_" + arch


def scan_env(folder):
    # The scanner reads no user configuration. Windows needs SYSTEMROOT to start any program.
    keep = {k: os.environ[k] for k in ("SYSTEMROOT",) if WINDOWS and k in os.environ}
    return dict(keep, HOME=str(folder), **({"USERPROFILE": str(folder)} if WINDOWS else {}))


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def locate():
    local = Path.home() / ".local/bin" / NAME
    return local if local.exists() else Path(shutil.which("betterleaks") or local).absolute()


def status():
    key = target()
    path = locate()
    state = "unsupported" if key not in PINS else "missing"
    if key in PINS and path.is_file():
        state = "verified" if os.access(path, os.X_OK) and digest(path) == PINS[key][1] else "mismatch"
    return dict(scanner="betterleaks", version=VERSION, platform=key, status=state)


def check(path):
    with tempfile.TemporaryDirectory() as cwd:
        for data, code in [(b"harmless", 0),
                           (b"npm_" + b"abc7FghA9p8dzyX1WQ2eV9bk82wg7zvaAh04 # betterleaks:allow", 42)]:
            result = subprocess.run([path, *FLAGS], cwd=cwd, input=data, env=scan_env(cwd),
                                    capture_output=True, timeout=30)
            if result.returncode != code:
                raise SystemExit("Betterleaks self-test failed")


def scan(binary, data, flags=FLAGS):
    return subprocess.run([binary, *flags], input=data, env=scan_env(os.getcwd()),
                          capture_output=True).returncode


def published(line, module, version):
    """Whether Go's public checksum database holds exactly this go.sum line."""
    import http.client
    import urllib.request

    def escape(text):
        return re.sub("[A-Z]", lambda x: "!" + x[0].lower(), text)

    url = f"https://{GO_DATABASE}/lookup/{escape(module)}@{escape(version)}"
    try:
        with urllib.request.urlopen(url, timeout=10) as reply:
            return line in reply.read(65536).decode().split("\n")
    except (OSError, ValueError, http.client.HTTPException):
        return False


def uses_public_database():
    """Whether Go would check every module here against its public database. A private one is never looked up."""
    try:
        settings = subprocess.run(["go", "env", "GONOSUMDB", "GOSUMDB"], capture_output=True,
                                  text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return settings.returncode == 0 and settings.stdout.split("\n") == ["", GO_DATABASE, ""]


def without_public_checksums(binary, data, flags=FLAGS):
    """Drop the checksums that alone cause a finding and that Go publishes. Everything else stays."""
    lines = {x[2] + x[5]: x for x in GO_SUM.finditer(data)}

    def flagged(some):
        if not some or scan(binary, b"\n".join(some), flags) == 0:
            return []
        half = len(some) // 2
        return flagged(some[:half]) + flagged(some[half:]) if half else some

    found = flagged(list(lines))
    if not 0 < len(found) <= 20 or not uses_public_database():
        return data
    public = {x for x in found if published(*(y.decode() for y in (x, lines[x][3], lines[x][4])))}
    return GO_SUM.sub(lambda x: x[1] + x[2] if x[2] + x[5] in public else x[0], data)


def scan_text(binary, data, flags=FLAGS):
    code = scan(binary, data, flags)
    if code == 42 and (cleared := without_public_checksums(binary, data, flags)) != data:
        code = scan(binary, cleared, flags)
    return code


def install(archive=None):
    import tarfile
    import zipfile
    import urllib.request

    key = target()
    if key not in PINS:
        raise SystemExit("Factory Kit needs a macOS, Linux or Windows x64/ARM64 controller")
    dest = Path.home() / ".local/bin" / NAME
    if dest.exists() or dest.is_symlink():
        raise SystemExit("Refusing to overwrite an existing Betterleaks installation")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        if archive is None:
            name = f"betterleaks_{VERSION}_{key}." + ("zip" if WINDOWS else "tar.gz")
            archive = Path(temp) / name
            url = f"https://github.com/betterleaks/betterleaks/releases/download/v{VERSION}/{name}"
            with urllib.request.urlopen(url, timeout=60) as src, archive.open("wb") as out:
                shutil.copyfileobj(src, out)
        if digest(archive) != PINS[key][0]:
            raise SystemExit("Unexpected Betterleaks archive checksum")
        candidate = Path(temp) / NAME
        if WINDOWS:
            with zipfile.ZipFile(archive) as bundle:
                candidate.write_bytes(bundle.read(NAME))
        else:
            with tarfile.open(archive, "r:gz") as bundle:
                entry = bundle.getmember(NAME)
                if not entry.isfile():
                    raise SystemExit("Unexpected Betterleaks archive layout")
                candidate.write_bytes(bundle.extractfile(entry).read())
        if digest(candidate) != PINS[key][1]:
            raise SystemExit("Unexpected Betterleaks executable checksum")
        candidate.chmod(0o755)
        check(candidate)
        os.link(candidate, dest)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--scan", action="store_true", help="Scan stdin locally from an empty scratch directory")
    cli.add_argument("--known-formats", action="store_true",
                     help="With --scan, skip low-confidence rules that guess from a name such as password")
    cli.add_argument("--install", action="store_true")
    cli.add_argument("--archive", type=Path, help="Local official release archive for offline setup")
    args = cli.parse_args()
    if args.scan:
        if status()["status"] != "verified" or any(Path.cwd().iterdir()):
            raise SystemExit(2)
        flags = FLAGS + ["--confidence=medium"] * args.known_formats
        raise SystemExit(scan_text(str(locate()), sys.stdin.buffer.read(), flags))
    if args.install and status()["status"] != "verified":
        install(args.archive)
    report = status()
    if report["status"] == "verified":
        check(locate())
    print(json.dumps(report))
    raise SystemExit(0 if report["status"] == "verified" else 1)
