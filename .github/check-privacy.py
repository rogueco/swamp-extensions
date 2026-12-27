"""Scan Git objects before commit, before upload, and in CI. Run from the repo root."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile

PRIVATE_FILE = re.compile(
    r"(^|/)(?:\.swamp|local-reports|\.workspaces|\.factory-worktrees|\.ssh|\.aws|"
    r"\.env(?:\..*)?|factory-kit\.yaml|kit(?:-local|\.lock)\.json|dashboard\.json|"
    r"lifecycle-walkthrough\.html|.*\.(?:sqlite.*|db|jsonl|log|pem|key|p12|pfx|har|zip|tgz|gz))($|/)",
    re.I,
)
LOCAL_PATH = re.compile(r"(?i)(?:/(?:Users|Volumes|home)/|[a-z]:[\\/]Users[\\/])[^/\\\s]+[/\\]")
# Only these exact synthetic test lines are accepted, scoped to path and rule.
FIXTURES = {
    ("da6f10c37e7232e8d53c8ba2a75f48766aeea4c55bc2c6d05e7bcc3eb7233457",
     "factory-kit/scripts/test_workflow.py", "generic-credential-uri"),
    ("77d8c19446e746c70427e2cc298a063e45ea5f2ce775fb9bba1482277d6c3fed",
     "factory-kit/scripts/delivery_modes_test.ts", "generic-password"),
    ("f246e0ace8b87cb76e5db9d192cfe9839133981774a6affe5a32383d490b75c5",
     "factory-kit/scripts/delivery_modes_test.ts", "generic-credential-uri"),
    ("fd48ace600d1cccfcb31c502e2b5bf790639cece51adee271cae439470f79f33",
     "factory-kit/scripts/delivery_modes_test.ts", "generic-credential-uri"),
    ("724dedb6bc63c8d23a312547750cf1ae8ab0e71b51dd5c77cc7a30d434b8671a",
     "vpn-tunnel/extensions/models/_lib/tunnel_test.ts", "generic-password"),
    ("106e6b2a01cee0391c567da42c078d6cfd9c06ebef3a43c60cfa7aeeb6b9511c",
     "vpn-tunnel/extensions/models/_lib/tunnel_test.ts", "generic-password"),
    ("88d7d47810a20b2bd233ab3e08792495f3b8d48870d5b0205cf56ff8c71d2ce7",
     "vpn-tunnel/extensions/models/_lib/tunnel_test.ts", "generic-password"),
    ("819f01ae79e270b6d6cab7567364ee02f2a3fa78094958366dd8915a8cbcc93a",
     "vpn-tunnel/extensions/models/_lib/tunnel_test.ts", "generic-password"),
}


def git(*args, data=None):
    return subprocess.run(["git", "--no-replace-objects", *args], input=data,
                          stdout=subprocess.PIPE, check=True).stdout


def refuse(reason):
    raise SystemExit("Privacy check blocked: " + reason)


def revisions(mode):
    if mode == "staged":
        yield git("write-tree").strip().decode(), ""
    elif mode == "head":
        yield "HEAD", ""
    else:
        seen = set()
        for update in sys.stdin:
            _, oid, dest, _ = update.split()
            if dest == "refs/heads/main":
                refuse("use a pull request for main")
            if not oid.strip("0"):
                continue
            if git("cat-file", "-t", oid).strip() != b"commit":
                refuse("only commit targets can be verified by this hook")
            yield oid, dest
            for commit in git("rev-list", oid, "^refs/remotes/origin/main").decode().split():
                if commit not in seen and commit != oid:
                    yield commit, ""
                seen.add(commit)


def scan(root, files, scanner):
    report = root.parent / "findings.json"
    result = subprocess.run(
        [scanner, "fs", "--no-banner", "--silent", "--redact", "--no-allow-signatures",
         "--validate=false", "--analyze=false", "--output", report, "."],
        env={"HOME": str(root.parent)}, cwd=root, capture_output=True, timeout=120,
    )
    if result.returncode not in (0, 1) or not report.is_file():
        refuse("Betterleaks failed to scan the snapshot")
    data = json.loads(report.read_text())
    findings = data["findings"]
    if (data["scan"]["state"] != "complete" or
            data["scan"]["bytes_scanned"] < sum(p.stat().st_size for p in root.iterdir()) or
            (result.returncode and not findings)):
        refuse("incomplete scanner report")
    for entry in findings:
        loc = entry["location"]
        key = Path(loc["path"]).name
        line = loc["start_line"]
        digest = hashlib.sha256((root / key).read_bytes().split(b"\n")[line - 1]).hexdigest()
        if line != loc["end_line"] or (digest, files[key], entry["rule_id"]) not in FIXTURES:
            refuse(f"potential credential in {files[key]} at line {line} (value redacted)")


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("mode", choices=["staged", "push", "head", "archive"])
    cli.add_argument("--patterns", type=Path, help="private regex file outside the repository")
    args = cli.parse_args()
    patterns = [LOCAL_PATH]
    if args.patterns:
        lines = [line for line in args.patterns.read_text().splitlines() if line.strip()]
        if not lines:
            refuse("private patterns missing")
        patterns.extend(re.compile(line, re.I) for line in lines)
    helper = Path(__file__).with_name("betterleaks.py") if args.patterns else (
        Path(__file__).resolve().parents[1] / "factory-kit/skills/setup-factory/betterleaks.py")
    pin = runpy.run_path(str(helper))
    if pin["status"]()["status"] != "verified":
        refuse("install the pinned Betterleaks binary")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "text"
        root.mkdir()
        files = {}
        blobs = {}
        meta = []

        def save(name, content):
            try:
                text = content.decode()
            except UnicodeDecodeError:
                refuse("non-text file requires manual review")
            if "\x00" in text or any(p.search(text) for p in patterns):
                refuse("private reference or binary data in " + name)
            key = str(len(files)) + ".txt"
            files[key] = name
            (root / key).write_bytes(content)

        if args.mode == "archive":
            for entry in Path.cwd().rglob("*"):
                name = entry.relative_to(Path.cwd()).as_posix()
                if entry.is_symlink() or PRIVATE_FILE.search(name) or not name.isprintable():
                    refuse("private file or invalid archive entry")
                if entry.is_file():
                    meta.append(name.encode())
                    save(name, entry.read_bytes())
            if not meta:
                refuse("empty archive")
            save("archive paths", b"\n".join(meta))
            scan(root, files, pin["locate"]())
            print(f"Archive privacy check passed for {len(meta)} files.")
            return

        for rev, dest in revisions(args.mode):
            if dest:
                meta.append(dest.encode())
            if args.mode != "staged":
                meta.append(git("show", "-s", "--no-notes", "--format=%B", rev))
            for item in git("ls-tree", "-rz", rev).split(b"\0"):
                if not item:
                    continue
                header, path = item.split(b"\t", 1)
                mode, _, sha = header.split()
                name = path.decode()
                if mode not in (b"100644", b"100755") or PRIVATE_FILE.search(name) or not name.isprintable():
                    refuse("private file, unusual name, symlink or nested repository")
                blobs.setdefault(sha, set()).add(name)
        if not blobs and not meta:
            return
        meta.extend(p.encode() for names in blobs.values() for p in names)
        save("paths, refs or commit messages", b"\n".join(meta))
        raw = git("cat-file", "--batch", data=b"\n".join(blobs) + b"\n")
        pos = 0
        for sha, names in blobs.items():
            end = raw.index(b"\n", pos)
            key, kind, size = raw[pos:end].split()
            if key != sha or kind != b"blob":
                refuse("unexpected object")
            pos = end + 1
            for name in names:
                save(name, raw[pos:pos + int(size)])
            pos += int(size) + 1
        scan(root, files, pin["locate"]())
        print(f"Privacy check passed for {len(files) - 1} file versions.")


if __name__ == "__main__":
    main()
