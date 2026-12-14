"""Offline checks for the two parties sharing the lab observation volume."""
import unittest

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

    def test_reject_missing_crossed_shared_or_writable_witness_mounts(self):
        for role in ("witness", "scenario"):
            mount = self.mounts[role][0]
            for altered in [[], [mount, mount], [{**mount, "Type": "bind"}],
                            [{**mount, "RW": not mount["RW"]}], [{**mount, "Name": "other"}]]:
                with self.subTest(role=role, altered=altered), self.assertRaises(ValueError):
                    verify(self.volume, {**self.mounts, role: altered}, "trial", "job")


if __name__ == "__main__":
    unittest.main()
