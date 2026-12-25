// The token and settings, and keeping the token out of anything printed.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');

// View Channel, Send Messages, Embed Links (the panel), Attach Files (the download), Connect.
const PERMISSIONS = 1024 + 2048 + 16384 + 32768 + 1048576;
const NEEDED = ['viewChannel', 'sendMessages', 'embedLinks', 'attachFiles'];

const home = (p) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const configDir = () => home(process.env.SCRIBE_CONFIG_DIR || '~/.config/discord-scribe');
const dataDir = () => home(process.env.SCRIBE_DATA_DIR || '~/.local/share/discord-scribe');

/** Its message is meant for the user and holds nothing secret. */
class ConfigError extends Error {}

const secrets = new Set();

function redact(text) {
  let out = String(text);
  for (const secret of secrets) out = out.replaceAll(secret, '[token]');
  // And anything else shaped like a bot token.
  return out.replace(/[\w-]{23,}\.[\w-]{6,}\.[\w-]{27,}/g, '[token]');
}

const log = (...args) => console.log(`${new Date().toISOString()} ${redact(util.format(...args))}`);

function loadToken(dir = configDir()) {
  const file = path.join(dir, 'token');
  let token;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new ConfigError(`${file} is not a file`);
    if (stat.mode & 0o077) {
      throw new ConfigError(`${file} is readable by others (mode ${(stat.mode & 0o777).toString(8)}): run chmod 600 on it`);
    }
    token = fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    if (e.code === 'ENOENT') throw new ConfigError(`No bot token. Put it in ${file} with mode 600 (see README.md).`);
    throw new ConfigError(`Cannot read ${file} (${e.code})`);
  }
  if (!token || /\s/.test(token)) throw new ConfigError(`${file} must hold the bot token and nothing else`);
  secrets.add(token);
  for (const part of token.split('.')) if (part.length >= 20) secrets.add(part);
  return token;
}

/** config.json beside the token, all of it optional (README.md). The transcriber reads it too. */
function loadConfig(dir = configDir()) {
  const file = path.join(dir, 'config.json');
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new ConfigError(`${file} cannot be read as JSON`);
  }
  const check = (ok, what) => {
    if (!ok) throw new ConfigError(`${file}: ${what}`);
  };
  const guildId = raw?.guild_id || null;
  check(guildId === null || (typeof guildId === 'string' && /^\d{15,22}$/.test(guildId)), "guild_id must be the server's id, in quotes");
  const number = (key, fallback) => {
    const value = raw?.[key] ?? fallback;
    check(typeof value === 'number' && value >= 0, `${key} must be a number, 0 or more`);
    return value;
  };
  const languages = raw?.languages ?? ['fr', 'en'];
  check(Array.isArray(languages) && languages.every((l) => /^[a-z]{2,3}$/.test(l)), 'languages must be a list such as ["fr", "en"]');
  const language = raw?.language ?? 'auto';
  check(language === 'auto' || /^[a-z]{2,3}$/.test(language), 'language must be "auto" or a language such as "fr"');
  const context = raw?.context ?? null;
  check(
    context === null || typeof context.file === 'string' || (Array.isArray(context.command) && context.command.length && context.command.every((a) => typeof a === 'string')),
    'context must be {"command": ["program", "argument"]} or {"file": "path"}',
  );
  const model = raw?.model ?? 'small';
  return {
    guildId,
    recordingsDir: path.resolve(home(raw?.recordings_dir || path.join(dataDir(), 'recordings'))),
    maxHours: number('max_hours', 6) || 6,
    emptyGraceSeconds: number('empty_grace_seconds', 30),
    languages,
    language,
    model,
    redoModel: raw?.final_model ?? model,
    ui: raw?.ui_language === 'fr' || raw?.ui_language === 'en' ? raw.ui_language : null,
    context: context && (context.command ? { command: context.command.map(home) } : { file: home(context.file) }),
  };
}

/** The one server we serve among those the bot is in, or null while there is none. */
function allowedGuild(configured, joined) {
  if (configured) return joined.includes(configured) ? configured : null;
  if (joined.length > 1) {
    throw new ConfigError(`The bot is in ${joined.length} servers: name one as guild_id in ${path.join(configDir(), 'config.json')}`);
  }
  return joined[0] ?? null;
}

const inviteLink = (id) => `https://discord.com/oauth2/authorize?client_id=${id}&scope=bot+applications.commands&permissions=${PERMISSIONS}`;

module.exports = { ConfigError, PERMISSIONS, NEEDED, configDir, dataDir, loadToken, loadConfig, allowedGuild, inviteLink, redact, log };
