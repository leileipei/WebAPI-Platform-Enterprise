"""Build a fresh source overlay for the separately distributed 2.4 witness lab."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess


PACKAGE = Path(__file__).resolve().parent
BASE = {
    "WitnessLabAuthority/Program.cs": "90cb0c32373d4ff6e414a6ac2e29fc1b5144c1688940a1f1d6c090d4940a1784",
    "WitnessLabAuthority/LabRegistry.cs": "ac47c2aef79789c0d98787999be98bde39923f2cbf1c7e92fb9dec4fc0331fed",
    "WitnessLabAuthority/LabWireAudit.cs": "7233bf4a6bd72ecab8d9ad55714f3043ccd993a109f49f8f3bf7434dc44e0712",
    "WitnessLabAuthority/WitnessService.cs": "31b2afd83ac0826f42497bd0a0307ec65f882b8d94f6f0046ad0582d546d2f4f",
    "WitnessLabAuthority/WitnessService.Rotation.cs": "ff53a0963c4f2572a84468d6dc09d21a2470d7a15656c6e6641703a7e3ead775",
    "WitnessLabScenario/Transition.cs": "72a9defe2f6ea3d0ddfba79a5cf09018071c473486d847a51dcb746b517bcd79",
}


def prepare(source, output):
    for name, digest in BASE.items():
        file = source / name
        if file.is_symlink() or hashlib.sha256(file.read_bytes()).hexdigest() != digest:
            raise ValueError(f"Unexpected preproduction source: {name}")
    output.mkdir(mode=0o700)
    for component, delta in [("WitnessLabAuthority", "continuity.patch"), ("WitnessLabScenario", "acceptance.patch")]:
        original = source / component
        target = output / component
        target.mkdir(mode=0o700)
        if original.is_symlink() or not (original / (component + ".csproj")).is_file():
            raise ValueError(f"Missing or linked lab project: {component}")
        for file in original.iterdir():
            if file.suffix in (".cs", ".csproj"):
                if file.is_symlink() or not file.is_file():
                    raise ValueError(f"Unexpected source type: {file.name}")
                shutil.copyfile(file, target / file.name)
        # Keep outer repository metadata and the source package untouched.
        env = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
        env["GIT_CEILING_DIRECTORIES"] = str(output.resolve())
        subprocess.run(["git", "apply", "--no-index", str(PACKAGE / delta)], cwd=target, env=env, check=True)
    for file in PACKAGE.glob("*.cs"):
        with (output / "WitnessLabAuthority" / file.name).open("xb") as dest:
            dest.write(file.read_bytes())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="original lab tools directory")
    parser.add_argument("output", type=Path, help="new lab tools directory")
    args = parser.parse_args()
    prepare(args.source, args.output)
