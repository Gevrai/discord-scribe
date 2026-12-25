// Between the library's voice connection and a Recording. The library says what became of a packet
// it could not read only in "warn" and "debug" messages; test/pipeline.test.js holds them to the
// pinned version.
'use strict';

const REASONS = [
  [/^Failed to decrypt received E2EE packet .*(reinitializing|pending transition|downgraded)/, 'decrypt_failed_during_key_change'],
  [/^Failed to decrypt received E2EE packet/, 'decrypt_failed'],
  [/encrypted while .* cannot be decrypted/, 'no_key_for_speaker'],
  [/undefined user ID/, 'speaker_unknown'],
  [/session not being ready/, 'dave_not_ready'],
  [/unseal/, 'transport_decrypt_failed'],
  [/empty packet/, 'empty'],
  [/invalid RTP version/, 'bad_rtp'],
];

const isDaveFrame = (p) => p.length > 2 && p.at(-1) === 0xfa && p.at(-2) === 0xfa;

/** Cloudflare's voice servers send packets of nearly all zeros now and then. */
const mostlyZeros = (p) => p.length > 1 && p[0] === 0 && p.filter((b) => b === 0).length >= p.length - 1;

/**
 * Feeds `recording` from a connection that is ready. Call once per connection: it also covers the
 * new sockets of later reconnects.
 */
function tap(connection, recording, { now = Date.now, onError = () => {} } = {}) {
  let current = null; // the packet the library is working on: it does so synchronously
  const sessions = new WeakSet();

  const watchSession = () => {
    const session = connection.daveSession;
    if (!session || sessions.has(session)) return;
    sessions.add(session);
    const decrypt = session.decrypt;
    session.decrypt = (userId, type, packet) => {
      const out = decrypt.call(session, userId, type, packet);
      if (current && isDaveFrame(packet)) current.decrypted = true; // not merely passed through
      return out;
    };
  };

  const message = (text) => {
    if (text.startsWith('Invalidating transition')) recording.warning('key_exchange_restarted');
    else if (text.startsWith('MLS ') && text.includes('errored')) recording.warning('mls_error');
    if (!current || current.done) return;
    const reason = REASONS.find(([re]) => re.test(text))?.[1];
    if (!reason) return;
    current.done = true;
    recording.failed(current.userId, current.ssrc, reason);
  };
  connection.on('warn', message);
  connection.on('debug', message);

  const register = connection.registerReceiveEventHandler;
  connection.registerReceiveEventHandler = function () {
    const socket = this.udpSocket;
    const before = new Set(socket.listeners('message'));
    register.call(this);
    for (const handler of socket.listeners('message')) {
      if (before.has(handler)) continue;
      socket.removeListener('message', handler);
      socket.on('message', (msg) => {
        if (msg.length < 12 || msg[1] !== 0x78 || msg[0] >> 6 !== 2) {
          recording.voice.other_udp_packets++;
          return;
        }
        watchSession();
        const ssrc = msg.readUInt32BE(8);
        const userId = connection.ssrcUserMap[ssrc] ?? null;
        current = { userId, ssrc, arrival: now(), decrypted: false, done: false };
        recording.received(userId, ssrc);
        try {
          handler(msg);
          if (!current.done) recording.failed(userId, ssrc, 'dropped_unexplained');
        } catch {
          // A packet the transport key does not open throws; it must not take the bot down.
          if (!current.done) recording.failed(userId, ssrc, 'transport_decrypt_failed');
        } finally {
          current = null;
        }
      });
    }
  };

  connection.receive('opus').on('data', (packet, userId, rtp) => {
    if (!current) return;
    current.done = true;
    const { ssrc, arrival, decrypted } = current;
    if (mostlyZeros(packet)) return recording.failed(current.userId, ssrc, 'zeros');
    try {
      recording.audio({ userId: userId ?? null, ssrc, packet, rtp, arrival, decrypted });
    } catch (e) {
      onError(e); // ours, not the packet's: most likely the disk
    }
  });
}

module.exports = { tap };
