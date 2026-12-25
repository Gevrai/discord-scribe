// Opus in Ogg (RFC 7845), written as it comes: every flushed page is already on disk, so a recording
// that is cut short still plays up to its last second.
'use strict';

const fs = require('node:fs');

const CRC = Array.from({ length: 256 }, (_, i) => {
  let r = i << 24;
  for (let bit = 0; bit < 8; bit++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

function checksum(page) {
  let crc = 0;
  for (const byte of page) crc = ((crc << 8) ^ CRC[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
  return crc;
}

const BOS = 2;
const EOS = 4;
const PACKETS_PER_PAGE = 50; // a second of 20 ms packets

class OggOpusWriter {
  /** Samples (48 kHz) given so far: where the next packet will sit in the file. */
  samples = 0;
  #written = 0; // samples in pages already on disk
  #pending = [];
  #sequence = 0;
  #serial;
  #fd;

  constructor(path, serial = 1) {
    this.#serial = serial;
    this.#fd = fs.openSync(path, 'wx', 0o600);
    const head = Buffer.alloc(19);
    head.write('OpusHead');
    head[8] = 1; // version
    head[9] = 2; // channels
    head.writeUInt32LE(48000, 12);
    const vendor = Buffer.from('discord-scribe');
    const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
    tags.write('OpusTags');
    tags.writeUInt32LE(vendor.length, 8);
    vendor.copy(tags, 12);
    this.#page([head], 0, BOS);
    this.#page([tags], 0, 0);
  }

  write(packet, samples) {
    this.#pending.push({ packet: Buffer.from(packet), samples });
    this.samples += samples;
    if (this.#pending.length > PACKETS_PER_PAGE) this.flush();
  }

  /** Puts all but the last packet on disk: that one waits, to carry the end mark. */
  flush() {
    while (this.#pending.length > 1) {
      const page = this.#pending.splice(0, Math.min(PACKETS_PER_PAGE, this.#pending.length - 1));
      this.#emit(page, 0);
    }
  }

  close() {
    if (this.#fd === null) return;
    this.flush();
    this.#emit(this.#pending.splice(0), EOS);
    fs.closeSync(this.#fd);
    this.#fd = null;
  }

  #emit(entries, flags) {
    for (const e of entries) this.#written += e.samples;
    this.#page(entries.map((e) => e.packet), this.#written, flags);
  }

  #page(packets, granule, flags) {
    const lacing = [];
    for (const p of packets) {
      for (let left = p.length; left >= 255; left -= 255) lacing.push(255);
      lacing.push(p.length % 255);
    }
    const header = Buffer.alloc(27 + lacing.length);
    header.write('OggS');
    header[5] = flags;
    header.writeBigUInt64LE(BigInt(granule), 6);
    header.writeUInt32LE(this.#serial, 14);
    header.writeUInt32LE(this.#sequence++, 18);
    header[26] = lacing.length;
    header.set(lacing, 27);
    const page = Buffer.concat([header, ...packets]);
    page.writeUInt32LE(checksum(page), 22);
    for (let done = 0; done < page.length; ) done += fs.writeSync(this.#fd, page, done);
  }
}

module.exports = { OggOpusWriter, checksum };
