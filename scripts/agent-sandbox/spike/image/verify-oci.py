"""Check a single-platform Podman OCI archive without extracting it."""

import hashlib
import json
import re
import sys
import tarfile


def verify(archive_path, arch):
    with tarfile.open(archive_path, "r:") as archive:
        def member(path):
            item = archive.getmember(path)
            if not item.isfile():
                raise ValueError(f"Expected a regular file: {path}")
            return item

        def metadata(path):
            item = member(path)
            if item.size > 4 * 1024 * 1024:
                raise ValueError(f"Oversized metadata: {path}")
            return json.load(archive.extractfile(item))

        def check_blob(descriptor):
            digest = descriptor["digest"]
            if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
                raise ValueError(f"Invalid digest: {digest}")
            path = "blobs/sha256/" + digest[7:]
            item = member(path)
            if item.size != descriptor["size"]:
                raise ValueError(f"Size mismatch: {path}")
            hasher = hashlib.sha256()
            with archive.extractfile(item) as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    hasher.update(chunk)
            if hasher.hexdigest() != digest[7:]:
                raise ValueError(f"Digest mismatch: {path}")
            return path

        if metadata("oci-layout")["imageLayoutVersion"] != "1.0.0":
            raise ValueError("Unsupported OCI layout")
        descriptor, = metadata("index.json")["manifests"]
        if descriptor["mediaType"] != "application/vnd.oci.image.manifest.v1+json":
            raise ValueError("Expected a native image manifest, not a multi-arch index")
        manifest = metadata(check_blob(descriptor))
        config = metadata(check_blob(manifest["config"]))
        if (config["os"], config["architecture"]) != ("linux", arch):
            raise ValueError(f"Expected a linux/{arch} config")
        if not manifest["layers"]:
            raise ValueError("Image has no layers")
        for layer in manifest["layers"]:
            check_blob(layer)
        return descriptor["digest"]


if __name__ == "__main__":
    try:
        print(verify(sys.argv[1], sys.argv[2]))
    except (OSError, KeyError, ValueError, tarfile.TarError) as error:
        sys.exit(f"OCI verification failed: {error}")
