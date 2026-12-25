#!/usr/bin/env python3
"""Transcribes the recordings, while they are made and afterwards. One process, one model at a time.

  worker.py                              watch the recordings folder (what `scribe.sh start` runs)
  worker.py --once                       do what there is to do, and stop
  worker.py --redo FOLDER [--language L] transcribe one recording again from its audio
"""

import argparse
import fcntl
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import filters  # noqa: E402
import settings  # noqa: E402
import store  # noqa: E402

NICE = 15  # well below whatever else the machine is for


def log(*words):
    print(datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), *words, flush=True)


class Worker:
    """`engine_for(model)` gives speech(audio), transcribe(audio, language); `read` gets the audio."""

    def __init__(self, config, engine_for, read):
        self.config, self.engine_for, self.read = config, engine_for, read
        self.root = Path(config["recordings_dir"])
        self.failures = {}

    def status(self, state, error=None):
        try:
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
            note = {"at_ms": int(time.time() * 1000), "state": state, "model": self.config["model"], "error": error}
            store.write_atomic(self.root / ".transcriber.json", json.dumps(note) + "\n")
        except OSError as e:
            log("cannot write the status:", e)

    def request(self, recording):
        """The redo asked for, with the model it is to be done with."""
        asked = recording.redo()
        if not asked or not asked.get("language"):
            return None
        return {**asked, "model": asked.get("model") or self.config["final_model"] or self.config["model"]}

    def step(self, now_ms=None):
        """Transcribes one utterance if there is one ready. The recording being made comes first."""
        all_of_them = store.recordings(self.root)
        waiting = sorted((r for r in all_of_them if not r.done), key=lambda r: (not r.live(now_ms), r.folder))
        for recording in waiting:
            ready = recording.ready(now_ms)
            if ready:
                self.transcribe(recording, ready[0], recording.language(self.config["language"]), self.config["model"])
                return True
            if recording.finish_if_done(self.config["model"], recording.language(self.config["language"]), now_ms):
                log("finished", Path(recording.folder).name)
                self.ask_final(recording)
                return True
        for recording in all_of_them:
            request = self.request(recording)
            if not request:
                continue
            ready = recording.redo_ready(request)
            if ready:
                self.transcribe(recording, ready[0], request["language"], request["model"], "transcript.next.jsonl")
                return True
            if recording.finish_redo(request, now_ms):
                log("new version of", Path(recording.folder).name)
                return True
        return False

    def ask_final(self, recording):
        final = self.config["final_model"]
        if final and final != self.config["model"] and not recording.redo() and any(e.get("text") for e in recording.entries()):
            request = {"id": int(time.time() * 1000), "language": recording.language(self.config["language"]), "model": final}
            store.write_atomic(recording.path("redo.json"), json.dumps(request) + "\n")

    def transcribe(self, recording, utterance, language, model, name="transcript.jsonl"):
        self.status("transcribing")
        started = time.monotonic()
        result = {"setting": language, "model": model}
        try:
            engine = self.engine_for(model)
            piece = engine.speech(self.read(recording, utterance))
            if piece is None:
                result["dropped"] = "no_speech"
            else:
                heard = engine.transcribe(piece, language)
                text = filters.tidy(heard["text"])
                why = filters.reason_to_drop(text, heard["no_speech"], heard["confidence"], self.config["hints"])
                result.update(language=heard["language"], confidence=round(heard["confidence"], 2), text="" if why else text)
                if why:
                    result["dropped"] = why
            recording.add(utterance, result, name)
            spoken = (utterance["file_end_ms"] - utterance["file_start_ms"]) / 1000
            # Never what was said: this log is not the place for it.
            log(f"{Path(recording.folder).name}: {spoken:.1f} s of audio in {time.monotonic() - started:.1f} s ({model})")
        except Exception as e:  # one bad piece must not stop the rest
            key = (recording.folder, name, utterance["file"], utterance["file_start_ms"])
            self.failures[key] = self.failures.get(key, 0) + 1
            log(f"failed ({self.failures[key]}/3) in {recording.folder}: {type(e).__name__}: {e}")
            if self.failures[key] >= 3:
                recording.add(utterance, {**result, "dropped": f"error: {type(e).__name__}"}, name)
                if name == "transcript.next.jsonl":  # a redo cannot do better: give it up
                    Path(recording.path("redo.json")).unlink(missing_ok=True)
            else:
                time.sleep(2)


def missing_model(config):
    for model in filter(None, (config["model"], config["final_model"])):
        folder = config["models_dir"] / model
        if not all((folder / f).is_file() for f in ("model.bin", "config.json", "tokenizer.json")):
            return folder
    return None


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--redo", metavar="FOLDER")
    ap.add_argument("--language", default=None, help="with --redo: fr, en, auto, ...")
    args = ap.parse_args(argv)
    os.umask(0o077)

    try:
        config = settings.load()
    except ValueError as e:
        log(e)
        Worker({**settings.DEFAULTS, "recordings_dir": settings.data_dir() / "recordings"}, None, None).status("unavailable", str(e))
        sys.exit(1)

    worker = Worker(config, None, None)

    def give_up(why):
        log(why)
        worker.status("unavailable", why)
        sys.exit(1)

    if args.redo:
        recording = store.Recording(Path(args.redo).resolve())
        if not Path(recording.path("index.jsonl")).is_file():
            give_up(f"{args.redo} is not a recording")
        request = {"id": int(time.time() * 1000), "language": args.language or recording.language(config["language"])}
        store.write_atomic(recording.path("redo.json"), json.dumps(request) + "\n")
        log("asked for", args.redo, "to be transcribed again")

    root = Path(config["recordings_dir"])
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = open(root / ".transcriber.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("A transcriber is already running" + (": it will do it." if args.redo else "."))
        sys.exit(0 if args.redo else 1)

    folder = missing_model(config)
    if folder:
        give_up(f"The speech model is missing ({folder}): run scribe.sh setup")
    try:
        os.nice(max(0, NICE - os.nice(0)))
        os.environ["OMP_NUM_THREADS"] = str(config["threads"])
        import audio
        from engine import Engine
    except ImportError as e:
        give_up(f"Cannot load the speech packages ({e.name}): run scribe.sh setup")

    engines, tracks = {}, {}

    def engine_for(model):
        for name, other in engines.items():
            if name != model:
                other.unload()  # one in memory at a time
        if model not in engines:
            path = str(config["models_dir"] / model)
            engines[model] = Engine(path, config["threads"], config["languages"], config["hints"], config["beam"])
        engines[model].load()
        return engines[model]

    def read(recording, utterance):
        path = recording.path(utterance["file"])
        if path not in tracks:
            tracks[path] = audio.Track(path)
        return tracks[path].piece(utterance["file_start_ms"], utterance["file_end_ms"])

    worker.engine_for, worker.read = engine_for, read
    log(f"watching {root} with {config['model']} on {config['threads']} threads")
    last_work = time.monotonic()
    while True:
        if worker.step():
            last_work = time.monotonic()
            continue
        if args.once or args.redo:
            worker.status("stopped")
            return
        if tracks and time.monotonic() - last_work > config["unload_minutes"] * 60:
            for engine in engines.values():
                engine.unload()
            tracks.clear()
            log("idle: model unloaded")
        worker.status("idle")
        time.sleep(1)


if __name__ == "__main__":
    main()
