// The token and settings, and the commands and the panel against a stand-in for Discord.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { loadToken, loadConfig, allowedGuild, redact } = require('../src/config');
const { tmp } = require('./helpers');

const BOT_JS = path.join(__dirname, '..', 'src', 'bot.js');
const FAKE_TOKEN = `${'A'.repeat(26)}.${'b'.repeat(6)}.${'C'.repeat(38)}`;

function setup(t, { mode = 0o600, config } = {}) {
  const dir = tmp(t);
  const configDir = path.join(dir, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  if (mode) {
    fs.writeFileSync(path.join(configDir, 'token'), `${FAKE_TOKEN}\n`);
    fs.chmodSync(path.join(configDir, 'token'), mode);
  }
  if (config) fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(config));
  return { dir, configDir, recordingsDir: path.join(dir, 'data', 'recordings') };
}

const start = (dir) => spawnSync(process.execPath, [BOT_JS], { env: { ...process.env, SCRIBE_CONFIG_DIR: dir }, encoding: 'utf8' });

test('without a token the bot says where to put it, and exits', (t) => {
  const run = start(setup(t, { mode: 0 }).configDir);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^No bot token\. Put it in .*config\/token with mode 600/);
});

test('a token others can read is refused, without being shown', (t) => {
  const { configDir } = setup(t, { mode: 0o644 });
  const run = start(configDir);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /readable by others \(mode 644\)/);
  assert.ok(!(run.stdout + run.stderr).includes('AAAA'));
  fs.chmodSync(path.join(configDir, 'token'), 0o600);
  assert.equal(loadToken(configDir), FAKE_TOKEN);
  assert.equal(redact(`Invalid token: Bot ${FAKE_TOKEN}`), 'Invalid token: Bot [token]');
});

test('settings have defaults, and one server only', (t) => {
  const { configDir } = setup(t);
  const config = loadConfig(configDir);
  assert.deepEqual(
    [config.guildId, config.maxHours, config.emptyGraceSeconds, config.language, config.model, config.context],
    [null, 6, 30, 'auto', 'small', null],
  );
  assert.equal(allowedGuild(null, []), null);
  assert.equal(allowedGuild(null, ['1']), '1');
  assert.throws(() => allowedGuild(null, ['1', '2']), /guild_id/);
  assert.equal(allowedGuild('2', ['1', '2']), '2');
  assert.equal(allowedGuild('3', ['1', '2']), null);
  fs.writeFileSync(path.join(configDir, 'config.json'), '{"guild_id": 123456789012345678}');
  assert.throws(() => loadConfig(configDir), /in quotes/);
});

/** Loads bot.js with a Discord that only remembers what it was told. */
async function fakeDiscord(t, { where = setup(t), post, permissions } = {}) {
  const did = [];
  const person = (id, nick, bot = false) => ({ id, nick, bot, voiceState: { channelID: '20' } });
  const alex = person('5', 'Alex');
  const sam = person('6', 'Sam');
  const robot = person('7', 'Music', true);
  const people = new Map([['5', alex], ['6', sam], ['7', robot]]);
  people.filter = (f) => [...people.values()].filter(f);
  const channel = { id: '20', name: 'den', type: 2, voiceMembers: people };
  const guild = { id: '10', channels: new Map([['20', channel]]), members: new Map(), voiceStates: new Map() };
  const join = (who) => {
    who.voiceState.channelID = '20';
    people.set(who.id, who);
  };
  const leave = (who) => {
    who.voiceState.channelID = null;
    people.delete(who.id);
  };
  let client;
  class Client extends EventEmitter {
    user = { id: '99' };
    guilds = new Map([['10', guild]]);
    constructor() {
      super();
      client = this;
    }
    connect = async () => {};
    disconnect = () => {};
    bulkEditGuildCommands = async (id, commands) => did.push(['commands', commands.map((c) => c.name).join()]);
    createMessage = async (id, message) => {
      post?.();
      did.push(['post', message]);
      return { id: 'm1' };
    };
    editMessage = async (channelId, id, message) => did.push(['panel', message]);
    leaveVoiceChannel = () => did.push(['leave']);
    joinVoiceChannel = async () => {
      did.push(['join']);
      return Object.assign(new EventEmitter(), { ready: true, channelID: '20', daveProtocolVersion: 1, mode: 'x', ssrcUserMap: {}, registerReceiveEventHandler() {}, receive: () => new EventEmitter() });
    };
  }
  const library = require.resolve('@projectdysnomia/dysnomia');
  const real = require.cache[library];
  require.cache[library] = { id: library, filename: library, loaded: true, exports: { Client } };
  const env = { ...process.env };
  process.env.SCRIBE_CONFIG_DIR = where.configDir;
  process.env.SCRIBE_DATA_DIR = path.join(where.dir, 'data');
  delete require.cache[BOT_JS];
  const listeners = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection'].map((e) => [e, process.listeners(e)]);
  t.mock.method(console, 'log', () => {});
  require(BOT_JS);
  t.after(() => {
    process.env = env;
    require.cache[library] = real;
    for (const [event, before] of listeners) {
      for (const l of process.listeners(event)) if (!before.includes(l)) process.removeListener(event, l);
    }
  });
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => fs.readFile(__filename, r));
      for (let j = 0; j < 5; j++) await new Promise((r) => setImmediate(r));
    }
  };
  client.emit('ready');
  await settle();
  const interact = async (who, extra, guildID = '10') => {
    client.emit('interactionCreate', {
      guildID,
      channel: { id: '30' },
      member: who,
      locale: 'en-US',
      appPermissions: permissions && { has: (p) => permissions.includes(p) },
      createMessage: async (m) => did.push(['reply', m]),
      ...extra,
    });
    await settle();
  };
  const folders = () => (fs.existsSync(where.recordingsDir) ? fs.readdirSync(where.recordingsDir).filter((f) => f[0] !== '.') : []);
  return {
    did, where, alex, sam, people, join, leave, settle, folders,
    command: (name, { who = alex, options = [], guildID, locale = 'en-US' } = {}) => interact(who, { type: 2, locale, data: { name, options } }, guildID),
    press: (action, who = alex, values) => interact(who, { type: 3, data: { custom_id: `scribe:${action}:${folders().at(-1)}`, values } }),
    last: (kind) => did.findLast((d) => d[0] === kind)?.[1],
    file: (name, folder = folders().at(-1)) => JSON.parse(fs.readFileSync(path.join(where.recordingsDir, folder, name), 'utf8')),
    async pass(ms) {
      for (let left = ms; left > 0; left -= 500) t.mock.timers.tick(500);
      await settle();
    },
  };
}

const mockTime = (t) => t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.UTC(2026, 0, 2, 20) });
const buttons = (panel) => panel.components.flatMap((row) => row.components);
const button = (panel, action) => buttons(panel).find((b) => b.custom_id.startsWith(`scribe:${action}:`));
const field = (panel, name) => panel.embeds[0].fields.find((f) => f.name === name)?.value;

/** What the recorder and the transcriber would have written. */
function write(bot, texts, { done = true } = {}) {
  const dir = path.join(bot.where.recordingsDir, bot.folders().at(-1));
  const at = bot.file('meta.json').started_ms;
  const segments = texts.map((_, i) => ({ speaker: 'Alex', user_id: '5', start: new Date(at + i * 5000).toISOString(), start_ms: at + i * 5000, end_ms: at + i * 5000 + 1000, file: '1-alex.ogg', file_start_ms: i * 5000, file_end_ms: i * 5000 + 1000 }));
  const lines = (list) => list.map((l) => `${JSON.stringify(l)}\n`).join('');
  fs.writeFileSync(path.join(dir, 'index.jsonl'), lines(segments));
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), lines(segments.map((s, i) => ({ ...s, text: texts[i], setting: 'auto', model: 'small' }))));
  if (done) fs.writeFileSync(path.join(dir, 'transcript.done'), '{}');
  fs.writeFileSync(path.join(bot.where.recordingsDir, '.transcriber.json'), JSON.stringify({ at_ms: Date.now(), state: 'idle' }));
}

test('the panel is posted before it joins, and /stop ends it', async (t) => {
  mockTime(t);
  const bot = await fakeDiscord(t);
  await bot.command('record', { guildID: '11' }); // another server: ignored
  await bot.command('record');
  await bot.command('record');
  const order = bot.did.map((d) => d[0]);
  assert.ok(order.indexOf('post') < order.indexOf('join'), order.join());
  assert.match(bot.last('reply').content, /Already recording/);
  const recording = bot.last('panel');
  assert.match(recording.embeds[0].description, /\*\*#den\*\* is being \*\*saved and transcribed\*\*/);
  assert.match(field(recording, 'Started'), /<t:\d+:R>/);
  assert.equal(button(recording, 'stop').style, 4);

  await bot.command('stop');
  const ended = bot.last('panel');
  assert.match(ended.embeds[0].description, /Ended: \/stop by Alex/);
  assert.equal(button(ended, 'get').disabled, true);
  assert.equal(button(ended, 'stop'), undefined);
  assert.equal(bot.folders().length, 1);
  assert.deepEqual(bot.file('meta.json').participants, ['5', '6']);
});

test('no panel, no recording', async (t) => {
  const bot = await fakeDiscord(t, {
    post: () => {
      throw new Error('Missing Access');
    },
  });
  await bot.command('record');
  assert.ok(!bot.did.some((d) => d[0] === 'join'));
  assert.match(bot.last('reply').content, /Nothing was recorded/);
  assert.deepEqual(bot.folders(), []);
});

test('a missing permission is named, with the link that grants it', async (t) => {
  const bot = await fakeDiscord(t, { permissions: ['viewChannel', 'sendMessages'] });
  await bot.command('record');
  assert.match(bot.last('reply').content, /embedLinks, attachFiles.*permissions=1100800/);
  assert.ok(!bot.did.some((d) => d[0] === 'post' || d[0] === 'join'));
});

test('who asked for it may leave: only an empty channel stops it, after a grace period', async (t) => {
  mockTime(t);
  const bot = await fakeDiscord(t);
  const stopped = () => bot.did.some((d) => d[0] === 'leave');
  await bot.command('record', { who: bot.alex });
  bot.leave(bot.alex);
  await bot.pass(20 * 60_000);
  assert.ok(!stopped(), 'Sam is still there');
  bot.leave(bot.sam); // only the other bot is left
  await bot.pass(29_000);
  assert.ok(!stopped(), 'not yet');
  bot.join(bot.sam); // a dropped connection, and back
  await bot.pass(60_000);
  assert.ok(!stopped());
  bot.leave(bot.sam);
  await bot.pass(31_000);
  assert.ok(stopped());
  assert.match(bot.last('panel').embeds[0].description, /the channel was empty/);
});

test('no time limit unless asked, six hours at most', async (t) => {
  mockTime(t);
  const bot = await fakeDiscord(t);
  await bot.command('record', { options: [{ name: 'seconds', value: 90 }] });
  await bot.pass(90_000);
  assert.match(bot.last('panel').embeds[0].description, /time limit/);
  await bot.command('record');
  await bot.pass(6 * 3_600_000 - 5000);
  assert.equal(bot.did.filter((d) => d[0] === 'leave').length, 1);
  await bot.pass(10_000);
  assert.equal(bot.did.filter((d) => d[0] === 'leave').length, 2);
});

test('the Stop button is for those in the voice channel', async (t) => {
  mockTime(t);
  const bot = await fakeDiscord(t);
  await bot.command('record');
  const stranger = { id: '8', nick: 'Eve', voiceState: { channelID: null } };
  await bot.press('stop', stranger);
  assert.equal(bot.last('reply').flags, 64);
  assert.match(bot.last('reply').content, /Only people in the voice channel/);
  assert.ok(!bot.did.some((d) => d[0] === 'leave'));
  await bot.press('stop', bot.sam);
  assert.match(bot.last('panel').embeds[0].description, /Stop button, by Sam/);
});

test('the download is for those who were there, once it is complete, and after a restart', async (t) => {
  mockTime(t);
  const first = await fakeDiscord(t);
  await first.command('record');
  write(first, ['Hello there. Shall we?', ''], { done: false });
  await first.command('stop');
  await first.press('get');
  assert.match(first.last('reply').content, /Transcribing/);

  const bot = await fakeDiscord(t, { where: first.where }); // restarted
  write(bot, ['Hello there. Shall we?', '']);
  await bot.pass(10_000);
  const panel = bot.last('panel');
  assert.equal(button(panel, 'get').disabled, false);
  assert.equal(field(panel, 'Transcript'), 'finished, 2 sentences');
  // Once in all (the first bot of this test is still running beside the second).
  assert.equal([...first.did, ...bot.did].filter((d) => d[0] === 'post' && /is ready/.test(d[1])).length, 1);
  assert.equal(bot.file('meta.json').final, true);

  await bot.press('get', { id: '8', nick: 'Eve', voiceState: { channelID: '20' } });
  assert.match(bot.last('reply').content, /Only people who were in/);
  await bot.press('get', bot.sam);
  const { flags, attachments } = bot.last('reply');
  assert.equal(flags, 64);
  assert.deepEqual(attachments.map((a) => a.filename), ['transcript.txt', 'transcript.jsonl']);
  assert.match(String(attachments[0].file), /Alex {2}"Hello there\. Shall we\?"/);
  assert.equal(String(attachments[1].file).trim().split('\n').length, 1);
});

test('the language can be set before, during and after, and earlier speech redone', async (t) => {
  mockTime(t);
  const bot = await fakeDiscord(t, { where: setup(t, { config: { language: 'fr', ui_language: 'fr', final_model: 'large-v3-turbo' } }) });
  await bot.command('record', { options: [{ name: 'language', value: 'en' }] });
  assert.equal(bot.file('settings.json').language, 'en');
  const panel = bot.last('panel');
  assert.equal(panel.embeds[0].title, 'Enregistrement en cours');
  assert.deepEqual(button(panel, 'lang').options.filter((o) => o.default).map((o) => o.value), ['en']);
  assert.equal(button(panel, 'earlier'), undefined);

  write(bot, ['Bonjour.'], { done: false }); // made with "auto"
  await bot.press('lang', bot.sam, ['fr']);
  assert.equal(bot.file('settings.json').language, 'fr');
  assert.ok(button(bot.last('panel'), 'earlier'));
  await bot.press('earlier', bot.sam);
  assert.deepEqual([bot.file('redo.json').language, bot.file('redo.json').model], ['fr', 'large-v3-turbo']);

  fs.unlinkSync(path.join(bot.where.recordingsDir, bot.folders()[0], 'redo.json'));
  await bot.command('stop');
  write(bot, ['Bonjour.']);
  await bot.pass(10_000);
  bot.leave(bot.sam); // afterwards one need not be in the channel
  await bot.press('redo', bot.sam, ['auto']);
  assert.equal(bot.file('redo.json').language, 'auto');
  assert.equal(bot.file('meta.json').final, false);
  assert.match(field(bot.last('panel'), 'Transcription'), /reprise en automatique : 0 %/);
});

test('the context hook labels the recording', async (t) => {
  mockTime(t);
  const where = setup(t);
  const note = path.join(where.dir, 'now.txt');
  fs.writeFileSync(note, 'Weekly **sync** <@123>\n\n');
  fs.writeFileSync(path.join(where.configDir, 'config.json'), JSON.stringify({ context: { file: note } }));
  const bot = await fakeDiscord(t, { where });
  await bot.command('record');
  await bot.pass(10_000);
  assert.deepEqual(bot.file('meta.json').labels.map((l) => l.label), ['Weekly sync 123']);
  assert.equal(field(bot.last('panel'), 'Session'), 'Weekly sync 123');
});

test('SIGTERM closes the files and leaves; a killed bot’s panel is put right on restart', async (t) => {
  mockTime(t);
  const bot = await fakeDiscord(t);
  await bot.command('record');
  process.emit('SIGTERM');
  assert.equal(bot.file('stats.json').stopped_because, 'shutdown'); // already, before anything is awaited
  await bot.settle();
  assert.ok(bot.did.some((d) => d[0] === 'leave'));

  const meta = bot.file('meta.json');
  fs.writeFileSync(path.join(bot.where.recordingsDir, bot.folders()[0], 'meta.json'), JSON.stringify({ ...meta, ended_ms: null, stopped_because: null, final: false }));
  const next = await fakeDiscord(t, { where: bot.where });
  assert.match(next.last('panel').embeds[0].description, /the bot was interrupted/);
});
