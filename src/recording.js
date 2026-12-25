// One recording: a track per speaker, when each of them spoke, and how the packets fared.
// Nothing here knows about Discord, and every time is handed in (ms since the epoch, this machine).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { OggOpusWriter } = require('./ogg');
const { SILENCE, SILENCE_SAMPLES, samplesOf } = require('./opus');

const RATE = 48; // samples per ms
const GAP_MS = 600; // this long without a packet ends a segment
const DRIFT_MS = 2000; // the sender's clock and ours this far apart: start again from ours
const MAX_SEGMENT = 25_000 * RATE; // one window of the transcriber holds it
const HELD = 5; // packets held back, to put late ones in order

/** Peak and RMS of what was said, by decoding it. */
class Meter {
  peak = 0;
  sum = 0;
  count = 0;
  errors = 0;
  #queue = [];
  #decoder;
  #ready = false;

  constructor(Decoder) {
    this.#decoder = new Decoder({ channels: 2, sampleRate: 48000 });
    this.ready = this.#decoder.ready.then(() => {
      this.#ready = true;
      for (const packet of this.#queue.splice(0)) this.#decode(packet);
    });
  }

  add(packet) {
    if (this.#ready) this.#decode(packet);
    else if (this.#queue.length < 500) this.#queue.push(Buffer.from(packet));
  }

  #decode(packet) {
    const out = this.#decoder.decodeFrame(packet);
    if (out.errors.length || !out.samplesDecoded) {
      this.errors++;
      return;
    }
    for (const channel of out.channelData) {
      for (let i = 0; i < out.samplesDecoded; i++) {
        const v = Math.abs(channel[i]);
        if (v > this.peak) this.peak = v;
        this.sum += v * v;
      }
      this.count += out.samplesDecoded;
    }
  }

  get rms() {
    return this.count ? Math.sqrt(this.sum / this.count) : 0;
  }

  free() {
    if (this.#ready) this.#decoder.free();
    this.#ready = false;
  }
}

const dbfs = (v) => (v > 0 ? Math.round(200 * Math.log10(v)) / 10 : null);
const iso = (ms) => new Date(ms).toISOString();
const slug = (name) => name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);

/** "2026-12-25_14-30-05", UTC: the same shape as the session diary's folders. */
const folderName = (ms) => iso(ms).slice(0, 19).replace('T', '_').replaceAll(':', '-');

function makeFolder(root, ms) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (let n = 1; ; n++) {
    const dir = path.join(root, folderName(ms) + (n > 1 ? `-${n}` : ''));
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      return dir;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
}

class Recording {
  /** Facts about the voice connection, for stats.json. */
  voice = { dave_protocol_version: null, encryption_mode: null, dave_transitions: 0, reconnects: 0, bot_deafened: false, other_udp_packets: 0, warnings: {} };
  ended = null;
  #speakers = new Map();
  #tracks = 0;

  /** `onSpeaker(userId)` is told of each new speaker, so that their name can be looked up. */
  constructor({ root, startMs, Decoder, onSpeaker = () => {} }) {
    this.startMs = startMs;
    this.dir = makeFolder(root, startMs);
    this.Decoder = Decoder;
    this.onSpeaker = onSpeaker;
    this.index = path.join(this.dir, 'index.jsonl');
    fs.writeFileSync(this.index, '', { mode: 0o600 });
    this.writeStats(startMs);
  }

  #speaker(userId, ssrc) {
    const key = userId ?? `unknown:${ssrc}`;
    let sp = this.#speakers.get(key);
    if (!sp) {
      sp = { key, userId, name: userId ?? `unknown-${ssrc}`, file: null, writer: null, meter: new Meter(this.Decoder), segment: null, segments: 0, received: 0, decrypted: 0, unencrypted: 0, silence: 0, failed: {}, late: 0, audio: 0 };
      this.#speakers.set(key, sp);
      if (userId) this.onSpeaker(userId);
    }
    return sp;
  }

  setName(userId, name) {
    const sp = this.#speakers.get(userId);
    if (sp) sp.name = String(name).replace(/\p{C}/gu, '?').slice(0, 64);
  }

  /** A voice packet reached us, before anything is known about whether it can be read. */
  received(userId, ssrc) {
    if (!this.ended) this.#speaker(userId, ssrc).received++;
  }

  failed(userId, ssrc, reason) {
    if (this.ended) return;
    const { failed } = this.#speaker(userId, ssrc);
    failed[reason] = (failed[reason] ?? 0) + 1;
  }

  warning(kind) {
    this.voice.warnings[kind] = (this.voice.warnings[kind] ?? 0) + 1;
  }

  /** A readable Opus packet. `rtp` is the sender's 48 kHz clock, `arrival` ours. */
  audio({ userId, ssrc, packet, rtp, arrival, decrypted }) {
    if (this.ended) return;
    const sp = this.#speaker(userId, ssrc);
    if (decrypted) sp.decrypted++;
    else sp.unencrypted++;
    if (packet.equals(SILENCE)) {
      sp.silence++;
      this.#closeSegment(sp); // they stopped: what comes next is placed by our clock again
      return;
    }
    const samples = samplesOf(packet);
    if (!samples) {
      this.failed(userId, ssrc, 'not_opus');
      return;
    }

    let seg = sp.segment;
    let from = null;
    if (seg) {
      const offset = (rtp - seg.rtp) | 0; // the RTP clock wraps at 32 bits
      if (seg.ssrc !== ssrc || arrival - seg.last > GAP_MS || Math.abs(seg.startMs + offset / RATE - arrival) > DRIFT_MS) {
        this.#closeSegment(sp);
        seg = null;
      } else if (offset >= MAX_SEGMENT) {
        // Cut without moving: the next one carries on by the same clock.
        from = { startMs: seg.startMs + offset / RATE, position: seg.position + offset };
        this.#closeSegment(sp);
        seg = null;
      }
    }
    if (!seg) {
      const startMs = from?.startMs ?? arrival;
      const anchor = from?.position ?? Math.round(((arrival - this.startMs) * RATE) / SILENCE_SAMPLES) * SILENCE_SAMPLES;
      const position = Math.max(anchor, sp.writer?.samples ?? 0, 0);
      seg = sp.segment = { ssrc, rtp, startMs, position, held: [], last: arrival, first: null, end: 0 };
    }
    seg.last = arrival;
    const offset = (rtp - seg.rtp) | 0;
    let at = seg.held.length;
    while (at > 0 && seg.held[at - 1].offset > offset) at--;
    if (at > 0 && seg.held[at - 1].offset === offset) return void sp.late++;
    seg.held.splice(at, 0, { offset, samples, packet: Buffer.from(packet) });
    while (seg.held.length > HELD) this.#put(sp, seg, seg.held.shift());
  }

  #put(sp, seg, { offset, samples, packet }) {
    if (!sp.writer) {
      const number = ++this.#tracks;
      sp.file = `${number}-${slug(sp.name) || 'speaker'}.ogg`;
      sp.writer = new OggOpusWriter(path.join(this.dir, sp.file), number);
    }
    const target = seg.position + offset;
    if (target < sp.writer.samples) return void sp.late++;
    while (sp.writer.samples + SILENCE_SAMPLES <= target) sp.writer.write(SILENCE, SILENCE_SAMPLES);
    seg.first ??= { offset, at: sp.writer.samples };
    sp.writer.write(packet, samples);
    sp.meter.add(packet);
    sp.audio += samples;
    seg.end = offset + samples;
  }

  #closeSegment(sp) {
    const seg = sp.segment;
    if (!seg) return;
    sp.segment = null;
    for (const held of seg.held.splice(0)) this.#put(sp, seg, held);
    if (!seg.first) return;
    sp.segments++;
    const start = Math.round(seg.startMs + seg.first.offset / RATE);
    const end = Math.round(seg.startMs + seg.end / RATE);
    const line = {
      speaker: sp.name,
      user_id: sp.userId,
      start: iso(start),
      start_ms: start,
      end: iso(end),
      end_ms: end,
      file: sp.file,
      file_start_ms: Math.round(seg.first.at / RATE),
      file_end_ms: Math.round(sp.writer.samples / RATE),
    };
    sp.writer.flush(); // on disk before the index says it is there: the transcriber reads it
    fs.appendFileSync(this.index, `${JSON.stringify(line)}\n`);
  }

  /** To be called often: ends the segments of those who have gone quiet. */
  tick(now) {
    for (const sp of this.#speakers.values()) {
      if (sp.segment && now - sp.segment.last > GAP_MS) this.#closeSegment(sp);
    }
  }

  stats(now) {
    // Join and leave noise: a stream nobody was ever named for, with nothing in it but silence
    // and empty packets. Anything else unnamed is kept: it says what went wrong.
    const noise = (sp) => !sp.userId && !sp.audio && Object.keys(sp.failed).every((reason) => reason === 'empty');
    const ignored = [...this.#speakers.values()].filter(noise).reduce((n, sp) => n + sp.received, 0);
    const speakers = [...this.#speakers.values()].filter((sp) => !noise(sp)).map((sp) => ({
      speaker: sp.name,
      user_id: sp.userId,
      file: sp.file,
      // Where in the track they are speaking now: the transcriber waits for the end of it.
      speaking_from_ms: sp.segment ? Math.round(sp.segment.position / RATE) : null,
      packets_received: sp.received,
      packets_decrypted: sp.decrypted,
      packets_unencrypted: sp.unencrypted,
      silence_packets: sp.silence,
      packets_failed: sp.failed,
      packets_late_or_duplicate: sp.late,
      decode_errors: sp.meter.errors ?? 0,
      segments: sp.segments,
      audio_seconds: Math.round(sp.audio / RATE / 10) / 100,
      peak: Math.round((sp.meter.peak ?? 0) * 10000) / 10000,
      rms: Math.round((sp.meter.rms ?? 0) * 10000) / 10000,
      peak_dbfs: dbfs(sp.meter.peak ?? 0),
      rms_dbfs: dbfs(sp.meter.rms ?? 0),
    }));
    return {
      started: iso(this.startMs),
      started_ms: this.startMs,
      ended: this.ended && iso(this.ended.at),
      ended_ms: this.ended?.at ?? null,
      stopped_because: this.ended?.reason ?? null,
      seconds: Math.round(((this.ended?.at ?? now) - this.startMs) / 100) / 10,
      verdict: verdict(speakers, this.voice),
      voice: { ...this.voice, ignored_silent_packets: ignored },
      speakers,
    };
  }

  writeStats(now) {
    const file = path.join(this.dir, 'stats.json');
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(this.stats(now), null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  /** Ends every segment and file. Safe to call twice. */
  close(now, reason) {
    if (this.ended) return this.stats(now);
    for (const sp of this.#speakers.values()) {
      this.#closeSegment(sp);
      sp.writer?.close();
    }
    this.ended = { at: now, reason };
    this.writeStats(now);
    const stats = this.stats(now);
    for (const sp of this.#speakers.values()) sp.meter.free();
    return stats;
  }
}

function verdict(speakers, voice) {
  const heard = speakers.filter((s) => s.audio_seconds > 0);
  if (!speakers.some((s) => s.packets_received)) {
    return voice.bot_deafened ? 'nothing arrived: the bot is server-deafened' : 'nothing arrived: did anybody speak?';
  }
  if (!heard.length) return 'packets arrived but none could be used: see packets_failed';
  const loud = heard.filter((s) => s.rms > 0.001 && s.decode_errors < s.segments + 5);
  if (!loud.length) return 'audio was written but it is silent or does not decode';
  return `heard ${loud.map((s) => `${s.speaker} (${s.audio_seconds} s)`).join(', ')}`;
}

module.exports = { Recording, folderName, GAP_MS };
