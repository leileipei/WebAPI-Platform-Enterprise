"""Run one discovery group and require a nonempty, complete result."""
import sys
import unittest

if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Expected one test directory.")
    suite = unittest.defaultTestLoader.discover(sys.argv[1], pattern="test_*.py")
    expected = suite.countTestCases()
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if (not expected or result.testsRun != expected or result.skipped
            or result.expectedFailures or not result.wasSuccessful()):
        raise SystemExit("Expected all discovered Python tests to run and pass without skips.")
