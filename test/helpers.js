'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const OpusScript = require('opusscript');
const { checksum } = require('../src/ogg');

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** `count` real 20 ms stereo Opus packets of a 440 Hz tone at half scale. */
function tone(count, amplitude = 0.5) {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const packets = [];
  for (let n = 0; n < count; n++) {
    const pcm = Buffer.alloc(960 * 4);
    for (let i = 0; i < 960; i++) {
      const v = Math.round(Math.sin((2 * Math.PI * 440 * (n * 960 + i)) / 48000) * amplitude * 32767);
      pcm.writeInt16LE(v, i * 4);
      pcm.writeInt16LE(v, i * 4 + 2);
    }
    packets.push(Buffer.from(encoder.encode(pcm, 960)));
  }
  encoder.delete();
  return packets;
}

/** Every page of an Ogg file, checked: checksum, order, flags. */
function readOgg(file) {
  const data = fs.readFileSync(file);
  const pages = [];
  const packets = [];
  for (let at = 0; at < data.length; ) {
    assert.equal(data.toString('ascii', at, at + 4), 'OggS');
    const segments = data[at + 26];
    const lacing = [...data.subarray(at + 27, at + 27 + segments)];
    const size = 27 + segments + lacing.reduce((a, b) => a + b, 0);
    const page = Buffer.from(data.subarray(at, at + size));
    const crc = page.readUInt32LE(22);
    page.writeUInt32LE(0, 22);
    assert.equal(crc, checksum(page), 'page checksum');
    assert.equal(page.readUInt32LE(18), pages.length, 'page number');
    let from = 27 + segments;
    let length = 0;
    for (const l of lacing) {
      length += l;
      if (l < 255) {
        packets.push(page.subarray(from, from + length));
        from += length;
        length = 0;
      }
    }
    pages.push({ flags: page[5], granule: Number(page.readBigUInt64LE(6)) });
    at += size;
  }
  assert.equal(pages[0].flags, 2, 'first page');
  assert.equal(pages.at(-1).flags, 4, 'last page');
  assert.equal(packets[0].toString('ascii', 0, 8), 'OpusHead');
  return { pages, audio: packets.slice(2), samples: pages.at(-1).granule };
}

const readIndex = (dir) => fs.readFileSync(path.join(dir, 'index.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);

module.exports = { tmp, tone, readOgg, readIndex };
