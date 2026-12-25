// The optional hook that says what a recording is about (a game session, a meeting…): a program
// whose output, or a file whose content, is taken as labels, one a line.
'use strict';

const fs = require('node:fs');
const { execFile } = require('node:child_process');

const clean = (text) =>
  String(text)
    .split('\n')
    .map((line) => line.replace(/[\p{C}\\`*_~|<>@#[\]()]/gu, '').trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 5);

/** Never rejects: a hook that fails gives no label. `dir` is passed on as SCRIBE_RECORDING. */
function readLabels(context, dir, onError = () => {}) {
  return new Promise((resolve) => {
    if (!context) return resolve([]);
    if (context.file) {
      fs.readFile(context.file, 'utf8', (e, text) => resolve(e ? [] : clean(text.slice(0, 4096))));
      return;
    }
    const [program, ...args] = context.command;
    const options = { timeout: 5000, maxBuffer: 65536, env: { ...process.env, SCRIBE_RECORDING: dir } };
    execFile(program, args, options, (e, out) => {
      if (e) onError(e);
      resolve(e ? [] : clean(out));
    });
  });
}

module.exports = { readLabels };
