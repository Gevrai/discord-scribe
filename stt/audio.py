"""Pieces of the bot's Ogg Opus tracks, as 16 kHz mono. A track may still be being written."""

import av
import numpy as np

RATE = 16_000
PREROLL = 4  # packets decoded before the piece, for the decoder to settle


def samples_of(packet):
    """48 kHz samples in an Opus packet (RFC 6716), as src/opus.js counts them."""
    config, code = packet[0] >> 3, packet[0] & 3
    if config < 12:
        size = (480, 960, 1920, 2880)[config % 4]
    elif config < 16:
        size = (480, 960)[config % 2]
    else:
        size = (120, 240, 480, 960)[config % 4]
    return size * (1 if code == 0 else 2 if code < 3 else packet[1] & 63)


class Track:
    """An index of a track's packets, read on from where it was each time the file has grown."""

    def __init__(self, path):
        self.path = path
        self.read = 0  # bytes of whole pages taken in
        self.packets = []  # (first sample, samples, bytes)
        self.samples = 0
        self.headers = 2

    def refresh(self):
        with open(self.path, "rb") as f:
            f.seek(self.read)
            data = f.read()
        at = 0
        while at + 27 <= len(data) and data[at : at + 4] == b"OggS":
            table = data[at + 27 : at + 27 + data[at + 26]]
            size = 27 + data[at + 26] + sum(table)
            if len(table) < data[at + 26] or at + size > len(data):
                break  # the rest of this page has not been written yet
            start = at + 27 + len(table)
            length = 0
            for lace in table:
                length += lace
                if lace < 255:
                    if self.headers:
                        self.headers -= 1
                    elif length:
                        packet = data[start : start + length]
                        n = samples_of(packet)
                        self.packets.append((self.samples, n, packet))
                        self.samples += n
                    start += length
                    length = 0
            at += size
        self.read += at

    def piece(self, start_ms, end_ms):
        """What lies between the two, as float32 at 16 kHz."""
        self.refresh()
        first, last = start_ms * 48, end_ms * 48
        lo, hi = 0, len(self.packets)
        while lo < hi:
            mid = (lo + hi) // 2
            if self.packets[mid][0] + self.packets[mid][1] <= first:
                lo = mid + 1
            else:
                hi = mid
        decoder = av.CodecContext.create("libopus", "r")
        decoder.sample_rate = 48_000
        decoder.layout = "stereo"
        resampler = av.AudioResampler(format="flt", layout="mono", rate=RATE)
        out = []
        skip = 0
        for i in range(max(0, lo - PREROLL), len(self.packets)):
            at, n, data = self.packets[i]
            if at >= last:
                break
            for frame in decoder.decode(av.Packet(data)):
                if at < first:
                    skip += n // 3
                frame.pts = None
                out += [f.to_ndarray().reshape(-1) for f in resampler.resample(frame)]
        out += [f.to_ndarray().reshape(-1) for f in resampler.resample(None)]
        if not out:
            return np.zeros(0, np.float32)
        return np.concatenate(out).astype(np.float32)[skip:]
