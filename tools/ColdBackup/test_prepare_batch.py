"""Exercise the source entry with two generations of identically named hooks."""
import hashlib
import json
from pathlib import Path
import runpy
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch


class BatchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.batch = root / "batch"
        self.batch.mkdir()
        self.legacy = root / "old"
        self.legacy.mkdir()
        self.entry = self.batch / "prepare_batch.py"
        shutil.copyfile(Path(__file__).with_name(self.entry.name), self.entry)
        self.images = ["sha256:" + str(i) * 64 for i in range(10)]
        self.receipt = self.batch / "preflight.json"
        self.log = self.batch / "steps"
        roles = self.batch / "authorized-roles.json"
        roles.write_bytes(b'{"console":"example"}')
        self.valid = dict(images=self.images, imageCount=10, priorDigest="a" * 64,
                          roleDigest=hashlib.sha256(roles.read_bytes()).hexdigest())
        (self.batch / "source-pins.json").write_text(json.dumps(
            dict(old=self.valid["priorDigest"], rolesDigest=self.valid["roleDigest"])))
        self.pins = {}
        for filename, source in (
            ("prebackup.py", "def run():\n    receipt.write_text(payload)\n"),
            ("image_archive.py", "def store():\n    log.write_text('stored')\n"
                                 "def verify():\n    log.write_text(log.read_text() + ' verified')\n"),
        ):
            hook = self.batch / filename
            hook.write_text(f"from pathlib import Path\nlog = Path({str(self.log)!r})\n"
                            f"receipt = Path({str(self.receipt)!r})\npayload = {json.dumps(self.valid)!r}\n" + source)
            self.pins[filename] = hashlib.sha256(hook.read_bytes()).hexdigest()
            (self.legacy / filename).write_text("raise AssertionError('legacy hook executed')\n")

    def prepare(self, *paths):
        with patch.dict(sys.modules), patch.object(sys, "path", [*map(str, paths), str(self.batch), *sys.path]):
            runpy.run_path(str(self.entry))["prepare"](self.images, self.pins)

    def test_old_search_path_cannot_override_batch(self):
        self.prepare(self.legacy)
        self.assertEqual(self.log.read_text(), "stored verified")

    def test_cached_hooks_do_not_mask_batch_or_get_replaced(self):
        old = object()
        with patch.dict(sys.modules, prebackup=old, image_archive=old):
            self.prepare()
            self.assertIs(sys.modules["prebackup"], old)
            self.assertIs(sys.modules["image_archive"], old)
        self.assertEqual(self.log.read_text(), "stored verified")

    def test_missing_hook_never_falls_back(self):
        (self.batch / "image_archive.py").unlink()
        with self.assertRaises(ValueError):
            self.prepare(self.legacy)
        self.assertFalse(self.receipt.exists())

    def test_changed_image_hook_stops_before_preflight(self):
        (self.batch / "image_archive.py").write_text("raise AssertionError('ran changed source')")
        with self.assertRaises(ValueError):
            self.prepare()
        self.assertFalse(self.receipt.exists())

    def test_symlink_to_identical_hook_rejected(self):
        hook = self.batch / "prebackup.py"
        moved = hook.rename(self.legacy / "other.py")
        hook.symlink_to(moved)
        with self.assertRaises(ValueError):
            self.prepare()
        self.assertFalse(self.receipt.exists())

    def test_old_receipt_does_not_reach_export(self):
        self.receipt.write_text(json.dumps(dict(images=self.images, imageCount=10)))
        with self.assertRaises(ValueError):
            self.prepare()
        self.assertFalse(self.log.exists())

    def test_mismatched_bindings_stop_before_export(self):
        for key, value in (("priorDigest", "b"*64), ("roleDigest", "c"*64),
                           ("images", self.images[::-1]), ("imageCount", 9)):
            with self.subTest(key=key):
                self.receipt.write_text(json.dumps({**self.valid, key: value}))
                with self.assertRaises(ValueError):
                    self.prepare()
                self.assertFalse(self.log.exists())

    def test_changed_roles_stop_before_preflight(self):
        (self.batch / "authorized-roles.json").write_bytes(b"{}")
        with self.assertRaises(ValueError):
            self.prepare()
        self.assertFalse(self.receipt.exists())

    def test_existing_export_still_verified_without_rewriting_receipt(self):
        (self.batch / "vault/images").mkdir(parents=True)
        self.log.write_text("existing")
        self.receipt.write_text(json.dumps(dict(self.valid, original=True)))
        self.prepare()
        self.assertTrue(json.loads(self.receipt.read_bytes())["original"])
        self.assertEqual(self.log.read_text(), "existing verified")

    def test_ambiguous_role_binding_rejected(self):
        self.receipt.write_text('{"roleDigest":"stale",' + json.dumps(self.valid)[1:])
        with self.assertRaises(ValueError):
            self.prepare()
        self.assertFalse(self.log.exists())

    def test_newly_written_legacy_receipt_rejected(self):
        check = self.batch / "prebackup.py"
        check.write_text(check.read_text().replace("priorDigest", "oldDigest"))
        self.pins[check.name] = hashlib.sha256(check.read_bytes()).hexdigest()
        with self.assertRaises(ValueError):
            self.prepare()
        self.assertTrue(self.receipt.exists())
        self.assertFalse(self.log.exists())
