"""Offline checks for the two parties sharing the lab observation volume."""
import unittest
from copy import deepcopy
import legacy_observations

from legacy_observations import attach, verify


class ObservationVolumeTests(unittest.TestCase):
    def setUp(self):
        self.services = {name: {"volumes": ["registry:/lab-registry:ro"]}
                         for name in ("scenario", "witness")}
        self.compose = {"name": "trial", "volumes": {}, "services": self.services}
        self.labels = {"com.webapi.preprod.owner": "job"}
        self.volume = {
            "Name": "trial_observations", "Driver": "local", "Scope": "local", "Options": None,
            "Labels": {**self.labels, "com.docker.compose.project": "trial",
                       "com.docker.compose.volume": "observations"},
        }
        self.mounts = {name: [dict(Destination="/isolated-observations", Type="volume",
                                   Name="trial_observations", RW=(name == "scenario"))]
                       for name in self.services}

    def test_attach_preserves_registry_and_separates_live_observations(self):
        attach(self.compose, self.labels)
        self.assertEqual({"observations": {"labels": self.labels}}, self.compose["volumes"])
        for name, mode in [("witness", "ro"), ("scenario", "rw")]:
            self.assertEqual(["registry:/lab-registry:ro", "observations:/isolated-observations:" + mode],
                             self.services[name]["volumes"])
        with self.assertRaises(ValueError):
            attach(self.compose, self.labels)

    def test_existing_destination_is_not_shadowed(self):
        self.services["scenario"]["volumes"].append("/tmp:/isolated-observations:rw")
        with self.assertRaises(ValueError):
            attach(self.compose, self.labels)
        self.assertEqual({}, self.compose["volumes"])

    def test_must_be_local_and_owned_by_this_run(self):
        verify(self.volume, self.mounts, "trial", "job")
        for patch in [{"Options": {"type": "none", "o": "bind"}}, {"Scope": "global"},
                      {"Name": "previous_observations"}, {"Driver": "remote"},
                      {"Labels": {**self.volume["Labels"], "com.webapi.preprod.owner": "other"}}]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                verify({**self.volume, **patch}, self.mounts, "trial", "job")

    def test_resident_site_only_grants_write_access_to_the_observer(self):
        self.services["observer"] = {"volumes": ["/private/credentials:/auth:ro"]}
        original = list(self.services["scenario"]["volumes"])
        labels = {"com.webapi.local.replacement.owner": "site"}
        attach(self.compose, labels, writer="observer")
        self.assertEqual(original, self.services["scenario"]["volumes"])
        for name, mode in [("observer", "rw"), ("witness", "ro")]:
            self.assertIn("observations:/isolated-observations:" + mode, self.services[name]["volumes"])
        self.mounts["observer"] = self.mounts.pop("scenario")
        volume = {**self.volume, "Labels": {**self.volume["Labels"], **labels}}
        verify(volume, self.mounts, "trial", "site", writer="observer")
        with self.assertRaises(ValueError):
            verify(self.volume, self.mounts, "trial", "job", writer="observer")
        with self.assertRaises(ValueError):
            verify(volume, self.mounts, "trial", "site", writer="witness")

    def test_resident_site_rejects_shared_and_aliased_mounts(self):
        self.services["observer"] = {"volumes": ["/private/data:/isolated-observations:rw"]}
        labels = {"com.webapi.local.replacement.owner": "site"}
        with self.assertRaises(ValueError):
            attach(self.compose, labels, writer="observer")
        self.services["observer"]["volumes"] = []
        self.services["scenario"]["volumes"].append("observations:/other:rw")
        with self.assertRaises(ValueError):
            attach(self.compose, labels, writer="observer")
        self.assertEqual({}, self.compose["volumes"])

    def test_convert_resident_plan_without_mutating_live_compose(self):
        label = {"com.webapi.local.replacement.owner": "site"}
        self.services["observer"] = {"volumes": ["/host/obs:/isolated-observations:rw"]}
        self.services["witness"]["volumes"].append("/host/obs:/isolated-observations:ro")
        for service in self.services.values():
            service["labels"] = label
        original = deepcopy(self.compose)
        plan = legacy_observations.resident_plan(self.compose, "site")
        self.assertEqual(original, self.compose)
        self.assertEqual(["observations:/isolated-observations:rw"], plan["services"]["observer"]["volumes"])
        self.assertEqual(["registry:/lab-registry:ro", "observations:/isolated-observations:ro"],
                         plan["services"]["witness"]["volumes"])
        self.assertEqual({"labels": label}, plan["volumes"]["observations"])
        with self.assertRaises(ValueError):
            legacy_observations.resident_plan(self.compose, "someone-else")
        self.services["observer"]["volumes"] = ["/elsewhere:/isolated-observations:rw"]
        with self.assertRaises(ValueError):
            legacy_observations.resident_plan(self.compose, "site")

    def test_reject_missing_crossed_shared_or_writable_witness_mounts(self):
        for role in ("witness", "scenario"):
            mount = self.mounts[role][0]
            for altered in [[], [mount, mount], [{**mount, "Type": "bind"}],
                            [{**mount, "RW": not mount["RW"]}], [{**mount, "Name": "other"}]]:
                with self.subTest(role=role, altered=altered), self.assertRaises(ValueError):
                    verify(self.volume, {**self.mounts, role: altered}, "trial", "job")


if __name__ == "__main__":
    unittest.main()
