// The panel: the message that says a recording is being made, and afterwards what came of it.
'use strict';

const { texts, languageName, duration } = require('./text');

const ROW = 1;
const BUTTON = 2;
const SELECT = 3;
const PRIMARY = 1;
const SECONDARY = 2;
const DANGER = 4;
const RED = 0xd83c3e;
const AMBER = 0xd9a441;
const GREEN = 0x3ba55d;

const plain = (text) => String(text).replace(/[\\`*_~|<>@#[\]()]/g, '').slice(0, 64);

/** `reason` is "kind" or "kind:detail" (who, or what went wrong). */
function reasonText(t, reason) {
  const [kind, ...rest] = String(reason ?? 'interrupted').split(':');
  const known = Object.hasOwn(t.reasons, kind) ? t.reasons[kind] : null;
  if (typeof known === 'function') return known(plain(rest.join(':')));
  return known ?? plain(reason);
}

function transcriptLine(t, ui, p, recording) {
  let line;
  if (p.state === 'unavailable') line = t.broken(plain(p.error));
  else if (p.state === 'finished') line = t.finished(p.sentences);
  else if (p.behindSeconds && recording) line = t.behind(p.behindSeconds);
  else line = recording ? t.live : t.finishing(p.percent);
  if (p.redo) line += `\n${t.redoing(languageName(ui, p.redo.language), p.redo.percent)}`;
  return line;
}

const choices = (ui, languages, chosen) =>
  [...new Set([...languages, 'auto', chosen].filter(Boolean))].map((code) => ({
    label: languageName(ui, code),
    value: code,
    default: code === chosen,
  }));

/**
 * view: { folder, ui, recording, channelName, startedMs, seconds, reason, graceSeconds,
 *         speakers: [{ name, seconds }], progress, language, languages, labels }
 */
function render(view) {
  const t = texts[view.ui];
  const p = view.progress;
  const { recording } = view;
  const started = Math.floor(view.startedMs / 1000);
  const speakers = view.speakers.slice(0, 12).map((s) => `${plain(s.name)}: ${duration(s.seconds)}`);
  const fields = [
    recording
      ? { name: t.started, value: `<t:${started}:T> (<t:${started}:R>)`, inline: true }
      : { name: t.length, value: `${duration(view.seconds)} (<t:${started}:f>)`, inline: true },
    { name: t.language, value: languageName(view.ui, view.language), inline: true },
    ...(view.labels.length ? [{ name: t.session, value: view.labels.map(plain).join(', '), inline: true }] : []),
    { name: t.speakers, value: speakers.join('\n') || t.nobody },
    { name: t.transcript, value: transcriptLine(t, view.ui, p, recording) },
  ];
  const embed = {
    title: recording ? t.recordingTitle : t.endedTitle,
    description: recording ? t.recordingText(plain(view.channelName), view.graceSeconds) : t.endedText(plain(view.channelName), reasonText(t, view.reason)),
    color: recording ? RED : p.state === 'finished' && !p.redo ? GREEN : AMBER,
    fields,
    footer: { text: view.folder },
  };

  const id = (action) => `scribe:${action}:${view.folder}`;
  const button = (action, label, style, disabled = false) => ({ type: BUTTON, custom_id: id(action), label: label.slice(0, 80), style, disabled });
  const select = (action, placeholder, options) => ({ type: ROW, components: [{ type: SELECT, custom_id: id(action), placeholder, options }] });
  const rows = [];
  if (recording) {
    const buttons = [button('stop', t.stop, DANGER)];
    // Offered once the setting differs from what part of the transcript was made with.
    if (!p.redo && p.languagesUsed.some((used) => used !== view.language)) {
      buttons.push(button('earlier', t.redoEarlier(languageName(view.ui, view.language)), SECONDARY));
    }
    const options = choices(view.ui, view.languages, view.language).map((o) => ({ ...o, label: t.languageChoice(o.label) }));
    rows.push({ type: ROW, components: buttons }, select('lang', t.language, options));
  } else {
    const ready = p.state === 'finished';
    rows.push({ type: ROW, components: [button('get', ready ? t.download : t.notYet(p.percent), PRIMARY, !ready)] });
    if (ready) rows.push(select('redo', t.redoIn, choices(view.ui, view.languages).map((o) => ({ ...o, default: false }))));
  }
  return { content: '', embeds: [embed], components: rows };
}

module.exports = { render, plain };
