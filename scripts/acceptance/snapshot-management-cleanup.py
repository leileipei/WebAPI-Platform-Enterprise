"""Dispose of one owned disposable acceptance fixture and report its observed inventory."""
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
from uuid import UUID


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


root = Path(__file__).resolve().parents[2]
directory = Path(sys.argv[1]).absolute()
require(directory.parent == root / ".runtime" and directory.resolve() == directory, "Expected a local fixture directory")
fixture = json.loads((directory / "fixture.json").read_bytes())
owner = str(UUID(fixture["owner"]))
project = "webapi-product-counts-" + owner
require(fixture["scenario"] in {"snapshot-management", "node-operations", "roles-directory", "api-catalog", "cluster-directory", "remaining-governance", "remaining-design", "remaining-delivery"} and fixture["directory"] == str(directory)
        and directory.name == "product-counts-" + owner and fixture["project"] == project, "Fixture identity mismatch")
config = directory / "compose.json"
compose = ["docker", "compose", "-p", project, "-f", str(config)]
label = "label=com.docker.compose.project=" + project
owner_label = "com.webapi.product-acceptance.owner"
cache = "webapi-enterprise-core-test_nuget-test"
private_names = ["postgres-password", "browser-private.json"]
if fixture["scenario"] != "snapshot-management":
    private_names.append("browser-private.json.tmp")


services = {"postgres", "redis", "host"}
declared_volumes = {"pg": {}, "build": {}, "nuget": {}, "seed": {"external": True, "name": cache}}
if fixture["scenario"] == "remaining-governance":
    services.add("keycloak")
    declared_volumes["governance-idp-data"] = {"labels": {owner_label: owner}}
    private_names.extend(["governance-client-secret", "governance-idp-account", "governance-realm.json"])


def inventory(resource):
    if resource == "container":
        return set(output("docker", "ps", "-aq", "--no-trunc", "--filter", label).split())
    return set(output("docker", resource, "ls", "--format", "{{.Name}}", "--filter", label).split())


containers = inventory("container")
volumes = inventory("volume")
networks = inventory("network")
require(volumes <= {project + "_" + name for name in declared_volumes if name != "seed"}
        and networks <= {project + "_default"}, "Unexpected fixture resource")
settings = json.loads(config.read_bytes())
require(settings["name"] == project and set(settings["services"]) == services
        and settings["volumes"] == declared_volumes,
        "Unexpected Compose project")
for container_id in containers:
    [details] = json.loads(output("docker", "inspect", container_id))
    labels = details["Config"]["Labels"]
    service = labels["com.docker.compose.service"]
    require(labels[owner_label] == owner and service in settings["services"], "Container owner mismatch")
    for mount in details["Mounts"]:
        if mount["Type"] != "volume" or mount["Name"] in volumes:
            continue
        if service == "host" and mount["Name"] == cache and mount["Destination"] == "/nuget-seed" and not mount["RW"]:
            continue
        require(service == "redis" and mount["Destination"] == "/data" and re.fullmatch(r"[0-9a-f]{64}", mount["Name"]),
                "Unexpected volume mount")
        volumes.add(mount["Name"])
output("docker", "volume", "inspect", "--format", "{{.Name}}", cache)
for volume in volumes:
    users = set(output("docker", "ps", "-aq", "--no-trunc", "--filter", "volume=" + volume).split())
    require(users <= containers, "Volume is used outside this fixture")

stop = directory / "stop"
if not stop.exists():
    with stop.open("x") as handle:
        handle.write("stop\n")
# Give the host time to dispose its node enrollment files before removing its container.
for _ in range(20):
    if not output(*compose, "ps", "-q", "--status", "running", "host"):
        break
    time.sleep(0.25)
subprocess.run([*compose, "down", "--timeout", "15", "--volumes"], check=True, stdout=subprocess.DEVNULL)
private_before = []
for name in private_names:
    private = directory / name
    if private.exists():
        details = private.lstat()
        require(stat.S_ISREG(details.st_mode) and details.st_nlink == 1 and details.st_uid == os.getuid(), "Unexpected private file")
        private_before.append(name)
        private.unlink()
remaining_volumes = inventory("volume") | (volumes & set(output("docker", "volume", "ls", "-q").split()))
remaining_files = [name for name in private_names if os.path.lexists(directory / name)]
receipt = {"owner": owner, "project": project, "containersBefore": len(containers), "volumesBefore": len(volumes),
           "networksBefore": len(networks), "privateFilesBefore": len(private_before),
           "containersRemaining": len(inventory("container")), "volumesRemaining": len(remaining_volumes),
           "networksRemaining": len(inventory("network")), "privateFilesRemaining": len(remaining_files),
           "readOnlyCachePreserved": output("docker", "volume", "inspect", "--format", "{{.Name}}", cache) == cache}
print(json.dumps(receipt))
require(all(receipt[key] == 0 for key in ["containersRemaining", "volumesRemaining", "networksRemaining", "privateFilesRemaining"])
        and receipt["readOnlyCachePreserved"], "Incomplete fixture cleanup")
