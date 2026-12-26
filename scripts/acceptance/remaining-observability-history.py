"""Serve declared historical metric samples through a second fixed-build control plane and console."""
from pathlib import Path
from uuid import UUID, uuid4
import hashlib
import ipaddress
import json
import math
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request

if not __debug__:
    raise RuntimeError("Ownership checks require Python assertions to be enabled.")

root = Path.cwd().resolve()
directory = Path(os.environ["WEBAPI_E2E_DIRECTORY"]).resolve()
owner = os.environ["WEBAPI_E2E_PROJECT"]
assert directory == root / ".runtime" / "e2e" / owner
assert owner == "webapi-enterprise-e2e-observability-" + str(UUID(owner.split("observability-")[1]))
live = json.loads((directory / "observability-context.json").read_bytes())
context = json.loads((directory / "context.json").read_bytes())
sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
assert live["sourceRevision"] == sha and live["project"] == owner
source = live["endpoints"]["prometheus"]
assert ipaddress.ip_address(urllib.parse.urlparse(source).hostname).is_loopback
temp = directory / ("history-" + str(uuid4()))
temp.mkdir(mode=0o700)
end = int(time.time()) - 120
start = end - 90000
output = Path(sys.argv[1]).resolve()
assert not output.exists()
output.mkdir(mode=0o700)
label = "com.webapi.product-acceptance.history"
instance = temp.name
resources = []
def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, stderr=subprocess.PIPE).strip()
def compose(*args):
    return docker("compose", "-f", "deploy/compose.e2e.yml", "-f", "deploy/compose.observability.yml",
                  "-f", "deploy/compose.observability-e2e.yml", *args)
def get(url):
    with urllib.request.urlopen(url, timeout=15) as response:
        return response.read()
def query(metric):
    result = json.loads(get(source + "/api/v1/query?" + urllib.parse.urlencode({"query": metric})))
    assert result["status"] == "success"
    return result["data"]["result"]
def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
def wait(url):
    for _ in range(60):
        try:
            get(url)
            return
        except OSError:
            time.sleep(1)
    raise RuntimeError("Historical fixture failed readiness")
def bound_port(container, port):
    addr = docker("port", container, str(port) + "/tcp")
    host, port = addr.rsplit(":", 1)
    assert ipaddress.ip_address(host).is_loopback and port.isdecimal()
    return "http://" + addr
def owned_container(name):
    value = json.loads(docker("inspect", name))[0]
    assert value["Config"]["Labels"].get(label) == instance
    return value

image = json.loads(compose("config", "--format", "json"))["services"]["prometheus"]["image"]
assert "@sha256:" in image
prom_name, cp_name, ui_name = [instance + suffix for suffix in ("-prom", "-cp", "-ui")]
network = owner + "_default"
assert json.loads(docker("network", "inspect", network))[0]["Labels"]["com.docker.compose.project"] == owner
volume = instance + "-tsdb"
source_file = temp / "history.om"
series = {}
def add(name, labels, value):
    key = name + "{" + ",".join(k + "=" + json.dumps(v) for k, v in sorted(labels.items()) if k != "__name__") + "}"
    series[key] = value
nodes = query("webapi_telemetry_last_observed_timestamp_seconds")
assert sorted(r["metric"]["service_instance_id"] for r in nodes) == ["gateway-a", "gateway-b"]
for r in nodes:
    assert r["metric"]["webapi_environment_id"] == context["environmentId"]
    add("webapi_telemetry_last_observed_timestamp_seconds", r["metric"], lambda stamp: stamp)
for r in query("up"):
    add("up", r["metric"], lambda stamp: 1)
requests = [r["metric"] for r in query("webapi_gateway_requests_total") if r["metric"].get("webapi_api_id") == context["apiId"]
            and r["metric"].get("webapi_application_id") == context["applicationId"] and r["metric"].get("http_response_status_code") == "200"]
assert len(requests) == 2
for row in requests:
    add("webapi_gateway_requests_total", row, lambda stamp: (stamp-start)//5)
histogram = [r["metric"] for r in query("webapi_gateway_request_duration_seconds_bucket") if r["metric"].get("webapi_api_id") == context["apiId"]]
assert histogram
for row in histogram:
    ceiling = float(row["le"])
    add("webapi_gateway_request_duration_seconds_bucket", row, lambda stamp, bound=ceiling: ((stamp-start)//5) if bound >= 0.05 else 0)
with source_file.open("x") as out:
    for key, value in series.items():
        for stamp in range(start, end+16, 15):
            out.write(f"{key} {value(stamp)} {stamp}\n")
    out.write("# EOF\n")
source_file.chmod(0o644)
digest = hashlib.sha256(source_file.read_bytes()).hexdigest()
prom_config = temp / "prometheus-history.yml"
prom_config.write_text("global:\n  scrape_interval: 30s\nscrape_configs: []\n")
prom_config.chmod(0o644)
meta = {"sourceKind":"declared-historical-fixture-in-real-prometheus","project":owner,"productRevision":sha,
        "owner":instance,"startEpoch":start,"endEpoch":end,"stepSeconds":15,"seriesCount":len(series),
        "operation":"Historical samples derived from the live fixture label sets; this separate store has deterministic counters, histogram buckets and heartbeat timestamps.",
        "inputSha256":digest,"prometheusImage":image,"environmentId":context["environmentId"],"apiId":context["apiId"]}
save(output/"input.json",meta)
assert not docker("volume","ls","-q","--filter","name=^"+volume+"$")
docker("volume","create","--label",label+"="+instance,volume)
try:
    # The container starts with the selected image's own storage permissions.
    docker("run","--rm","--network","none","--entrypoint","/bin/promtool","-v",str(source_file)+":/input.om:ro",
           "-v",volume+":/prometheus",image,"tsdb","create-blocks-from","openmetrics","-q","/input.om","/prometheus")
    docker("run","-d","--name",prom_name,"--network",network,"--label",label+"="+instance,
           "-v",str(prom_config)+":/etc/prometheus/history.yml:ro","-v",volume+":/prometheus","-p","127.0.0.1::9090",image,
           "--config.file=/etc/prometheus/history.yml","--storage.tsdb.path=/prometheus","--storage.tsdb.retention.time=3d")
    resources.append(prom_name)
    prom_url=bound_port(prom_name,9090)
    wait(prom_url+"/-/ready")
    for resource, option, service in [(cp_name,"Observability__PrometheusUrl=http://"+prom_name+":9090","control-plane"),
                                      (ui_name,"Console__ControlPlaneUrl=http://"+cp_name+":8080","console")]:
        compose("run","-d","--no-deps","--name",resource,"--label",label+"="+instance,"-p","127.0.0.1::8080","-e",option,service)
        resources.append(resource)
        owned_container(resource)
    cp_url=bound_port(cp_name,8080)
    ui_url=bound_port(ui_name,8080)
    wait(cp_url+"/health/live"); wait(ui_url)
    save(output/"endpoints.json",dict(meta,controlPlane=cp_url,console=ui_url,prometheus=prom_url))
    # The caller reads the endpoints only for this run; clean up even when its browser assertions fail.
    script=Path(__file__).with_name("remaining-observability-history.mjs").resolve()
    node=os.environ["WEBAPI_NODE"]
    completed=subprocess.run([node,str(script),str(output)])
    if completed.returncode: raise RuntimeError("Historical UI assertions failed")
finally:
    for name in reversed(resources):
        owned_container(name); docker("rm","-f",name)
    assert json.loads(docker("volume","inspect",volume))[0]["Labels"].get(label)==instance
    docker("volume","rm",volume)
    remaining=docker("ps","-aq","--filter","label="+label+"="+instance)
    volumes=docker("volume","ls","-q","--filter","label="+label+"="+instance)
    save(output/"cleanup.json",{"owner":instance,"containersRemaining":len(remaining.split()),"volumesRemaining":len(volumes.split())})
    assert not remaining and not volumes
