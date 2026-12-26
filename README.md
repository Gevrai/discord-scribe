# discord-scribe

A Discord bot that records a voice channel, one track per speaker, and transcribes it **on your own machine** as it
goes, with speaker names and UTC times. No audio or text goes to any outside service; the bot only makes outgoing
connections, to Discord.

- `/record` posts a panel in the channel: who is being recorded, how much each has spoken, how far the transcript is,
  and a **Stop** button. When the recording ends the panel offers the transcript as a download.
- French, English or automatic detection, per recording; can be changed while recording, and a finished recording can
  be transcribed again in another language from the saved audio.
- Audio is the source of truth: if transcription falls behind it queues and catches up, also after a restart.
- Other programs can read the recordings (format below) and can label them through a hook.

## Requirements
- Linux (x86_64 or aarch64), Node.js 22.12 or newer, Python 3.12, 3.13 or 3.14 with `venv`, `curl`.
- Disk: about 0.5 GB of packages, plus the models: `small` 0.5 GB, `large-v3-turbo` 1.6 GB.
- CPU only. See [Speed](#speed).

## Discord setup, once
1. <https://discord.com/developers/applications> > **New Application**.
   - **Installation**: Installation Contexts = **Guild Install** only; Install Link = **None**.
   - **Bot**: **Public Bot** off; all three Privileged Gateway Intents off; **Reset Token** and copy it.
2. Invite it to one server. The application id is under **General Information**:
   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=1100800`
   (View Channels, Send Messages, Embed Links, Attach Files, Connect).
3. In a terminal (not in a chat), as the user the bot will run as:
   ```
   mkdir -p ~/.config/discord-scribe && (umask 077; read -rs t; echo "$t" > ~/.config/discord-scribe/token)
   ```
   Paste the token and press Enter; it is not shown. The bot refuses a token file that others can read.

## Install and run
```
./scribe.sh setup     # Node and Python packages, and the models named in the configuration
./scribe.sh start     # the bot and the transcriber; also: stop, restart, status, test
```
Setup downloads pinned versions, checked by hash, from the npm registry, GitHub (the Discord library), PyPI and
Hugging Face; no package runs an install script. After that nothing is fetched. `--config DIR` (or
`SCRIBE_CONFIG_DIR`) names another configuration folder, `SCRIBE_DATA_DIR` another data folder. To start at boot, run
`scribe.sh start` from a `@reboot` line in your crontab or from a service of your own.

| Where (default) | What |
|---|---|
| `~/.config/discord-scribe/` | `token`, `config.json` |
| `~/.local/share/discord-scribe/` | `recordings/`, `models/`, `venv/`, `bot.log`, `worker.log`, pid files |

## In Discord
- `/record [language] [seconds]`, from someone in a voice channel. It records until `/stop`, the **Stop** button, or
  until everyone except bots has left (after a grace period, 30 s by default). Whoever started it may leave.
  `seconds` sets a limit; 6 hours is the most in any case.
- `/stop`: anybody in the server.
- **The panel** is the notice that voices are being saved and transcribed: it is posted before the bot joins, and if
  it cannot be posted nothing is recorded. It shows the elapsed time, speakers and their speaking time, the language,
  how far the transcript is (live, behind, finished), labels from the context hook, and:
  - while recording: **Stop**, a language menu, and after a change of language **Redo the earlier part**;
  - afterwards: **Download transcript** (greyed, with the percentage, until it is complete) and **Redo in…**.
- Stop, the menu and the redo button work for people in the voice channel while it records; download and redo
  afterwards for people who were in that channel during the recording. Answers to clicks are visible only to the person
  who clicked; the transcript files are only ever sent that way. Audio is never sent.

The panel is in French or English after the Discord language of whoever typed `/record` (or `ui_language`).

## Languages
The setting is `fr`, `en` or `auto`. It does not force the model: Whisper made to write French when the speech is
English **translates** it (measured: 11 of 14 English sentences came out in French, and 14 of 14 French ones in English
the other way round). So each utterance is identified among `languages`, and with `fr` or `en` chosen the other language
is used only if the model is at least 80 % sure of it and the utterance is a second or longer. Words of one language
inside a sentence of the other are written as the model hears them in a sentence of that language.

English is supported by the model and the menus but **has not been tested with this bot**.

## Configuration: `config.json`
All optional. See `config.example.json`.

| Key | Default | |
|---|---|---|
| `guild_id` | | The server's id, in quotes. Required if the bot is in more than one. |
| `language` | `"auto"` | Default setting of a new recording. |
| `languages` | `["fr","en"]` | Offered in the menus, and the only ones detection chooses between (`[]`: any). |
| `ui_language` | the user's | `"fr"` or `"en"`. |
| `model` | `"small"` | Used while recording: `small` or `large-v3-turbo`. |
| `final_model` | none | If set, every recording is transcribed again with it once it has ended. |
| `threads`, `beam` | 4, 5 | CPU threads and beam width of the transcriber. |
| `nice` | 15 | Priority of the transcriber: 0 (like other programs) to 19 (lowest). |
| `unload_minutes` | 5 | The model is dropped from memory after this long without work. |
| `hints` | `[]` | Names and words a general model has no reason to know. |
| `recordings_dir` | data folder | |
| `empty_grace_seconds` | 30 | How long an empty channel is tolerated. |
| `max_hours` | 6 | |
| `context` | none | `{"command": ["program", "arg"]}` or `{"file": "path"}`: see below. |

Run `scribe.sh setup` again after changing `model` or `final_model`, and `scribe.sh restart` after any change.

**Context hook.** Every 15 s while recording, the program is run (5 s limit, `SCRIBE_RECORDING` holds the recording's
folder) or the file read; each line of output (5 at most) is kept as a label of the recording and shown on the panel.

## What a recording is
`recordings/<UTC date_time>/`. Format 1; fields are added, not renamed. All `*_ms` times are UTC milliseconds since
1970, from the clock of the machine the bot runs on. Positions `file_*_ms` are within the speaker's track.

- `N-name.ogg`: one track per speaker (Opus). Position 0 is the start of the recording and silence is filled in, so
  position + `started_ms` is the time.
- `index.jsonl`: one line per stretch of speech, appended as each ends: `speaker`, `user_id`, `start`, `end`
  (ISO 8601), `start_ms`, `end_ms`, `file`, `file_start_ms`, `file_end_ms`.
- `transcript.jsonl`: one line per utterance, appended as transcribed: the fields above, plus `text`, `language` (used),
  `setting`, `confidence` (0 to 1), `model`, and `dropped` (why `text` is empty: `no_speech`, `invented_phrase`,
  `repetition`, ...). Lines are not necessarily in time order: sort by `start_ms`.
- `transcript.txt`: the same for reading, in time order: `19:42:10.350Z  Alex  "..."`.
- `transcript.done`: appears when the transcript is complete: `version`, `finished_ms`, `utterances`, `model`.
  Before it, the files above are still growing.
- A redo writes `transcript.next.jsonl`; when it is complete the old files become `transcript.vN.jsonl`/`.txt` and the
  new ones take their names. `transcript.jsonl` is therefore always the newest complete version once
  `transcript.done` exists.
- `stats.json`: `started_ms`, `ended_ms` (null while recording), `seconds`, `stopped_because`, `verdict`, packet and
  audio statistics per speaker, and about the voice connection.
- `meta.json`: the bot's: ids of the server, channels and panel, `participants` (user ids), `labels` (`label`,
  `first_ms`, `last_ms`), `started_ms`, `ended_ms`, `stopped_because`.
- `settings.json` (language setting), `redo.json` (a redo asked for).

Reading `stats.json`: `verdict` first. `packets_failed` counts by reason; a few `decrypt_failed*` at joins and leaves
are expected (keys changing). `decode_errors` should be 0.

## Privacy and consent
Recording people's voices may need their consent where you live: tell them. The bot records only after its panel is
visible, leaves when nobody is left, and serves one server. Recordings, transcripts and names stay in the data folder,
readable by its owner only; nothing deletes them for you. The logs hold channel names and timings, never speech.
Anyone who was in the channel can download the transcript of that recording.

## Limits
- One recording at a time, one server.
- Speakers are told apart by Discord account, not by voice: two people at one microphone are one speaker.
- A microphone that opens on noise or a faint voice gives a stretch of audio that is kept, but dropped from the
  transcript when no speech is detected in it. Faint real speech can be dropped with it; the audio remains.
- Whisper makes mistakes, and can invent words over noise despite the filters. The audio is the record.
- Receiving voice is not an official part of Discord's API: an update on their side can break it.

## Speed
Measured on an i7-7700HQ (4 cores, 8 threads, 2017), int8, 4 threads, at low priority, other things running:

| Model | Per utterance | Word errors, Québec French | Memory |
|---|---|---|---|
| `small` | 2.4 to 3 s | 30 % (16 to 50 %) | 0.7 GB |
| `large-v3-turbo` | 12 to 13 s | 13 % (8 to 18 %) | 2.1 to 2.7 GB |

The time is nearly the same for a short sentence as for a 25 s one, so what counts is how many utterances there are: a
pause of 1.2 s ends one. `small` keeps up with about 20 a minute, `large-v3-turbo` with 4 to 5; beyond that it queues
and catches up afterwards. With eight other processes wanting a processor each, `large-v3-turbo` took 30 to 35 s
per utterance instead of 12: the transcriber gives way. The error rates are from 40 sentences (430 words, 40 speakers) read aloud, from Mozilla
Common Voice, with the 95 % range: read speech, not people talking over a game, which will be worse. Published
figures on another Québec French corpus are 33 % (`small`) and 8 % (`large-v3-turbo`)
([arXiv 2508.21193](https://arxiv.org/html/2508.21193v1)).

With `"model": "large-v3-turbo"` the transcript is made once, well, and is ready soon after the end of an evening.
With `"model": "small", "final_model": "large-v3-turbo"` a rough one is ready at once and the good one hours later.
`large-v3` (3 GB, not supported here) was published as about as accurate as turbo on that corpus and is several times
slower to decode: not worth it.

## Development
`./scribe.sh test` needs no model, no network and no Discord: the pipeline test builds a real end-to-end encrypted
(DAVE) group and runs the library's own receive code against it. `src/tap.js` reads the library's warning texts, so run
the tests after updating it.

## Licences of what it runs on
This code is under the MIT License, see [LICENSE](LICENSE). What it depends on has its own:

- Speech models: OpenAI Whisper, converted to CTranslate2: `Systran/faster-whisper-small` (MIT),
  `dropbox-dash/faster-whisper-large-v3-turbo` (MIT). Voice activity detection: Silero VAD (MIT), shipped in
  faster-whisper.
- Node: [Dysnomia, Snazzah's fork](https://github.com/Snazzah/dysnomia) (MIT, at the commit
  [Craig](https://github.com/CraigChat/craig) runs), `@snazzah/davey` (MIT), `opus-decoder` (MIT; libopus, BSD),
  `opusscript` (MIT), `ws` (MIT), `@stablelib/*` (MIT), `simple-yenc` (MIT), `@wasm-audio-decoders/common` (MIT),
  `@eshaz/web-worker` (Apache-2.0).
- Python: faster-whisper, CTranslate2, onnxruntime, PyYAML, anyio, filelock, h11, truststore (MIT); av (BSD-3-Clause;
  its wheel bundles FFmpeg under LGPL/GPL terms), click, fsspec, httpcore2, httpx2, idna, protobuf (BSD-3-Clause);
  numpy (BSD-3-Clause and others); huggingface_hub, hf-xet, tokenizers, flatbuffers (Apache-2.0); packaging
  (Apache-2.0 or BSD-2-Clause); tqdm (MPL-2.0 and MIT); typing_extensions (PSF-2.0).
