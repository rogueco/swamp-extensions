"""Look for private files, machine details, credentials and private names before anything is shared.

staged         the index, the branch name and the identity about to be recorded
message FILE   a commit message and identity, for the commit-msg hook
push           every outgoing commit, from the pre-push hook's standard input
range BASE     every commit after BASE up to HEAD, for pull requests and main
head           the files, message and identity of HEAD
archive        every file below the current directory, for an unpacked package or a release folder
text           standard input, for pull request text and branch names

Private names come from --patterns FILE or the PRIVACY_PATTERNS variable. Neither they nor
the text they match are ever printed. Run from the repository root.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile

PRIVATE_FILE = re.compile(
    r"(^|/)(?:\.swamp|local-reports|\.workspaces|\.factory-worktrees|\.worktrees|integrations|"
    r"\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.pypirc|\.DS_Store|known_hosts|id_(?:rsa|dsa|ecdsa|ed25519).*|"
    r"\.env(?:\..*)?|factory-kit\.yaml|kit(?:-local|\.lock)\.json|dashboard\.json|settings\.local\.json|"
    r"CLAUDE\.local\.md|\.swamp-sources\.yaml|lifecycle-walkthrough\.html|"
    r".*\.(?:sqlite.*|db|jsonl|log|pem|key|p8|p12|pfx|jks|keystore|kdbx|mobileprovision|ovpn|har|"
    r"zip|tgz|gz|tar|bz2|xz|7z|dmg|pkg|bundle|tfstate.*|patch|diff|bak|orig|rej|swp))($|/)",
    re.I,
)
SUFFIX = r"(?:internal|intranet|corp|lan|local|localdomain|home\.arpa|ts\.net)(?![\w-]|\.\w|\()"
OCTETS = r"(?:\.\d{1,3})"
# Each rule names what it found. The matched text is never part of a message.
RULES = {
    "home or volume path": re.compile(
        r"(?i)(?:/(?:Users|Volumes|home)/|[a-z]:[\\/]Users[\\/])[^/\\\s]+[/\\]|/(?:Users|Volumes)/[^/\\\s]+|"
        r"[a-z]:\\+Users\\+[^/\\\s]+|~/(?:Projects|Documents|Desktop|Downloads|Developer|Code|Work)/[^/\s]+|"
        r"/var/folders/\w\w/|/private/(?:tmp)/[^/\s]+/"),
    "private network address": re.compile(
        rf"(?i)(?<![\d.])(?:10{OCTETS}{{3}}|192\.168{OCTETS}{{2}}|172\.(?:1[6-9]|2\d|3[01]){OCTETS}{{2}}|"
        rf"169\.254{OCTETS}{{2}}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]){OCTETS}{{2}})(?!\.?\d)|"
        r"(?<![0-9a-z:])f[cd][0-9a-f]{2}:[0-9a-f]{0,4}:[0-9a-f:]*"),
    # A bare name.local is usually a property in code. Hosts have a hyphen, more labels or a scheme.
    "internal host name": re.compile(
        rf"(?i)(?<![\w.$-])(?:(?:[a-z0-9-]+\.){{2,}}|[a-z0-9]+(?:-[a-z0-9]+)+\.){SUFFIX}|"
        rf"(?:://|@)(?:[^\s/@\"']*@)?(?:[a-z0-9-]+\.)+{SUFFIX}"),
}
EMAIL = re.compile(r"(?i)\b[a-z0-9._%+-]+@((?:[a-z0-9-]+\.)+[a-z]{2,})\b")
PUBLIC_EMAIL = re.compile(r"(?i)(?:.*\.)?example(?:\.\w+)?|(?:.*\.)?noreply\.github\.com|github\.com|.*\.(?:invalid|test)")
MACHINE_EMAIL = re.compile(rf"(?i)@(?:[^.\s>]*|[^\s>]*\.{SUFFIX})>?$")
# This file is checked too, so values that would match a rule are written in pieces.
def addresses(text):
    return {value.replace("-", ".") for value in text.split()}


# Synthetic addresses and hosts in tests, accepted only as this value in this file.
VPN_TESTS = "vpn-tunnel/extensions/models/"
SYNTHETIC = {
    VPN_TESTS + "_lib/net_test.ts": addresses("10-8-0-0 10-8-0-1 10-8-0-2 10-8-0-39 172-16-0-0 172-16-250-0"),
    VPN_TESTS + "_lib/tunnel_test.ts": addresses("10-0-0-0 10-9-0-1 10-9-0-2 10-9-0-5"),
    VPN_TESTS + "vpn_tunnel_test.ts": addresses("10-0-0-0"),
    "factory-kit/scripts/delivery_modes_test.ts": {"@db." + "internal"},
}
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
# Every pattern file must match this, so a truncated or badly pasted one is refused.
CANARY = "privacy-canary-" + "0" * 8


def git(*args, data=None):
    return subprocess.run(["git", "--no-replace-objects", *args], input=data,
                          stdout=subprocess.PIPE, check=True).stdout


def refuse(reason):
    raise SystemExit("Privacy check blocked: " + reason)


class Private:
    """Private names and approved identities. Holds the only copy of the patterns."""

    def __init__(self, path, required):
        value = os.environ.pop("PRIVACY_PATTERNS", "")
        self.patterns, self.identities = [], set()
        text = path.read_text() if path else value
        for number, line in enumerate(text.splitlines(), 1):
            line = line.strip()
            if not line or line.startswith("# "):
                continue
            if line.startswith("identity "):
                self.identities.add(line.removeprefix("identity "))
                continue
            try:
                self.patterns.append((number, re.compile(line, re.I)))
            except re.error:
                where = f" on line {number}" if path else ""
                raise SystemExit(f"Privacy check blocked: a private pattern{where} is not valid") from None
        # Logs of a public repository are public. With patterns from the environment they say that a name
        # was found and no more: not which file, not how many patterns there are.
        self.quiet = path is None and bool(self.patterns)
        if (path or value) and not self.patterns:
            refuse("private patterns missing")
        if self.patterns and not any(p.search(CANARY) for _, p in self.patterns):
            refuse("private patterns are incomplete")
        if required and not self.patterns:
            refuse("private patterns are required here and were not provided")

    def hits(self, text):
        for number, pattern in self.patterns:
            if match := pattern.search(text):
                yield number, text.count("\n", 0, match.start()) + 1


class Scan:
    def __init__(self, private):
        self.private = private
        self.found, self.hidden = [], 0
        self.saved, self.files = [], 0

    def place(self, label):
        """Never name a file in a public log. A private name has forms that a test of the text would miss."""
        return "a file" if self.private.quiet else label

    def add(self, reason, label, line=None):
        entry = f"{reason} in {label}" + (f" at line {line}" if line else "")
        if entry not in self.found:
            self.found.append(entry)

    def names(self, label, text):
        for number, line in self.private.hits(text):
            if self.private.quiet:
                self.hidden += 1
            else:
                self.add(f"private reference (pattern line {number})", label, line)

    def text(self, label, content, path=None):
        """Check one file, name or message, and queue it for the credential scan."""
        try:
            text = content.decode()
        except UnicodeDecodeError:
            text = None
        if text is None or "\x00" in text:
            self.add("binary data", label)
            return
        self.names(label, text)
        rules = dict(RULES, **({"email address": EMAIL} if path else {}))
        for reason, rule in rules.items():
            for match in rule.finditer(text):
                if match[0] in SYNTHETIC.get(path, ()):
                    continue
                if rule is EMAIL and PUBLIC_EMAIL.fullmatch(match[1]):
                    continue
                self.add(reason, label, text.count("\n", 0, match.start()) + 1)
        self.saved.append((label, path, content))

    def file(self, name, content, commit=""):
        self.files += 1
        self.text(self.place(name + commit), content, path=name)

    def name(self, name, commit=""):
        if PRIVATE_FILE.search(name) or not name.isprintable():
            self.add("private file or unusual name", self.place(ascii(name) + commit))
        self.text(self.place("the file name " + ascii(name) + commit), name.encode())

    def identity(self, who, label):
        if MACHINE_EMAIL.search(who):
            self.add("computer name used as an email address", label)
        if who in self.private.identities:
            return
        # Main holds merged contributions by other people, so CI looks only for private names.
        if self.private.identities and not self.private.quiet:
            self.add("unapproved author or committer", label)
        else:
            self.names(label, who)

    def credentials(self, tool):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "text"
            root.mkdir()
            for number, (_, _, content) in enumerate(self.saved):
                (root / f"{number}.txt").write_bytes(content)
            report = Path(tmp) / "findings.json"
            result = subprocess.run(
                [tool, "fs", "--no-banner", "--silent", "--redact", "--no-allow-signatures",
                 "--validate=false", "--analyze=false", "--output", report, "."],
                env={"HOME": tmp}, cwd=root, capture_output=True, timeout=120,
            )
            if result.returncode not in (0, 1) or not report.is_file():
                refuse("Betterleaks failed to scan the snapshot")
            data = json.loads(report.read_text())
            if (data["scan"]["state"] != "complete" or
                    data["scan"]["bytes_scanned"] < sum(len(content) for _, _, content in self.saved) or
                    (result.returncode and not data["findings"])):
                refuse("incomplete scanner report")
        for entry in data["findings"]:
            place = entry["location"]
            label, path, content = self.saved[int(Path(place["path"]).stem)]
            line = place["start_line"]
            digest = hashlib.sha256(content.split(b"\n")[line - 1]).hexdigest()
            if line != place["end_line"] or (digest, path, entry["rule_id"]) not in FIXTURES:
                self.add("potential credential (value redacted)", label, line)

    def finish(self, subject):
        if self.hidden:
            self.found.append("a private reference")
        if self.found:
            for entry in self.found[:200]:
                print("- " + entry, file=sys.stderr)
            hint = ". Run it on your computer with your private patterns to see where" if self.private.quiet else ""
            refuse(f"{len(self.found)} finding(s) in {subject}{hint}")
        names = ("Private names were checked" if self.private.quiet else
                 f"{len(self.private.patterns)} private patterns applied" if self.private.patterns else
                 "Private names were NOT checked, no patterns were provided")
        print(f"Privacy check passed for {subject}, {self.files} file versions. {names}.")


def outgoing(scan):
    """Commits a push would publish. The remote main branch is the public baseline."""
    seen = {}
    for update in sys.stdin:
        _, oid, dest, _ = update.split()
        if dest == "refs/heads/main":
            refuse("use a pull request for main")
        scan.text("the pushed branch or tag name", dest.encode())
        if not oid.strip("0"):
            continue
        if git("cat-file", "-t", oid).strip() != b"commit":
            refuse("only commit targets can be verified by this hook")
        seen[oid] = None
        seen.update(dict.fromkeys(git("rev-list", oid, "^refs/remotes/origin/main").decode().split()))
    return list(seen)


def scan_commits(scan, revisions, label=True):
    """Read every file in every commit, so a leak that a later commit removes is still found."""
    blobs = {}
    for rev in revisions:
        note = f" (commit {rev[:9]})" if label else ""
        people = git("show", "-s", "--no-notes", "--format=%an <%ae>%n%cn <%ce>", rev).decode().splitlines()
        for role, who in zip(("author", "committer"), people):
            scan.identity(who, "the " + role + (note or " of HEAD"))
        scan.text("the commit message" + note, git("show", "-s", "--no-notes", "--format=%B", rev))
        scan_tree(scan, rev, note, blobs)
    read_blobs(scan, blobs)


def scan_tree(scan, tree, note, blobs):
    for item in git("ls-tree", "-rz", tree).split(b"\0"):
        if not item:
            continue
        header, path = item.split(b"\t", 1)
        mode, _, sha = header.split()
        name = path.decode(errors="backslashreplace")
        if mode not in (b"100644", b"100755"):
            scan.add("symlink or nested repository", scan.place(ascii(name) + note))
        elif name not in blobs.setdefault(sha, {}):
            blobs[sha][name] = note


def read_blobs(scan, blobs):
    names = {name: note for known in reversed(blobs.values()) for name, note in known.items()}
    for name, note in names.items():
        scan.name(name, note)
    if not blobs:
        return
    raw = git("cat-file", "--batch", data=b"\n".join(blobs) + b"\n")
    pos = 0
    for sha, known in blobs.items():
        end = raw.index(b"\n", pos)
        key, kind, size = raw[pos:end].split()
        if key != sha or kind != b"blob":
            refuse("unexpected object")
        pos = end + 1
        for name, note in known.items():
            scan.file(name, raw[pos:pos + int(size)], note)
        pos += int(size) + 1


def scan_folder(scan):
    root = Path.cwd()
    for entry in sorted(root.rglob("*")):
        name = entry.relative_to(root).as_posix()
        if entry.is_symlink() or not (entry.is_file() or entry.is_dir()):
            scan.add("symlink or special file", scan.place(ascii(name)))
            continue
        scan.name(name)
        if entry.is_file():
            scan.file(name, entry.read_bytes())
    if not scan.files:
        refuse("empty archive")


def planned_identities():
    """The identity Git would record now, including --author."""
    for role in ("author", "committer"):
        who = git("var", f"GIT_{role.upper()}_IDENT").decode().rsplit(" ", 2)[0]
        yield who, "the " + role


def main():
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("mode", choices=["staged", "message", "push", "range", "head", "archive", "text"])
    cli.add_argument("target", nargs="?", help="message file or base commit")
    cli.add_argument("--patterns", type=Path, help="private expressions, one per line, kept outside the repository")
    cli.add_argument("--require-patterns", action="store_true", help="fail when no private patterns are available")
    args = cli.parse_args()
    if bool(args.target) != (args.mode in ("message", "range")):
        cli.error("message needs a file and range needs a base commit")
    scan = Scan(Private(args.patterns, args.require_patterns))
    beside = Path(__file__).with_name("betterleaks.py")
    pin = runpy.run_path(str(beside if beside.is_file() else (
        Path(__file__).resolve().parents[1] / "factory-kit/skills/setup-factory/betterleaks.py")))
    if pin["status"]()["status"] != "verified":
        refuse("install the pinned Betterleaks binary")

    subject = {"staged": "the staged files", "message": "the commit message", "push": "the outgoing commits",
               "range": "the new commits", "head": "HEAD", "archive": "the package", "text": "the text"}[args.mode]
    if args.mode == "staged":
        branch = subprocess.run(["git", "symbolic-ref", "-q", "--short", "HEAD"], capture_output=True).stdout
        scan.text("the branch name", branch)
        for who, role in planned_identities():
            scan.identity(who, role)
        blobs = {}
        scan_tree(scan, git("write-tree").strip().decode(), "", blobs)
        read_blobs(scan, blobs)
    elif args.mode == "message":
        for who, role in planned_identities():
            scan.identity(who, role)
        scan.text("the commit message", Path(args.target).read_bytes())
    elif args.mode == "push":
        scan_commits(scan, outgoing(scan))
    elif args.mode == "range":
        base = git("rev-parse", "--verify", "--end-of-options", args.target + "^{commit}").decode().strip()
        revisions = git("rev-list", "HEAD", "^" + base).decode().split()
        scan_commits(scan, revisions or [git("rev-parse", "HEAD").decode().strip()])
    elif args.mode == "head":
        scan_commits(scan, ["HEAD"], label=False)
    elif args.mode == "archive":
        scan_folder(scan)
    else:
        scan.text("the text", sys.stdin.buffer.read())
    if scan.saved:
        scan.credentials(pin["locate"]())
    scan.finish(subject)


if __name__ == "__main__":
    main()
