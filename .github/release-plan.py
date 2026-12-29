"""Compare manifest versions with the Swamp registry before publishing.

release-plan.py                       JSON list of extensions with an unpublished version
release-plan.py <folder> <channel>    push, promote or skip for one extension
"""
import json
from pathlib import Path
import re
import subprocess
import sys

CHANNELS = ("beta", "rc", "stable")
FIELDS = {"beta": "latestBeta", "rc": "latestRc", "stable": "latestVersion"}


def manifest(folder):
    text = (folder / "manifest.yaml").read_text()
    found = {}
    for key in ("name", "version"):
        match = re.search(rf"^{key}:\s*[\"']?([^\"'\s#]+)", text, re.M)
        if not match:
            raise SystemExit(f"{folder.name}/manifest.yaml has no {key}")
        found[key] = match[1]
    order(found["version"])
    return found["name"], found["version"]


def order(version):
    if not re.fullmatch(r"\d{4}\.\d{2}\.\d{2}\.\d+", version):
        raise SystemExit(f"Unexpected version {version}")
    return tuple(int(part) for part in version.split("."))


def published(name):
    """Latest version on each channel. Any answer except "not found" is an error, never "new"."""
    call = subprocess.run(["swamp", "extension", "info", name, "--json", "--no-telemetry"],
                          capture_output=True, text=True, timeout=60)
    if call.returncode:
        if f"Extension {name} not found in the registry" in call.stderr:
            return {}
        raise SystemExit(f"Could not read {name} from the registry: {call.stderr[:600]}")
    info = json.loads(call.stdout)
    if info["name"] != name:
        raise SystemExit(f"The registry answered for {info['name']}, not {name}")
    return {channel: info[field] for channel, field in FIELDS.items() if info[field]}


def decide(version, latest, target):
    """A version moves up through channels by promotion, and is only ever pushed once.

    New versions never go straight to stable, where everyone would get them untried.
    """
    on = [CHANNELS.index(channel) for channel, value in latest.items() if value == version]
    if on:
        return "promote" if max(on) < CHANNELS.index(target) else "skip"
    newest = max(map(order, latest.values()), default=())
    return "push" if order(version) > newest and target != "stable" else "skip"


def unpublished(root):
    names = []
    for path in sorted(root.glob("*/manifest.yaml")):
        name, version = manifest(path.parent)
        latest = published(name)
        action = decide(version, latest, "rc")
        print(f"{name} {version}: {action} (registry: {latest or 'none'})", file=sys.stderr)
        if action == "push":
            names.append(path.parent.name)
    return names


if __name__ == "__main__":
    if len(sys.argv) == 1:
        print(json.dumps(unpublished(Path.cwd())))
    elif len(sys.argv) == 3 and sys.argv[2] in CHANNELS:
        name, version = manifest(Path(sys.argv[1]).resolve())
        print(decide(version, published(name), sys.argv[2]))
    else:
        raise SystemExit(__doc__)
