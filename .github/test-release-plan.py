"""Test release decisions against a stand-in for the Swamp CLI, without the registry."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

SCRIPT = Path(__file__).resolve().with_name("release-plan.py")
OLD, NOW, NEW = "2026.12.09.1", "2026.12.27.4", "2026.12.27.10"

FAKE = """#!{python}
import json, sys
state = json.load(open({state!r}))
name = sys.argv[3]
if state == "down":
    sys.exit('{{"error": "registry unavailable"}}')
if name not in state:
    sys.exit(json.dumps({{"error": f"Extension {{name}} not found in the registry."}}))
print(json.dumps(dict({{"name": name, "latestVersion": None, "latestRc": None, "latestBeta": None}}, **state[name])))
"""


def test(tmp):
    state = tmp / "state.json"
    (tmp / "bin").mkdir()
    fake = tmp / "bin/swamp"
    fake.write_text(FAKE.format(python=sys.executable, state=str(state)))
    fake.chmod(0o700)
    env = dict(os.environ, PATH=f"{tmp / 'bin'}{os.pathsep}{os.environ['PATH']}")
    root = tmp / "repo"

    def write(folder, version):
        (root / folder).mkdir(parents=True, exist_ok=True)
        (root / folder / "manifest.yaml").write_text(
            f'manifestVersion: 1\nname: "@example/{folder}"\nversion: "{version}"\n'
            "description: |\n  version: 1.2.3\n")

    def run(registry, *args):
        state.write_text(json.dumps(registry))
        return subprocess.run([sys.executable, "-I", SCRIPT, *args], cwd=root, env=env,
                              capture_output=True, text=True)

    def expect(wanted, version, target, **latest):
        write("one", version)
        call = run({"@example/one": latest} if latest else {}, "one", target)
        if call.returncode or call.stdout.strip() != wanted:
            raise AssertionError(f"Expected {wanted}, got {call.stdout}{call.stderr}")

    expect("push", NOW, "rc")
    expect("push", NEW, "rc", latestVersion=NOW)
    expect("push", NEW, "rc", latestVersion=OLD, latestRc=NOW)
    expect("skip", NOW, "rc", latestRc=NOW)
    expect("skip", NOW, "rc", latestVersion=NOW)
    expect("skip", NOW, "rc", latestVersion=NOW, latestRc=NOW)
    expect("skip", OLD, "rc", latestVersion=NOW)
    expect("skip", NOW, "rc", latestVersion=OLD, latestRc=NEW)
    expect("promote", NOW, "stable", latestVersion=OLD, latestRc=NOW)
    expect("promote", NOW, "rc", latestBeta=NOW)
    expect("skip", NOW, "stable", latestVersion=NOW)
    expect("skip", NEW, "stable", latestVersion=NOW)
    expect("skip", NOW, "stable")

    # Only new versions are listed. A beta waits for someone to promote it.
    write("one", NEW)
    write("two", NOW)
    write("three", NOW)
    write("four", NOW)
    call = run({"@example/one": {"latestVersion": NOW}, "@example/two": {"latestRc": NOW},
                "@example/three": {"latestBeta": NOW}})
    if call.returncode or json.loads(call.stdout) != ["four", "one"]:
        raise AssertionError(f"Unexpected plan {call.stdout}{call.stderr}")

    # A registry failure must stop the release, not look like a new extension.
    for args in ([], ["one", "rc"]):
        call = run("down", *args)
        if not call.returncode or call.stdout:
            raise AssertionError("A registry failure was ignored")
    write("one", "1.0.0")
    if not run({}, "one", "rc").returncode:
        raise AssertionError("An invalid version was accepted")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        test(Path(folder).resolve())
    print("Release plan tests passed")
