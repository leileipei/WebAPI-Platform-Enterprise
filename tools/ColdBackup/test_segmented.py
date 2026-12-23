"""Local carrier and restore-budget tests. All data is generated here."""
import hashlib
import os
from pathlib import Path
import tempfile
import unittest

import cold
from test_cold import profile, digest


def example():
    return dict(profile(), version=3,
                ledger=dict(origin=digest(b'prior'), index=digest(b'index'), wire=2, leases=1, control=1))


class Segmented(unittest.TestCase):
    def test_v3_has_no_monolithic_ledger(self):
        names = cold.members(example())
        self.assertNotIn('renewed/ledger.enc', names)
        self.assertIn('segments/wire-000002.enc', names)
        self.assertIn('segments/index.enc', names)
        self.assertIn('check1/NativeStream.cs', names)
        self.assertIn('check1/ledger.py', names)
        self.assertIn('renewed/ledger.enc', cold.members(profile()))

    def test_v2_cannot_carry_a_v3_index(self):
        with self.assertRaises(ValueError):
            cold.binding(dict(profile(), ledger=example()['ledger']))

    def test_segment_counts_are_bounded(self):
        for bad in [True, -1, 65536, 2.0]:
            p = example()
            p['ledger']['wire'] = bad
            with self.assertRaises(ValueError):
                cold.members(p)

    def test_binding_includes_index(self):
        p = example()
        before = cold.binding(p)
        p['ledger']['index'] = digest(b'other')
        self.assertNotEqual(cold.binding(p), before)

    def test_no_false_native_success(self):
        p = example()
        detail = dict(p['snapshot'], restored=True, binding=cold.binding(p), linked=True,
                      network='none', publishedPorts=0, ephemeralVolumeRemoved=True,
                      liveGatewaysStarted=False, signingServerStarted=False,
                      priorInstallationRequired=False, refusedAfter=0)
        with self.assertRaises(ValueError):
            cold.check_result(p, detail, True)
        detail.update(segmentCount=4, segmentIndex=p['ledger']['index'], coldOpens=2)
        cold.check_result(p, detail, True)
        with self.assertRaises(ValueError):
            cold.check_result(p, dict(detail, coldOpens=1), True)

    def test_budget_is_independent_of_historical_bytes(self):
        from ledger import working_set
        control = [12 << 20, 1 << 20]
        self.assertEqual(working_set(control, 128, 7680), working_set(control, 9000, 7680))
        with self.assertRaises(ValueError):
            working_set([8 << 30], 1, 7680)
        with self.assertRaises(ValueError):
            working_set(control, 10, 1024)

    def test_roundtrip_and_refuse_changed_segment(self):
        p = example()
        with tempfile.TemporaryDirectory() as name:
            root = Path(name).resolve()
            os.chmod(root, 0o700)
            kit = root / 'source'
            for n in cold.members(p):
                file = kit / n
                file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                file.write_bytes(b'ORDERS-VAULT-01' + n.encode() + bytes(48) if n.endswith('.enc') else b'test')
                file.chmod(0o600)
            p['ledger']['index'] = digest((kit / 'segments/index.enc').read_bytes())
            p['source'] = cold.source_digest(kit, p)
            (kit / 'check1/batch.json').write_bytes(cold.encode(p))
            archive = root / 'archive'
            r = cold.pack(kit, archive, p, 1 << 20, 4096)
            cold.verify(archive, r, 1 << 20, root / 'verified', 4096)
            changed = kit / 'segments/wire-000002.enc'
            changed.write_bytes(changed.read_bytes() + b'!')
            with self.assertRaises(ValueError):
                cold.pack(kit, root / 'incorrect', p, 1 << 20, 4096)
            self.assertFalse((root / 'incorrect').exists())
            data = archive.read_bytes().replace(b'01segments/wire-000002.enc', b'01segments/wire-000003.enc')
            archive.write_bytes(data)
            with self.assertRaises(ValueError):
                cold.verify(archive, dict(r, sha256=hashlib.sha256(data).hexdigest()),
                            1 << 20, root / 'reject', 4096)
            self.assertFalse((root / 'reject').exists())


class History(unittest.TestCase):
    def setUp(self):
        import ledger
        import struct
        self.ledger = ledger
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name).resolve() / 'segments'
        self.p = example()
        self.context = dict(origin=self.p['ledger']['origin'], sequence=2001)
        files = dict.fromkeys(ledger.CONTROL, b'{}')
        for kind in ('leases', 'wire'):
            block = bytes(64) + struct.pack('<q', 256) + bytes(44)
            files[kind + '-00000001.dat'] = block
            tip = dict(number=1, hash=digest(block), stored=len(block))
            if kind == 'leases':
                files['state.json'] = cold.encode(dict(history=tip))
            else:
                files['wire-tip.json'] = cold.encode(tip)
        files['wire-audit.jsonl'] = b'{"sequence":2001}\n'
        self.files = files
        self.sizes = {k: len(v) for k, v in files.items()}
        self.expected = {k: digest(v) for k, v in files.items()}

    @staticmethod
    def frame(op, name, data):
        # Only emulate the envelope length. The deployment suite uses the real vault.
        return bytes(43) + data if op == 'wrap' else data[43:]

    def reader(self):
        self.p['ledger'] = self.ledger.seal(self.root, self.sizes, self.files.__getitem__,
                                             self.expected, self.context, self.frame)
        return self.ledger.Reader(self.root, self.p, self.context, self.expected, self.frame)

    def test_native_order_and_two_complete_passes(self):
        reader = self.reader()
        for _ in range(2):
            entries = list(reader.blocks())
            self.assertEqual(dict(entries), self.files)
            self.assertEqual([k for k, _ in entries[:2]], ['leases-00000001.dat', 'wire-00000001.dat'])

    def test_changed_between_passes(self):
        reader = self.reader()
        reader.controls()
        path = self.root / 'wire-000001.enc'
        path.write_bytes(bytes(path.stat().st_size))
        with self.assertRaises(ValueError):
            reader.controls()

    def test_gap_is_not_renumbered(self):
        self.sizes['leases-00000003.dat'] = 120
        with self.assertRaises(ValueError):
            list(self.ledger.layout(self.sizes))

    def test_tail_sequence_cannot_be_borrowed(self):
        self.context['sequence'] -= 1
        with self.assertRaises(ValueError):
            self.reader()
        self.assertFalse(self.root.exists())

    def test_mismatched_source_digest(self):
        self.expected['state.json'] = digest(b'other')
        with self.assertRaises(ValueError):
            self.reader()
        self.assertFalse(self.root.exists())

    def test_orderly_partition_over_eight_gib(self):
        sizes = dict(self.sizes)
        sizes.update({f'wire-{i:08d}.dat': 64 << 20 for i in range(1, 131)})
        plan = list(self.ledger.layout(sizes))
        self.assertEqual(65, sum(name.startswith('wire') for name, _, _ in plan))
        self.assertEqual(sum(sizes.values()), sum(n for _, _, n in plan))
        self.assertEqual(self.ledger.LIMIT, max(n for _, _, n in plan))

    def test_reject_mixed_original_batch(self):
        self.reader()
        self.context['origin'] = digest(b'other')
        with self.assertRaises(ValueError):
            self.ledger.Reader(self.root, self.p, self.context, self.expected, self.frame)
