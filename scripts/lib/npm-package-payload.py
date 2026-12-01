"""Inspect an npm tarball or restamp its release fields without extracting or building it."""

import argparse
import copy
import gzip
import hashlib
import io
import json
import tarfile
from contextlib import ExitStack
from pathlib import PurePosixPath


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique_fields(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate manifest field")
    return result


def manifest_versions(manifest, names, expected, replacement, qualify=False):
    require(manifest["version"] == expected, "unexpected package version")
    manifest["version"] = replacement
    for section in ("dependencies", "peerDependencies", "optionalDependencies", "devDependencies"):
        for name in names.intersection(manifest.get(section, {})):
            require(qualify or manifest[section][name] == expected, f"{section}.{name} must match the release")
            manifest[section][name] = replacement


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def manifest_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode()


def payload(archive, name, version, names, output=None, target=None, commit=None):
    entries = {}
    with ExitStack() as stack:
        source = stack.enter_context(tarfile.open(archive, "r:gz"))
        sink = None
        if output:
            file = stack.enter_context(open(output, "xb"))
            gz = stack.enter_context(gzip.GzipFile(filename="", mode="wb", fileobj=file, mtime=0))
            sink = stack.enter_context(tarfile.open(mode="w", fileobj=gz))
        for member in source:
            path = PurePosixPath(member.name)
            require(path.parts and path.parts[0] == "package" and ".." not in path.parts
                    and str(path) == member.name and member.name not in entries, "invalid or duplicate member")
            require(member.isfile() or member.isdir(), "unexpected npm member type")
            content = source.extractfile(member).read() if member.isfile() else b""
            digest_content = content
            if member.name == "package/package.json":
                manifest = json.loads(content, object_pairs_hook=unique_fields)
                require(manifest["name"] == name, "unexpected package name")
                if commit:
                    manifest_versions(manifest, names, version, target, qualify=True)
                    manifest["mdbaseRelease"] = {"commit": commit, "candidate": target}
                    version = target
                    content = manifest_bytes(manifest)
                require(content == manifest_bytes(manifest), "candidate manifest must use canonical packaging format")
                if name == "@mdbase-dev/ui":
                    require(manifest["peerDependencies"]["@mdbase-dev/sdk"] == version, "UI requires its exact SDK")
                normalized = copy.deepcopy(manifest)
                manifest_versions(normalized, names, version, "<release>")
                digest_content = encoded(normalized)
                if sink:
                    manifest_versions(manifest, names, version, target)
                    content = manifest_bytes(manifest)
            entries[member.name] = (member.type.decode("ascii"), member.mode, hashlib.sha256(digest_content).hexdigest())
            if sink:
                header = tarfile.TarInfo(member.name)
                header.type, header.mode, header.size, header.mtime = member.type, member.mode, len(content), member.mtime
                sink.addfile(header, io.BytesIO(content) if member.isfile() else None)
    require("package/package.json" in entries, "missing manifest")
    return hashlib.sha256(encoded(sorted(entries.items()))).hexdigest()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("archive", "name", "version", "names"):
        parser.add_argument(field)
    parser.add_argument("--promote", nargs=2, metavar=("VERSION", "ARCHIVE"))
    parser.add_argument("--qualify", metavar="COMMIT")
    options = parser.parse_args()
    target, output = options.promote or (None, None)
    print(payload(options.archive, options.name, options.version, set(json.loads(options.names)), output, target, options.qualify))
