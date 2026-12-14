"""Prepare a fresh 2.0 takeover lab without copying runs, keys or compiled binaries."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess


PACKAGE = Path(__file__).resolve().parent
BASE = {
    "source/tools/WitnessLabAuthority/Program.cs": "130f412839e6d13218c63b066b23f0bff067e00eaf182c423e7333c3a9fdd3b2",
    "source/tools/WitnessLabScenario/Program.cs": "755240b450fe01c467f1f0757b77eb3dfc475b23f87cd29df18703b79959b2e4",
    "source/tools/WitnessLabScenario/LabObservations.cs": "5b3a60a7c382510b22003b9f506d8629de3752b998a86e523fd643fea1ac3727",
    "source/tools/WitnessLabScenario/ScenarioLegacy.cs": "cd033e955c000a7bf5fb9771655e71c34b702dbf98727a02846182dbbd5a5694",
    "scripts/build-preprod.sh": "864153b27e759243b0454f6127b56a642ad79014786fc7b786f13bdd391187fa",
    "scripts/journal-smoke.mjs": "e61960494cb58b2927f1afee4c4094fe441ffd2dc1ee8003b919fa416334afb9",
    "scripts/prepare-preprod.py": "8dd540df92f7645f5e86c1cd02fa1fa32f9d3745b6390eebf9f545eadddb75da",
    "scripts/run-preprod.py": "9a398111d96abfe749ff0d93bc0296901e83314e66ef415f71fb8fcea40fd56c",
}


def prepare(source, output):
    source = source.resolve(strict=True)
    files = {}
    for name, digest in BASE.items():
        path = source / name
        if path.resolve() != path or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f"Unexpected 2.0 lab input: {name}")
        files[name] = path
    for project in ("WitnessLabAuthority", "WitnessLabScenario"):
        folder = source / "source/tools" / project
        if not (folder / (project + ".csproj")).is_file():
            raise ValueError(f"Missing project: {project}")
        for path in folder.iterdir():
            if path.suffix in (".cs", ".csproj"):
                if path.is_symlink() or not path.is_file():
                    raise ValueError(f"Unexpected file: {path.name}")
                files[str(path.relative_to(source))] = path

    output.mkdir(mode=0o700)
    for name, path in files.items():
        target = output / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
    for helper in ("legacy_observations.py", "check_legacy_challenges.py"):
        shutil.copyfile(PACKAGE / helper, output / "scripts" / helper)
    env = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
    # Git checks the ceiling when it ascends into a parent directory.
    env["GIT_CEILING_DIRECTORIES"] = str(output.resolve().parent)
    subprocess.run(["git", "apply", "--no-index", str(PACKAGE / "legacy.patch")],
                   cwd=output, env=env, check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="2.0 lab root containing source/tools and scripts")
    parser.add_argument("output", type=Path, help="new output directory")
    args = parser.parse_args()
    prepare(args.source, args.output)
