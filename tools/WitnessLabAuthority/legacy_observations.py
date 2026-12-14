"""Keep the 2.0 lab's atomic observation updates on one local filesystem."""
from pathlib import PurePosixPath


DESTINATION = "/isolated-observations"
ACCESS = {"witness": "ro", "scenario": "rw"}


def attach(compose, labels):
    volumes = compose["volumes"]
    if "observations" in volumes:
        raise ValueError("Observation storage already defined")
    mounts = {name: compose["services"][name]["volumes"] for name in ACCESS}
    for entries in mounts.values():
        for entry in entries:
            # This fixed lab uses short-form volume definitions with a mode.
            if not isinstance(entry, str) or len(entry.split(":")) != 3:
                raise ValueError("Unexpected lab mount")
            target = PurePosixPath(entry.split(":")[1])
            if target == PurePosixPath(DESTINATION) or target.is_relative_to(DESTINATION):
                raise ValueError("Conflicting observation mount")
    volumes["observations"] = {"labels": dict(labels)}
    for name, mode in ACCESS.items():
        mounts[name].append(f"observations:{DESTINATION}:{mode}")


def verify(volume, mounts, project, owner):
    labels = volume.get("Labels") or {}
    if (volume.get("Name") != project + "_observations"
            or volume.get("Driver") != "local" or volume.get("Scope") != "local"
            or volume.get("Options")
            or labels.get("com.webapi.preprod.owner") != owner
            or labels.get("com.docker.compose.project") != project
            or labels.get("com.docker.compose.volume") != "observations"):
        raise ValueError("Unexpected observation volume or owner")
    for name, mode in ACCESS.items():
        selected = [m for m in mounts[name] if PurePosixPath(m["Destination"]).is_relative_to(DESTINATION)]
        if (len(selected) != 1 or selected[0]["Destination"] != DESTINATION
                or selected[0].get("Type") != "volume" or selected[0].get("Name") != volume["Name"]
                or selected[0].get("RW") is not (mode == "rw")):
            raise ValueError(f"Incorrect {name} observation mount")
