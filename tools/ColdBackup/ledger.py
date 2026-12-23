"""Immutable ledger packs for v3 cold backups. The caller supplies the vault codec."""
import hashlib
import os
from pathlib import Path
import struct
import tempfile

import cold

LIMIT = 128 << 20
CONTROL = sorted(("initialized.json", "state.json", "wire-audit.jsonl",
                  "legacy-state.json", "legacy-initialized.json", "wire-tip.json"))
KINDS = ("leases", "wire", "control")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def working_set(lengths, blocks, ceiling):
    """MiB. Only mutable files, binaries and pipe metadata live on tmpfs."""
    cold.positive(ceiling)
    cold.require(type(blocks) is int and 0 <= blocks <= 250000)
    total = 0
    for length in lengths:
        cold.positive(length)
        total += (length + 4095) // 4096 * 4096
    cold.positive(total)
    # Reserve one inode and one active pipe per reader, plus space for the descriptor.
    tmp = max(512, 256 + 64 * ((total + (64 << 20) - 1) // (64 << 20)))
    cap = tmp + 1792
    cold.require(cap + 512 <= ceiling)
    return tmp, cap


def layout(sizes):
    """Generate the sole allowed order and partition, independent of the received index."""
    cold.require(all(type(n) is int and 0 < n <= LIMIT for n in sizes.values()))
    remaining = set(sizes)
    for kind in KINDS:
        names = CONTROL
        if kind != "control":
            count = sum(n.startswith(kind + "-") and n.endswith(".dat") for n in sizes)
            cold.require(count <= 250000)
            names = [f"{kind}-{i:08d}.dat" for i in range(1, count + 1)]
        rows, length, number = [], 0, 1
        for name in names:
            cold.require(name in remaining)
            remaining.remove(name)
            if length + sizes[name] > LIMIT:
                yield f"{kind}-{number:06d}.enc", rows, length
                rows, length, number = [], 0, number + 1
            rows.append([name, length, sizes[name]])
            length += sizes[name]
        if rows:
            yield f"{kind}-{number:06d}.enc", rows, length
    cold.require(not remaining)


class Chains:
    def __init__(self):
        self.tips = {kind: dict(hash="0" * 64, stored=0, number=0) for kind in ("leases", "wire")}
        self.last = dict(wire=0, leases=0)
        self.controls = {}

    def add(self, name, data):
        if name in CONTROL:
            self.controls[name] = data
            return
        kind = name.split("-")[0]
        tip = self.tips[kind]
        cold.require(name == f"{kind}-{tip['number']+1:08d}.dat")
        cold.require(len(data) > 108 and data[:32].hex() == tip["hash"])
        seq = struct.unpack_from("<q", data, 64)[0]
        cold.require(seq > self.last[kind])
        self.last[kind] = seq
        tip.update(hash=digest(data), stored=tip["stored"] + len(data), number=tip["number"] + 1)

    def finish(self, sequence):
        cold.require(sorted(self.controls) == CONTROL)
        cold.require(cold.parse(self.controls["state.json"])["history"] == self.tips["leases"])
        cold.require(cold.parse(self.controls["wire-tip.json"]) == self.tips["wire"])
        tail = self.controls["wire-audit.jsonl"].rstrip().rsplit(b"\n", 1)[-1]
        cold.require(cold.parse(tail)["sequence"] == sequence >= self.last["wire"])


def _write(path, data):
    with path.open("xb") as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def _read(path, size):
    info = cold._private(path)
    cold.require(info.st_size == size)
    with cold._open(path, info) as src:
        data = src.read(size + 1)
        cold.require(len(data) == size)
    cold._unchanged(path, info)
    return data


def seal(target, sizes, read, expected, context, protect):
    """Source callback reads one approved frozen file. No whole-ledger buffer."""
    cold.require(set(sizes) == set(expected) and target.parent.resolve() == target.parent)
    cold.require(not os.path.lexists(target))
    plan = list(layout(sizes))
    scope = "seg-" + digest(cold.encode(context))[:24]
    index = dict(context=context, sizes=sizes, parts=[])
    counts = dict.fromkeys(KINDS, 0)
    chain = Chains()
    with tempfile.TemporaryDirectory(dir=target.parent) as scratch:
        folder = Path(scratch) / "segments"
        folder.mkdir(mode=0o700)
        for name, rows, length in plan:
            raw = bytearray()
            for key, offset, n in rows:
                block = read(key)
                cold.require(len(block) == n and digest(block) == expected[key])
                chain.add(key, block)
                raw.extend(block)
            boxed = protect("wrap", scope + "/" + name, bytes(raw))
            cold.require(len(boxed) == length + 43)
            _write(folder / name, boxed)
            index["parts"].append([name, digest(boxed)])
            counts[name.split("-")[0]] += 1
        chain.finish(context["sequence"])
        data = protect("wrap", scope + "/index.enc", cold.encode(index))
        cold.require(len(data) <= 32 << 20)
        _write(folder / "index.enc", data)
        cold.require(not os.path.lexists(target))
        folder.rename(target)
    return dict(counts, origin=context["origin"], index=digest(data))


class Reader:
    """Validate again on every pass. Mutable control files follow both immutable chains."""
    def __init__(self, folder, profile, context, expected, protect):
        cold.binding(profile)
        descriptor = profile["ledger"]
        cold.same(context, origin=descriptor["origin"], sequence=profile["snapshot"]["sequence"])
        cold.require(folder.resolve() == folder and not folder.stat().st_mode & 0o077)
        path = folder / "index.enc"
        length = cold._private(path).st_size
        cold.require(43 < length <= 32 << 20)
        data = _read(path, length)
        cold.require(digest(data) == descriptor["index"])
        self.scope = "seg-" + digest(cold.encode(context))[:24]
        index = cold.parse(protect("read", self.scope + "/index.enc", data))
        cold.require(cold.encode(index["context"]) == cold.encode(context))
        self.sizes = index["sizes"]
        cold.require(set(self.sizes) == set(expected))
        self.plan = list(layout(self.sizes))
        names = [row[0] for row in self.plan]
        cold.require([n for n, h in index["parts"]] == names)
        cold.require(set(os.listdir(folder)) == set(names) | {"index.enc"})
        for kind in KINDS:
            cold.require(sum(n.startswith(kind + "-") for n in names) == descriptor[kind])
        self.digests = dict(index["parts"])
        self.expected = dict(expected)
        self.sequence = context["sequence"]
        self.folder = folder
        self.protect = protect

    def blocks(self):
        chain = Chains()
        for name, rows, length in self.plan:
            box = _read(self.folder / name, length + 43)
            cold.require(digest(box) == self.digests[name])
            raw = self.protect("read", self.scope + "/" + name, box)
            cold.require(len(raw) == length)
            for key, offset, n in rows:
                block = raw[offset:offset+n]
                cold.require(digest(block) == self.expected[key])
                chain.add(key, block)
                yield key, block
            del raw, box
        chain.finish(self.sequence)

    def controls(self):
        return {n: b for n, b in self.blocks() if n in CONTROL}
