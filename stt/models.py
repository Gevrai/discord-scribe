#!/usr/bin/env python3
"""Downloads the speech models this is used with, from Hugging Face, at a fixed revision, and checks
every file by hash. Both are MIT licensed, in CTranslate2 form (no pickled code).

  models.py NAME...     fetch what is missing (what `scribe.sh setup` does)
"""

import hashlib
import shutil
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import settings  # noqa: E402

MODELS = {
    "large-v3-turbo": {
        "repo": "dropbox-dash/faster-whisper-large-v3-turbo",
        "revision": "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf",
        "files": {
            "config.json": "b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e",
            "model.bin": "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da",
            "preprocessor_config.json": "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711",
            "tokenizer.json": "297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd",
            "vocabulary.json": "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1",
        },
    },
    "small": {
        "repo": "Systran/faster-whisper-small",
        "revision": "536b0662742c02347bc0e980a01041f333bce120",
        "files": {
            "config.json": "b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828",
            "model.bin": "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671",
            "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
            "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
        },
    },
}


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def fetch(name, folder):
    model = MODELS[name]
    folder.mkdir(parents=True, exist_ok=True)
    for file, digest in model["files"].items():
        path = folder / file
        if path.is_file() and sha256(path) == digest:
            continue
        url = f"https://huggingface.co/{model['repo']}/resolve/{model['revision']}/{file}"
        print(f"downloading {name}/{file}", flush=True)
        part = path.with_name(file + ".part")
        with urllib.request.urlopen(url, timeout=60) as response, open(part, "wb") as out:
            shutil.copyfileobj(response, out, 1 << 20)
        if sha256(part) != digest:
            part.unlink()
            raise SystemExit(f"{name}/{file} is not the expected file: not kept")
        part.replace(path)


def main(names):
    if not names:
        config = settings.load()
        names = [n for n in (config["model"], config["final_model"]) if n]
    for name in dict.fromkeys(names):
        if name not in MODELS:
            raise SystemExit(f"unknown model {name}: one of {', '.join(MODELS)}")
        fetch(name, settings.data_dir() / "models" / name)
    print("models ready:", ", ".join(dict.fromkeys(names)))


if __name__ == "__main__":
    main(sys.argv[1:])
