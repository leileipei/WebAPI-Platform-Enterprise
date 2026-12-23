"""Cold carrier v2 and v3. The receiver must obtain the receipt from a trusted channel.

No key handling, service control or execution of packaged tools in this module.
All sizes include tar headers, padding and the index, in bytes.
"""
import hashlib
import json
import os
import re
import shutil
import stat
import tarfile
import tempfile
from pathlib import Path

SLICE = 48 << 20
BLOCK = 512
RECORD = 20 * BLOCK
TOOLS = (
    "VerifyRecovery.cs anchor.json archive-renewed.json audit.py batch.json "
    "check_history.mjs cold.py db.py image_archive.py logical.py physical.py "
    "pinned.json protect.mjs recover_origin.py run.py session.py verified-code.json verify_cold.py"
).split()
PAYLOAD = "database ledger manifest material platform volumes".split()
COMMON = ("sequence", "images", "verifiedSignatures", "leases")
RESTORE = ("tables", "rows", "physicalFiles", "volumes", "matchedCredentials")


def require(condition):
    if not condition:
        raise ValueError("cold carrier verification failed")


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def parse(raw):
    def unique(pairs):
        result = dict(pairs)
        require(len(result) == len(pairs))
        return result

    return json.loads(raw, object_pairs_hook=unique)


def positive(*values):
    require(all(type(v) is int and v > 0 for v in values))


def same(record, **expected):
    for key, value in expected.items():
        require(type(record.get(key)) is type(value) and record[key] == value)


def check_roles(approved, actual):
    """Compare role by role against the independently approved deployment map."""
    require(type(approved) is dict and approved == actual)
    require(all(re.fullmatch(r"[a-z0-9][a-z0-9_.-]*", role) and
                re.fullmatch(r"sha256:[a-f0-9]{64}", value)
                for role, value in approved.items()))
    require("console" in approved and "control-plane" in approved)
    for role in ("worker", "gateway-a", "gateway-b"):
        require(approved.get(role) == approved["control-plane"])
    return sorted(set(approved.values()))


def slices(size):
    positive(size)
    count = (size + SLICE - 1) // SLICE
    require(count <= 10000)  # four decimal digits in the wire format
    return {"slice-%04d" % i for i in range(count)}


def check_export(approved, images, parts, size):
    require(sorted(images) == check_roles(approved, approved))
    require(sorted(parts) == sorted(slices(size)))


def binding(p):
    if p.get("version") == 3:
        same(p, version=3)
        pieces = p["ledger"]
        require(set(pieces) == {"origin", "index", "leases", "wire", "control"})
        for k in ("origin", "index"):
            require(re.fullmatch("[a-f0-9]{64}", pieces[k]))
        for k in ("leases", "wire", "control"):
            require(type(pieces[k]) is int and 0 <= pieces[k] <= 65535)
        require(1 <= pieces["control"] <= 6)
    else:
        same(p, version=2)
        require("ledger" not in p)
    require(re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}", p["batch"]))
    require(re.fullmatch("[0-9a-f]{64}", p["source"]))
    snapshot = p["snapshot"]
    require(set(snapshot) == set(COMMON + RESTORE))
    positive(*snapshot.values())
    same(snapshot, images=len(check_roles(p["roles"], p["roles"])))
    same(p, blocks=len(slices(p["imageBytes"])))
    return hashlib.sha256(encode(p)).hexdigest()


def bind(batch, approved, evidence, source):
    """Build expectations before dispatch, never from the recipient's results."""
    f, a, h, db, logical, native, images = (
        evidence[k] for k in ("frozen", "archive", "history", "physical", "logical", "native", "images"))
    same(f, sequence=a["ledger"], clean=2, exit=0, postgresExit=0)
    same(a, postgresClean=True, cleanStopCount=2)
    same(h, sequence=a["ledger"], linked=True, afterProofRejections=0, interiorUnmatched=0, otherErrors=[])
    same(db, restoredTables=a["dbTables"], matchedRows=a["dbRows"], remaining=0,
         pgClusterBeforeStart="shut down")
    same(logical, tables=a["dbTables"], matchingTables=a["dbTables"], rows=a["dbRows"],
         volumes=a["volumes"], stoppedAndRemoved=True)
    same(native, serverStarted=False, remaining=0)
    same(images, loaded=False)
    snapshot = dict(sequence=a["ledger"], images=images["images"], verifiedSignatures=h["allSigned"],
                    leases=h["leases"], tables=a["dbTables"], rows=a["dbRows"],
                    physicalFiles=db["pgPhysicalFiles"], volumes=a["volumes"],
                    matchedCredentials=native["credentialVerifications"])
    p = dict(version=2, batch=batch, roles=dict(approved), source=source, snapshot=snapshot,
             blocks=images["blocks"], imageBytes=images["sourceSize"])
    binding(p)
    return p


def check_result(p, detail, restore):
    same(detail, binding=binding(p), linked=True)
    if p["version"] == 3:
        same(detail, segmentIndex=p["ledger"]["index"],
             segmentCount=sum(p["ledger"][k] for k in ("leases", "wire", "control")))
        if restore:
            same(detail, coldOpens=2)
    fields = COMMON
    if restore:
        fields += RESTORE
        same(detail, restored=True, network="none", publishedPorts=0, ephemeralVolumeRemoved=True,
             liveGatewaysStarted=False, signingServerStarted=False, priorInstallationRequired=False,
             refusedAfter=0)
    else:
        same(detail, restored=False)
    same(detail, **{k: p["snapshot"][k] for k in fields})


def disk_bytes(size, limit, reserve):
    """Size an empty carrier disk. Check actual free space again after formatting."""
    positive(size, limit, reserve)
    require(size <= limit)
    return 1 << (size + reserve - 1).bit_length()


def require_space(size, limit, available, reserve):
    positive(size, limit, available, reserve)
    require(size <= limit and size + reserve <= available)


def members(p):
    binding(p)
    names = ({"check1/" + n for n in TOOLS} |
            {"renewed/" + n + ".enc" for n in PAYLOAD} |
            {"images/" + n + ".enc" for n in slices(p["imageBytes"]) | {"manifest"}})

    if p["version"] == 3:
        names.remove("renewed/ledger.enc")
        names.update({"check1/NativeStream.cs", "check1/ledger.py", "segments/index.enc"})
        for kind in ("leases", "wire", "control"):
            names.update(f"segments/{kind}-{i:06d}.enc" for i in range(1, 1 + p["ledger"][kind]))
    return names


def _source(records):
    included = {n: h for n, h in records.items()
                if n not in ("check1/batch.json", "check1/verified-code.json")}
    return hashlib.sha256(encode(included)).hexdigest()


def source_digest(root, profile):
    """Bind all inputs except the two manifests derived from their hashes."""
    records = {}
    for n in members(profile) - {"check1/batch.json", "check1/verified-code.json"}:
        path = root / n
        st = _private(path)
        digest = hashlib.sha256()
        with _open(path, st) as source:
            for block in iter(lambda: source.read(1 << 20), b""):
                digest.update(block)
        _unchanged(path, st)
        records[n] = digest.hexdigest()
    return _source(records)


def _check_source(p, records):
    if p["version"] == 3:
        require(records["segments/index.enc"] == p["ledger"]["index"])
        require(_source(records) == p["source"])


def _private(path):
    st = path.lstat()
    require(path.resolve(strict=True) == path and stat.S_ISREG(st.st_mode))
    require(st.st_uid == os.getuid() and st.st_nlink == 1 and not st.st_mode & 0o077)
    return st


def _open(path, st):
    src = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")
    if not os.path.samestat(st, os.fstat(src.fileno())):
        src.close()
        raise ValueError("file changed")
    return src


def _unchanged(path, st):
    after = _private(path)
    require(os.path.samestat(st, after) and st.st_ctime_ns == after.st_ctime_ns and
            st.st_mtime_ns == after.st_mtime_ns and st.st_size == after.st_size)


def _header(name, size):
    m = tarfile.TarInfo(name)
    m.mode, m.size = 0o600, size
    return m.tobuf(format=tarfile.GNU_FORMAT)


def _total(sizes):
    raw = 2 * BLOCK + sum(BLOCK + n + (-n) % BLOCK for n in sizes)
    return raw + (-raw) % RECORD


def pack(root, target, p, limit, reserve):
    """Seal only the declared files, publish exclusively after all data is durable."""
    names = members(p)
    require(root.resolve(strict=True) == root and target.parent.resolve(strict=True) == target.parent)
    require(not target.is_symlink() and not target.exists())
    folders = {n.split("/")[0] for n in names}
    require({f.name for f in root.iterdir()} == folders)
    for folder in folders:
        sub = root / folder
        require(sub.resolve(strict=True) == sub and sub.is_dir())
        require({folder + "/" + f.name for f in sub.iterdir()} == {n for n in names if n.startswith(folder + "/")})
    stats = {n: _private(root / n) for n in names}
    index = dict.fromkeys(names, "0" * 64)
    size = _total([s.st_size for s in stats.values()] + [len(encode(index))])
    require_space(size, limit, shutil.disk_usage(target.parent).free, reserve)
    outer = hashlib.sha256()
    with tempfile.TemporaryDirectory(dir=target.parent) as scratch:
        tmp = Path(scratch) / "partial"
        with tmp.open("xb") as dst:
            os.fchmod(dst.fileno(), 0o600)

            def write(data):
                outer.update(data)
                dst.write(data)

            for name in sorted(names):
                path, st = root / name, stats[name]
                positive(st.st_size)
                write(_header(name, st.st_size))
                digest = hashlib.sha256()
                with _open(path, st) as src:
                    if name.endswith(".enc"):
                        require(src.read(15) == b"ORDERS-VAULT-01")
                        src.seek(0)
                    for chunk in iter(lambda: src.read(1 << 20), b""):
                        digest.update(chunk)
                        write(chunk)
                    require(src.tell() == st.st_size)
                _unchanged(path, st)
                index[name] = digest.hexdigest()
                write(bytes((-st.st_size) % BLOCK))
            require(index["check1/batch.json"] == binding(p))
            _check_source(p, index)
            data = encode(index)
            write(_header("INDEX.json", len(data)))
            write(data)
            write(bytes(size - dst.tell()))
            dst.flush()
            os.fsync(dst.fileno())
        os.link(tmp, target)
    return dict(profile=p, archiveBytes=size, sha256=outer.hexdigest())


def verify(path, receipt, limit, extract=None, reserve=None):
    """Publish a verified kit only within a caller-owned private directory."""
    if extract is None:
        return _read(path, receipt, limit, None)
    parent = extract.parent
    st = parent.lstat()
    require(parent.resolve(strict=True) == parent and stat.S_ISDIR(st.st_mode))
    require(st.st_uid == os.getuid() and not st.st_mode & 0o077)
    require(not extract.exists() and not extract.is_symlink())
    require_space(receipt["archiveBytes"], limit, shutil.disk_usage(parent).free, reserve)
    with tempfile.TemporaryDirectory(dir=parent) as temp:
        staged = Path(temp) / "checked"
        staged.mkdir(mode=0o700)
        result = _read(path, receipt, limit, staged)
        require(not extract.exists() and not extract.is_symlink())
        staged.rename(extract)
        return result


def _read(path, receipt, limit, extract):
    p, size = receipt["profile"], receipt["archiveBytes"]
    names = members(p)
    positive(size, limit)
    require(size <= limit and size % RECORD == 0 and re.fullmatch("[a-f0-9]{64}", receipt["sha256"]))
    st = _private(path)
    require(st.st_size == size)
    outer = hashlib.sha256()
    records = {}
    with _open(path, st) as src:
        def take(length):
            data = src.read(length)
            require(len(data) == length)
            outer.update(data)
            return data

        for name in sorted(names) + ["INDEX.json"]:
            block = take(BLOCK)
            try:
                member = tarfile.TarInfo.frombuf(block, "utf-8", "strict")
            except tarfile.TarError:
                raise ValueError("invalid header") from None
            length = member.size
            require(0 < length <= size - src.tell() and block == _header(name, length))
            if name == "INDEX.json":
                expected = encode(records)
                require(length == len(expected) and take(length) == expected)
            else:
                dst = None
                if extract is not None:
                    to = extract / name
                    to.parent.mkdir(mode=0o700, exist_ok=True)
                    dst = to.open("xb")
                    os.fchmod(dst.fileno(), 0o600)
                digest = hashlib.sha256()
                try:
                    left = length
                    while left:
                        chunk = take(min(left, 1 << 20))
                        digest.update(chunk)
                        if dst is not None:
                            dst.write(chunk)
                        left -= len(chunk)
                finally:
                    if dst is not None:
                        dst.close()
                records[name] = digest.hexdigest()
            padding = (-length) % BLOCK
            require(take(padding) == bytes(padding))
        end = size - src.tell()
        require(2 * BLOCK <= end < 2 * BLOCK + RECORD)
        require(take(end) == bytes(end) and not src.read(1))
    _unchanged(path, st)
    require(outer.hexdigest() == receipt["sha256"] and records["check1/batch.json"] == binding(p))
    _check_source(p, records)
    return dict(level="transfer", sha256=outer.hexdigest(), archiveBytes=size, binding=binding(p),
                imageSlices=p["blocks"], members=len(records) + 1,
                encryptedFiles=sum(n.endswith(".enc") for n in records),
                keyUsed=False, restored=False, remoteAcceptance=False)
