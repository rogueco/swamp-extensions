"""Test the reviewed file lists, the release check and the uploader.

The repository, package, registry and Swamp CLI are all synthetic. Nothing leaves this computer.
"""
from functools import partial
import gzip
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading

GITHUB = Path(__file__).resolve().parent


def call(script, *args, cwd=None, env=None):
    return subprocess.run([sys.executable, "-I", script, *map(str, args)], cwd=cwd, env=env,
                          text=True, capture_output=True)


def expect(reason, result):
    output = result.stdout + result.stderr
    if bool(result.returncode) != bool(reason) or (reason or "") not in output:
        raise AssertionError(f"Expected {reason or 'a pass'}, got\n{output}")
    return output


def tracked_files(tmp):
    root = tmp / "repo"
    lists = root / ".github/release-files"
    lists.mkdir(parents=True)
    shutil.copy(GITHUB / "check-files.py", root / ".github")
    script = root / ".github/check-files.py"
    (root / "one/docs").mkdir(parents=True)
    (root / "one/manifest.yaml").write_text("name: one\n")
    (root / "README.md").write_text("Example\n")
    (lists / "one.txt").write_text("source manifest.yaml\nstage manifest.yaml\n")
    (lists / "repository.txt").write_text(
        "source .github/check-files.py\nsource .github/release-files/one.txt\n"
        "source .github/release-files/repository.txt\nsource README.md\n")

    def git(*args):
        subprocess.run(["git", *args], cwd=root, check=True)

    def check(reason):
        git("add", "-A")
        return expect(reason, call(script, "source", cwd=root))

    git("init", "-q")
    check("")
    for name in ("one/docs/plan.md", "integrations/example/source.sh", "notes.md"):
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text("new\n")
        assert "+ source" in check("1 unreviewed and 0 missing")
        (root / name).unlink()
    (root / "README.md").rename(root / "GUIDE.md")
    check("1 unreviewed and 1 missing")
    (root / "GUIDE.md").rename(root / "README.md")
    (root / "two").mkdir()
    (root / "two/manifest.yaml").write_text("name: two\n")
    check("both a manifest and a reviewed list: two")
    shutil.rmtree(root / "two")
    for text in ("source manifest.yaml\n\n", "stage a\nsource b\n", "source a\nsource a\n", "manifest.yaml\n", ""):
        (lists / "one.txt").write_text(text)
        check("one.txt")
    (lists / "one.txt").write_text("source manifest.yaml\nstage manifest.yaml\n")

    stage = tmp / "stage"
    (stage / ".swamp/cache").mkdir(parents=True)
    (stage / ".swamp/cache/state").write_text("ignored\n")
    (stage / "manifest.yaml").write_text("name: one\n")
    expect("", call(script, "stage", "one", stage))
    (stage / "extra.ts").write_text("new\n")
    expect("1 unreviewed", call(script, "stage", "one", stage))
    (stage / "extra.ts").unlink()
    (stage / "link.ts").symlink_to("manifest.yaml")
    expect("symlink", call(script, "stage", "one", stage))
    expect("no reviewed file list", call(script, "stage", "../one", stage))
    return script, lists


def package(path, files, dependencies=(), unaudited=(), entries=(), stream=None, tail=b""):
    bundles = {k: "sha256:" + hashlib.sha256(v).hexdigest() for k, v in files.items() if k.startswith("bundles/")}
    files = {"dependency-audit.json": json.dumps(dict(
        bundles=bundles, dependencies=list(dependencies), unaudited=list(unaudited))).encode(), **files}
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w", format=tarfile.USTAR_FORMAT) as out:
        for name, content in [*files.items(), *entries]:
            entry = content if isinstance(content, tarfile.TarInfo) else tarfile.TarInfo("extension/" + name)
            body = b"" if isinstance(content, tarfile.TarInfo) else content
            entry.size = len(body)
            out.addfile(entry, io.BytesIO(body))
    raw = data.getvalue() + tail
    path.write_bytes(stream(raw) if stream else gzip.compress(raw, mtime=0))
    return path


def packages(tmp, script, lists):
    (lists / "one.txt").write_text(
        "archive bundles/one.js\narchive dependency-audit.json\narchive manifest.yaml\n"
        "dependency jsr:@example/yaml@1.0.0\nsource manifest.yaml\n")
    good = {"manifest.yaml": b'manifestVersion: 1\nname: "@example/one"\n', "bundles/one.js": b"export {};\n"}
    yaml = dict(registry="jsr", name="@example/yaml", version="1.0.0")
    target = tmp / "extension.tar.gz"

    def check(reason, files=good, dependencies=(yaml,), **options):
        package(target, files, dependencies, **options)
        return expect(reason, call(script, "archive", "one", target))

    output = check("")
    assert hashlib.sha256(target.read_bytes()).hexdigest() in output
    # A file only the package holds, whatever put it there.
    assert "+ archive files/integration.ts" in check("1 unreviewed", {**good, "files/integration.ts": b"x"})
    check("1 missing", {"manifest.yaml": good["manifest.yaml"]})
    check("appears twice", entries=[("bundles/one.js", b"export const other = 1;\n")])
    link, owned, outside = (tarfile.TarInfo("extension/bundles/link.js") for _ in range(3))
    link.type, link.linkname = tarfile.SYMTYPE, "one.js"
    owned.uname = "example"
    outside.name = "extension/../outside"
    check("entry type", entries=[("", link)])
    check("owner or extra metadata", entries=[("", owned)])
    check("unexpected path", entries=[("", outside)])
    check("archive header", stream=gzip_with_name)
    check("after its end", stream=lambda raw: gzip.compress(raw, mtime=0) + b"hidden")
    check("after the last archive entry", tail=b"hidden" + bytes(506))
    check("another extension", {**good, "manifest.yaml": b'name: "@example/two"\n'})
    check("not audited", unaudited=[{"origin": "example"}])
    check("1 unreviewed", dependencies=(yaml, dict(yaml, name="@example/other")))
    check("1 unreviewed and 1 missing", dependencies=(dict(yaml, version="1.0.1"),))
    record = json.dumps(dict(bundles={"bundles/one.js": "sha256:0"}, dependencies=[yaml], unaudited=[])).encode()
    check("bundle digest", {**good, "dependency-audit.json": record})
    record = json.dumps(dict(bundles={}, dependencies=[yaml], unaudited=[])).encode()
    check("every bundle", {**good, "dependency-audit.json": record})


def gzip_with_name(raw):
    out = io.BytesIO()
    with gzip.GzipFile("example-host.tar", "wb", fileobj=out, mtime=0) as stream:
        stream.write(raw)
    return out.getvalue()


FAKE = """#!/bin/sh
echo "$*" >> "$LOG"
case "$REBUILD:$*" in
  dry:*--dry-run*) mkdir -p .swamp/cache/packages/new && echo other > .swamp/cache/packages/new/extension.tar.gz ;;
  replace:*--dry-run*) echo other > .swamp/cache/packages/old/extension.tar.gz ;;
  fail:*--dry-run*) exit 1 ;;
esac
"""


class Registry:
    """Serves one published version from a folder. The scripts are copies that point here."""

    def __init__(self, tmp):
        self.folder, self.scripts = tmp / "registry", tmp / "scripts"
        shutil.copytree(GITHUB, self.scripts / ".github")
        kit = self.scripts / "factory-kit/skills/setup-factory"
        kit.mkdir(parents=True)
        shutil.copy(GITHUB.parent / "factory-kit/skills/setup-factory/betterleaks.py", kit)
        quiet = type("Quiet", (SimpleHTTPRequestHandler,), {"log_message": lambda *_: None})
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), partial(quiet, directory=str(self.folder)))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        script = self.scripts / ".github/check-release.py"
        text = script.read_text()
        assert text.count('"https://swamp-club.com/api/v1/extensions/"') == 1
        script.write_text(text.replace("https://swamp-club.com/api/v1/extensions/",
                                       f"http://127.0.0.1:{self.server.server_port}/"))

    def publish(self, data, checksum=None):
        version = self.folder / "@example/one@2026.12.27.1"
        version.mkdir(parents=True, exist_ok=True)
        (version / "download").write_bytes(data)
        (version / "checksum").write_text(json.dumps(dict(checksum=checksum or hashlib.sha256(data).hexdigest())))

    def __truediv__(self, name):
        return self.scripts / ".github" / name


MANIFEST = b'name: "@example/one"\nversion: "2026.12.27.1"\n'


def releases(tmp, registry):
    """The check after approval, with patterns, on a prepared folder and on a published version."""
    lists = registry / "release-files"
    (lists / "one.txt").write_text("archive README.md\narchive dependency-audit.json\narchive manifest.yaml\n"
                                   "source manifest.yaml\nstage manifest.yaml\n")
    stage = tmp / "prepared"
    built = stage / ".swamp/cache/packages/one/extension.tar.gz"
    built.parent.mkdir(parents=True)
    source = tmp / "source/one"
    source.mkdir(parents=True)
    (source / "manifest.yaml").write_bytes(MANIFEST)
    env = {k: v for k, v in os.environ.items() if k not in ("SWAMP_API_KEY", "PRIVACY_PATTERNS")}
    patterns = {"PRIVACY_PATTERNS": "privacy-canary-[0-9]{8}\nexample-product\n"}

    def check(readme=b"Example\n", manifest=MANIFEST, digest=None, checksum=None, **options):
        options = options or patterns
        (stage / "manifest.yaml").write_bytes(manifest)
        package(built, {"manifest.yaml": MANIFEST, "README.md": readme})
        registry.publish(built.read_bytes(), checksum)
        wanted = digest or hashlib.sha256(built.read_bytes()).hexdigest()
        script = registry / "check-release.py"
        prepared = call(script, "folder", "one", stage, wanted, cwd=source.parent, env={**env, **options})
        published = call(script, "registry", "one", cwd=source.parent, env={**env, **options})
        for result in (prepared, published):
            assert "example-product" not in result.stdout + result.stderr
        return prepared, published

    def both(reason, **options):
        for result in check(**options):
            expect(reason, result)

    both("")
    both("a private reference", readme=b"Made for example-product\n")
    both("required here", OTHER="")
    both("without the publishing key", SWAMP_API_KEY="example", **patterns)
    expect("a private reference", check(manifest=MANIFEST + b"description: example-product\n")[0])
    expect("not the package", check(digest="0" * 64)[0])
    expect("does not match the registry checksum", check(checksum="0" * 64)[1])


def uploads(tmp, registry):
    """Swamp rebuilds a package without saying so when anything differs. That must never be uploaded."""
    (tmp / "bin").mkdir()
    fake = tmp / "bin/swamp"
    fake.write_text(FAKE)
    fake.chmod(0o700)
    log = tmp / "log"

    def upload(reason, calls, rebuild="", digest=None, channel="rc", extra=False, stored=b"checked"):
        stage = tmp / "upload"
        shutil.rmtree(stage, ignore_errors=True)
        log.write_text("")
        built = stage / ".swamp/cache/packages/old/extension.tar.gz"
        built.parent.mkdir(parents=True)
        built.write_text("checked")
        (stage / "manifest.yaml").write_bytes(MANIFEST)
        registry.publish(stored)
        if extra:
            (stage / ".swamp/cache/packages/z").mkdir()
            (stage / ".swamp/cache/packages/z/extension.tar.gz").write_text("another")
        env = dict(os.environ, PATH=f"{fake.parent}{os.pathsep}{os.environ['PATH']}", LOG=str(log), REBUILD=rebuild)
        expect(reason, call(registry / "publish-package.py", stage,
                            digest or hashlib.sha256(b"checked").hexdigest(), channel, env=env))
        seen = ["dry" if "--dry-run" in line else "push" for line in log.read_text().splitlines()]
        if seen != calls:
            raise AssertionError(f"Expected {calls}, Swamp was called with {seen}")

    upload("", ["dry", "push"])
    upload("not the one that was checked", ["dry"], rebuild="dry")
    upload("not the one that was checked", ["dry"], rebuild="replace")
    upload("returned non-zero", ["dry"], rebuild="fail")
    upload("not the one that was checked", [], digest="0" * 64)
    upload("not the one that was checked", [], extra=True)
    upload("holds a different package", ["dry", "push"], stored=b"another")
    upload("CHANNEL", [], channel="stable")
    upload("CHANNEL", [], digest="unknown")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder).resolve()
        packages(root, *tracked_files(root))
        registry = Registry(root)
        releases(root, registry)
        uploads(root, registry)
    print("File list, release and upload tests passed")
