"""faster-whisper, one utterance at a time. The model is loaded when first needed and can be dropped."""

import gc
import os

os.environ.setdefault("HF_HUB_OFFLINE", "1")  # models are files of ours: nothing is ever fetched here
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.audio import pad_or_trim
from faster_whisper.vad import VadOptions, get_speech_timestamps

from audio import RATE

VAD = VadOptions(threshold=0.4, min_silence_duration_ms=500, speech_pad_ms=250)
# How sure the model must be that it is the other language before the chosen one is left. Whisper
# forced into the wrong language translates, so this cannot simply be the chosen one.
LEAVE_AT = 0.8
TOO_SHORT_TO_LEAVE = 1.0  # seconds: below this the guess is worth little


class Engine:
    def __init__(self, folder, threads=4, languages=("fr", "en"), hints=(), beam=5):
        self.folder, self.threads, self.languages, self.hints, self.beam = folder, threads, list(languages), list(hints), beam
        self.model = None

    def load(self):
        if self.model:
            return
        self.model = WhisperModel(self.folder, device="cpu", compute_type="int8", cpu_threads=self.threads, num_workers=1, local_files_only=True)
        # Telling the language and writing the words start with the same, by far the slowest,
        # step over the same window: do it once.
        encode, last = self.model.encode, [None, None]

        def once(features):
            if last[0] is None or not np.array_equal(last[0], features):
                last[0], last[1] = features.copy(), encode(features)
            return last[1]

        self.model.encode = once

    def unload(self):
        if self.model:
            self.model = None
            gc.collect()

    def speech(self, audio):
        """The audio from the first speech to the last, or None if nobody is speaking in it."""
        if not len(audio):
            return None
        found = get_speech_timestamps(audio, VAD)
        return audio[found[0]["start"] : found[-1]["end"]] if found else None

    def odds(self, audio):
        """The model's opinion of which language this is."""
        features = self.model.feature_extractor(audio)
        # Cut and padded exactly as `transcribe` will, so that the encoding is reused.
        window = pad_or_trim(features[:, : min(self.model.feature_extractor.nb_max_frames, features.shape[-1] - 1)])
        return {token[2:-2]: p for token, p in self.model.model.detect_language(self.model.encode(window))[0]}

    def language(self, audio, setting):
        """Which language to write an utterance in, given the setting ("auto" or a language)."""
        candidates = list(self.languages)
        if setting != "auto" and setting not in candidates:
            candidates.append(setting)
        if len(candidates) == 1:
            return candidates[0]
        odds = self.odds(audio)
        best = max(candidates or odds, key=lambda name: odds.get(name, 0))
        if setting == "auto" or best == setting:
            return best
        share = odds.get(best, 0) / (odds.get(best, 0) + odds.get(setting, 0) + 1e-9)
        return best if share >= LEAVE_AT and len(audio) >= TOO_SHORT_TO_LEAVE * RATE else setting

    def transcribe(self, audio, setting="auto"):
        self.load()
        language = self.language(audio, setting)
        segments, _ = self.model.transcribe(
            audio,
            language=language,
            task="transcribe",
            beam_size=self.beam,
            condition_on_previous_text=False,
            temperature=[0.0, 0.4],
            without_timestamps=True,
            hotwords=", ".join(self.hints) or None,
        )
        segments = list(segments)
        return {
            "text": "".join(s.text for s in segments),
            "language": language,
            "confidence": float(np.exp(np.mean([s.avg_logprob for s in segments]))) if segments else 0.0,
            "no_speech": max((s.no_speech_prob for s in segments), default=1.0),
        }
