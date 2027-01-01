"""Run the delivery DAG in a disposable Swamp repo with local Git and fake agents."""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import tarfile
import time

KIT = Path(__file__).resolve().parents[1]
AGENT = r'''
import { z } from "npm:zod@4.3.6";
export const model = {
  type: "@rogueco/test-seat", version: "2026.12.21.1",
  globalArguments: z.object({provider:z.string(),version:z.string(),auth:z.string()}),
  resources: {answer: {description:"Fixture",schema:z.object({exitCode:z.number(),
    output:z.string()}),lifetime:"infinite",garbageCollection:"1d"}},
  methods: {run: {
    description: "Offline fixture",
    arguments: z.object({prompt:z.string(),workingDir:z.string(),model:z.string(),
      readOnly:z.boolean()}).passthrough(),
    execute: async (a,c) => {
      const workItem = a.workingDir.split("/").pop();
      const git=async(cwd,...args)=>{
        const r=await new Deno.Command("git",{cwd,args}).output();
        if(!r.success)throw Error("Fixture git failed: "+args[0]);
        return new TextDecoder().decode(r.stdout).trim();
      };
      // Another ticket merges a change to the same file while this one is active.
      const land=async(tree,from,to)=>{
        const source=(await git(tree,"rev-parse","--path-format=absolute","--git-common-dir")).replace(/\/\.git$/,"");
        const text=await Deno.readTextFile(source+"/shared.txt");
        if(!text.includes(from))return;
        await Deno.writeTextFile(source+"/shared.txt",text.replace(from,to));
        await git(source,"commit","-qam","another ticket");
      };
      if(!a.readOnly&&workItem==="base-conflict"&&a.prompt.includes("base-current")){
        if(!a.prompt.includes("Merge main into this branch")||!a.prompt.includes("shared.txt"))throw Error("Missing merge instruction");
        await git(a.workingDir,"merge","-q","-X","ours","-m","keep both","main");
        return {dataHandles:[await c.writeResource("answer","fixture",{exitCode:0,output:"Merged\nEscalation: none"})]};
      }
      const modelCases=["model-list","model-list-rejected","model-list-full"];
      const scannerFixture="npm_"+"abc7FghA9p8dzyX1WQ2eV9bk82wg7zvaAh04";
      if(!a.readOnly){
        if(a.prompt.includes("Stage assignment")){
          const trial=workItem==="delegated";
          if(a.prompt.includes("factory-long-analysis")!==trial ||
             a.additionalDirs.some(d=>d.endsWith("/cache-trial"))!==trial) throw Error("Incorrect cache trial");
        }
        const risk=workItem==="missing-model";
        const path=risk?"worker.ts":"note.txt";
        const repair=["repair","repair-choice","blocked-review","standin-security","standin-declined"].concat(modelCases).includes(workItem)&&await Deno.stat(a.workingDir+"/note.txt").then(()=>true,()=>false);
        await Deno.writeTextFile(a.workingDir+"/"+path,risk?"handleLateReply()":workItem.endsWith("unsafe-code")?scannerFixture:(workItem.startsWith("sql")||workItem==="auto-sql")?'psql --dbname=prod -c "DROP TABLE customers"' :repair?workItem+"-fixed\n":workItem+"\n");
        if(modelCases.includes(workItem)){
          const dir=a.workingDir+"/docs/formal/counter/",faults={SkipLock:"NoLostUpdate",...(repair?{Reorder:"KeepsOrder"}:{})};
          await Deno.mkdir(dir+"mutations",{recursive:true});
          await Deno.writeTextFile(dir+"Counter.tla","---- MODULE Counter ----\n====\n");
          await Deno.writeTextFile(dir+"Counter.cfg","INVARIANTS\n  NoLostUpdate\n  KeepsOrder\n");
          for(const [name,rule] of Object.entries(faults))await Deno.writeTextFile(dir+"mutations/"+name+".cfg","INVARIANT "+rule+"\n");
          const mutations=Object.entries(faults).map(([name,invariant])=>({config:"mutations/"+name,invariant}));
          await Deno.writeTextFile(dir+"factory-model.json",JSON.stringify({id:"counter",module:"Counter",paths:["note.txt"],configs:["Counter"],mutations}));
        }
        if(workItem.startsWith("base-")){
          const file=a.workingDir+"/shared.txt";
          await Deno.writeTextFile(file,(await Deno.readTextFile(file)).replace("first","ticket"));
        }
        if(workItem==="full"||workItem==="update"){
          await Deno.writeFile(a.workingDir+"/uat.png",Uint8Array.fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="));
        }
        if(workItem==="full"){
          await Deno.remove(a.workingDir+"/legacy.env");
          await Deno.writeTextFile(a.workingDir+"/test.env","DATABASE_URL=postgres://postgres:postgres@localhost:5432/test\npassword: \"$"+"{DB_PASSWORD}\"\n");
        }
        for(const args of [["add","-A"],["-c","user.email=test@example.invalid",
          "-c","user.name=Fixture","-c","commit.gpgSign=false","commit","-qm","demo"]]){
          const r=await new Deno.Command("git",{cwd:a.workingDir,args}).output();
          if(!r.success)throw Error("Fixture commit failed");
        }
        if(workItem==="base-merged")await land(a.workingDir,"last","other");
        if(workItem==="base-conflict")await land(a.workingDir,"first","rival");
      }
      const reviewing=a.prompt.includes("Review only the detached snapshot");
      if(reviewing && (!a.prompt.includes("Authorized design (")|| !a.prompt.includes("Decisions and reasons")||!a.prompt.includes("NotificationLane")))throw Error("Missing approved design");
      const content=reviewing?(await Deno.readTextFile(a.workingDir+"/note.txt")).trim():"";
      if(content==="base-late")await land(await git(a.workingDir,"config","remote.origin.url"),"last","other");
      if(reviewing && (!a.prompt.includes("Factory-recorded gate evidence") || !a.prompt.includes("diff-hygiene") || a.prompt.includes("Report commit or run mismatch")))throw Error("Missing gate receipts");
      if(content==="full"){
        const image=a.workingDir+"/.git/factory-images/0-after.png";
        if(!a.prompt.includes("uat.png") || !a.prompt.includes(image) || !(await Deno.stat(image)).size ||
          !a.prompt.includes('"testCount":2'))throw Error("Missing image or suite evidence");
      }
      if(content==="repair-fixed" && (!a.prompt.includes("lose-selection") || !a.prompt.includes("SelectionPreserved")))throw Error("Missing final mutation receipts");
      if(content.startsWith("standin-")){
        const seat=a.prompt.includes("Security & Privacy")?"security":"ddd";
        await Deno.writeTextFile(c.repoDir+"/../calls-"+content.replace("-fixed",""),"usual "+seat+"\n",{append:true});
        if(content==="standin-self")throw Error("Could not start the agent");
        if(seat==="security"&&content.startsWith("standin-declined"))return {dataHandles:[await c.writeResource("answer","fixture",{exitCode:0,output:"I can't do this review.\nVerdict: not reviewed"})]};
        if(seat==="security"&&content!=="standin-cancel")return {dataHandles:[await c.writeResource("answer","fixture",{exitCode:1,output:"You've hit your usage limit"})]};
      }
      if(content==="model-list-fixed"&&!a.prompt.includes('with any faults the owner has since added'))throw Error("Missing approved model list");
      const revise=["repair","repair-choice","blocked-review","blocked-review-fixed"].concat(modelCases).includes(content);
      // Fail just one decision in each round. Repeating a valid seat would
      // hide the distinction between malformed output and an actual revision.
      const malformed=(content==="repair" && a.prompt.includes("Security & Privacy")) ||
        (content==="repair-fixed" && a.prompt.includes("DDD & Architecture"));
      let first=false;
      if(malformed){
        const marker=c.repoDir+"/.swamp/retry-"+content;
        first=!(await Deno.stat(marker).then(()=>true,()=>false));
        if(first)await Deno.writeTextFile(marker,"attempt");
      }
      const escalations={
        "status-choice":"Status: FACTORY_ESCALATION_REQUIRED\nEscalation: none",
        "required-choice":"New paid infrastructure\nEscalation: required",
        "missing-choice":"Done",
        "conflict-choice":"Escalation: required\nEscalation: none",
        "late-choice":"FACTORY_ESCALATION_REQUIRED New cost",
        "bold-choice":"**FACTORY_ESCALATION_REQUIRED:** New cost",
        "list-choice":"- FACTORY_ESCALATION_REQUIRED New cost",
        "code-choice":"> 1. `FACTORY_ESCALATION_REQUIRED` New cost",
      };
      const lead=a.prompt.includes("Return the concise Domain Design Note");
      if (workItem==="revision" && lead && (!a.readOnly || !a.prompt.includes("Add an alerts guard") ||
          !a.prompt.includes("NotificationLane aggregate")))throw Error("Missing revision context");
      const addendum=a.prompt.includes("Return only a Markdown addendum");
      if (workItem.startsWith("coverage-") && (lead||addendum)) {
        for (const requirement of ["Overdue notice: When a loan passes its due date, send one email.",
          "Fine total: When a week passes, add the weekly charge."]) {
          if (!a.prompt.includes(requirement)) throw Error("Missing structured requirement");
        }
        if(addendum && (!a.readOnly || !a.prompt.includes('["Overdue notice","Fine total"]') ||
          !a.prompt.includes("NotificationLane aggregate"))) throw Error("Missing correction context");
      }
      if (workItem==="full" && lead && !a.prompt.includes("Full Delivery is unattended"))throw Error("Missing autonomy policy");
      const output=workItem==="full" && lead ?
        "Preserve active alerts.\n\nNeeds from you: choose unit test?\n\n## Domain Design\nControl: Keep NotificationLane alerts.\nFactory decisions: "+JSON.stringify([{category:"tests",recommendation:"Test alerts",reason:"Existing suite"}]):
        addendum?(workItem==="coverage-incomplete"?"Overdue notice: test one email per loan.":
        "Overdue notice: test one email per loan.\nFine total: verify the weekly charge."):
        workItem==="format-retry"&&a.prompt.includes("Return the concise Domain Design Note")?
        "Needs from you: none.\nFactory decisions: [bad JSON]":
        a.prompt.includes("Return the concise Domain Design Note")||a.prompt.includes("correcting only the malformed")||a.prompt.includes("Resolve open routine choices")?
        "Pause notifications by lane.\n\nNeeds from you: none.\n\n## Domain Design\nControl: The NotificationLane aggregate keeps alerts active.\nFactory decisions: "+
        JSON.stringify([{category:"tests",recommendation:"Test alerts",reason:"Avoid regressions"}]):
        workItem==="repair-choice"&&a.prompt.includes("for review repairs.")?"New decision\nEscalation: required":
        !a.readOnly&&escalations[workItem]?"Done\n"+escalations[workItem]:!a.readOnly?"No FACTORY_ESCALATION_REQUIRED items\nEscalation: none":first?"Verdict: approve with nits":revise?"Verdict: revise":a.prompt.includes("save_pr_writeup")
        ?JSON.stringify({workItem,title:"Demo",problem:"Test",change:workItem.endsWith("unsafe-pr")?scannerFixture:"Fixture"})
        :"Verdict: approve";
      return {dataHandles:[await c.writeResource("answer","fixture",{exitCode:0,output})]};
    }
  }}
};
'''


REVIEWER = r'''#!/usr/bin/env python3
"""Answer as agy, codex or claude would. The ticket in the change picks the reply."""
import json, os, pathlib, sys, time
tool, prompt = pathlib.Path(sys.argv[0]).name, sys.stdin.read()
root = pathlib.Path(__file__).parents[1]
def answer(text):
    print({"agy": json.dumps(dict(status="SUCCESS", response=text)),
           "claude": json.dumps(dict(result=text, is_error=False)),
           "codex": json.dumps(dict(type="item.completed", item=dict(type="agent_message", text=text)))
                    + '\n{"type":"turn.completed"}'}[tool])
    sys.exit(0)
def unavailable(message):
    sys.exit(message)
case = next((c for c in ("security", "declined", "self", "sensitive", "cancel") if "+standin-" + c in prompt), "")
assert "Factory-recorded gate evidence" in prompt
if not case:
    assert tool != "claude"
    if tool == "codex":
        image = pathlib.Path(sys.argv[sys.argv.index("--image") + 1])
        assert '"testCount":2' in prompt and "uat.png" in prompt
        assert image.read_bytes() == pathlib.Path("uat.png").read_bytes()
    answer("Verdict: approve")
with open(root / ("calls-standin-" + case), "a") as log:
    log.write(tool + "\n")
if case == "cancel":
    time.sleep(90)
if tool == "claude":
    # A new session gets the review and nothing else.
    assert not {"CLAUDECODE", "ANTHROPIC_API_KEY"} & set(os.environ), sorted(os.environ)
    assert os.environ["HOME"] and not os.listdir() and "--safe-mode" in sys.argv
    answer("Verdict: approve")
if (root / "restored").exists():
    answer("Verdict: approve")
if tool == "codex" and case == "declined":
    answer("I can't do this review.\nVerdict: not reviewed")
if tool == "codex":
    unavailable("Error: Not logged in. Run `codex login`")
if case in ("security", "declined"):
    seat = "Security & Privacy" in prompt
    first = seat and f"+standin-{case}-fixed" not in prompt
    if seat and not first:
        # A stand-in rechecks its own seat's last findings, not everyone's.
        assert "Tokens outlive sign-out." in prompt and "### Council" not in prompt
    answer("Tokens outlive sign-out.\nVerdict: revise" if first else "Verdict: approve")
unavailable("429 quota exceeded")
'''

# Stands in for TLC. A configuration of one rule is a planted fault, which breaks that rule.
CHECKER = """#!/usr/bin/env python3
import pathlib, sys
rules = pathlib.Path("run.cfg").read_text().split()
if rules[0] == "INVARIANT":
    print("Error: Invariant " + rules[1] + " is violated.")
    sys.exit(12)
print("Model checking completed. No error has been found.")
"""
MODEL = dict(id="counter", module="Counter", paths=["note.txt"], configs=["Counter"],
             mutations=[dict(config="mutations/SkipLock", invariant="NoLostUpdate")])

CASES = ("parent-moved","material","auto-sql","revision", "rejected", "received", "restart", "restart-moved", "coverage-retry", "coverage-incomplete", "format-retry", "design-only", "repair-choice","status-choice","required-choice","missing-choice","conflict-choice","guided-unsafe-code","delegated-unsafe-pr","unsafe-code","unsafe-pr","update","late-choice","bold-choice","list-choice","code-choice","full","sql","sql-stale", "full-restart", "full-restart-off", "delegated", "escalate", "blocked-review", "repair", "approved", "stale-design", "invalid-ticket", "missing-model", "ready",
         "base-merged", "base-conflict", "base-late",
         "standin-security", "standin-declined", "standin-self", "standin-sensitive", "standin-cancel",
         "model-list", "model-list-rejected", "model-list-full")


def from_archive(archive, root, repo):
    """Use the actual packaged modules, tools and controller-relative file layout."""
    with tarfile.open(archive) as package:
        package.extractall(root / "unpacked", filter="data")
    extracted = root / "unpacked/extension"
    kit = repo / ".swamp/pulled-extensions/@rogueco/factory-kit"
    shutil.copytree(extracted / "models", kit / "models")
    shutil.copytree(extracted / "files", kit / "files")
    shutil.copytree(extracted / "models", repo / "extensions/behaviors", dirs_exist_ok=True)
    skills = repo / ".agents/skills"
    shutil.copytree(extracted / "skills", skills)
    for name in ("formal-model/delivery-lifecycle/Main.cfg", "formal-model/budget.py",
                 "setup-factory/betterleaks.py", "setup-factory/run_summary.py", "setup-factory/lifecycle.json", "converge-loop/simulator.py", "factory-improve/improve.py", "learn-repo/analysis.py"):
        assert (skills / name).is_file(), name
    shutil.copyfile(kit / "files/profile.example.yaml", repo / "factory-kit.yaml")
    subprocess.run(["deno", "check", "--cached-only", "--no-lock",
                    *sorted(map(str, (kit / "files/scripts").glob("*.ts")))], cwd=kit, check=True)
    launcher = kit / "files/scripts/factory.ts"
    setup = kit / "files/scripts/setup.ts"
    fixture = root / "onboarding"
    fixture.mkdir()
    (fixture / "go.mod").write_text("module example.invalid/demo\n")
    scan = subprocess.run(["deno", "run", "--cached-only", "--allow-read", "--allow-run=python3",
                           str(setup), str(fixture)], capture_output=True, cwd=repo,
                          text=True, timeout=60, check=True)
    assert json.loads(scan.stdout)["stack"] == "go"
    assert (kit / "files/docs/storage.md").is_file()
    assert (kit / "files/docs/first-ticket.md").is_file()
    first = subprocess.run(["deno", "run", "--cached-only", "--allow-read", str(launcher),
                            "plan", "api", str(kit / "files/docs/first-ticket.yaml")],
                           capture_output=True, cwd=repo, text=True, timeout=60, check=True)
    assert json.loads(first.stdout)["lane"] == "guided"
    brief = dict(workItem="fixture", goal="Example", ticketBrief="Test",
                 criteria=["Control: When paused, the operator sees a notification."],
                 outOfScope="Settings", watchOutFor="Offline mode", appetite="One day",
                 complexity="small")
    (repo / "brief.yaml").write_text(json.dumps(brief))
    plan = subprocess.run(["deno", "run", "--cached-only", "--allow-read", str(launcher),
                           "plan", "api", "brief.yaml"], capture_output=True, cwd=repo,
                          text=True, timeout=60)
    assert plan.returncode == 0, plan.stderr[-1000:]
    assert json.loads(plan.stdout)["kitSkillsDir"] == str(skills)
    return extracted, skills, kit / "files/scripts/signal.ts"


def validate_archive(package, installed, root):
    """Validate the unchanged workflows before substituting any offline seats."""
    repo = root / "validation"
    repo.mkdir()
    subprocess.run(["swamp", "repo", "init", "--tool", "none", "--no-vault", "--no-telemetry",
                    "--json"], cwd=repo, check=True, capture_output=True, timeout=60)
    pins = Path("extensions/models/upstream_extensions.json")
    original = json.loads((installed / pins).read_text())
    dependencies = {}
    for name in ("@swamp/git", "@swamp/agent-runner"):
        dep = Path(".swamp/pulled-extensions") / name
        shutil.copytree(installed / dep, repo / dep)
        dependencies[name] = original[name]
    (repo / pins).parent.mkdir(parents=True, exist_ok=True)
    (repo / pins).write_text(json.dumps(dependencies))
    shutil.copytree(package / "models", repo / "extensions/behaviors", dirs_exist_ok=True)
    shutil.copytree(package / "workflows", repo / "workflows", dirs_exist_ok=True)
    for workflow in ("deliver", "preflight", "audit", "improve"):
        name = "@rogueco/factory-" + workflow
        result = subprocess.run(["swamp", "workflow", "validate", name, "--json", "--no-telemetry"],
                                cwd=repo, capture_output=True, text=True, timeout=90)
        assert result.returncode == 0, (name, result.stdout[-1200:], result.stderr[-500:])
        print(name, "validated", flush=True)


def smoke(root, installed, archive=None, cases=CASES):
    subprocess.run([sys.executable,"-I",str(KIT/"skills/setup-factory/betterleaks.py")], check=True)
    source = root / "source"
    source.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=source, check=True)
    # Full Delivery must support fixing a secret inherited from the target branch.
    (source/"legacy.env").write_text("OBSOLETE_SETTING=true")
    subprocess.run(["git","add","legacy.env"],cwd=source,check=True)
    subprocess.run(["git", "-c", "user.email=test@example.invalid", "-c", "user.name=Demo",
                    "-c", "commit.gpgSign=false", "commit", "-qm", "base", "--allow-empty"],
                   cwd=source, check=True)
    repo = root / "controller"
    repo.mkdir()
    subprocess.run(["swamp", "repo", "init", "--tool", "none", "--no-vault", "--no-telemetry",
                    "--json"], cwd=repo, check=True, capture_output=True, timeout=30)
    git = Path(".swamp/pulled-extensions/@swamp/git")
    shutil.copytree(installed / git, repo / git)
    pins = Path("extensions/models/upstream_extensions.json")
    (repo / pins).parent.mkdir(parents=True, exist_ok=True)
    (repo / pins).write_text(json.dumps({"@swamp/git": json.loads(
        (installed / pins).read_text())["@swamp/git"]}))
    if archive:
        package, skills, signal_helper = from_archive(archive, root, repo)
        validate_archive(package, installed, root)
    else:
        package, skills, signal_helper = KIT, repo / "skills", KIT / "scripts/signal.ts"
        # Only load kit code in the disposable controller, even in a mixed extension tree.
        folder = Path("extensions/behaviors")
        for name in ("factory_kit.ts", "factory_improve.ts"):
            (repo / folder).mkdir(parents=True, exist_ok=True)
            shutil.copyfile(KIT / folder / name, repo / folder / name)
        shutil.copytree(KIT / folder / "_lib", repo / folder / "_lib", dirs_exist_ok=True)
        shutil.copytree(KIT / "skills", skills, dirs_exist_ok=True)
    (repo / "extensions/behaviors/fixture.ts").write_text(AGENT)
    # Put local fixtures ahead of any live reviewer CLI, inside a session with a key to leak.
    tools = root / "bin"
    tools.mkdir()
    for name in ("agy", "codex", "claude"):
        (tools / name).write_text(REVIEWER)
        (tools / name).chmod(0o700)
    (tools / "java").write_text(CHECKER)
    (tools / "java").chmod(0o700)
    (tools / "checker.jar").touch()
    os.environ.update(PATH=f"{tools}{os.pathsep}{os.environ['PATH']}", CLAUDECODE="1", ANTHROPIC_API_KEY="fixture",
                      TLA2TOOLS_JAR=str(tools / "checker.jar"), JAVA=str(tools / "java"))
    client = repo / "extensions/behaviors/_lib/gemini_client.ts"
    flow = Path("workflows/workflow-factory-deliver.yaml")
    (repo / flow).parent.mkdir(exist_ok=True)
    text = (package / flow).read_text().replace("@swamp/agent-runner", "@rogueco/test-seat")
    # Exercise both optional reporting steps with a local reporter that reads the run, then fails.
    if "name: lifecycle-report" not in text:
        overlay=json.loads((skills/"setup-factory/lifecycle.json").read_text())
        anchor="      - name: resolve-orchestration\n"
        assert text.count(anchor)==1
        text=text.replace(anchor,overlay["preflight"]+anchor).rstrip()+"\n\n"+overlay["jobs"]
    # An installed controller has already named its own reporter here. Never call it from a test.
    reporter="integrations/example/report.sh"
    text,replaced=re.subn(r"bash (?:@REPORTER@|integrations/\S+) (?=begin|finish)","bash "+reporter+" ",text)
    assert replaced==2,replaced
    (repo/reporter).parent.mkdir(parents=True)
    (repo/reporter).write_text(f"""set -eu
echo "$@" >> "{root}/reports"
# A packaged kit has its skills in the folder of the enrolled tool.
test -d "$3" && tools="$3" || tools="{skills}/setup-factory"
python3 -B "$tools/run_summary.py" "$2" > "{root}/summary-$1-$2.json"
echo 'example service offline' >&2
exit 1
""")
    (repo / flow).write_text(text)
    # Only the disposable clone can be pushed. Substitute the transport identity and GitHub API.
    remote=root/"remote.git"
    subprocess.run(["git","clone","--bare",str(source),str(remote)],check=True)
    subprocess.run(["git","remote","add","origin",str(remote)],cwd=source,check=True)
    subprocess.run(["git","fetch","origin"],cwd=source,check=True)
    fake_gh=root/"fixture-gh"
    fake_gh.write_text("""#!/usr/bin/env python3
import subprocess,sys,json,pathlib
payload=json.load(sys.stdin) if "POST" in sys.argv else {}
restart="factory%2Ffull-restart" in sys.argv[-1] or payload.get("head")=="factory/full-restart"
db=pathlib.Path(__file__).parent/("pr-restart.json" if restart else "pr.json")
existing=db.with_name("updated-body")
if "PATCH" in sys.argv:
    assert sys.argv[-3].endswith("/pulls/43")
    body=json.load(sys.stdin)["body"]
    assert body.startswith("Owner notes") and "Inspect `uat.png`" in body and "Reviewed commit" in body
    existing.write_text(body)
    sys.exit(0)
if "factory%2Fupdate" in sys.argv[-1]:
    count=db.with_name("reads")
    n=int(count.read_text())+1 if count.exists() else 1
    count.write_text(str(n))
    repo={"full_name":"fixture/example"}
    ref="main" if n<=2 else "factory/update"
    sha=subprocess.check_output(["git","--git-dir",str(db.parent/"remote.git"),"rev-parse",ref],text=True).strip()
    print(json.dumps([dict(state="open",number=43,body=existing.read_text() if existing.exists() else "Owner notes",base=dict(repo=repo,ref="main"),head=dict(repo=repo,ref="factory/update",sha=sha))]))
    sys.exit(0)
if "POST" in sys.argv:
    assert payload.get("draft") is True and not db.exists() and payload["base"]=="main" and payload["head"] in ("factory/full","factory/full-restart") and payload["body"]
    sha=subprocess.check_output(["git","--git-dir",str(db.parent/"remote.git"),"rev-parse",payload["head"]],text=True).strip()
    repo={"full_name":"fixture/example"}
    db.write_text(json.dumps([dict(state="open",number=42,body=payload["body"],base=dict(repo=repo,ref="main"),head=dict(repo=repo,ref=payload["head"],sha=sha))]))
print(db.read_text() if db.exists() else "[]")
""")
    fake_gh.chmod(0o700)
    publication=client.with_name("publication.ts")
    code=publication.read_text()
    assert 'runCommand(bin, args, cwd,' in code
    publication.write_text(code.replace("runCommand(bin, args, cwd,",f'runCommand(bin==="gh"?"{fake_gh}":bin, args, cwd,')
        .replace('githubRepository(await git("remote", "get-url", ...flags, "--all", remote))',f'(await git("remote", "get-url", ...flags, "--all", remote)==="{remote}"?"fixture/example":"wrong")'))
    hook=source/".git/hooks/pre-push"
    hook.parent.mkdir(exist_ok=True)
    hook.write_text("#!/bin/sh\ntouch "+str(root/"hook-executed")+"\nexit 1\n")
    hook.chmod(0o755)
    def pin_runtime():
        installer = runpy.run_path(str(KIT / "scripts/sync-factory.py"))
        files={str(p.relative_to(repo)):p for p in (repo/"extensions/behaviors").rglob("*.ts")}
        files.update({"skills/"+str(p.relative_to(skills)):p for p in skills.rglob("*") if p.is_file()})
        files[str(flow)]=repo/flow
        with tempfile.TemporaryDirectory() as stage:
            meta, pinned=installer["runtime_files"](files,Path(stage))
            for rel, src in pinned.items():
                dest=repo/rel
                dest.parent.mkdir(parents=True,exist_ok=True)
                shutil.copyfile(src,dest)
        (repo/"factory/kit.lock.json").write_text(json.dumps(dict(runtime=meta)))
        return installer["check_runtime"](repo,meta["revision"])
    runtime=pin_runtime()
    coordinator=KIT/"scripts/coordination.ts"
    deno=["deno","run","--allow-read","--allow-write","--allow-run=swamp,git"]
    fixture=root/"launch.ts"
    fixture.write_text('import {launchDelivery} from '+json.dumps(coordinator.as_uri())+
                       ';Deno.exit(await launchDelivery(await new Response(Deno.stdin.readable).json()));')
    for case in cases:
        ticket = dict(workItem=case, sourcePath=str(source), sourceRemote=".",
                      goal="An operator can pause scheduled notifications without losing alerts.",
                      criteria=["bad"] if case == "invalid-ticket" else [
                          "Control: When the operator pauses notifications, the panel shows paused.",
                          "Control: While paused, the application queues no new messages."],
                      outOfScope="Editing templates.", watchOutFor="Old clients.",
                      appetite="Half a day.", ticketBrief="Offline workflow fixture.",
                      complexity="xs", lane="direct", driver="astra", enableGeminiReview=False,
                      kitSkillsDir=str(skills), worktreeRoot=str(root / "trees"),
                      verifyCommand="echo 'Tests: 2 passed, 2 total'")
        if case=="parent-moved":
            ticket["expectedParentCommit"]="f"*40
        if case=="delegated":
            ticket["expectedParentCommit"]=subprocess.check_output(["git","rev-parse","HEAD"],cwd=source,text=True).strip()
        gated=case in {"revision","received","restart","restart-moved","guided-unsafe-code","rejected","approved","stale-design","escalate"}
        if case in ("repair","repair-choice","blocked-review") or case.startswith("standin-"):
            ticket.update(complexity="small",enableGeminiReview=True,enableCodexSecurity=True)
        if case.startswith("standin-"):
            ticket.update(driver="opus")
        ticket.update(lane={"received":"guided","guided-unsafe-code":"guided","delegated-unsafe-pr":"delegated","rejected":"guided","escalate":"delegated","approved":"guided","stale-design":"design-gate","design-only":"design-only","delegated":"delegated"}.get(case,"direct"),ownerDecisions="Keep alerts active.",
                          designNoteMarkdown="Pause notifications by lane.\n\nNeeds from you: none.\n\n## Domain Design\nControl: The NotificationLane aggregate keeps alerts active.")
        ticket["designNoteMarkdown"]+="\nFactory decisions: "+json.dumps([dict(
            category="paid-infrastructure" if case in ("material","revision","escalate") else "implementation",
            recommendation="Keep existing alerts",reason="Preserve current behaviour")])
        if case in ("revision","rejected","received") or case.startswith("base-"):
            # Other fixtures stay suspended at publication, so give each legacy writer its own repo.
            isolated=root/(case+"-source")
            subprocess.run(["git","clone","-q","--no-local",str(source),str(isolated)],check=True)
            ticket.update(sourcePath=str(isolated))
            if case.startswith("base-"):
                (isolated/"shared.txt").write_text("\n".join(["first",*map(str,range(12)),"last",""]))
                for args in (["config","user.name","Test"],["config","user.email","test@example.invalid"],
                             ["config","commit.gpgSign","false"],["add","-A"],["commit","-qm","shared"]):
                    subprocess.run(["git",*args],cwd=isolated,check=True)
        if "restart" in case:
            tree=root/"trees"/case
            subprocess.run(["git","worktree","add","-qb","factory/"+case,str(tree)],cwd=source,check=True)
            subprocess.run(["git","-c","user.name=Test","-c","user.email=test@example.invalid",
                            "commit","--allow-empty","-qm","existing work"],cwd=tree,check=True)
            head=subprocess.check_output(["git","rev-parse","HEAD"],cwd=tree,text=True).strip()
            ticket.update(lane="delegated",restartFrom="00000000-0000-4000-8000-000000000001",restartHead=head)
        if case.startswith("model-list"):
            ticket.update(complexity="small",enableGeminiReview=True,enableCodexSecurity=True)
            ticket["designNoteMarkdown"]+="\nFORMAL_MODEL "+json.dumps(MODEL)
        if case=="delegated":
            ticket.update(driver="opus",longHelperTrial=True)
        if case.startswith("coverage-"):
            ticket["criteria"].extend(["Overdue notice: When a loan passes its due date, send one email.",
                                       "Fine total: When a week passes, add the weekly charge."])
        if case in ("design-only","delegated","format-retry") or case.startswith("coverage-"):
            del ticket["designNoteMarkdown"]
        if case in ("material","auto-sql","full","update","unsafe-code","unsafe-pr","status-choice","required-choice","missing-choice","conflict-choice","full-restart","full-restart-off","model-list-full"):
            gates=[dict(id="suite",kind="test",command=ticket.pop("verifyCommand"),preReview=case in ("full","update"))]
            ticket.update(lane="full-delivery",sourceRemote="origin",enableGeminiReview=True,gates=gates)
            (repo/"factory-kit.yaml").write_text(json.dumps(dict(schemaVersion=2,delivery={
                "lanes":{"full-delivery":dict(publishPullRequest=True,maxRestarts=3 if case=="full-restart" else 0)}},targets=[dict(
                repoPath=str(source),repositoryUrl="https://github.com/fixture/example",stage5Gates=gates)])))
        if case in ("full","update"):
            ticket.update(driver="opus",screenshots=["uat.png"])
        if case=="full":
            del ticket["designNoteMarkdown"]
            ticket.update(issueKey="EX-123",ticketContext=dict(example="value"))
        if case.startswith("sql"):ticket.update(enableGeminiReview=True)
        if case in ("repair","standin-sensitive"):
            # A sensitive xs change must get both seats on the original and repaired head.
            ticket.update(complexity="xs",sensitive=True)
            mutation = dict(id="lose-selection", invariant="SelectionPreserved",
                            command="echo 'Error: Invariant SelectionPreserved is violated.' >&2; exit 12")
            ticket["gates"] = [
                dict(id="suite", kind="test", command=ticket.pop("verifyCommand")),
                dict(id="model", kind="tla", command="true",
                     criticalInvariants=["SelectionPreserved"], mutations=[mutation])]
        workflow="@rogueco/factory-deliver"
        if case=="restart":
            workflow=runtime["workflow"]
            ticket.update(kitSkillsDir=str(repo/runtime["skills"]),kitBehaviorName=runtime["behavior"])
        cmd=["swamp","workflow","run",workflow,"--stdin","--json","--no-telemetry"]
        if case=="restart":
            ticket.update(sourceBase="main",coordination=dict(paths=["note.txt"]),issueKey="EX-124")
            cmd=deno+[str(fixture)]
        calls = root/("calls-"+case)
        if case=="standin-cancel":
            cancel_during_review(cmd, ticket, repo, calls)
            print(case, "passed", flush=True)
            continue
        result = subprocess.run(cmd, input=json.dumps(ticket),
                                text=True, capture_output=True, timeout=120, cwd=repo)
        if not result.stdout.strip():
            raise RuntimeError(result.stderr[-1500:])
        try: data = json.loads(result.stdout)
        except ValueError: raise RuntimeError(result.stdout[:2300])
        if case in ("parent-moved","delegated"):
            steps={s["name"]:s["status"] for j in data["jobs"] for s in j["steps"]}
            assert steps["ensure-worktree"]=="skipped",steps
            if case=="parent-moved":
                assert data["status"]=="failed" and steps["ensure-stacked-worktree"]=="failed",steps
                assert "baseCommit is" in result.stdout,result.stdout[-900:]
                print(case, "passed",flush=True)
                continue
            assert steps["ensure-stacked-worktree"]=="succeeded",steps
        if case=="standin-sensitive":
            steps={s["name"]:s["status"] for j in data["jobs"] for s in j["steps"]}
            assert data["status"]=="failed" and steps["check-council-gate"]=="skipped",steps
            assert steps["council-ddd-verdict"]=="succeeded",steps
            for seat in ("security-verdict","engineering","gemini-outcome"):
                assert steps["council-"+seat]=="failed",steps
            for text in ("Nobody could do the security review","gpt-6.3-astra (signed out), gemini-4-neon (out of usage)"):
                assert text in result.stdout,result.stdout[-2000:]
            assert "claude" not in calls.read_text().split(),calls.read_text()
            head=subprocess.check_output(["git","rev-parse","HEAD"],cwd=root/"trees"/case,text=True)
            (root/"restored").touch()
            calls.unlink()
            result=subprocess.run(["swamp","workflow","resume",workflow,"--run",data["id"],"--json","--no-telemetry"],cwd=repo,text=True,capture_output=True,timeout=120)
            data=json.loads(result.stdout)
            # Only the missing reviews run again. The build and finished design review stay.
            assert sorted(calls.read_text().split())==["agy","agy","codex"],calls.read_text()
            assert head==subprocess.check_output(["git","rev-parse","HEAD"],cwd=root/"trees"/case,text=True)
        if case in ("model-list","model-list-rejected"):
            # The repair listed one more fault. Nothing checks it until the owner has answered.
            steps={s["name"]:s["status"] for j in data["jobs"] for s in j["steps"]}
            assert data["status"]=="suspended" and steps["model-list-approval"]=="waiting",(steps,data.get("error"))
            assert steps["verify-machine-gates"]=="pending",steps
            head=subprocess.check_output(["git","rev-parse","HEAD"],cwd=root/"trees"/case,text=True).strip()
            payload=dict(decision="approve" if case=="model-list" else "reject",commitSha=head,note="Reviewed the added fault")
            subprocess.run(["swamp","workflow","signal",data["signalWaits"][0]["waitId"],"--payload",json.dumps(payload),"--no-telemetry"],cwd=repo,check=True,capture_output=True,timeout=60)
            result=subprocess.run(["swamp","workflow","resume",workflow,"--run",data["id"],"--json","--no-telemetry"],cwd=repo,text=True,capture_output=True,timeout=120)
            data=json.loads(result.stdout)
        if case.startswith("sql"):
            assert data["status"]=="suspended",data.get("error")
            head=subprocess.check_output(["git","rev-parse","HEAD"],cwd=root/"trees"/case,text=True).strip()
            payload=dict(decision="approve",commitSha=head if case=="sql" else "f"*40,note="Reviewed SQL")
            subprocess.run(["swamp","workflow","signal",data["signalWaits"][0]["waitId"],"--payload",json.dumps(payload),"--no-telemetry"],cwd=repo,check=True,capture_output=True,timeout=60)
            result=subprocess.run(["swamp","workflow","resume",workflow,"--run",data["id"],"--json","--no-telemetry"],cwd=repo,text=True,capture_output=True,timeout=60)
            data=json.loads(result.stdout)
        if case.startswith("restart"):
            assert data["status"]=="suspended" and not (tree/"note.txt").exists(),data.get("error")
            if case=="restart":
                # The pinned workflow gives the reporter the pinned helpers, not the current ones.
                assert reported(root,data["id"])==["begin "+runtime["skills"]+"/setup-factory"],(root/"reports").read_text()
                assert summary(root,"begin",data["id"])["outcome"] is None
                check=subprocess.run(deno+[str(coordinator),"status"],cwd=repo,capture_output=True,text=True)
                assert check.returncode==0,check.stderr
                active=json.loads(check.stdout)["active"]
                assert sum(a["runId"]==data["id"] for a in active)==1,active
                duplicate=subprocess.run(cmd,input=json.dumps(ticket),text=True,cwd=repo,capture_output=True)
                assert duplicate.returncode and "duplicate work item" in duplicate.stderr,duplicate.stderr
                # A second ticket builds in the same repository, and in the same file, meanwhile.
                peer={k:v for k,v in ticket.items() if not k.startswith("restart")}|dict(workItem="parallel")
                second=subprocess.run(cmd,input=json.dumps(peer),text=True,cwd=repo,capture_output=True,timeout=120)
                assert "Overlap with restart in note.txt" in second.stderr,second.stderr
                assert json.loads(second.stdout)["status"]=="suspended",second.stdout[-900:]
                assert (root/"trees/parallel/note.txt").exists() and not (tree/"note.txt").exists()
                active=json.loads(subprocess.check_output(deno+[str(coordinator),"status"],cwd=repo,text=True))["active"]
                assert {a["item"]:a["changedFiles"] for a in active if a.get("base")}=={"restart":0,"parallel":1},active
                (repo/flow).write_text(text+"\n# Subsequent revision\n")
                assert pin_runtime()["workflow"]!=workflow
            if case=="restart-moved":
                (tree/"untracked").write_text("new work")
        if gated and data["status"]=="suspended" and case in ("restart","revision","rejected","received"):
            def relay(*args):
                return subprocess.run(deno+[str(coordinator),*args],cwd=repo,text=True,capture_output=True,timeout=75)
            rid=data["id"]
            if case=="received":
                progress=relay("progress",rid,rid)
                assert progress.returncode==0,progress.stderr
                snapshot,=json.loads(progress.stdout)
                assert snapshot["item"]==case and snapshot["status"]=="suspended",snapshot
                assert any(s["status"]=="waiting" for s in snapshot["steps"]),snapshot
                assert "ticketBrief" not in progress.stdout and "outputs" not in progress.stdout
                unknown=relay("progress","00000000-0000-4000-8000-000000000099")
                assert unknown.returncode==1 and json.loads(unknown.stdout)[0]["status"]=="unknown"
            review=relay("review",rid)
            assert review.returncode==0, review.stderr
            pending=json.loads(review.stdout)
            key=["decide",rid,pending["waitId"],pending["digest"]]
            assert relay(*key[:3],"0"*64,"approve","Wrong snapshot").returncode!=0
            if case=="received":
                assert relay("resume",rid).returncode!=0
                payload=json.dumps(dict(decision="approve",digest=key[3],note="Reviewed"))
                subprocess.run(["swamp","workflow","signal",key[2],"--payload",payload,"--json","--no-telemetry"],
                               cwd=repo,check=True,capture_output=True,timeout=60)
                status=json.loads(relay("status").stdout)["active"]
                assert next(r for r in status if r["runId"]==rid)["designState"]=="decision-received",status
                assert relay(*key,"approve","Repeat").returncode!=0
                result=relay("resume",rid)
            elif case=="rejected":
                result=subprocess.run(deno+[str(signal_helper),"reject","Declined","--wait",key[2],"--digest",key[3],"--repo-dir",str(repo)],
                                      cwd=repo,text=True,capture_output=True,timeout=75)
            else:
                decision="revise" if case=="revision" else "approve"
                result=relay(*key,decision,"Add an alerts guard" if case=="revision" else "Reviewed")
            assert result.stdout.strip(),result.stderr
            data=json.loads(result.stdout)
            if case=="revision":
                assert data["status"]=="suspended" and not (root/"trees"/case/"note.txt").exists(),str(data.get("error"))
                review=relay("review",rid)
                assert review.returncode==0,review.stderr
                new=json.loads(review.stdout)
                assert new["revised"] and new["digest"]!=pending["digest"] and new["waitId"]!=pending["waitId"]
                assert relay(*key,"approve","Superseded").returncode!=0
                result=relay("decide",rid,new["waitId"],new["digest"],"approve","Reviewed revision")
                assert result.stdout.strip(),result.stderr
                data=json.loads(result.stdout)
            assert relay(*key,"approve","Repeated").returncode!=0
        elif gated and data["status"]=="suspended":
            note, = (root/"trees").glob(case+"-design-note-*.md")
            digest=note.stem.split("-")[-1]
            assert note.read_text()==ticket["designNoteMarkdown"] and len(digest)==64
            if case=="stale-design":
                digest="f"*64
            # Exercise raw Swamp input too. Stale responses must fail inside the workflow.
            payload=json.dumps(dict(decision="approve",digest=digest,note="Reviewed"))
            result=subprocess.run(["swamp","workflow","signal",data["signalWaits"][0]["waitId"],"--payload",payload,"--json","--no-telemetry"],
                                  cwd=repo,text=True,capture_output=True,timeout=60)
            assert result.returncode==0,(result.stderr,result.stdout[:500])
            runs=json.loads(subprocess.check_output(["swamp","workflow","history","list","--json","--no-telemetry"],cwd=repo))["results"]
            run, = [r for r in runs if r["inputs"]["workItem"]==case]
            cmd=["swamp","workflow","resume",workflow,"--run",run["runId"],"--json","--no-telemetry"]
            result=subprocess.run(cmd,
                                  cwd=repo,text=True,capture_output=True,timeout=60)
            assert result.stdout.strip(),result.stderr
            data=json.loads(result.stdout)
        if data.get("status")=="failed" and not case.endswith("-choice") and case not in ("material","auto-sql","full-restart","full-restart-off","restart-moved","coverage-incomplete","guided-unsafe-code","delegated-unsafe-pr","unsafe-code","unsafe-pr","sql-stale","late-choice","invalid-ticket","missing-model","rejected","stale-design","blocked-review","model-list-rejected","model-list-full"):
            print([s.get("error") for j in data["jobs"] for s in j["steps"] if s["status"]=="failed"],data.get("error"))
        steps = {s["name"]: s["status"] for j in data["jobs"] for s in j["steps"]}
        assert not list((repo/".swamp/factory-reviews").glob("*")), "stale review checkout"
        if data["status"] in ("succeeded","failed"):
            # However a run ends, the reporter gets an outcome. Only recorded evidence makes it a success.
            ended=summary(root,"finish",data["id"])["outcome"]
            proof="save-design-note" if ticket["lane"]=="design-only" else "require-pr-evidence"
            assert ended=="failed" or ended=="succeeded" and steps[proof]=="succeeded",(ended,steps)
        if case in ("format-retry","coverage-retry","coverage-incomplete"):
            assert steps["correct-design-format"]=="succeeded",steps
        if case=="coverage-incomplete":
            assert data["status"]=="failed" and steps["save-design-note"]=="failed",steps
            assert "design.group.uncovered" in result.stdout and steps["converge-implement"]=="skipped", steps
            assert not list((root/"trees").glob(case+"-design-note-*.md"))
            print(case, "passed", flush=True)
            continue
        if case=="coverage-retry":
            note, = (root/"trees").glob(case+"-design-note-*.md")
            text=note.read_text()
            assert "NotificationLane aggregate" in text and text.count("Factory decisions:")==1
            assert "Overdue notice: test one email per loan" in text and "Fine total: verify" in text
        if case=="delegated":assert steps["correct-design-format"]=="skipped",steps
        if ticket["lane"]=="full-delivery":
            assert data["status"]!="suspended" and not data.get("signalWaits"),steps
        if case in ("full-restart-off","full-restart"):
            assert steps["validate-ticket"]=="failed" and steps["converge-implement"]=="skipped",steps
            assert not (remote/"refs/heads/factory"/case).exists()
        elif case in ("material","auto-sql"):
            assert "Full Delivery parked" in result.stdout,(steps,str(data.get("error")))
            assert not (remote/"refs/heads/factory"/case).exists()
            assert steps["save-design-note" if case=="material" else "pin-review"]=="failed",steps
            assert steps["council-ddd"]!="succeeded",steps
            if case=="material": assert steps["converge-implement"]=="skipped",steps
            records=subprocess.check_output(["swamp","data","list","factory-kit-delivery","--json","--no-telemetry"],cwd=repo,text=True)
            assert "outcome-state-"+case in records, records[:400]
        elif case.endswith(("unsafe-code","unsafe-pr")):
            gate="pre-review-gates" if case.endswith("unsafe-code") else "save-pr-writeup"
            assert steps[gate]=="failed" and "Betterleaks found" in result.stdout,steps
            assert not (root/"pr.json").exists() and not (remote/"refs/heads/factory"/case).exists()
        elif case=="update":
            assert data["status"]=="succeeded" and int((root/"reads").read_text())==3,steps
            assert (root/"updated-body").read_text().count("uat.png")==1
            assert (remote/"refs/heads/factory/update").exists() and not (root/"pr.json").exists()
        elif case=="sql-stale":
            assert steps["pin-review"]=="failed" and steps["council-ddd"]!="succeeded",steps
        elif case.endswith("-choice"):
            assert not (remote/"refs/heads/factory"/case).exists()
            writer = "repair-implement" if case=="repair-choice" else "converge-implement"
            assert steps["check-scope-"+writer]=="failed" and steps.get("finalize-delivery")!="succeeded",steps
            expected = "Missing or ambiguous" if case in ("missing-choice","conflict-choice") else "Material decision reported"
            assert expected in result.stdout, steps
        elif case=="full":
            assert steps["correct-design-format"]=="succeeded" and steps["design-approval"]=="skipped",steps
            # A failing reporter runs once at each end and never changes the delivery.
            assert steps["report-begin"]==steps["report-finish"]=="failed",steps
            assert reported(root,data["id"])==[phase+" skills/setup-factory" for phase in ("begin","finish")],(root/"reports").read_text()
            report=summary(root,"finish",data["id"])
            assert report["outcome"]=="succeeded" and report["branch"]=="factory/full",report
            assert report["jobs"]==[dict(name=j["name"],status=j["status"],completedAt=j.get("completedAt"))
                for j in data["jobs"] if j["name"]!="lifecycle-report"],report["jobs"]
            assert report["verifiedSha"]==subprocess.check_output(["git","rev-parse","HEAD"],cwd=root/"trees"/case,text=True).strip()
            assert report["run"]["inputs"]["ticketContext"]==dict(example="value"),report["run"]["inputs"]
            assert report["review"]["approved"] is True and report["review"]["sha"]==report["verifiedSha"],report["review"]
            assert report["usage"]["byModel"],report
            assert "Inspect `uat.png`" in json.loads((root/"pr.json").read_text())[0]["body"]
            assert not (root/"trees"/case/"legacy.env").exists()
            assert not (root/"hook-executed").exists()
            assert steps["council-security"]==steps["council-engineering"]=="succeeded",steps
            assert data["status"]=="succeeded" and steps["await-publication"]=="skipped",steps
            assert steps["require-pr-evidence"]=="succeeded"
            assert json.loads((root/"pr.json").read_text())[0]["head"]["sha"]==subprocess.check_output(
                ["git","rev-parse","HEAD"],cwd=root/"trees"/case,text=True).strip()
        elif case=="design-only":
            assert data["status"]=="succeeded" and steps["save-design-note"]=="succeeded" and steps["ensure-worktree"]=="skipped",steps
            assert all(v=="skipped" for k,v in steps.items() if k not in ("validate-ticket","resolve-orchestration","lead-design","check-design-format","save-design-note","report-begin","report-finish")), steps
            # The reporter also hears about runs without a ticket key.
            assert steps["report-begin"]==steps["report-finish"]=="failed",steps
            assert reported(root,data["id"])==[phase+" skills/setup-factory" for phase in ("begin","finish")],(root/"reports").read_text()
            report=summary(root,"finish",data["id"])
            assert report["outcome"]=="succeeded" and report["verifiedSha"] is None and report["review"] is None,report
            assert summary(root,"begin",data["id"])["outcome"] is None
            assert report["run"]["inputs"]["lane"]=="design-only" and report["run"]["inputs"]["issueKey"]=="",report["run"]
            assert steps["lead-design"]=="succeeded" and not (root/"trees"/case).exists()
        elif case=="model-list-rejected":
            assert data["status"]=="failed" and steps["approve-model-list"]=="failed",steps
            assert steps["verify-machine-gates"]!="succeeded" and "did not approve" in result.stdout,steps
        elif case=="model-list-full":
            assert steps["check-scope-model-list"]=="failed" and "Full Delivery parked" in result.stdout,steps
            assert steps["verify-machine-gates"]!="succeeded",steps
            assert not (remote/"refs/heads/factory"/case).exists()
        elif case=="blocked-review":
            assert data["status"]=="failed" and steps["final-check-council-gate"]=="succeeded",steps
            assert steps["require-pr-evidence"]=="failed" and steps["await-publication"]=="skipped",steps
        elif case in ("rejected","stale-design","restart-moved"):
            assert steps["record-design-response" if case=="stale-design" else "require-approved-design"]=="failed" and steps["converge-implement"]=="skipped",steps
        elif case == "invalid-ticket":
            assert steps["validate-ticket"] == "failed" and steps["ensure-worktree"] == "skipped", steps
            assert reported(root,data["id"])==["finish skills/setup-factory"],(root/"reports").read_text()
        elif case == "missing-model":
            assert steps["require-mechanical-pass"] == "failed", steps
            assert steps.get("council-ddd") != "succeeded" and steps["repair-mechanical"] == "skipped", steps
        else:
            assert data["status"] == "suspended" and steps["await-publication"] == "waiting", steps
            assert steps["final-council-ddd"] == ("succeeded" if case in ("repair","standin-security","standin-declined","base-late","model-list") else "skipped"),steps
            assert steps["model-list-approval"]==("succeeded" if case=="model-list" else "skipped"),steps
            if case=="model-list":
                # One intact check and both faults, the added one included.
                ledger = max((repo/".swamp/factory-evidence").glob("factory-formal-*.json"),key=lambda p:p.stat().st_mtime)
                assert json.loads(ledger.read_text())["attempts"]==3, ledger.read_text()
            if case.startswith("base-"):
                tree=root/"trees"/case
                assert steps["refresh-base"]==steps["refresh-base-final"]=="succeeded",steps
                assert steps["repair-mechanical"]==("succeeded" if case=="base-conflict" else "skipped"),steps
                assert (tree/"shared.txt").read_text().split()[::13]==["ticket","last" if case=="base-conflict" else "other"]
                # The published commit contains the other ticket, and its diff holds only this one.
                subprocess.run(["git","merge-base","--is-ancestor","main","HEAD"],cwd=tree,check=True)
                diff=subprocess.check_output(["git","diff","--name-only","main...HEAD"],cwd=tree,text=True)
                assert diff.split()==["note.txt","shared.txt"],diff
            if case.startswith("standin-"):
                check_stand_ins(case, steps, repo, (repo/".swamp/factory-pr"/(case+"-pr.md")).read_text(), calls.read_text())
            if case=="ready":
                assert steps["council-security"]==steps["council-engineering"]=="skipped",steps
            if case=="repair":
                for seat in ("security","engineering"):
                    assert steps["council-"+seat]=="succeeded",steps
                for seat in ("council-security-retry","final-council-ddd-retry"):
                    assert steps[seat]=="succeeded",steps
                for seat in ("council-ddd-retry","final-council-security-retry"):
                    assert steps[seat]=="skipped",steps
                ledgers=list((repo/".swamp/factory-evidence").glob("factory-formal-*.json"))
                assert len(ledgers)==1 and json.loads(ledgers[0].read_text())["attempts"]==2, ledgers
                for seat in ("security","engineering","gemini-outcome"):
                    assert steps["final-council-"+seat]=="succeeded", steps
            assert steps["finalize-delivery"] == "succeeded" and steps["require-pr-evidence"] == "pending", steps
        if case=="full":
            records = "".join(subprocess.check_output(
                ["swamp","data","list",name,"--json","--no-telemetry"], cwd=repo,
                text=True, timeout=60) for name in ("factory-kit-delivery", "factory-kit-delivery-full"))
            for stage in ("preflight","pre-review","final","pr","publication"):
                assert "secret-scan-"+stage+"-full" in records, stage
        print(case, "passed", flush=True)


def reported(root, run):
    """Calls the reporter received for one run, without the run ID."""
    calls = [line.split() for line in (root / "reports").read_text().splitlines()]
    return [phase + " " + skills for phase, run_id, skills in calls if run_id == run]


def summary(root, phase, run):
    return json.loads((root / f"summary-{phase}-{run}.json").read_text())


def cancel_during_review(cmd, ticket, repo, calls):
    """Cancelling stops the review. It must never look like an unavailable reviewer."""
    def swamp(*args):
        return json.loads(subprocess.check_output(["swamp", "workflow", *args, "--json", "--no-telemetry"],
                                                  cwd=repo, timeout=60))
    log = calls.with_suffix(".log")
    with open(log, "w") as output:
        run = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=output, stderr=output, text=True, cwd=repo)
        run.stdin.write(json.dumps(ticket))
        run.stdin.close()
        deadline = time.monotonic() + 90
        while not calls.exists() or "agy" not in calls.read_text().split():
            assert run.poll() is None and time.monotonic() < deadline, log.read_text()[-1500:]
            time.sleep(0.2)
        active, = [r for r in swamp("history", "list")["results"] if r["inputs"]["workItem"] == ticket["workItem"]]
        cancel = subprocess.Popen(["swamp", "workflow", "cancel", "--run", active["runId"], "--no-telemetry"],
                                  cwd=repo, stdout=subprocess.DEVNULL)
        # Collect the run first. Cancel waits until its process has gone.
        run.wait(timeout=60)
        assert cancel.wait(timeout=60) == 0
    status = swamp("history", "get", active["runId"])["status"]
    assert status in ("cancelled", "canceled"), status
    assert not {"codex", "claude"} & set(calls.read_text().split()), calls.read_text()


def check_stand_ins(case, steps, repo, body, calls):
    away = "gpt-6.3-astra (signed out)"
    if case in ("standin-security", "standin-declined"):
        if case == "standin-declined":
            away = "gpt-6.3-astra (declined the review)"
            # One second chance in each round, not a format retry as well.
            assert steps["council-security-retry"] == "skipped", steps
            assert calls.split().count("codex") == 2, calls
        # The stand-in asked for a change, then reviewed the repair.
        assert steps["council-security"] == steps["repair-implement"] == "succeeded", steps
        assert steps["final-council-security-verdict"] == "succeeded", steps
        assert "- **Security:** gemini-4-neon. Unavailable: " + away in body and "**Outcome:**" not in body, body
    elif case == "standin-self":
        assert steps["council-ddd"] == steps["council-security"] == "failed", steps
        assert calls.split().count("claude") == 4, calls
        own = "claude-opus-5-6 in a new session. The same model built this change. Unavailable: "
        for seat in ("Security", "Engineering", "Outcome"):
            assert f"- **{seat}:** {own}" in body, body
        # Opus is the usual design reviewer, so asking it again is no stand-in.
        assert "**Design:**" not in body, body
        # The improvement report counts the stand-in's review, not the seat record that repeats it.
        evidence = runpy.run_path(str(KIT / "skills/factory-improve/evidence.py"))
        names = {record["name"] for record in evidence["query"](repo)}
        assert "gemini-standin-self-council-security" in names, names
        assert not any(name.startswith("seat-") for name in names), names
    else:
        assert "Stand-in reviewers" not in body, body


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("installed", type=Path, help="Swamp controller to copy @swamp/git from")
    parser.add_argument("archive", type=Path, nargs="?", help="packaged extension to test instead of the source")
    parser.add_argument("--part", default="1/1", help="run part of the cases, such as 2/6. Start the parts together")
    parser.add_argument("--case", action="append", choices=CASES, help="run one case. Repeat for more")
    args = parser.parse_args()
    part, parts = map(int, args.part.split("/"))
    assert 1 <= part <= parts, "Use a part such as 2/6"
    chosen = [c for c in CASES if c in args.case] if args.case else CASES
    with tempfile.TemporaryDirectory() as tmp:
        smoke(Path(tmp).resolve(), args.installed.resolve(), args.archive and args.archive.resolve(),
              chosen[part - 1::parts])
