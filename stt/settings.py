"""Where things are, and the transcriber's share of config.json (the bot reads the same file)."""

import json
import os
from pathlib import Path

MODELS = ("small", "large-v3-turbo")
DEFAULTS = {
    "recordings_dir": None,
    "languages": ["fr", "en"],  # the ones offered in menus, and the only ones "auto" chooses between; [] : any
    "language": "auto",  # the default for a new recording
    "model": "small",
    "final_model": None,  # if set, every recording is transcribed again with it afterwards
    "threads": 4,
    "beam": 5,
    "nice": 15,  # 0 (like other programs) to 19 (lowest priority)
    "unload_minutes": 5,
    "hints": [],  # names and words a general model has no reason to know
}


def config_dir():
    return Path(os.environ.get("SCRIBE_CONFIG_DIR") or "~/.config/discord-scribe").expanduser()


def data_dir():
    return Path(os.environ.get("SCRIBE_DATA_DIR") or "~/.local/share/discord-scribe").expanduser()


def load():
    """DEFAULTS, overridden by config.json. ValueError says what is wrong in words for the user."""
    path = config_dir() / "config.json"
    try:
        given = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        given = {}
    except (OSError, ValueError):
        raise ValueError(f"{path} cannot be read as JSON") from None
    out = {key: given.get(key, value) for key, value in DEFAULTS.items()}
    for key in ("model", "final_model"):
        if out[key] not in MODELS and not (key == "final_model" and out[key] is None):
            raise ValueError(f"{path}: {key} must be one of {', '.join(MODELS)}")
    for key in ("languages", "hints"):
        if not isinstance(out[key], list) or not all(isinstance(x, str) for x in out[key]):
            raise ValueError(f"{path}: {key} must be a list of strings")
    for key in ("threads", "beam", "unload_minutes"):
        if not isinstance(out[key], int) or out[key] < 1:
            raise ValueError(f"{path}: {key} must be a whole number, 1 or more")
    if type(out["nice"]) is not int or not 0 <= out["nice"] <= 19:
        raise ValueError(f"{path}: nice must be a whole number from 0 to 19")
    out["recordings_dir"] = Path(out["recordings_dir"]).expanduser() if out["recordings_dir"] else data_dir() / "recordings"
    out["models_dir"] = data_dir() / "models"
    return out
