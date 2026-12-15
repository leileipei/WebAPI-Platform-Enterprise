"""Check 2.0 takeover availability in addition to the independent signature audit."""
import argparse
import json
from pathlib import Path
import re


def check(stream):
    seen = {"/time": set(), "/history": set()}
    for number, line in enumerate(stream, 1):
        if not line.endswith(b"\n"):
            raise ValueError(f"Incomplete audit record {number}")
        record = json.loads(line)
        if not isinstance(record, dict) or not isinstance(record.get("path"), str):
            raise ValueError(f"Malformed audit record {number}")
        role = record["path"]
        if role not in seen:
            continue
        status = record.get("status")
        if status != 200:
            raise ValueError(f"Refusal at record {number}: {role} HTTP {status}")
        digest = record.get("requestSha256")
        response = record.get("responseBase64")
        if (record.get("requestComplete") is not True
                or not isinstance(response, str) or not response.strip()
                or not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest)
                or digest in seen[role]):
            raise ValueError(f"Incomplete or repeated {role} challenge at record {number}")
        seen[role].add(digest)
    if not seen["/time"] or seen["/time"] != seen["/history"]:
        raise ValueError("Missing time or history response for the same challenge")
    return len(seen["/time"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audit", type=Path)
    args = parser.parse_args()
    try:
        with args.audit.open("rb") as audit:
            print(json.dumps({"completeChallengePairs": check(audit)}))
    except (ValueError, OSError) as error:
        parser.exit(1, f"Legacy challenge check failed: {error}\n")
