// discord-scribe: /record, /stop and the panel, in one Discord server.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ConfigError, NEEDED, loadToken, loadConfig, allowedGuild, inviteLink, log } = require('./config');

const TICK_MS = 500;
const PANEL_MS = 10_000; // how often open panels are brought up to date
const LABELS_MS = 15_000; // how often the context hook is asked
const LOST_MS = 30_000; // no voice connection for this long: give up
const COMMAND = 2; // interaction types
const COMPONENT = 3;
const VOICE_CHANNEL = 2;
const EPHEMERAL = 64;
const FOLDER = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(-\d+)?$/;
const UNKNOWN_MESSAGE = 10008;
const UNKNOWN_CHANNEL = 10003;

let token;
let config;
try {
  token = loadToken();
  config = loadConfig();
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(e.message);
  process.exit(1);
}

const Dysnomia = require('@projectdysnomia/dysnomia');
const { OpusDecoder } = require('opus-decoder');
const { Recording } = require('./recording');
const { tap } = require('./tap');
const { readJson, writeJson } = require('./files');
const { progress, transcriptFiles } = require('./progress');
const { readLabels } = require('./context');
const { render, plain } = require('./panel');
const { texts, uiFor, languageName } = require('./text');

const client = new Dysnomia.Client(`Bot ${token}`, {
  gateway: { intents: ['guilds', 'guildVoiceStates'] }, // neither is privileged
  restMode: true, // for the names of speakers we have not seen
  allowedMentions: { everyone: false, users: false, roles: false },
});

/** The recording under way or being set up: one at a time. */
let session = null;
let guildId = null;
const registered = new Set();
/** Panels still to be brought up to date: folder name -> what was last shown. */
const panels = new Map();
/** Folder name -> the refresh under way, so that two never cross. */
const refreshing = new Map();

const nameOfMember = (m) => m.nick || m.user?.globalName || m.username;
const quiet = (promise, what) => promise.catch((e) => log(`${what}: ${e.message}`));
const dirOf = (folder) => path.join(config.recordingsDir, folder);
const readMeta = (folder) => readJson(path.join(dirOf(folder), 'meta.json'));
const writeMeta = (folder, meta) => writeJson(path.join(dirOf(folder), 'meta.json'), meta);
const changeMeta = (folder, change) => writeMeta(folder, { ...readMeta(folder), ...change });
const languageOf = (folder) => readJson(path.join(dirOf(folder), 'settings.json'))?.language ?? config.language;
const setLanguage = (folder, language) => writeJson(path.join(dirOf(folder), 'settings.json'), { language });
const isLive = (folder) => session?.folder === folder && !session.stopping;
const humans = (guild, channelId) => guild.channels.get(channelId)?.voiceMembers?.filter((m) => !m.bot) ?? [];

async function lookUpName(recording, guild, userId) {
  const member = guild.members.get(userId) ?? (await client.getRESTGuildMember(guild.id, userId));
  recording.setName(userId, nameOfMember(member));
}

/** Everything the panel of a recording shows, from its files. */
function viewOf(folder, meta) {
  const dir = dirOf(folder);
  const recording = isLive(folder);
  const stats = (recording ? session.recording.stats(Date.now()) : readJson(path.join(dir, 'stats.json'))) ?? {};
  return {
    folder,
    ui: meta.ui,
    recording,
    channelName: meta.channel_name,
    startedMs: meta.started_ms,
    seconds: ((meta.ended_ms ?? Date.now()) - meta.started_ms) / 1000,
    reason: meta.stopped_because,
    graceSeconds: config.emptyGraceSeconds,
    speakers: (stats.speakers ?? []).filter((s) => s.audio_seconds > 0).map((s) => ({ name: s.speaker, seconds: s.audio_seconds })),
    progress: progress(dir, { recording, root: config.recordingsDir }),
    language: languageOf(folder),
    languages: config.languages,
    labels: (meta.labels ?? []).map((l) => l.label),
  };
}

/** Brings one panel up to date, and says once when its transcript is ready. */
async function bring(folder) {
  const meta = readMeta(folder);
  if (!meta?.panel_message_id) return void panels.delete(folder);
  const view = viewOf(folder, meta);
  const payload = render(view);
  const shown = JSON.stringify(payload);
  if (panels.get(folder) !== shown) {
    try {
      await client.editMessage(meta.text_channel_id, meta.panel_message_id, payload);
      panels.set(folder, shown);
    } catch (e) {
      if (e.code !== UNKNOWN_MESSAGE && e.code !== UNKNOWN_CHANNEL) throw e;
      // Somebody deleted it. No panel, no recording: put it back, or stop.
      if (isLive(folder)) return repost(folder, meta, payload);
      changeMeta(folder, { final: true });
      return void panels.delete(folder);
    }
  }
  if (view.recording || view.progress.state !== 'finished') return;
  if (!readMeta(folder).announced) {
    changeMeta(folder, { announced: true });
    if (view.progress.sentences) {
      await client.createMessage(meta.text_channel_id, texts[meta.ui].ready(plain(meta.channel_name)));
    }
  }
  if (!view.progress.redo) {
    changeMeta(folder, { final: true });
    panels.delete(folder);
  }
}

function refresh(folder) {
  const next = (refreshing.get(folder) ?? Promise.resolve()).then(() => bring(folder));
  const settled = next.catch(() => {});
  refreshing.set(folder, settled);
  settled.then(() => refreshing.get(folder) === settled && refreshing.delete(folder));
  return next;
}

const update = (folder) => quiet(refresh(folder), 'Updating the panel');

const watch = (folder) => {
  if (!panels.has(folder)) panels.set(folder, '');
};

async function repost(folder, meta, payload) {
  try {
    const message = await client.createMessage(meta.text_channel_id, payload);
    changeMeta(folder, { panel_message_id: message.id });
  } catch (e) {
    log(`The panel cannot be shown: ${e.message}`);
    quiet(finish('the panel could not be shown'), 'Stopping'); // not awaited: it refreshes too
  }
}

/** After a restart: the panels that were not finished with, and recordings that were cut off. */
function resume() {
  let folders = [];
  try {
    folders = fs.readdirSync(config.recordingsDir).filter((f) => FOLDER.test(f));
  } catch {}
  for (const folder of folders) {
    const meta = readMeta(folder);
    if (!meta?.panel_message_id || meta.final || meta.guild_id !== guildId || session?.folder === folder) continue;
    if (!meta.ended_ms) {
      let ended = meta.started_ms;
      try {
        ended = Math.round(fs.statSync(path.join(dirOf(folder), 'stats.json')).mtimeMs);
      } catch {}
      writeMeta(folder, { ...meta, ended_ms: ended, stopped_because: 'interrupted' });
    }
    watch(folder);
    update(folder);
  }
}

/** Asks the context hook what is going on, and notes it beside the recording. */
async function label(s) {
  if (!config.context || s.asking) return;
  s.asking = true;
  const labels = await readLabels(config.context, s.recording.dir, (e) => log(`Context hook: ${e.message}`));
  s.asking = false;
  const meta = readMeta(s.folder);
  if (!meta || !labels.length) return;
  const now = Date.now();
  meta.labels ??= [];
  for (const name of labels) {
    const known = meta.labels.find((l) => l.label === name);
    if (known) known.last_ms = now;
    else meta.labels.push({ label: name, first_ms: now, last_ms: now });
  }
  writeMeta(s.folder, meta);
}

/** Ends the recording, however far it got. Files are closed before anything is awaited. */
async function finish(reason) {
  const s = session;
  if (!s || s.stopping) return;
  s.stopping = reason;
  if (!s.recording) return; // still joining: record() sees the flag and backs out
  clearInterval(s.ticker);
  const now = Date.now();
  let stats = null;
  try {
    stats = s.recording.close(now, reason);
    log(`Recording closed (${reason.split(':')[0]}): ${stats.verdict}. ${s.recording.dir}`);
  } catch (e) {
    log(`Closing the recording failed: ${e.stack}`);
  }
  try {
    const speakers = (stats?.speakers ?? []).map((p) => p.user_id).filter(Boolean);
    changeMeta(s.folder, { ended_ms: now, stopped_because: reason, participants: [...new Set([...s.participants, ...speakers])] });
  } catch (e) {
    log(`Writing the recording's details failed: ${e.message}`);
  }
  try {
    client.leaveVoiceChannel(s.channelId);
  } catch (e) {
    log(`Leaving the channel: ${e.message}`);
  }
  session = null;
  await update(s.folder);
}

/** One look at the recording under way: what to write down, and whether to stop. */
function tick(s, connection) {
  const now = Date.now();
  s.recording.tick(now);
  // Looked up each time: a new gateway session brings new objects, and for a moment none.
  const guild = client.guilds.get(guildId);
  if (guild?.voiceStates.get(client.user.id)?.deaf) s.recording.voice.bot_deafened = true;
  s.ticks++;
  if (s.ticks % 2 === 0) s.recording.writeStats(now);
  const present = guild ? humans(guild, s.channelId) : null;
  const newcomers = present?.filter((m) => !s.participants.has(m.id)) ?? [];
  if (newcomers.length) {
    for (const m of newcomers) s.participants.add(m.id);
    changeMeta(s.folder, { participants: [...s.participants] });
  }
  if (s.ticks % (LABELS_MS / TICK_MS) === 0) quiet(label(s), 'Context hook');
  // Only an empty channel counts, whoever asked for the recording; and not a passing one.
  s.emptySince = !present || present.length ? null : (s.emptySince ?? now);
  s.lostSince = connection.ready ? null : (s.lostSince ?? now);
  if (s.emptySince !== null && now - s.emptySince >= config.emptyGraceSeconds * 1000) return 'empty';
  if (now - s.startMs >= s.limitMs) return 'limit';
  if (s.lostSince !== null && now - s.lostSince >= LOST_MS) return 'voice connection lost';
  if (connection.channelID && connection.channelID !== s.channelId) return 'the bot was moved';
  return null;
}

async function record(interaction) {
  const locale = uiFor(interaction.locale);
  const whisper = (content) => interaction.createMessage({ content, flags: EPHEMERAL });
  if (session) return whisper(texts[locale].already);
  const guild = client.guilds.get(guildId);
  const channel = guild.channels.get(interaction.member.voiceState?.channelID);
  if (!channel || channel.type !== VOICE_CHANNEL) return whisper(texts[locale].joinFirst);
  const lacking = NEEDED.filter((p) => interaction.appPermissions && !interaction.appPermissions.has(p));
  if (lacking.length) return whisper(texts[locale].missing(lacking.join(', '), inviteLink(client.user.id)));

  const option = (name) => interaction.data.options?.find((o) => o.name === name)?.value;
  const seconds = option('seconds');
  const language = option('language') ?? config.language;
  const ui = config.ui ?? locale;
  const s = (session = { channelId: channel.id, stopping: null, recording: null });
  let message = null;
  let joining = false;
  try {
    await whisper(texts[locale].ok);
    // The panel comes first: if it cannot be seen, nothing is recorded.
    message = await client.createMessage(interaction.channel.id, {
      embeds: [{ title: texts[ui].recordingTitle, description: texts[ui].starting(plain(channel.name)) }],
    });
    if (s.stopping) throw new Error(s.stopping);

    joining = true;
    const connection = await client.joinVoiceChannel(channel.id, { opusOnly: true, selfDeaf: false });
    if (s.stopping) throw new Error(s.stopping);
    connection.on('error', (e) => log(`Voice: ${e.message}`));

    const startMs = Date.now();
    const recording = new Recording({
      root: config.recordingsDir,
      startMs,
      Decoder: OpusDecoder,
      onSpeaker: (userId) => quiet(lookUpName(recording, guild, userId), 'Looking up a name'),
    });
    const folder = path.basename(recording.dir);
    const participants = new Set(humans(guild, channel.id).map((m) => m.id));
    Object.assign(s, { folder, startMs, participants, ticks: 0, emptySince: null, lostSince: null });
    s.limitMs = Math.min(seconds ? seconds * 1000 : Infinity, config.maxHours * 3_600_000);
    setLanguage(folder, language);
    writeMeta(folder, {
      format: 1,
      guild_id: guildId,
      channel_id: channel.id,
      channel_name: channel.name,
      text_channel_id: interaction.channel.id,
      panel_message_id: message.id,
      ui,
      started_ms: startMs,
      ended_ms: null,
      stopped_because: null,
      participants: [...participants],
      labels: [],
      announced: false,
      final: false,
    });
    const facts = () => {
      recording.voice.dave_protocol_version = connection.daveProtocolVersion;
      recording.voice.encryption_mode = connection.mode;
    };
    facts();
    connection.on('transitioned', () => recording.voice.dave_transitions++);
    connection.on('ready', () => {
      recording.voice.reconnects++;
      facts();
    });
    connection.on('disconnect', (e) => quiet(finish(e ? `voice connection lost: ${e.message}` : 'disconnected from the channel'), 'Stopping'));
    s.recording = recording;
    tap(connection, recording, {
      onError: (e) => {
        log(`Writing the recording: ${e.stack}`);
        quiet(finish('could not write the files'), 'Stopping');
      },
    });
    s.ticker = setInterval(() => {
      try {
        const reason = tick(s, connection);
        if (reason) quiet(finish(reason), 'Stopping');
      } catch (e) {
        log(`Recording failed: ${e.stack}`);
        quiet(finish('an error in the recorder'), 'Stopping');
      }
    }, TICK_MS);
    watch(folder);
    log(`Recording #${channel.name} into ${recording.dir} (DAVE v${connection.daveProtocolVersion}, ${connection.mode})`);
    quiet(label(s), 'Context hook');
    await refresh(folder); // the panel gets its buttons
  } catch (e) {
    log(`Could not start: ${e.message}`);
    if (s.recording) return finish('could not start');
    if (joining) client.leaveVoiceChannel(channel.id);
    session = null;
    const why = s.stopping ?? 'could not start (see the bot log)';
    await quiet(whisper(texts[locale].notStarted(why)), 'Saying so');
    if (message) await quiet(client.editMessage(interaction.channel.id, message.id, { content: texts[ui].notStarted(why), embeds: [] }), 'Editing the panel');
  }
}

/** The buttons and menus of a panel. They name their recording, so they outlive a restart. */
async function component(interaction) {
  const [prefix, action, folder] = String(interaction.data.custom_id).split(':');
  if (prefix !== 'scribe' || !FOLDER.test(folder ?? '')) return;
  const ui = uiFor(interaction.locale);
  const t = texts[ui];
  const answer = (content, extra = {}) => interaction.createMessage({ content, flags: EPHEMERAL, ...extra });
  const meta = readMeta(folder);
  if (!meta || meta.guild_id !== guildId) return answer(t.gone);
  const live = isLive(folder);
  // While it records: those in the voice channel. Afterwards: those who were in it.
  const inChannel = interaction.member.voiceState?.channelID === meta.channel_id;
  const allowed = live ? inChannel : meta.participants.includes(interaction.member.id);
  const refusal = live ? t.onlyInChannel : t.onlyParticipants;
  const chosen = interaction.data.values?.[0];
  const known = (language) => language === 'auto' || language === config.language || config.languages.includes(language);
  const askRedo = (language) => {
    writeJson(path.join(dirOf(folder), 'redo.json'), { id: Date.now(), language, model: config.redoModel });
    changeMeta(folder, { final: false });
    watch(folder);
  };

  if (action === 'stop') {
    if (!live) {
      watch(folder);
      await answer(t.over);
      return update(folder);
    }
    if (!allowed) return answer(refusal);
    await answer(t.stopping);
    return finish(`button:${nameOfMember(interaction.member)}`);
  }
  if (!allowed) return answer(refusal);
  if (action === 'lang' && live && known(chosen)) {
    setLanguage(folder, chosen);
    await answer(t.languageSet(languageName(ui, chosen)));
    return update(folder);
  }
  if ((action === 'earlier' && live) || (action === 'redo' && !live && known(chosen))) {
    const language = action === 'redo' ? chosen : languageOf(folder);
    setLanguage(folder, language);
    askRedo(language);
    await answer(t.redoAsked(languageName(ui, language)));
    return update(folder);
  }
  if (action === 'get') {
    const p = progress(dirOf(folder), { recording: live, root: config.recordingsDir });
    if (p.state !== 'finished') return answer(t.notYet(p.percent));
    const attachments = transcriptFiles(dirOf(folder));
    if (!attachments.length) return answer(t.nothingSaid);
    try {
      return await answer(t.here, { attachments });
    } catch (e) {
      log(`Sending a transcript: ${e.message}`);
      return answer(t.downloadFailed);
    }
  }
  return answer(t.over);
}

function commands() {
  const described = (key) => ({ description: texts.en.commands[key], description_localizations: { fr: texts.fr.commands[key] } });
  const languages = [...new Set(['auto', ...config.languages, config.language])];
  const choice = (code) => ({ name: languageName('en', code), name_localizations: { fr: languageName('fr', code) }, value: code });
  return [
    {
      name: 'record',
      type: 1,
      ...described('record'),
      options: [
        { type: 3, name: 'language', ...described('language'), choices: languages.map(choice) },
        { type: 4, name: 'seconds', ...described('seconds'), min_value: 1, max_value: Math.floor(config.maxHours * 3600) },
      ],
    },
    { name: 'stop', type: 1, ...described('stop') },
  ];
}

async function register() {
  const found = allowedGuild(config.guildId, [...client.guilds.keys()]);
  if (!found) {
    log(`Not in ${config.guildId ? 'the configured server' : 'any server'} yet. Invite:`);
    log(inviteLink(client.user.id));
    return;
  }
  guildId = found;
  if (registered.has(found)) return;
  registered.add(found);
  await client.bulkEditGuildCommands(found, commands());
  resume();
  log('Commands registered. Ready.');
}

async function shutdown(code, why) {
  if (shutdown.begun) return;
  shutdown.begun = true;
  log(`Stopping: ${why}`);
  setTimeout(() => process.exit(code), 4000).unref();
  await quiet(finish('shutdown'), 'Stopping');
  client.disconnect({ reconnect: false });
  setTimeout(() => process.exit(code), 500);
}

const serve = () => register().catch((e) => shutdown(1, e instanceof ConfigError ? e.message : `could not register the commands: ${e.message}`));

client.on('ready', serve);
client.on('guildCreate', serve);
client.on('error', (e) => {
  // The library's own message for this one holds the token.
  if (/^(Invalid token|Authentication failed)/.test(e.message)) shutdown(1, 'Discord refused the token');
  else log(`Discord: ${e.message}`);
});
client.on('interactionCreate', (interaction) => {
  // Anything from elsewhere is ignored, not answered.
  if (!guildId || interaction.guildID !== guildId) return;
  if (interaction.type === COMPONENT) return void quiet(component(interaction), 'A button');
  if (interaction.type !== COMMAND) return;
  const run = async () => {
    if (interaction.data.name === 'record') return record(interaction);
    if (interaction.data.name !== 'stop') return;
    const t = texts[uiFor(interaction.locale)];
    if (!session) return interaction.createMessage({ content: t.notRecording, flags: EPHEMERAL });
    await interaction.createMessage({ content: t.stopping, flags: EPHEMERAL });
    await finish(`stop:${nameOfMember(interaction.member)}`);
  };
  quiet(run(), `/${interaction.data.name}`);
});

setInterval(() => {
  for (const folder of panels.keys()) update(folder);
}, PANEL_MS).unref();

process.on('SIGTERM', () => shutdown(0, 'the bot is shutting down'));
process.on('SIGINT', () => shutdown(0, 'the bot is shutting down'));
process.on('uncaughtException', (e) => {
  log(`Unexpected: ${e.stack}`);
  shutdown(1, 'an error in the bot');
});
process.on('unhandledRejection', (e) => log(`Unhandled: ${e?.stack ?? e}`));

client.connect().catch((e) => shutdown(1, e.code === 401 ? 'Discord refused the token' : `cannot connect: ${e.message}`));
