"""Verify archived receipt bytes and the two historical black-start runs."""

import hashlib
import json
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent


def verify():
    manifest = json.loads((ROOT / "sources.json").read_text(encoding="utf-8"))
    receipts = [item for item in manifest if item["copy"] == "original_bytes"]
    paths = {ROOT / item["file"] for item in receipts}
    if paths != set((ROOT / "evidence").iterdir()) or len(paths) != len(receipts):
        raise ValueError("receipt inventory differs from sources.json")
    for item in receipts:
        data = (ROOT / item["file"]).read_bytes()
        if hashlib.sha256(data).hexdigest() != item["source_sha256"]:
            raise ValueError(f"source hash mismatch for {item['file']}")
    first, replay = (
        json.loads((ROOT / "evidence" / name).read_bytes())
        for name in ("blackstart-first.json", "blackstart.json")
    )
    for key in ("input_sha256", "result_sha256", "verified_intervals_sha256"):
        if first[key] != replay[key]:
            raise ValueError(f"black-start replay mismatch for {key}")
    print(f"Verified {len(receipts)} archived receipts and both black-start runs' recorded hashes.")


if __name__ == "__main__":
    try:
        verify()
    except (OSError, ValueError, KeyError) as exc:
        sys.exit(str(exc))
