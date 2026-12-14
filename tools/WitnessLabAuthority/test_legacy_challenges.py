"""Regression for a successful traffic switch masking an intermittent time refusal."""
import io
import json
import unittest

from check_legacy_challenges import check


def audit(*events):
    return io.BytesIO(b"".join(json.dumps(dict(
        path="/" + role, status=status, requestComplete=True,
        requestSha256=digit * 64, responseBase64="e30=",
    )).encode() + b"\n" for role, status, digit in events))


class LegacyChallengesTests(unittest.TestCase):
    def test_interleaved_pairs_allow_unrelated_deployment_refusals(self):
        rows = audit(("deploy", 503, "0"), ("time", 200, "a"), ("history", 200, "b"),
                     ("history", 200, "a"), ("time", 200, "b"))
        self.assertEqual(2, check(rows))

    def test_recovery_does_not_erase_a_previous_time_failure(self):
        rows = audit(("history", 200, "a"), ("time", 503, "a"),
                     ("history", 200, "b"), ("time", 200, "b"))
        with self.assertRaisesRegex(ValueError, "time.*503"):
            check(rows)

    def test_missing_duplicate_and_empty_responses_fail(self):
        pair = audit(("history", 200, "a"), ("time", 200, "a")).getvalue()
        for data in (b"", pair + pair, pair.splitlines(keepends=True)[0],
                     pair.replace(b"e30=", b""), pair.replace(b"true", b"false"),
                     pair.rstrip(), b"{}\n"):
            with self.subTest(data=data), self.assertRaises(ValueError):
                check(io.BytesIO(data))


if __name__ == "__main__":
    unittest.main()
