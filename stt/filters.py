"""What Whisper makes up out of silence and noise, and how it is told from speech."""

import re
import unicodedata
import zlib

# Things it has learnt from subtitles and says over noise. Nobody says these while playing.
INVENTED = [
    "amara org",
    "sous titrage",
    "sous titres realises",
    "sous titres par",
    "merci d avoir regarde",
    "abonnez vous",
    "thanks for watching",
    "thank you for watching",
    "like and subscribe",
    "please subscribe",
    "subtitles by",
    "transcription by",
]


def words(text):
    text = unicodedata.normalize("NFKD", text.lower()).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", " ", text).split()


def repetitive(found):
    """The same one to six words four times running, or a long text that packs down to very little."""
    for size in range(1, 7):
        for start in range(len(found) - size * 4 + 1):
            chunk = found[start : start + size]
            # A single word said four times is people ("no no no no"); six times is the model.
            times = 6 if size == 1 else 4
            if found[start : start + size * times] == chunk * times:
                return True
    raw = " ".join(found).encode()
    return len(raw) > 120 and len(raw) / len(zlib.compress(raw)) > 2.8


def reason_to_drop(text, no_speech=0.0, confidence=1.0, hints=()):
    """None for speech worth keeping, or why not."""
    found = words(text)
    if not found:
        return "empty"
    joined = f" {' '.join(found)} "
    if any(f" {phrase} " in joined for phrase in INVENTED):
        return "invented_phrase"
    if repetitive(found):
        return "repetition"
    # The hint list read back to us, in its own order.
    listed = [w for h in hints for w in words(h)]
    for start in range(len(listed) - 4):
        if f" {' '.join(listed[start : start + 5])} " in joined:
            return "echoed_hints"
    if no_speech > 0.6 and confidence < 0.5:
        return "probably_noise"
    if confidence < 0.2:
        return "unsure"
    return None


def tidy(text):
    text = "".join(c if unicodedata.category(c)[0] != "C" else " " for c in text)
    return " ".join(text.split())[:2000]
