// Everything the bot says in Discord, in English and French.
'use strict';

const languageName = (ui, code) => {
  if (code === 'auto') return ui === 'fr' ? 'automatique' : 'automatic';
  try {
    return new Intl.DisplayNames([ui], { type: 'language' }).of(code);
  } catch {
    return code;
  }
};

/** "1 h 02 min", "3 min 05 s", "42 s". */
const duration = (seconds) => {
  const s = Math.round(seconds);
  const two = (n) => String(n).padStart(2, '0');
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${two(Math.floor((s % 3600) / 60))} min`;
  return s >= 60 ? `${Math.floor(s / 60)} min ${two(s % 60)} s` : `${s} s`;
};

const en = {
  recordingTitle: 'Recording',
  recordingText: (channel, grace) =>
    `Every voice in **#${channel}** is being **saved and transcribed**.\nIt stops with the Stop button, with /stop, or ${grace} s after everyone has left.`,
  endedTitle: 'Recording ended',
  endedText: (channel, reason) => `Voices in **#${channel}** were saved and transcribed. Ended: ${reason}.`,
  starting: (channel) => `About to save and transcribe every voice in **#${channel}**.`,
  notStarted: (why) => `Nothing was recorded: ${why}.`,
  started: 'Started',
  length: 'Length',
  speakers: 'Speakers',
  nobody: 'nobody has spoken yet',
  transcript: 'Transcript',
  language: 'Language',
  session: 'Session',
  live: 'live',
  behind: (s) => `${duration(s)} behind`,
  finishing: (p) => `being finished, ${p} %`,
  finished: (n) => `finished, ${n} sentence${n === 1 ? '' : 's'}`,
  broken: (why) => `waiting: ${why}. The audio is kept.`,
  redoing: (language, p) => `redoing in ${language}: ${p} %`,
  stop: 'Stop',
  download: 'Download transcript',
  notYet: (p) => `Transcribing: ${p} %`,
  redoIn: 'Redo the transcript in…',
  languageChoice: (language) => `Language: ${language}`,
  redoEarlier: (language) => `Redo the earlier part in ${language}`,
  reasons: {
    stop: (who) => `/stop by ${who}`,
    button: (who) => `Stop button, by ${who}`,
    empty: 'the channel was empty',
    limit: 'time limit',
    interrupted: 'the bot was interrupted',
    shutdown: 'the bot was shut down',
  },
  already: 'Already recording: stop that one first.',
  joinFirst: 'Join a voice channel first.',
  missing: (list, link) => `I cannot post the panel here: I lack ${list}. Grant it, or invite me again with this link: ${link}`,
  ok: 'Starting. The panel appears in this channel.',
  notRecording: 'Not recording.',
  stopping: 'Stopping.',
  over: 'That recording has already ended.',
  onlyInChannel: 'Only people in the voice channel being recorded can do that.',
  onlyParticipants: 'Only people who were in that recording’s channel can do that.',
  gone: 'That recording is no longer here.',
  languageSet: (language) => `Language set to ${language}, from the next sentence on.`,
  redoAsked: (language) => `I will transcribe it again in ${language}. The current version stays until the new one is complete.`,
  nothingSaid: 'There is nothing in the transcript: no speech was recognised.',
  here: 'Here is the transcript. Only you can see this message.',
  downloadFailed: 'I could not attach the files (do I have the Attach Files permission here?).',
  ready: (channel) => `The transcript of the recording in **#${channel}** is ready: use the Download button on its panel.`,
  commands: {
    record: 'Record and transcribe your voice channel',
    seconds: 'Stop after this long (default: at /stop or when the channel empties)',
    language: 'Language spoken',
    stop: 'Stop recording',
  },
};

const fr = {
  recordingTitle: 'Enregistrement en cours',
  recordingText: (channel, grace) =>
    `Toutes les voix de **#${channel}** sont **enregistrées et transcrites**.\nArrêt avec le bouton, avec /stop, ou ${grace} s après le départ de tout le monde.`,
  endedTitle: 'Enregistrement terminé',
  endedText: (channel, reason) => `Les voix de **#${channel}** ont été enregistrées et transcrites. Fin : ${reason}.`,
  starting: (channel) => `Toutes les voix de **#${channel}** vont être enregistrées et transcrites.`,
  notStarted: (why) => `Rien n’a été enregistré : ${why}.`,
  started: 'Début',
  length: 'Durée',
  speakers: 'Voix',
  nobody: 'personne n’a encore parlé',
  transcript: 'Transcription',
  language: 'Langue',
  session: 'Session',
  live: 'en direct',
  behind: (s) => `${duration(s)} de retard`,
  finishing: (p) => `en cours de finition, ${p} %`,
  finished: (n) => `terminée, ${n} phrase${n > 1 ? 's' : ''}`,
  broken: (why) => `en attente : ${why}. L’audio est conservé.`,
  redoing: (language, p) => `reprise en ${language} : ${p} %`,
  stop: 'Arrêter',
  download: 'Télécharger la transcription',
  notYet: (p) => `Transcription : ${p} %`,
  redoIn: 'Refaire la transcription en…',
  languageChoice: (language) => `Langue : ${language}`,
  redoEarlier: (language) => `Refaire le début en ${language}`,
  reasons: {
    stop: (who) => `/stop par ${who}`,
    button: (who) => `bouton Arrêter, par ${who}`,
    empty: 'le salon était vide',
    limit: 'durée limite atteinte',
    interrupted: 'le bot a été interrompu',
    shutdown: 'le bot a été arrêté',
  },
  already: 'Un enregistrement est déjà en cours : arrêtez-le d’abord.',
  joinFirst: 'Rejoignez d’abord un salon vocal.',
  missing: (list, link) => `Je ne peux pas afficher le panneau ici : il me manque ${list}. Accordez la permission, ou réinvitez-moi avec ce lien : ${link}`,
  ok: 'Démarrage. Le panneau apparaît dans ce salon.',
  notRecording: 'Aucun enregistrement en cours.',
  stopping: 'Arrêt en cours.',
  over: 'Cet enregistrement est déjà terminé.',
  onlyInChannel: 'Seules les personnes présentes dans le salon vocal enregistré peuvent faire cela.',
  onlyParticipants: 'Seules les personnes qui étaient dans le salon de cet enregistrement peuvent faire cela.',
  gone: 'Cet enregistrement n’est plus disponible.',
  languageSet: (language) => `Langue réglée sur ${language}, à partir de la prochaine phrase.`,
  redoAsked: (language) => `Je vais la retranscrire en ${language}. La version actuelle reste en place jusqu’à ce que la nouvelle soit complète.`,
  nothingSaid: 'La transcription est vide : aucune parole n’a été reconnue.',
  here: 'Voici la transcription. Vous seul voyez ce message.',
  downloadFailed: 'Je n’ai pas pu joindre les fichiers (ai-je la permission « Joindre des fichiers » ici ?).',
  ready: (channel) => `La transcription de l’enregistrement dans **#${channel}** est prête : bouton Télécharger sur son panneau.`,
  commands: {
    record: 'Enregistrer et transcrire votre salon vocal',
    seconds: 'Arrêter après cette durée (défaut : avec /stop ou quand le salon est vide)',
    language: 'Langue parlée',
    stop: 'Arrêter l’enregistrement',
  },
};

const texts = { en, fr };
const uiFor = (locale) => (String(locale ?? '').startsWith('fr') ? 'fr' : 'en');

module.exports = { texts, uiFor, languageName, duration };
