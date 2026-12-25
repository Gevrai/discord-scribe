// What the recorder needs to know about an Opus packet (RFC 6716), at 48 kHz.
'use strict';

/** 20 ms of nothing: what Discord sends when somebody stops, and what fills the gaps in a track. */
const SILENCE = Buffer.from([0xf8, 0xff, 0xfe]);
const SILENCE_SAMPLES = 960;

const SIZES = [
  [480, 960, 1920, 2880], // SILK: 10, 20, 40, 60 ms
  [480, 960], // hybrid: 10, 20 ms
  [120, 240, 480, 960], // CELT: 2.5, 5, 10, 20 ms
];

/** Samples in a packet, or 0 if it cannot be an Opus packet. */
function samplesOf(packet) {
  if (packet.length < 1) return 0;
  const config = packet[0] >> 3;
  const code = packet[0] & 3;
  const size = config < 12 ? SIZES[0][config % 4] : config < 16 ? SIZES[1][config % 2] : SIZES[2][config % 4];
  if (code === 3 && packet.length < 2) return 0;
  const frames = code === 0 ? 1 : code === 3 ? packet[1] & 63 : 2;
  const samples = size * frames;
  return samples > 0 && samples <= 5760 ? samples : 0; // at most 120 ms
}

module.exports = { SILENCE, SILENCE_SAMPLES, samplesOf };
