// How far the transcript of a recording is, read from the files: the index says what was said when,
// the transcript what has been dealt with, and the transcriber leaves a note of its own.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, readLines } = require('./files');

const WORKER_STALE_MS = 600_000; // one utterance takes well under this, even on a very busy machine
const BEHIND_MS = 45_000; // closer than this is keeping up

const sentencesIn = (text) => text.split(/[.!?…]+(?:\s|$)/).filter((s) => s.trim()).length;
const covers = (e, s) => e.file === s.file && e.file_start_ms <= s.file_start_ms && e.file_end_ms >= s.file_end_ms;
const length = (list) => list.reduce((n, s) => n + (s.file_end_ms - s.file_start_ms), 0);
const share = (part, whole) => (whole ? Math.floor((100 * part) / whole) : 0);

/**
 * { state: 'finished'|'working'|'unavailable', percent, behindSeconds, sentences, error,
 *   redo: null | { language, percent }, languagesUsed: [settings the transcript was made with] }
 * `recording` is true while the bot is still writing the folder.
 */
function progress(dir, { now = Date.now(), recording = false, root = path.dirname(dir) } = {}) {
  const segments = readLines(path.join(dir, 'index.jsonl'));
  const entries = readLines(path.join(dir, 'transcript.jsonl'));
  const sentences = entries.reduce((n, e) => n + (e.text ? sentencesIn(e.text) : 0), 0);
  const done = !recording && fs.existsSync(path.join(dir, 'transcript.done'));
  const languagesUsed = [...new Set(entries.filter((e) => e.text).map((e) => e.setting))];

  const worker = readJson(path.join(root, '.transcriber.json'));
  let error = null;
  if (worker?.state === 'unavailable') error = worker.error || 'the transcriber cannot run';
  else if (!worker || worker.state === 'stopped' || now - worker.at_ms > WORKER_STALE_MS) error = 'the transcriber is not running';

  const request = readJson(path.join(dir, 'redo.json'));
  let redo = null;
  if (request?.language) {
    const good = [...entries, ...readLines(path.join(dir, 'transcript.next.jsonl'))].filter((e) => e.setting === request.language && e.model === request.model);
    redo = { language: request.language, percent: share(length(segments.filter((s) => good.some((e) => covers(e, s)))), length(segments)) };
  }

  const base = { sentences, redo, languagesUsed };
  if (done) return { ...base, state: 'finished', percent: 100, behindSeconds: 0, error: redo ? error : null };
  const waiting = segments.filter((s) => !entries.some((e) => covers(e, s)));
  const oldest = waiting.length ? Math.min(...waiting.map((s) => s.end_ms)) : null;
  const behindSeconds = oldest && now - oldest > BEHIND_MS ? Math.round((now - oldest) / 1000) : 0;
  const percent = share(length(segments) - length(waiting), length(segments));
  return { ...base, state: error ? 'unavailable' : 'working', percent, behindSeconds, error };
}

/** The transcript as it goes into Discord: what was said, without what was thrown out. */
function transcriptFiles(dir) {
  const said = readLines(path.join(dir, 'transcript.jsonl')).filter((e) => e.text).sort((a, b) => a.start_ms - b.start_ms);
  if (!said.length) return [];
  let text;
  try {
    text = fs.readFileSync(path.join(dir, 'transcript.txt'));
  } catch {
    text = Buffer.from(said.map((e) => `${e.start.slice(11)}  ${e.speaker}  "${e.text}"\n`).join(''));
  }
  return [
    { filename: 'transcript.txt', file: text },
    { filename: 'transcript.jsonl', file: Buffer.from(said.map((e) => `${JSON.stringify(e)}\n`).join('')) },
  ];
}

module.exports = { progress, transcriptFiles, sentencesIn };
