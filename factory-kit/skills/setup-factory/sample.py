"""Emit synthetic inputs for the opt-in local onboarding walkthrough."""
import datetime
import json
from pathlib import Path
import sys

if __name__ == "__main__":
    if sys.argv[1:] == ["--estimate"]:
        catalogue = json.loads(Path(".swamp/llm-pricing/catalogue.json").read_text())
        model = next(e for e in catalogue["entries"].values() if e["listed"])
        now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")
        print(json.dumps(dict(provider=model["provider"], model=model["model"],
                              asOf=now.replace("+00:00", "Z"), inputTokens=10000,
                              outputTokens=1000, cacheReadTokens=0, cacheWriteTokens=0)))
    else:
        usage = json.loads(sys.argv[1])
        at = usage.pop("asOf")
        call = dict(usage, role="lead", effort="high", callId="example",
                    startedAt=at, finishedAt=at, costUsd=None)
        design = dict(stage="design", startedAt=at, finishedAt=at, agentCalls=[call])
        stage = dict(stage="verify", startedAt=at, finishedAt=at, checksRun=10, checksPassed=True)
        print(json.dumps(dict(runId="example-1", status="done", startedAt=at, finishedAt=at,
                              path=dict(project="example", workItem="example-1", driver="local", useCouncil=False),
                              stages=[design, stage])))
