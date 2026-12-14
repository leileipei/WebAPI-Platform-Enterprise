"""Keep atomic witness observation updates on one project-local filesystem."""
from copy import deepcopy
from pathlib import PurePosixPath


DESTINATION = "/isolated-observations"
OWNER_LABELS = {"scenario": "com.webapi.preprod.owner", "observer": "com.webapi.local.replacement.owner"}


def access(writer):
    if writer not in OWNER_LABELS:
        raise ValueError("Unexpected observation writer")
    return {"witness": "ro", writer: "rw"}


def attach(compose, labels, *, writer="scenario"):
    modes = access(writer)
    if not labels.get(OWNER_LABELS[writer]):
        raise ValueError("Missing observation owner")
    volumes = compose["volumes"]
    if "observations" in volumes:
        raise ValueError("Observation storage already defined")
    for service in compose["services"].values():
        for entry in service.get("volumes", []):
            source = entry.split(":")[0] if isinstance(entry, str) else entry.get("source")
            if source == "observations":
                raise ValueError("Observation volume already mounted")
    mounts = {name: compose["services"][name]["volumes"] for name in modes}
    for entries in mounts.values():
        for entry in entries:
            # This fixed lab uses short-form volume definitions with a mode.
            if not isinstance(entry, str) or len(entry.split(":")) != 3:
                raise ValueError("Unexpected lab mount")
            target = PurePosixPath(entry.split(":")[1])
            if target == PurePosixPath(DESTINATION) or target.is_relative_to(DESTINATION):
                raise ValueError("Conflicting observation mount")
    volumes["observations"] = {"labels": dict(labels)}
    for name, mode in modes.items():
        mounts[name].append(f"observations:{DESTINATION}:{mode}")


def resident_plan(compose, owner):
    """Create a separate plan for the resident site. Never edit the running definition."""
    plan = deepcopy(compose)
    plan.setdefault("volumes", {})
    labels = {OWNER_LABELS["observer"]: owner}
    sources = set()
    for name, mode in access("observer").items():
        service = plan["services"][name]
        if service["labels"].get(OWNER_LABELS["observer"]) != owner:
            raise ValueError("Unexpected resident service owner")
        mounts = service["volumes"]
        old = [m for m in mounts if isinstance(m, str) and m.endswith(f":{DESTINATION}:{mode}")]
        if len(old) != 1 or old[0].count(":") != 2 or not old[0].startswith("/"):
            raise ValueError("Unexpected observation bind mount")
        sources.add(old[0].split(":")[0])
        mounts.remove(old[0])
    if len(sources) != 1:
        raise ValueError("Observation directories differ")
    attach(plan, labels, writer="observer")
    return plan


def verify(volume, mounts, project, owner, *, writer="scenario"):
    modes = access(writer)
    labels = volume.get("Labels") or {}
    if (volume.get("Name") != project + "_observations"
            or volume.get("Driver") != "local" or volume.get("Scope") != "local"
            or volume.get("Options")
            or not owner or labels.get(OWNER_LABELS[writer]) != owner
            or labels.get("com.docker.compose.project") != project
            or labels.get("com.docker.compose.volume") != "observations"):
        raise ValueError("Unexpected observation volume or owner")
    for name in mounts.keys() - modes.keys():
        if any(m.get("Name") == volume["Name"] for m in mounts[name]):
            raise ValueError("Unexpected observation volume consumer")
    for name, mode in modes.items():
        selected = [m for m in mounts.get(name, []) if m.get("Name") == volume["Name"]
                    or PurePosixPath(m["Destination"]).is_relative_to(DESTINATION)]
        if (len(selected) != 1 or selected[0]["Destination"] != DESTINATION
                or selected[0].get("Type") != "volume" or selected[0].get("Name") != volume["Name"]
                or selected[0].get("RW") is not (mode == "rw")):
            raise ValueError(f"Incorrect {name} observation mount")


if __name__ == "__main__":
    import argparse
    import json
    import os
    from pathlib import Path

    parser = argparse.ArgumentParser(description="Prepare a separate resident witness volume plan")
    parser.add_argument("compose", type=Path)
    parser.add_argument("owner_record", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    plan = resident_plan(json.loads(args.compose.read_bytes()), json.loads(args.owner_record.read_bytes())["owner"])
    with args.output.open("x", encoding="utf-8") as stream:
        json.dump(plan, stream, indent=2)
        stream.write("\n")
