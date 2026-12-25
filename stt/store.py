"""A recording folder as the transcriber sees it. Nothing here needs a model, or anything installed.

index.jsonl (the bot's) says who spoke when; transcript.jsonl (ours) says what became of it. The files
are the only record of progress: whatever is in the first and not yet in the second is still to do,
so a restart loses nothing. The format is described in README.md.
"""

import json
import os
import time
from datetime import datetime, timezone

FORMAT = 1
GAP_MS = 1200  # a pause this short stays inside one utterance
MAX_MS = 25_000  # no longer than this, so that one model window (30 s) holds it
SETTLE_MS = 2500  # how long after the last word the bot may still be writing it down
STALE_MS = 30_000  # a recording whose stats have not moved for this long is not being written
SEGMENT_KEYS = ("file", "speaker", "user_id", "start_ms", "end_ms", "file_start_ms", "file_end_ms")


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            value = json.load(f)
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def read_jsonl(path):
    """Every whole line that is a JSON object; a line cut short by a crash is skipped."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.read().split("\n")
    except OSError:
        return []
    out = []
    for line in lines:
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            out.append(value)
    return out


def append_jsonl(path, value):
    fd = os.open(path, os.O_RDWR | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        line = json.dumps(value, ensure_ascii=False) + "\n"
        size = os.fstat(fd).st_size
        if size and os.pread(fd, 1, size - 1) != b"\n":
            line = "\n" + line  # the last write was cut short: do not run on from it
        os.write(fd, line.encode())
    finally:
        os.close(fd)


def write_atomic(path, text):
    tmp = f"{path}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def covered(segment, entries):
    return any(
        e.get("file") == segment["file"] and e["file_start_ms"] <= segment["file_start_ms"] and e["file_end_ms"] >= segment["file_end_ms"]
        for e in entries
    )


def utterances(segments, wanted=lambda s: True):
    """One speaker's segments, joined across short pauses into what is transcribed at once.

    A segment that is not wanted (it has been done) ends the utterance before it.
    """
    out = []
    last = None
    for s in sorted(segments, key=lambda s: s["file_start_ms"]):
        if not wanted(s):
            last = None
        elif last and s["file_start_ms"] - last["file_end_ms"] <= GAP_MS and s["file_end_ms"] - last["file_start_ms"] <= MAX_MS:
            last["file_end_ms"] = max(last["file_end_ms"], s["file_end_ms"])
            last["end_ms"] = max(last["end_ms"], s["end_ms"])
            last["speaker"] = s["speaker"]  # the later, the more likely to be the real name
        else:
            last = {k: s[k] for k in SEGMENT_KEYS}
            out.append(last)
    return out


def text_of(entries):
    """transcript.txt, for reading: in the order things were said."""
    said = sorted((e for e in entries if e.get("text")), key=lambda e: e["start_ms"])
    width = max((len(e["speaker"]) for e in said), default=0)
    return "".join(f'{e["start"][11:]}  {e["speaker"]:<{width}}  "{e["text"]}"\n' for e in said)


class Recording:
    def __init__(self, folder):
        self.folder = str(folder)

    def path(self, name):
        return os.path.join(self.folder, name)

    def segments(self):
        return [s for s in read_jsonl(self.path("index.jsonl")) if all(k in s for k in SEGMENT_KEYS)]

    def entries(self, name="transcript.jsonl"):
        return [e for e in read_jsonl(self.path(name)) if "file_start_ms" in e and "file_end_ms" in e]

    def stats(self):
        return read_json(self.path("stats.json")) or {}

    def language(self, default):
        """The language setting chosen for this recording."""
        return (read_json(self.path("settings.json")) or {}).get("language") or default

    def redo(self):
        """What has been asked to be transcribed again, or None."""
        return read_json(self.path("redo.json"))

    def live(self, now_ms=None):
        """Is the bot still writing it?"""
        if self.stats().get("ended_ms"):
            return False
        try:
            moved = os.stat(self.path("stats.json")).st_mtime * 1000
        except OSError:
            return False
        return (now_ms or time.time() * 1000) - moved < STALE_MS

    @property
    def done(self):
        """Has a whole transcript been made?"""
        return os.path.exists(self.path("transcript.done"))

    def _by_file(self):
        found = {}
        for s in self.segments():
            found.setdefault(s["file"], []).append(s)
        return found

    def ready(self, now_ms=None):
        """The utterances that can be transcribed for the first time now, oldest first."""
        now_ms = now_ms or time.time() * 1000
        entries = self.entries()
        live = self.live(now_ms)
        # Where somebody is speaking right now: that may carry on what they said before.
        speaking = {s.get("user_id"): s.get("speaking_from_ms") for s in self.stats().get("speakers", [])} if live else {}
        out = []
        for segments in self._by_file().values():
            found = utterances(segments, lambda s: not covered(s, entries))
            if live and found:
                last = found[-1]
                open_from = speaking.get(last["user_id"])
                carries_on = open_from is not None and open_from - last["file_end_ms"] <= GAP_MS and open_from - last["file_start_ms"] < MAX_MS
                if carries_on or now_ms - last["end_ms"] < GAP_MS + SETTLE_MS:
                    found.pop()
            out += found
        return sorted(out, key=lambda u: u["start_ms"])

    def redo_ready(self, request):
        """What the first transcript has, and the requested one (language and model) does not."""
        good = [e for e in self.entries() + self.entries("transcript.next.jsonl") if matches(e, request)]
        first = self.entries()
        out = []
        for segments in self._by_file().values():
            out += utterances(segments, lambda s: covered(s, first) and not covered(s, good))
        return sorted(out, key=lambda u: u["start_ms"])

    def add(self, utterance, result, name="transcript.jsonl"):
        """Writes down what became of an utterance: `result` holds text, language and the rest."""
        entry = {
            "speaker": utterance["speaker"],
            "user_id": utterance["user_id"],
            "start": iso(utterance["start_ms"]),
            "start_ms": utterance["start_ms"],
            "end": iso(utterance["end_ms"]),
            "end_ms": utterance["end_ms"],
            "text": "",
            "language": None,
            "confidence": None,
            "file": utterance["file"],
            "file_start_ms": utterance["file_start_ms"],
            "file_end_ms": utterance["file_end_ms"],
        }
        entry.update(result)
        append_jsonl(self.path(name), entry)
        if entry["text"] and name == "transcript.jsonl":
            write_atomic(self.path("transcript.txt"), text_of(self.entries()))

    def _mark_done(self, entries, version, model, language, now_ms):
        summary = {
            "format": FORMAT,
            "finished_ms": int(now_ms or time.time() * 1000),
            "version": version,
            "utterances": sum(1 for e in entries if e.get("text")),
            "dropped": sum(1 for e in entries if e.get("dropped")),
            "model": model,
            "language_setting": language,
        }
        write_atomic(self.path("transcript.done"), json.dumps(summary) + "\n")

    def finish_if_done(self, model=None, language=None, now_ms=None):
        """Writes transcript.done once the recording is over and nothing is left to do."""
        if self.done or self.live(now_ms):
            return False
        entries = self.entries()
        if any(not covered(s, entries) for s in self.segments()):
            return False
        write_atomic(self.path("transcript.txt"), text_of(entries))
        self._mark_done(entries, 1, model, language, now_ms)
        return True

    def finish_redo(self, request, now_ms=None):
        """Puts the new version in place once it is whole; the old one is kept beside it."""
        if not self.done or self.live(now_ms) or self.redo_ready(request):
            return False
        old = self.entries()
        fresh = [e for e in self.entries("transcript.next.jsonl") if matches(e, request)]
        kept = [e for e in old if matches(e, request) and not any(covered(e, [f]) for f in fresh)]
        new = sorted(fresh + kept, key=lambda e: (e["start_ms"], e["file"]))
        version = (read_json(self.path("transcript.done")) or {}).get("version", 1)
        if fresh:  # otherwise what there is already is what was asked for
            for name, keep in (("transcript.jsonl", f"transcript.v{version}.jsonl"), ("transcript.txt", f"transcript.v{version}.txt")):
                if os.path.exists(self.path(name)):
                    with open(self.path(name), encoding="utf-8", errors="replace") as f:
                        write_atomic(self.path(keep), f.read())
            write_atomic(self.path("transcript.jsonl"), "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in new))
            write_atomic(self.path("transcript.txt"), text_of(new))
            version += 1
        self._mark_done(new, version, request["model"], request["language"], now_ms)
        for name in ("transcript.next.jsonl", "redo.json"):
            # The request may have been changed meanwhile: then it is not ours to remove.
            if name == "redo.json" and (self.redo() or {}).get("id") != request.get("id"):
                continue
            try:
                os.unlink(self.path(name))
            except OSError:
                pass
        return True


def matches(entry, request):
    return entry.get("setting") == request["language"] and entry.get("model") == request["model"] and not str(entry.get("dropped", "")).startswith("error")


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{int(ms) % 1000:03}Z"


def recordings(root):
    """Every recording folder, oldest first."""
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return []
    found = [Recording(os.path.join(root, n)) for n in names]
    return [r for r in found if os.path.isfile(r.path("index.jsonl"))]
