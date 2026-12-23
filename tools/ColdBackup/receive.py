"""Check an independently pinned v2 or v3 receipt before accepting a cold archive."""
import argparse
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import cold


def receive(archive, receipt, trusted_sha256, limit, key=None, restore=False, reserve=None):
    cold.require(not sys.flags.optimize and receipt.stat().st_size <= 2 << 20)
    data = receipt.read_bytes()
    cold.require(hashlib.sha256(data).hexdigest() == trusted_sha256)
    expected = cold.parse(data)
    if key is None:
        cold.require(not restore)
        return cold.verify(archive, expected, limit)
    cold.require(cold._private(key).st_size == 32 and archive.parent not in key.parents)
    cold.require(shutil.which("node") and (not restore or shutil.which("docker")))
    cold.require(not os.environ.get("DOCKER_HOST") and not os.environ.get("DOCKER_CONTEXT"))
    with tempfile.TemporaryDirectory(prefix="cold-check-") as temp:
        root = Path(temp).resolve() / "kit"
        status = cold.verify(archive, expected, limit, root, reserve)
        runner = root / "check1/run.py"
        result = subprocess.run(
            [sys.executable, "-IB", str(runner), str(key), "restore" if restore else "verify"],
            cwd=root, stdin=subprocess.DEVNULL, capture_output=True, timeout=1800, check=True)
        detail = cold.parse(result.stdout.splitlines()[-1])
        cold.check_result(expected["profile"], detail, restore)
        status.update(level="restore" if restore else "ciphertext", keyUsed=True,
                      restored=restore, result=detail)
    return status


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--file", type=Path, required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--trusted-sha256", required=True)
    parser.add_argument("--max-bytes", type=int, required=True)
    parser.add_argument("--reserve-bytes", type=int, help="required for extraction")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify-key-file", type=Path)
    mode.add_argument("--restore-key-file", type=Path)
    args = parser.parse_args()
    key = args.verify_key_file or args.restore_key_file
    try:
        report = receive(args.file.absolute(), args.receipt.absolute(), args.trusted_sha256,
                         args.max_bytes, key.absolute() if key else None,
                         args.restore_key_file is not None, args.reserve_bytes)
    except Exception as exc:
        print("Cold receipt refused:", type(exc).__name__, file=sys.stderr)
        return 1
    print(cold.encode(report).decode())
    return 0


if __name__ == "__main__":
    sys.exit(main())
