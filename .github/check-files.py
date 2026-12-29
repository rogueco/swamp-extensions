"""Compare tracked, staged and packaged files with the reviewed lists in release-files/.

source                    every tracked file in this repository
stage EXTENSION FOLDER    a release folder, before it is packaged
archive EXTENSION FILE    the built package itself: paths, headers, manifest and bundled dependencies

A new file fails until someone has reviewed it and added its line. Lists are never updated by a tool.
"""
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import zlib

LISTS = Path(__file__).resolve().with_name("release-files")
KINDS = {"source", "stage", "archive", "dependency"}


def refuse(reason):
    raise SystemExit("File check blocked: " + reason)


def reviewed(name, kind=None):
    path = LISTS / (name + ".txt")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", name) or path.is_symlink() or not path.is_file():
        refuse(f"{name} has no reviewed file list in .github/release-files")
    lines = path.read_text().splitlines()
    if lines != sorted(set(lines)) or not lines:
        refuse(f"{path.name} must be sorted, without blank or repeated lines")
    if any(line.partition(" ")[0] not in KINDS or not line.partition(" ")[2] for line in lines):
        refuse(f"{path.name} has a line without a known kind")
    return {line for line in lines if kind is None or line.startswith(kind + " ")}


def extensions():
    return sorted(p.stem for p in LISTS.glob("*.txt") if p.stem != "repository")


def compare(name, kind, found):
    expected = reviewed(name, kind)
    found = {f"{kind} {path}" for path in found}
    if found == expected:
        return
    for line in sorted(found - expected):
        print("+ " + ascii(line)[1:-1], file=sys.stderr)
    for line in sorted(expected - found):
        print("- " + line, file=sys.stderr)
    refuse(f"{name} {kind}: {len(found - expected)} unreviewed and {len(expected - found)} missing. "
           f"Review each file, then edit .github/release-files/{name}.txt")


def check_source():
    tracked = subprocess.run(["git", "ls-files", "-z"], stdout=subprocess.PIPE, check=True).stdout.decode()
    tracked = {name for name in tracked.split("\0") if name}
    manifests = {name.rpartition("/")[0] for name in tracked if name.rpartition("/")[2] == "manifest.yaml"}
    if manifests != set(extensions()):
        refuse("these folders need both a manifest and a reviewed list: " +
               ", ".join(sorted(manifests ^ set(extensions()))))
    for name in extensions():
        compare(name, "source", {p.removeprefix(name + "/") for p in tracked if p.startswith(name + "/")})
    compare("repository", "source", {p for p in tracked if p.partition("/")[0] not in manifests})
    return f"{len(tracked)} tracked files"


def check_stage(name, folder):
    reviewed(name)
    root = Path(folder)
    found = set()
    for entry in root.rglob("*"):
        path = entry.relative_to(root)
        # Swamp's own cache and runtime state. Only the archive built from this folder is uploaded.
        if path.parts[0] == ".swamp":
            continue
        if entry.is_symlink() or not (entry.is_file() or entry.is_dir()):
            refuse("symlink or special file in the release folder")
        if entry.is_file():
            found.add(path.as_posix())
    compare(name, "stage", found)
    return f"{len(found)} staged files"


def unpack(path):
    """One plain gzip member with no stored name, comment or trailing bytes."""
    raw = Path(path).read_bytes()
    if raw[:3] != b"\x1f\x8b\x08" or raw[3]:
        refuse("unexpected data in the archive header")
    stream = zlib.decompressobj(31)
    data = stream.decompress(raw)
    if not stream.eof or stream.unused_data:
        refuse("incomplete archive or data after its end")
    return raw, data


def check_archive(name, path):
    reviewed(name)
    raw, data = unpack(path)
    files, seen = {}, set()
    with tarfile.open(fileobj=io.BytesIO(data)) as package:
        for entry in package:
            if entry.name in seen:
                refuse("the same path appears twice in the archive")
            seen.add(entry.name)
            if not (entry.isfile() or entry.isdir()) or entry.mode & 0o7777 not in (0o644, 0o755):
                refuse("unexpected entry type or permissions in the archive")
            if entry.uid or entry.gid or entry.uname or entry.gname or entry.linkname or entry.pax_headers:
                refuse("owner or extra metadata in the archive")
            parts = Path(entry.name).parts
            if parts[0] != "extension" or ".." in parts or entry.name != "/".join(parts):
                refuse("unexpected path in the archive")
            if entry.isfile():
                files["/".join(parts[1:])] = package.extractfile(entry).read()
        end = package.offset
    if data[end:].strip(b"\0"):
        refuse("data after the last archive entry")
    compare(name, "archive", files)

    manifest = files["manifest.yaml"].decode()
    if not re.search(rf"^name: [\"']?@[a-z0-9-]+/{re.escape(name)}[\"']?$", manifest, re.M):
        refuse("the archive holds another extension's manifest")
    audit = json.loads(files["dependency-audit.json"])
    if audit["unaudited"]:
        refuse("the package has a dependency that was not audited")
    compare(name, "dependency", {f"{d['registry']}:{d['name']}@{d['version']}" for d in audit["dependencies"]})
    if set(audit["bundles"]) != {p for p in files if p.startswith("bundles/")}:
        refuse("the dependency record does not cover every bundle")
    for bundle, digest in audit["bundles"].items():
        if "sha256:" + hashlib.sha256(files[bundle]).hexdigest() != digest:
            refuse("unexpected bundle digest")
    return f"{len(files)} packaged files, SHA-256 {hashlib.sha256(raw).hexdigest()}"


if __name__ == "__main__":
    match sys.argv[1:]:
        case ["source"]:
            result = check_source()
        case ["stage", name, folder]:
            result = check_stage(name, folder)
        case ["archive", name, path]:
            result = check_archive(name, path)
        case ["extensions"]:
            print(json.dumps(extensions()))
            raise SystemExit
        case _:
            raise SystemExit(__doc__)
    print(f"File check passed for {result}.")
