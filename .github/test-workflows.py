"""Hold the release wiring in place: what may upload, what must run first, and who sees which secret.

Reads the workflow text, so it needs no YAML package. Run from the repository root.
"""
from pathlib import Path
import re

FOLDER = Path(".github/workflows")
WORKFLOWS = {path.name: path.read_text() for path in FOLDER.glob("*.y*ml")}


def jobs(text):
    """Map each job name to its block."""
    body = text.split("\njobs:\n", 1)[1]
    parts = re.split(r"(?m)^  ([a-z][\w-]*):\n", body)
    return dict(zip(parts[1::2], parts[2::2]))


def needs(block):
    found = re.search(r"(?m)^    needs: \[(.*)\]$", block)
    return set(found[1].split(", ")) if found else set()


def before(block, *steps):
    places = [block.index(step) for step in steps]
    assert places == sorted(places), f"Expected this order: {steps}"


ci, publish = WORKFLOWS["ci.yml"], WORKFLOWS["publish.yml"]
assert set(WORKFLOWS) == {"ci.yml", "publish.yml"}, "Review what a new workflow can reach, then add it here"
for name, text in WORKFLOWS.items():
    assert "pull_request_target" not in text, f"{name} would give forks this repository's secrets"
    assert "swamp extension push" not in text, f"{name} must upload through publish-package.py only"
    for action in re.findall(r"uses: (\S+)", text):
        assert re.fullmatch(r"[\w./-]+@[0-9a-f]{40}", action), f"Pin {action} to a commit"

# One job can upload. It is the only one with the publishing key and the private patterns.
stages = jobs(publish)
assert set(stages) == {"plan", "build", "publish"}
last = stages["publish"]
for secret in ("secrets.SWAMP_API_KEY", "secrets.PRIVACY_PATTERNS"):
    assert secret in last
    assert not any(secret in block for name, block in stages.items() if name != "publish") and secret not in ci
for command in ("publish-package.py", "swamp extension promote"):
    assert last.count(command) == publish.count(command) == 1
assert re.findall(r"environment: (.*)", publish) == ["validation", "validation", "publish"]

# Approval comes after the checks, and both checks and the newest-commit test come before upload.
assert needs(stages["build"]) == {"plan"} and needs(last) == {"plan", "build"}
assert "check-extension.py" not in last and "always()" not in publish and "continue-on-error" not in publish
before(last, "commits/main", "check-privacy.py head --require-patterns", "check-release.py folder",
       "check-release.py registry", "newest commit on main\n        env:", "publish-package.py",
       "swamp extension promote")
before(stages["build"], "check-privacy.py head", "check-files.py source", "check-extension.py", "upload-artifact")
for block in stages.values():
    assert "ref: ${{ env.RELEASE_SHA }}" in block, "Every job must use the commit CI tested"

# Every extension with a reviewed list can pass its checksum on, and nothing else can.
lists = {p.stem for p in Path(".github/release-files").glob("*.txt")} - {"repository"}
assert set(re.findall(r"(?m)^      ([a-z-]+): \$\{\{ steps\.release\.outputs\.", stages["build"])) == lists

# The required check covers every job in CI.
every = jobs(ci)
assert needs(every["ci-gate"]) == set(every) - {"ci-gate"}
before(every["discover"], "check-files.py source", "check-privacy.py head", "check-privacy.py range",
       "check-privacy.py text")
print("Workflow wiring tests passed")
