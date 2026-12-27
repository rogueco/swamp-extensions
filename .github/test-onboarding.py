"""Exercise the extracted releases in disposable controller and user directories."""
import base64
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

archives = Path(sys.argv[1]).resolve()


def package(name):
    [folder] = (archives / name).glob("package-*/unpacked/extension")
    return folder


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp).resolve()
    env = {"PATH": os.environ["PATH"], "HOME": str(root), "XDG_CONFIG_HOME": str(root / ".config"),
           "DENO_DIR": json.loads(subprocess.check_output(["deno", "info", "--json"]))["denoDir"]}
    kit = package("factory-kit")
    assert (kit / "skills/setup-factory/price_reader.ts").read_bytes() == (
        package("llm-pricing") / "models/_lib/pricing.ts").read_bytes() == (
        package("sdlc-telemetry") / "files/extensions/behaviors/_lib/price_reader.ts").read_bytes()
    launcher = kit / "skills/setup-factory/factory.py"

    def cli(repo, *args):
        return subprocess.check_output([sys.executable, "-I", launcher, *args], cwd=repo,
                                       text=True, env=env, timeout=90)

    for name in ("first", "second"):
        repo = root / name
        repo.mkdir()
        (repo / ".swamp.yaml").write_text("tools: []\n")
        for ext in ("factory-kit", "sdlc-telemetry", "llm-pricing"):
            shutil.copytree(package(ext), repo / ".swamp/pulled-extensions/@rogueco" / ext)
        skills = ".claude/skills" if name == "first" else ".agents/skills"
        shutil.copytree(kit / "skills", repo / skills)
        example = repo / skills / "setup-factory/sample.py"
        catalogue = repo / ".swamp/llm-pricing/catalogue.json"
        catalogue.parent.mkdir()
        catalogue.write_text(json.dumps({"entries": {"example": {
            "provider": "openai", "model": "example", "listed": True}}}))
        def generate(arg):
            return subprocess.check_output([sys.executable, "-I", example, arg],
                                           env=env, cwd=repo, text=True, timeout=10)
        query = generate("--estimate")
        sample = json.loads(generate(query))
        call = sample["stages"][0]["agentCalls"][0]
        assert sample["finishedAt"] == json.loads(query)["asOf"] == call["startedAt"]
        assert call["model"] == "example" and call["inputTokens"] == 10000
        catalogue.unlink()
        catalogue.parent.rmdir()
        cli(repo, "init")
        cli(repo, "dashboard", "add", name)
    demo = json.loads(cli(repo, "demo", "--check"))
    assert demo["synthetic"] and demo["lane"] == "guided" and demo["estimatedUsd"] == 1.4
    assert demo["tickets"] == 1 and demo["proposals"] == 0 and demo["events"] > 0
    assert not (repo / ".swamp/sdlc-telemetry.sqlite").exists()
    print("Disposable onboarding", demo)
    for restore in (None, False, True):
        if restore is False:
            (repo / ".agents/skills/setup-factory/factory.py").write_text("# changed release")
        if restore:
            shutil.copyfile(launcher, repo / ".agents/skills/setup-factory/factory.py")
            cli(repo, "init")
            cli(repo, "dashboard", "update")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = str(s.getsockname()[1])
        command = ["demo"] if restore is None else ["dashboard", "start"]
        with subprocess.Popen([sys.executable, "-I", launcher, *command, "--port", port],
                              cwd=repo, env=env, stdout=subprocess.PIPE, text=True) as proc:
            try:
                if restore is None:
                    assert json.loads(proc.stdout.readline())["synthetic"]
                    assert "Demo at" in proc.stdout.readline()
                line = proc.stdout.readline()
                assert "temporary password in " in line
                key = Path(line.strip().split("temporary password in ", 1)[1])
                auth = base64.b64encode(b"factory:" + key.read_bytes()).decode()
                url = "/api/replay?runId=demo-first-help" if restore is None else "/api/portfolio"
                request = urllib.request.Request("http://127.0.0.1:" + port + url,
                                                 headers={"Authorization": "Basic " + auth})
                for _ in range(80):
                    try:
                        with urllib.request.urlopen(request, timeout=5) as response:
                            data = json.load(response)
                        break
                    except OSError:
                        if proc.poll() is not None:
                            raise
                        time.sleep(.1)
                else:
                    raise RuntimeError("Dashboard unavailable")
                if restore is None:
                    assert data["accounting"]["estimatedUsd"] == 1.4 and len(data["events"]) == 3
                else:
                    assert all(p["kit"]["status"] == "Registry" for p in data["projects"])
                    assert [p["name"] for p in data["projects"]] == (["first", "second"] if restore else ["first"])
            finally:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=10)
        assert not key.exists()
    print("Controller isolation and upgrade recovery passed")
