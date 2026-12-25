// Timing, segments, files and statistics, with made-up arrival times.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { OpusDecoder } = require('opus-decoder');
const { Recording, folderName } = require('../src/recording');
const { SILENCE, samplesOf } = require('../src/opus');
const { tmp, tone, readOgg, readIndex } = require('./helpers');

const T0 = Date.UTC(2026, 11, 25, 14, 30, 5);
const packets = tone(10);

/** `count` packets 20 ms apart, the first arriving `at` ms into the recording. */
function say(rec, who, at, count, { rtp = at * 48, jitter = () => 0 } = {}) {
  for (let i = 0; i < count; i++) {
    rec.received(who, 7);
    rec.audio({ userId: who, ssrc: 7, packet: packets[i % 10], rtp: (rtp + i * 960) >>> 0, arrival: T0 + at + i * 20 + jitter(i), decrypted: true });
  }
}

const start = (t, options = {}) => new Recording({ root: tmp(t), startMs: T0, Decoder: OpusDecoder, ...options });

test('packet lengths are read from the first byte', () => {
  assert.equal(samplesOf(SILENCE), 960);
  assert.equal(samplesOf(packets[0]), 960);
  assert.equal(samplesOf(Buffer.from([0x78 | 3, 3])), 2880); // hybrid, 3 frames of 20 ms
  assert.equal(samplesOf(Buffer.alloc(0)), 0);
});

test('the folder is named by the UTC time, and never reused', (t) => {
  const root = tmp(t);
  const make = () => new Recording({ root, startMs: T0, Decoder: OpusDecoder }).dir;
  assert.equal(folderName(T0), '2026-12-25_14-30-05');
  assert.equal(path.basename(make()), '2026-12-25_14-30-05');
  assert.equal(path.basename(make()), '2026-12-25_14-30-05-2');
});

test('silence between and before segments does not shift anything', async (t) => {
  const rec = start(t, { onSpeaker: (id) => queueMicrotask(() => rec.setName(id, id === 'a' ? 'Alex Ôu' : 'Sam')) });
  rec.received('a', 7);
  rec.received('b', 8);
  await null; // names arrive before the first write
  say(rec, 'a', 2000, 50, { jitter: (i) => (i % 3) * 7 });
  say(rec, 'a', 5000, 25, { rtp: 1234 }); // the sender's clock jumped: ours places it
  say(rec, 'b', 3000, 25);
  const stats = rec.close(T0 + 6000, 'test');

  const lines = readIndex(rec.dir);
  const of = (name) => lines.filter((l) => l.speaker === name);
  assert.deepEqual(of('Alex Ôu').map((l) => [l.start_ms - T0, l.end_ms - T0, l.file_start_ms, l.file_end_ms]), [
    [2000, 3000, 2000, 3000],
    [5000, 5500, 5000, 5500],
  ]);
  assert.deepEqual(of('Sam').map((l) => [l.start_ms - T0, l.file_start_ms]), [[3000, 3000]]);
  assert.equal(of('Alex Ôu')[0].start, '2026-12-25T14:30:07.000Z');

  const alex = readOgg(path.join(rec.dir, of('Alex Ôu')[0].file));
  assert.match(of('Alex Ôu')[0].file, /^\d-alex-ou\.ogg$/);
  assert.equal(alex.samples, 5500 * 48);
  assert.equal(alex.audio.length, 5500 / 20);
  assert.ok(alex.audio[99].equals(SILENCE) && !alex.audio[100].equals(SILENCE));
  assert.ok(alex.audio[250].equals(packets[0]));
  assert.equal(stats.speakers.find((s) => s.speaker === 'Alex Ôu').audio_seconds, 1.5);
});

test('late, doubled and out of order packets', (t) => {
  const rec = start(t);
  const send = (i) => rec.audio({ userId: 'a', ssrc: 7, packet: packets[i % 10], rtp: (0xffffff00 + i * 960) >>> 0, arrival: T0 + 100 + i * 20, decrypted: true });
  [0, 1, 3, 2, 2, 4, 5, 6, 7, 8, 9, 10, 1].forEach(send); // across the 32-bit wrap of the sender's clock
  const stats = rec.close(T0 + 1000, 'test');
  assert.equal(stats.speakers[0].packets_late_or_duplicate, 2);
  const [line] = readIndex(rec.dir);
  assert.equal(line.end_ms - line.start_ms, 220);
  const ogg = readOgg(path.join(rec.dir, line.file));
  assert.equal(ogg.samples, (100 + 220) * 48);
  assert.ok(ogg.audio[5 + 2].equals(packets[2]) && ogg.audio[5 + 3].equals(packets[3]));
});

test('a silence packet or a pause ends a segment; long speech is cut without moving', (t) => {
  const rec = start(t);
  say(rec, 'a', 0, 10);
  rec.audio({ userId: 'a', ssrc: 7, packet: SILENCE, rtp: 9600, arrival: T0 + 200, decrypted: false });
  assert.equal(readIndex(rec.dir).length, 1);
  say(rec, 'a', 400, 10, { rtp: 96000 });
  rec.tick(T0 + 900);
  assert.equal(readIndex(rec.dir).length, 1);
  rec.tick(T0 + 1300);
  assert.equal(readIndex(rec.dir).length, 2);
  say(rec, 'a', 10_000, 1600); // 32 s without a pause
  rec.close(T0 + 50_000, 'test');
  const long = readIndex(rec.dir).slice(2);
  assert.equal(long.length, 2);
  assert.equal(long[0].end_ms, long[1].start_ms);
  assert.equal(long[0].file_end_ms, long[1].file_start_ms);
  assert.equal(long[1].end_ms - T0, 42_000);
});

test('statistics say whether it worked', async (t) => {
  const rec = start(t);
  rec.received('b', 8); // a speaker the decoder gets ready for
  rec.received('a', 7);
  await new Promise((r) => setTimeout(r, 100));
  say(rec, 'a', 0, 50);
  rec.received(null, 99);
  rec.failed(null, 99, 'speaker_unknown');
  const stats = rec.close(T0 + 2000, 'time limit');
  const a = stats.speakers.find((s) => s.user_id === 'a');
  assert.equal(a.packets_received, 51);
  assert.equal(a.packets_decrypted, 50);
  assert.equal(a.decode_errors, 0);
  assert.ok(Math.abs(a.peak - 0.5) < 0.15, `peak ${a.peak}`); // the looped tone clicks a little
  assert.ok(Math.abs(a.rms - 0.354) < 0.06, `rms ${a.rms}`);
  assert.deepEqual(stats.speakers.find((s) => !s.user_id).packets_failed, { speaker_unknown: 1 });
  assert.match(stats.verdict, /^heard a \(1 s\)$/);
  assert.equal(stats.stopped_because, 'time limit');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(rec.dir, 'stats.json'))), stats);
  assert.deepEqual(rec.close(T0 + 3000, 'again'), stats);

  const nothing = start(t).close(T0 + 100, 'test');
  assert.match(nothing.verdict, /nothing arrived/);
});

const gstreamer = spawnSync('gst-launch-1.0', ['--version']).status === 0;

test('another program reads the files', { skip: !gstreamer && 'no gst-launch-1.0' }, (t) => {
  const rec = start(t);
  say(rec, 'a', 1000, 100);
  rec.close(T0 + 3000, 'test');
  const out = path.join(rec.dir, 'out.raw');
  const run = spawnSync('gst-launch-1.0', ['-q', 'filesrc', `location=${path.join(rec.dir, readIndex(rec.dir)[0].file)}`, '!', 'oggdemux', '!', 'opusdec', '!', 'audio/x-raw,format=S16LE,channels=2,rate=48000', '!', 'filesink', `location=${out}`], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const pcm = fs.readFileSync(out);
  assert.equal(pcm.length / 4 / 48, 3000);
  const loud = (ms) => Math.max(...Array.from({ length: 480 }, (_, i) => Math.abs(pcm.readInt16LE((ms * 48 + i) * 4))));
  assert.ok(loud(500) < 100 && loud(2000) > 10_000, `${loud(500)} ${loud(2000)}`);
});

test('join and leave noise is not listed as a speaker; anything more from an unnamed stream is', (t) => {
  const rec = start(t);
  say(rec, 'alex', 0, 5);
  const silent = (ssrc, reason) => {
    rec.received(null, ssrc);
    if (reason) rec.failed(null, ssrc, reason);
    else rec.audio({ userId: null, ssrc, packet: SILENCE, rtp: 0, arrival: T0 + 100, decrypted: false });
  };
  for (let i = 0; i < 8; i++) silent(50);
  silent(51, 'empty');
  silent(52, 'speaker_unknown');
  const stats = rec.close(T0 + 1000, 'test');
  assert.deepEqual(stats.speakers.map((s) => s.user_id ?? s.speaker), ['alex', 'unknown-52']);
  assert.equal(stats.voice.ignored_silent_packets, 9);
});
