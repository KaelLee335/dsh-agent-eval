"""Cross-check: load plugin-exported cases with the platform's own models and
compare the platform's evaluator verdicts against the plugin's.

Run from the evaluation platform checkout.
"""
import json
import sys
from pathlib import Path

from benchmark.general import GeneralCase, load_general_jsonl
from evaluators.general import evaluate_general

root = Path(sys.argv[1])

cases = load_general_jsonl(root / "cases.jsonl")
print(f"loaded {len(cases)} cases through the platform's Pydantic loader")

traces = {row["case_id"]: row["steps"] for row in
          (json.loads(line) for line in (root / "traces.jsonl").read_text(encoding="utf-8").splitlines() if line.strip())}
results = {row["case_id"]: row["result"] for row in
           (json.loads(line) for line in (root / "results.jsonl").read_text(encoding="utf-8").splitlines() if line.strip())}
plugin = {row["case_id"]: row for row in json.loads((root / "plugin_verdicts.json").read_text(encoding="utf-8"))}

mismatches = []
for case in cases:
    platform = evaluate_general(case, results[case.case_id], traces[case.case_id])
    mine = plugin[case.case_id]
    for name, item in platform.items():
        got = mine["dimensions"].get(name)
        if got is None:
            mismatches.append((case.case_id, name, "plugin dimension missing", item["applicable"], item["passed"]))
            continue
        if got["applicable"] != item["applicable"]:
            mismatches.append((case.case_id, name, "applicable", item["applicable"], got["applicable"]))
        # The platform omits llm_judge; the plugin has no judge at all.
        if item["applicable"] and got["passed"] != item["passed"]:
            mismatches.append((case.case_id, name, "passed", item["passed"], got["passed"]))

    applicable = [i for i in platform.values() if i["applicable"]]
    platform_passed = bool(applicable) and all(i["passed"] for i in applicable)
    if platform_passed != mine["passed"]:
        mismatches.append((case.case_id, "<overall>", "passed", platform_passed, mine["passed"]))

    print(f"  {case.case_id:16s} platform_passed={platform_passed!s:5s} plugin_passed={mine['passed']!s:5s} "
          f"applicable={len(applicable)}")

print()
if mismatches:
    print(f"MISMATCHES: {len(mismatches)}")
    for case_id, name, field, expected, actual in mismatches:
        print(f"  {case_id:16s} {name:20s} {field:12s} platform={expected!r} plugin={actual!r}")
    sys.exit(1)
print("no mismatches: plugin verdicts agree with the platform evaluators on every dimension")
