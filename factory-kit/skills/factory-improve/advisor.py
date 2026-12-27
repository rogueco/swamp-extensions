"""Bounded selection from aggregate facts. No repository or ticket text in prompts."""
import hashlib
import http.client
import json
import os
import subprocess
from pathlib import Path

from checks import CATALOG, source


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def api(prompt, key):
    body = json.dumps(dict(model="gpt-5.4-mini-2026-03-17", input=prompt, store=False,
                           max_output_tokens=1200, text={"format": {"type": "json_object"}}))
    if len(body.encode()) > 16000:
        raise ValueError("Request too large")
    conn = http.client.HTTPSConnection("api.openai.com", timeout=60)
    try:
        conn.request("POST", "/v1/responses", body,
                     {"Authorization": "Bearer " + key, "Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError("Provider unavailable")
        return json.loads(response.read())
    finally:
        conn.close()


def totals(state, now):
    entries = [e for e in state.get("charges", {}).values() if e["month"] == now[:7]]
    return dict(spend=round(sum(e.get("usd", 0) for e in entries), 7),
                reserved=sum(e["hold"] for e in entries if "usd" not in e))


def choose(options, topics, config, state, persist, now):
    provider = config.get("provider", "off")
    if not options or provider == "off":
        return [], "No eligible checks" if not options else "Local templates"
    # Only fixed vocabulary and counts leave the evidence store.
    prompt = ('Return JSON {"rules":[{"detector":"ID","also":""}]}. Pick up to five detectors. '
              'Use the exact ID string alone. Set also to a second ID only when a conjunction '
              'is necessary. Prioritise earlier detection of repeated objective failures. '
              'Eligible checks with independent ticket counts ' +
              json.dumps([{"ID": k, "tickets": n, "title": CATALOG[k][0]} for k, n in sorted(options.items())]) +
              ' Council topics (unverified) ' + json.dumps(topics, sort_keys=True))
    token = fingerprint([provider, prompt])
    cache = state.setdefault("selections", {})
    if token in cache:
        return cache[token], "Reused previous analysis"
    try:
        if provider == "apple":
            helper = Path(".swamp/factory-improve/analyse").resolve()
            output = subprocess.run([str(helper)], input=prompt, capture_output=True, text=True,
                                    timeout=90, check=True).stdout
            result = json.loads(output)
            status = "On-device model"
        elif provider == "openai":
            key = os.getenv("OPENAI_API_KEY")
            if not key:
                return [], "API key unavailable"
            ledger = state.setdefault("charges", {})
            if token in ledger:
                return [], "Already requested"
            # 16 KB maximum request, 1,200 output tokens. Reserve a conservative upper
            # bound before I/O. An unpriced or interrupted attempt retains its hold.
            hold = 0.10
            if (hold > config.get("analysisUSD", 5) or
                    sum(totals(state, now).values()) + hold > config.get("monthlyUSD", 25)):
                return [], "Budget held"
            ledger[token] = dict(month=now[:7], hold=hold)
            persist()
            reply = api(prompt, key)
            usage = reply["usage"]
            usd = (usage["input_tokens"] * .75 + usage["output_tokens"] * 4.50) / 1e6
            if usd >= 0:
                ledger[token]["usd"] = usd
                persist()
            result = json.loads(next(c["text"] for m in reply["output"] for c in m.get("content", [])
                                     if c["type"] == "output_text"))
            status = "API model"
        else:
            raise ValueError("Unknown provider")
        selected = []
        for item in result["rules"][:5]:
            ids = sorted({item["detector"], item.get("also", "")} - {""})
            if ids and all(k in options for k in ids):
                if len({source([k]) for k in ids}) != 1:
                    selected.extend([k] for k in ids if [k] not in selected)
                    continue
                if ids not in selected:
                    selected.append(ids)
        cache[token] = selected
        return selected, status if selected else "Model returned no usable selection"
    except (OSError, subprocess.SubprocessError, http.client.HTTPException, StopIteration,
            KeyError, TypeError, ValueError, AttributeError):
        return [], "Model unavailable"
