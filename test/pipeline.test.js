// The whole way in, short of Discord: a real DAVE group (this file plays the voice server that
// proposes its members), real transport encryption, and the library's own receive code.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Davey = require('@snazzah/davey');
const VoiceConnection = require('@projectdysnomia/dysnomia/lib/voice/VoiceConnection.js');
const { OpusDecoder } = require('opus-decoder');
const { Recording } = require('../src/recording');
const { tap } = require('../src/tap');
const { SILENCE } = require('../src/opus');
const { tmp, tone, readOgg, readIndex } = require('./helpers');

const CHANNEL = '100000000000000010';
const BOT = '100000000000000099';
const FRIEND = '100000000000000001';

// MLS encoding (RFC 9420): variable length integers and vectors.
const varint = (n) => (n < 64 ? Buffer.from([n]) : n < 16384 ? Buffer.from([0x40 | (n >> 8), n & 255]) : Buffer.from([0x80 | (n >>> 24), (n >> 16) & 255, (n >> 8) & 255, n & 255]));
const vec = (b) => Buffer.concat([varint(b.length), b]);
const u16 = (n) => Buffer.from([n >> 8, n & 255]);

/** The voice server's part: it may propose members to a group it is not in. */
function externalSender() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  return {
    packet: Buffer.concat([vec(point), u16(1), vec(Buffer.from([0]))]),
    proposeAdd(...keyPackages) {
      const group = Buffer.alloc(8);
      group.writeBigUInt64BE(BigInt(CHANNEL));
      const head = Buffer.concat([u16(1), u16(1)]);
      const proposal = (keyPackage) => {
        const content = Buffer.concat([vec(group), Buffer.alloc(8), Buffer.from([2, 0, 0, 0, 0]), vec(Buffer.alloc(0)), Buffer.from([2]), u16(1), keyPackage]);
        const signed = Buffer.concat([vec(Buffer.from('MLS 1.0 FramedContentTBS')), vec(Buffer.concat([head, content]))]);
        return Buffer.concat([head, content, vec(crypto.sign('sha256', signed, privateKey))]);
      };
      return vec(Buffer.concat(keyPackages.map(proposal)));
    },
  };
}

/**
 * A group of the friend (who makes it), perhaps another person, and the bot (who is welcomed, as
 * when joining a call).
 */
function group(others = []) {
  const server = externalSender();
  const ids = [FRIEND, ...others, BOT];
  const [friend, ...joiners] = ids.map((id) => {
    const session = new Davey.DAVESession(1, id, CHANNEL);
    session.setExternalSender(server.packet);
    return session;
  });
  const bot = joiners.at(-1);
  const proposals = server.proposeAdd(...joiners.map((j) => j.getSerializedKeyPackage()));
  const { commit, welcome } = friend.processProposals(Davey.ProposalsOperationType.APPEND, proposals, ids);
  return {
    friend,
    bot,
    others: joiners.slice(0, -1),
    join() {
      assert.ok(friend.processCommit(commit));
      friend.prepareTransition(0, 1);
      for (const joiner of joiners) {
        joiner.processWelcome(welcome, ids);
        joiner.prepareTransition(0, 1);
      }
    },
  };
}

/** A voice packet as Discord sends it in aead_aes256_gcm_rtpsize, with a header extension. */
function rtp(secret, { seq, timestamp, ssrc }, payload) {
  const header = Buffer.from([0x90, 0x78, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xbe, 0xde, 0, 1]);
  header.writeUInt16BE(seq, 2);
  header.writeUInt32BE(timestamp, 4);
  header.writeUInt32BE(ssrc, 8);
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(seq + 1);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret, nonce);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.alloc(4, 1), payload])), cipher.final()]);
  return Buffer.concat([header, body, cipher.getAuthTag(), nonce.subarray(0, 4)]);
}

function rig(t, members = []) {
  const { friend, bot, join, others } = group(members);
  const connection = new VoiceConnection('1', { opusOnly: true });
  Object.assign(connection, { ready: true, mode: 'aead_aes256_gcm_rtpsize', secret: crypto.randomBytes(32), daveProtocolVersion: 1, daveSession: bot, udpSocket: new EventEmitter() });
  connection.ssrcUserMap[1111] = FRIEND;
  let now = 1_000_000;
  const recording = new Recording({ root: tmp(t), startMs: now, Decoder: OpusDecoder });
  tap(connection, recording, { now: () => now, onError: assert.fail });
  let seq = 0;
  const send = (payload, { ssrc = 1111, secret = connection.secret, after = 20 } = {}) => {
    now += after;
    seq++;
    connection.udpSocket.emit('message', rtp(secret, { seq, timestamp: seq * 960, ssrc }, payload));
  };
  return { friend, others, join, connection, recording, send, end: () => recording.close(now + 1000, 'test') };
}

test('what the friend encrypts, the bot records', async (t) => {
  const { friend, join, connection, recording, send, end } = rig(t);
  const packets = tone(50);
  send(Buffer.concat([Buffer.from('x'.repeat(40)), Buffer.from([0x2b, 0xfa, 0xfa])])); // before the welcome: unreadable
  join();
  await new Promise((r) => setTimeout(r, 100)); // the level meter's decoder compiles
  const sealed = packets.map((p) => friend.encryptOpus(p));
  assert.ok(!sealed[0].equals(packets[0]), 'it is encrypted');
  for (const p of sealed) send(p);
  for (let i = 0; i < 5; i++) send(SILENCE);
  const stats = end();

  const [speaker] = stats.speakers;
  assert.equal(speaker.user_id, FRIEND);
  assert.equal(speaker.packets_received, 56);
  assert.equal(speaker.packets_decrypted, 50);
  assert.equal(speaker.silence_packets, 5);
  assert.deepEqual(speaker.packets_failed, { dave_not_ready: 1 });
  assert.equal(speaker.audio_seconds, 1);
  assert.equal(speaker.decode_errors, 0);
  assert.ok(speaker.rms > 0.3 && speaker.rms < 0.4, `rms ${speaker.rms}`);
  assert.match(stats.verdict, /^heard /);
  assert.equal(connection.daveSession.getDecryptionStats(FRIEND).successes, 50);
  const [line] = readIndex(recording.dir);
  const ogg = readOgg(path.join(recording.dir, line.file));
  assert.deepEqual(ogg.audio.slice(-50), packets, 'byte for byte');
});

test('every way of failing is counted, and none takes the bot down', (t) => {
  const { friend, join, connection, send, end } = rig(t);
  const [packet] = tone(1);
  join();
  send(friend.encryptOpus(packet));
  send(friend.encryptOpus(packet), { secret: crypto.randomBytes(32) }); // wrong transport key
  const broken = Buffer.from(friend.encryptOpus(packet));
  broken[0] ^= 1;
  send(broken); // wrong end-to-end tag
  send(friend.encryptOpus(packet), { ssrc: 2222 }); // nobody has said whose this is
  const stats = end();

  const [speaker, stranger] = stats.speakers;
  assert.equal(speaker.packets_received, 3);
  assert.equal(speaker.packets_decrypted, 1);
  assert.deepEqual(speaker.packets_failed, { transport_decrypt_failed: 1, decrypt_failed: 1 });
  assert.equal(stranger.user_id, null);
  assert.deepEqual(stranger.packets_failed, { speaker_unknown: 1 });
});

test('speech can only be filed under the person who encrypted it', (t) => {
  const OTHER = '100000000000000002';
  const { friend, others: [other], join, connection, send, end } = rig(t, [OTHER]);
  connection.ssrcUserMap[2222] = OTHER;
  const [packet] = tone(1);
  join();
  send(friend.encryptOpus(packet));
  send(other.encryptOpus(packet), { ssrc: 2222 });
  // A stream id that now points at the wrong person, as a stale mapping after a rejoin would:
  // each person has their own key, so nothing is recorded under the wrong name.
  connection.ssrcUserMap[1111] = OTHER;
  send(friend.encryptOpus(packet));
  send(friend.encryptOpus(packet));
  const stats = end();
  const byUser = Object.fromEntries(stats.speakers.map((s) => [s.user_id, s]));
  assert.equal(byUser[FRIEND].packets_decrypted, 1);
  assert.equal(byUser[OTHER].packets_decrypted, 1);
  assert.equal(byUser[OTHER].audio_seconds, 0.02);
  assert.deepEqual(byUser[OTHER].packets_failed, { decrypt_failed: 2 });
});

test('a new socket after a reconnect is recorded too', (t) => {
  const { friend, join, connection, send, end } = rig(t);
  const [packet] = tone(1);
  join();
  send(friend.encryptOpus(packet));
  connection.udpSocket = new EventEmitter();
  connection.registerReceiveEventHandler(); // what the library does once the new session is described
  send(friend.encryptOpus(packet), { after: 3000 });
  assert.equal(end().speakers[0].packets_decrypted, 2);
});
