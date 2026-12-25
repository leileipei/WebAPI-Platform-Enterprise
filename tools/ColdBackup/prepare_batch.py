"""Source-side preparation for an approved batch, never for a received archive."""
import hashlib
import json
from pathlib import Path
import re


def _read(path):
    if path.resolve() != path or not path.is_file():
        raise ValueError(f"missing or redirected batch file: {path.name}")
    return path.read_bytes()


def _record(path):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError(f"duplicate field in {path.name}")
        return result

    record = json.loads(_read(path), object_pairs_hook=unique)
    if not isinstance(record, dict):
        raise ValueError(f"expected object in {path.name}")
    return record


def _checked_source(home, name, modules):
    path = home / name
    source = _read(path)
    if hashlib.sha256(source).hexdigest() != modules.get(name):
        raise ValueError(f"wrong batch module: {name}")
    # Compile exactly the bytes we checked. Avoid the search path, module cache
    # and timestamp-based bytecode cache, even after site checks change sys.path.
    return compile(source, str(path), "exec", dont_inherit=True)


def _load(code):
    namespace = {"__name__": Path(code.co_filename).stem, "__file__": code.co_filename}
    exec(code, namespace)
    return namespace


def prepare(expected_images, modules):
    """Use independently approved image IDs and SHA-256 pins from the source launcher."""
    home = Path(__file__).resolve().parent
    preflight = _checked_source(home, "prebackup.py", modules)
    archive = _checked_source(home, "image_archive.py", modules)
    roles = hashlib.sha256(_read(home / "authorized-roles.json")).hexdigest()
    pins = _record(home / "source-pins.json")
    prior = pins.get("old")
    if (not isinstance(prior, str) or not re.fullmatch("[0-9a-f]{64}", prior)
            or roles != pins.get("rolesDigest") or not expected_images):
        raise ValueError("invalid source or role binding")

    receipt = home / "preflight.json"
    if not receipt.exists() and not receipt.is_symlink():
        _load(preflight)["run"]()
    result = _record(receipt)
    if (result.get("priorDigest") != prior or result.get("roleDigest") != roles
            or result.get("images") != expected_images or type(result.get("imageCount")) is not int
            or result["imageCount"] != len(expected_images)):
        raise ValueError("preflight does not match source, roles and images")

    images = _load(archive)
    if not (home / "vault" / "images").exists():
        images["store"]()
    images["verify"]()
