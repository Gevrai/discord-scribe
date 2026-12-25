"""The transcriber's own logic, with a stand-in for the model. Needs nothing but Python."""

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "stt"))
import filters  # noqa: E402
import settings  # noqa: E402
import store  # noqa: E402
import worker as module  # noqa: E402
from worker import Worker  # noqa: E402

T0 = 1_800_000_000_000
NO_SLEEP = SimpleNamespace(time=time.time, monotonic=time.monotonic, sleep=lambda seconds: None)


def segment(start_s, end_s, speaker="Alex"):
    number = {"Alex": 1, "Sam": 2}[speaker]
    a, b = int(start_s * 1000), int(end_s * 1000)
    return {"speaker": speaker, "user_id": str(number), "start_ms": T0 + a, "end_ms": T0 + b, "file": f"{number}.ogg", "file_start_ms": a, "file_end_ms": b}


class Folder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def make(self, segments, name="2026-01-02_20-00-00", ended=True, speaking=None):
        folder = self.root / name
        folder.mkdir()
        (folder / "index.jsonl").write_text("".join(json.dumps(s) + "\n" for s in segments))
        stats = {"ended_ms": T0 + 600_000 if ended else None, "speakers": [{"user_id": "1", "speaking_from_ms": speaking}]}
        (folder / "stats.json").write_text(json.dumps(stats))
        os.utime(folder / "stats.json", (T0 / 1000, T0 / 1000))
        return store.Recording(folder)


class Utterances(unittest.TestCase):
    def joined(self, *spans, wanted=lambda s: True):
        return [(u["file_start_ms"], u["file_end_ms"]) for u in store.utterances([segment(a, b) for a, b in spans], wanted)]

    def test_short_pauses_are_joined_long_ones_are_not(self):
        self.assertEqual(self.joined((0, 1), (1.2, 2), (2.9, 3), (4.5, 5)), [(0, 3000), (4500, 5000)])

    def test_no_longer_than_a_window(self):
        found = self.joined(*((i * 5, i * 5 + 4.5) for i in range(8)))
        self.assertEqual(found, [(0, 24500), (25000, 39500)])
        self.assertTrue(all(b - a <= store.MAX_MS for a, b in found))

    def test_what_is_done_breaks_an_utterance(self):
        self.assertEqual(self.joined((0, 1), (1.5, 2), (2.5, 3), wanted=lambda s: s["file_start_ms"] != 1500), [(0, 1000), (2500, 3000)])


class Queue(Folder):
    def test_while_recording_it_waits_for_the_end_of_a_sentence(self):
        rec = self.make([segment(0, 1), segment(10, 11)], ended=False)
        now = T0 + 11_500
        os.utime(rec.path("stats.json"), (now / 1000, now / 1000))
        self.assertEqual([u["file_start_ms"] for u in rec.ready(now)], [0])  # the second has only just ended
        self.assertEqual(len(rec.ready(now + 5000)), 2)

    def test_and_while_the_speaker_is_carrying_on(self):
        rec = self.make([segment(0, 1)], ended=False, speaking=1800)
        now = T0 + 9000
        os.utime(rec.path("stats.json"), (now / 1000, now / 1000))
        self.assertEqual(rec.ready(now), [])

    def test_a_restart_loses_nothing_and_repeats_nothing(self):
        rec = self.make([segment(0, 1), segment(5, 6), segment(5.5, 7, "Sam")])
        rec.add(rec.ready()[0], {"text": "one", "setting": "auto", "model": "small"})
        with open(rec.path("transcript.jsonl"), "a") as f:
            f.write('{"file": "1.ogg", "file_st')  # cut off by a crash
        again = store.Recording(rec.folder)
        self.assertEqual([(u["speaker"], u["file_start_ms"]) for u in again.ready()], [("Alex", 5000), ("Sam", 5500)])
        self.assertFalse(again.finish_if_done("small", "auto"))
        for u in again.ready():
            again.add(u, {"text": u["speaker"]})
        self.assertEqual(len(again.entries()), 3)
        self.assertTrue(again.finish_if_done("small", "auto"))
        self.assertTrue(again.done)

    def test_the_text_is_in_the_order_things_were_said(self):
        rec = self.make([segment(5, 6), segment(2, 3, "Sam")])
        late, early = sorted(rec.ready(), key=lambda u: u["speaker"])
        rec.add(late, {"text": "second"})
        rec.add(early, {"text": "first"})
        lines = Path(rec.path("transcript.txt")).read_text().splitlines()
        self.assertEqual(lines, [f'{store.iso(T0 + 2000)[11:]}  Sam   "first"', f'{store.iso(T0 + 5000)[11:]}  Alex  "second"'])


class Filters(unittest.TestCase):
    def test_what_is_made_up_out_of_noise(self):
        drop = filters.reason_to_drop
        self.assertEqual(drop("  ... "), "empty")
        self.assertEqual(drop("Sous-titrage ST' 501"), "invented_phrase")
        self.assertEqual(drop("Sous-titres réalisés par la communauté d'Amara.org"), "invented_phrase")
        self.assertEqual(drop("Thanks for watching!"), "invented_phrase")
        self.assertEqual(drop("on y va " * 5), "repetition")
        self.assertEqual(drop("Merci.", no_speech=0.9, confidence=0.3), "probably_noise")
        self.assertEqual(drop("Zog Mira Kel Dun Vash.", hints=["Zog", "Mira", "Kel", "Dun", "Vash"]), "echoed_hints")

    def test_speech_is_kept(self):
        for text in ("Attends, attends, je suis mort.", "Non non non non!", "Heal me, Zog is here.", "Merci."):
            self.assertIsNone(filters.reason_to_drop(text, 0.1, 0.8, ["Zog"]), text)


class Fake:
    """A model that writes down what it was asked."""

    def __init__(self, name, asked, fail=False):
        self.name, self.asked, self.fail = name, asked, fail

    def speech(self, audio):
        return audio

    def transcribe(self, piece, language):
        if self.fail:
            raise RuntimeError("broken")
        self.asked.append((self.name, language, piece))
        return {"text": f"{self.name} {language} {len(self.asked)}", "language": "fr", "confidence": 0.9, "no_speech": 0.0}


class Working(Folder):
    def setUp(self):
        super().setUp()
        for name, stand_in in (("log", lambda *a: None), ("time", NO_SLEEP)):
            self.addCleanup(setattr, module, name, getattr(module, name))
            setattr(module, name, stand_in)

    def worker(self, asked, fail=False, **config):
        config = {**settings.DEFAULTS, "recordings_dir": self.root, **config}
        return Worker(config, lambda model: Fake(model, asked, fail), lambda rec, u: (Path(rec.folder).name[-2:], u["file_start_ms"]))

    def run_dry(self, worker, now=None):
        for _ in range(50):
            if not worker.step(now):
                return
        self.fail("never done")

    def test_the_recording_being_made_comes_first(self):
        self.make([segment(0, 1)], name="2026-01-01_10-00-00")
        live = self.make([segment(0, 1)], name="2026-01-02_10-00-07", ended=False)
        now = T0 + 20_000
        os.utime(live.path("stats.json"), (now / 1000, now / 1000))
        asked = []
        self.run_dry(self.worker(asked), now)
        self.assertEqual([piece[0] for _, _, piece in asked], ["07", "00"])
        self.assertFalse(live.done)

    def test_each_utterance_takes_the_language_set_at_the_time(self):
        rec = self.make([segment(0, 1), segment(5, 6)])
        asked = []
        worker = self.worker(asked, language="fr")
        worker.step()
        Path(rec.path("settings.json")).write_text('{"language": "en"}')
        self.run_dry(worker)
        self.assertEqual([language for _, language, _ in asked], ["fr", "en"])
        self.assertEqual([e["setting"] for e in rec.entries()], ["fr", "en"])

    def test_a_redo_keeps_the_old_version_until_the_new_one_is_whole(self):
        rec = self.make([segment(0, 1), segment(5, 6)])
        asked = []
        worker = self.worker(asked)
        self.run_dry(worker)
        first = Path(rec.path("transcript.jsonl")).read_text()
        Path(rec.path("redo.json")).write_text('{"id": 1, "language": "en"}')
        worker.step()
        self.assertEqual(Path(rec.path("transcript.jsonl")).read_text(), first)
        self.run_dry(worker)
        self.assertEqual(Path(rec.path("transcript.v1.jsonl")).read_text(), first)
        self.assertEqual([e["setting"] for e in rec.entries()], ["en", "en"])
        self.assertIsNone(rec.redo())
        self.assertFalse(Path(rec.path("transcript.next.jsonl")).exists())
        self.assertEqual(json.loads(Path(rec.path("transcript.done")).read_text())["version"], 2)

    def test_redoing_the_earlier_part_leaves_what_is_already_right(self):
        rec = self.make([segment(0, 1), segment(5, 6)])
        rec.add(rec.ready()[0], {"text": "old", "setting": "auto", "model": "small"})
        rec.add(rec.ready()[0], {"text": "new", "setting": "fr", "model": "small"})
        rec.finish_if_done("small", "fr")
        Path(rec.path("redo.json")).write_text('{"id": 1, "language": "fr", "model": "small"}')
        asked = []
        self.run_dry(self.worker(asked))
        self.assertEqual([piece[1] for _, _, piece in asked], [0])
        self.assertEqual([e["text"] for e in rec.entries()], ["small fr 1", "new"])

    def test_a_better_model_goes_over_a_finished_recording(self):
        rec = self.make([segment(0, 1)])
        asked = []
        self.run_dry(self.worker(asked, final_model="large-v3-turbo", language="fr"))
        self.assertEqual([name for name, _, _ in asked], ["small", "large-v3-turbo"])
        self.assertEqual(rec.entries()[0]["model"], "large-v3-turbo")

    def test_one_bad_piece_does_not_stop_the_rest(self):
        rec = self.make([segment(0, 1)])
        self.run_dry(self.worker([], fail=True))
        self.assertEqual(rec.entries()[0]["dropped"], "error: RuntimeError")
        self.assertTrue(rec.done)


if __name__ == "__main__":
    unittest.main()
