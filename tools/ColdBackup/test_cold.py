"""Offline checks. No daemon, deployment, key or private artifact required."""
import copy
import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import cold
from receive import receive


def digest(data):
    return hashlib.sha256(data).hexdigest()


def image(i):
    return "sha256:" + digest(str(i).encode())


def roles(count=11):
    result = dict.fromkeys(("gateway-a", "gateway-b", "worker", "control-plane"), image(0))
    result.update({"dep-%d" % i: image(i) for i in range(1, 10)})
    result["console"] = image(0 if count == 10 else 10)
    for i in range(11, count):
        result["dep-%d" % i] = image(i)
    return result


def evidence():
    return dict(
        frozen=dict(sequence=2001, clean=2, exit=0, postgresExit=0),
        archive=dict(ledger=2001, dbTables=89, dbRows=802, volumes=12,
                     postgresClean=True, cleanStopCount=2),
        history=dict(sequence=2001, linked=True, allSigned=1980, leases=215,
                     afterProofRejections=0, interiorUnmatched=0, otherErrors=[]),
        physical=dict(restoredTables=89, matchedRows=802, pgPhysicalFiles=402, remaining=0,
                      pgClusterBeforeStart="shut down"),
        logical=dict(matchingTables=89, tables=89, rows=802, volumes=12, stoppedAndRemoved=True),
        native=dict(credentialVerifications=5, serverStarted=False, remaining=0),
        images=dict(images=11, sourceSize=2 * cold.SLICE + 17, blocks=3, loaded=False))


def profile():
    return cold.bind("test-batch", roles(), evidence(), digest(b"source"))


class Images(unittest.TestCase):
    def test_shared_and_separate_console_and_extra_dependency(self):
        for count in [10, 11, 12]:
            approved = roles(count)
            self.assertEqual(len(cold.check_roles(approved, approved)), count)

    def test_roles_are_not_an_unordered_image_count(self):
        expected = roles()
        for bad in (dict(expected, console=image(0)), dict(expected, worker=image(1)),
                    dict(expected, other=image(9)), dict(expected, console="latest"),
                    dict(expected, console=image(5), **{"dep-5": image(10)})):
            with self.assertRaises(ValueError):
                cold.check_roles(expected, bad)
        with self.assertRaises(ValueError):
            cold.check_roles(roles(), roles(10))
        bad = dict(expected, **{"gateway-b": image(1)})
        with self.assertRaises(ValueError):
            cold.check_roles(bad, bad)

    def test_export_requires_exact_images_and_slices(self):
        ids = list(set(roles().values()))
        parts = ["slice-0000", "slice-0001"]
        cold.check_export(roles(), ids, parts, cold.SLICE + 1)
        for images, chunks, size in [(ids[:-1], parts, cold.SLICE + 1),
                                     (ids + ids[:1], parts, cold.SLICE + 1),
                                     (ids, parts + parts[:1], cold.SLICE + 1),
                                     (ids, parts[::-1][:1], cold.SLICE),
                                     (ids, parts, cold.SLICE)]:
            with self.assertRaises(ValueError):
                cold.check_export(roles(), images, chunks, size)


class Binding(unittest.TestCase):
    def test_cross_check_evidence(self):
        for section, key in [("frozen", "sequence"), ("history", "sequence"),
                             ("physical", "matchedRows"), ("logical", "matchingTables"),
                             ("logical", "volumes"), ("history", "afterProofRejections"),
                             ("native", "remaining"), ("images", "images"), ("images", "blocks")]:
            bad = evidence()
            bad[section][key] += 1
            with self.assertRaises(ValueError):
                cold.bind("test-batch", roles(), bad, digest(b"source"))

    def test_restore_requires_current_batch_and_typed_measurements(self):
        p = profile()
        result = dict(p["snapshot"], binding=cold.binding(p), linked=True, network="none",
                      publishedPorts=0, ephemeralVolumeRemoved=True, liveGatewaysStarted=False,
                      signingServerStarted=False, priorInstallationRequired=False, refusedAfter=0,
                      restored=True)
        cold.check_result(p, result, True)
        for k, v in result.items():
            wrong = not v if type(v) is bool else v + 1 if type(v) is int else "stale"
            with self.assertRaises(ValueError, msg=k):
                cold.check_result(p, dict(result, **{k: wrong}), True)
        for k, v in [("publishedPorts", False), ("linked", 1), ("rows", 802.0)]:
            with self.assertRaises(ValueError):
                cold.check_result(p, dict(result, **{k: v}), True)
        for field in ("batch", "source"):
            old = dict(p, **{field: digest(b"another")})
            with self.assertRaises(ValueError):
                cold.check_result(old, result, True)

    def test_cipher_check_never_counts_as_restore(self):
        p = profile()
        detail = dict(p["snapshot"], binding=cold.binding(p), linked=True, restored=False)
        cold.check_result(p, detail, False)
        with self.assertRaises(ValueError):
            cold.check_result(p, detail, True)

    def test_reject_contradictory_restore(self):
        p = profile()
        result = dict(p["snapshot"], binding=cold.binding(p), linked=True, network="none",
                      publishedPorts=0, ephemeralVolumeRemoved=True, liveGatewaysStarted=False,
                      signingServerStarted=False, priorInstallationRequired=False, refusedAfter=0,
                      restored=False)
        with self.assertRaises(ValueError):
            cold.check_result(p, result, True)

    def test_ambiguous_json_is_rejected(self):
        with self.assertRaises(ValueError):
            cold.parse(b'{"x":{"rows":1,"rows":2}}')


class Transport(unittest.TestCase):
    def test_capacity_tracks_real_bytes_and_reserve(self):
        for size in [3 << 30, (4 << 30) + 11, 10 << 30]:
            capacity = cold.disk_bytes(size, size, 1 << 30)
            self.assertGreaterEqual(capacity, size + (1 << 30))
            with self.assertRaises(ValueError):
                cold.disk_bytes(size, size - 1, 1 << 30)
            with self.assertRaises(ValueError):
                cold.require_space(size, size, size + 999, 1000)
        for invalid in [0, True, 3.0, -1]:
            with self.assertRaises(ValueError):
                cold.disk_bytes(invalid, 1024, 1)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name).resolve()
        self.source = self.work / "source"
        self.tar = self.work / "package.tar"
        self.p = profile()
        for name in cold.members(self.p):
            f = self.source / name
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(cold.encode(self.p) if name == "check1/batch.json" else
                          b"ORDERS-VAULT-01" + name.encode())
            f.chmod(0o600)
        self.limit = 1 << 20

    def pack(self):
        return cold.pack(self.source, self.tar, self.p, self.limit, 4096)

    def test_pack_and_verify(self):
        receipt = self.pack()
        self.assertEqual(receipt["sha256"], digest(self.tar.read_bytes()))
        target = self.work / "empty"
        status = cold.verify(self.tar, receipt, self.limit, target, 4096)
        self.assertEqual(status["encryptedFiles"], 3 + 1 + 6)
        self.assertFalse(status["restored"])
        for name in cold.members(self.p):
            self.assertEqual((target / name).read_bytes(), (self.source / name).read_bytes())
        with self.assertRaises((ValueError, FileExistsError)):
            cold.verify(self.tar, receipt, self.limit, target, 4096)

    def test_reject_tamper_even_with_recomputed_outer_hash(self):
        receipt = self.pack()
        data = self.tar.read_bytes().replace(b"ORDERS", b"WRONG!", 1)
        self.tar.write_bytes(data)
        receipt["sha256"] = digest(data)
        with self.assertRaises(ValueError):
            cold.verify(self.tar, receipt, self.limit)

    def test_reject_missing_and_unexpected_files_and_links(self):
        f = self.source / "images/slice-0001.enc"
        f.rename(self.source / "images/slice-0007.enc")
        with self.assertRaises(ValueError):
            self.pack()
        f.symlink_to("slice-0007.enc")
        with self.assertRaises(ValueError):
            self.pack()
        f.unlink()
        (self.source / "images/slice-0007.enc").rename(f)
        (self.source / "check1/recovery.key").write_bytes(b"never include")
        with self.assertRaises(ValueError):
            self.pack()

    def test_independent_receipt_size_budget_and_profile(self):
        receipt = self.pack()
        exact = receipt["archiveBytes"]
        cold.verify(self.tar, receipt, exact)
        with self.assertRaises(ValueError):
            cold.verify(self.tar, receipt, exact - 1)
        stale = copy.deepcopy(receipt)
        stale["profile"]["snapshot"]["rows"] += 1
        for bad in [stale, dict(receipt, archiveBytes=exact + 1),
                    dict(receipt, sha256=digest(b"wrong"))]:
            with self.assertRaises(ValueError):
                cold.verify(self.tar, bad, self.limit)

    def test_budget_failure_writes_no_partial_archive(self):
        self.limit = 1024
        with self.assertRaises(ValueError):
            self.pack()
        self.assertFalse(self.tar.exists())

    def test_failure_never_publishes_an_unverified_kit(self):
        receipt = self.pack()
        receipt["sha256"] = digest(b"wrong")
        target = self.work / "rejected"
        with self.assertRaises(ValueError):
            cold.verify(self.tar, receipt, self.limit, target, 4096)
        self.assertFalse(target.exists())

    def test_receiver_rejects_unsafe_header_and_tail(self):
        receipt = self.pack()
        original = self.tar.read_bytes()
        for data in [original[:-1] + b"X", original.replace(b"check1/", b"../bad/", 1)]:
            self.tar.write_bytes(data)
            with self.assertRaises(ValueError):
                cold.verify(self.tar, dict(receipt, sha256=digest(data)), self.limit)

    def keyed_package(self):
        key = self.work / "key"
        key.write_bytes(bytes(32))
        key.chmod(0o600)
        self.tar = self.work / "handoff/package.tar"
        self.tar.parent.mkdir()
        record = cold.encode(self.pack())
        path = self.tar.parent / "receipt.json"
        path.write_bytes(record)
        return self.tar, path, digest(record), self.limit, key

    @patch.dict("os.environ", DOCKER_CONTEXT="", DOCKER_HOST="")
    @patch("receive.shutil.which", return_value="/unused")
    def test_receiver_accepts_long_checks_before_deadline(self, _which):
        args = self.keyed_package()

        def finish(cmd, *, timeout, **options):
            if timeout < 2700:
                raise subprocess.TimeoutExpired(cmd, timeout)
            result = dict(self.p["snapshot"], binding=cold.binding(self.p), linked=True,
                          restored=cmd[-1] == "restore")
            if result["restored"]:
                result.update(network="none", publishedPorts=0, ephemeralVolumeRemoved=True,
                              liveGatewaysStarted=False, signingServerStarted=False,
                              priorInstallationRequired=False, refusedAfter=0)
            return subprocess.CompletedProcess(cmd, 0, cold.encode(result))

        with patch("receive.subprocess.run", side_effect=finish):
            for restore in (False, True):
                with self.subTest(restore=restore):
                    status = receive(*args, restore, 4096)
                    self.assertIs(status["restored"], restore)
                    self.assertEqual(status["level"], "restore" if restore else "ciphertext")

    @patch.dict("os.environ", DOCKER_CONTEXT="", DOCKER_HOST="")
    @patch("receive.shutil.which", return_value="/unused")
    def test_overdue_restore_refuses_partial_output_and_cleans_extraction(self, _which):
        args = self.keyed_package()
        extracted = []

        def overdue(cmd, *, timeout, cwd, **options):
            extracted.append(cwd)
            self.assertTrue((cwd / "check1/run.py").is_file())
            if timeout is not None and 0 < timeout <= 3600:
                raise subprocess.TimeoutExpired(cmd, timeout, output=b'{"restored":true}')
            self.fail("Restore must stop within the one-hour budget")

        with patch("receive.subprocess.run", side_effect=overdue):
            with self.assertRaises(subprocess.TimeoutExpired):
                receive(*args, True, 4096)
        self.assertEqual(len(extracted), 1)
        self.assertFalse(extracted[0].exists())
        self.assertTrue(args[0].exists())
        self.assertTrue(args[-1].exists())


    def test_transfer_requires_out_of_band_receipt_pin(self):
        record = cold.encode(self.pack())
        path = self.work / "receipt.json"
        path.write_bytes(record)
        args = [self.tar, path, digest(record), self.limit]
        self.assertEqual(receive(*args)["level"], "transfer")
        path.write_bytes(record + b" ")
        with self.assertRaises(ValueError):
            receive(*args)


if __name__ == "__main__":
    unittest.main()
