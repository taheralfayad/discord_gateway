# OpenCode Discord Gateway

A small Discord bot that connects to OpenCode V2 and lets you drive your agent from Discord:

- chat with an OpenCode session from a Discord thread/channel
- stream assistant text, tool calls and failures into the thread
- approve or deny tool permission requests (`Allow once` / `Allow always` / `Reject`) with buttons
- answer the agent's `question` tool (OpenCode forms) with selects, buttons and modals
- abort a running turn and inspect session status/usage

It is a plain OpenCode **client** (it uses the same local service the TUI uses), so no OpenCode plugin is needed.

## Requirements

- Node.js 22.9+ (uses `--env-file-if-exists`)
- OpenCode V2 installed and on `PATH` on the machine running the bot (or an explicit `OPENCODE_URL` plus `OPENCODE_PASSWORD` for `opencode serve` Basic auth, or `OPENCODE_TOKEN` for Bearer auth)
- A Discord bot application (see below)

## 1. Create the Discord bot

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications), create an application, and add a **Bot**.
2. Under **Bot**, enable the **Message Content Intent** (privileged). Without it, plain messages in threads cannot be read.
3. Copy the bot token into `.env` as `DISCORD_TOKEN`.
4. Invite the bot to your server with scopes `bot` and `applications.commands`, and permissions:
   - View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Add Reactions, Embed Links
5. Enable **Developer Mode** in Discord settings, then right-click your own avatar → **Copy User ID**. Put that ID in `ALLOWED_USERS`.
6. Optional but recommended: copy your server ID into `DISCORD_GUILD_ID` so slash commands show up immediately instead of waiting for global command propagation.

If guild command registration logs `Missing Access`, the bot was invited without `applications.commands` or `DISCORD_GUILD_ID` is not a server it is in. Re-invite it with both scopes (or remove `DISCORD_GUILD_ID`); the bot then falls back to global commands, which can take up to an hour to appear.

## 2. Configure

```sh
cp .env.example .env
# edit .env
npm install
```

Minimum `.env`:

```sh
DISCORD_TOKEN=...
ALLOWED_USERS=123456789012345678
DEFAULT_DIRECTORY=/home/you/projects/myapp
ALLOWED_DIRECTORIES=/home/you/projects
DISCORD_GUILD_ID=123456789012345678   # optional, instant slash commands
```

See `.env.example` for every option (notify channel, state file, stream throttling, explicit OpenCode server URL).

Path rules for `/new directory:...`:

- `~/bean_game` or `/home/you/bean_game` — used as-is.
- `bean_game` (relative) — resolved against `DEFAULT_DIRECTORY`.
- omitting `directory` — uses `DEFAULT_DIRECTORY`.
- The final path must exist and be inside one of `ALLOWED_DIRECTORIES` (when set). Entries in `ALLOWED_DIRECTORIES` and `DEFAULT_DIRECTORY` also accept `~`. Setting `ALLOWED_DIRECTORIES=/home/you` allows every project under home.

```sh
DEFAULT_DIRECTORY=/home/you
ALLOWED_DIRECTORIES=/home/you
```

### Reply gating

By default oppee responds to every eligible message in a bound thread (`REPLY_MODE=all`).

- `REPLY_MODE=mention` — respond only when oppee is @mentioned or someone replies directly to one of its messages.
- `REPLY_MODE=smart` — mentions/replies always trigger a response; any other message is judged in a short-lived OpenCode session (`REPLY_GATE_MODEL`) using recent thread context, then that gate session is removed. It does not touch oppee's main session. Classifier failures fall back to mention-only behavior unless `REPLY_GATE_FAIL_OPEN=1`.

### Let the agent ask you for approvals

Out of the box OpenCode allows most tools, so the bot would rarely need to ask. Add rules to `opencode.jsonc` (project or `~/.config/opencode/opencode.jsonc`) so risky actions wait for a client decision:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "shell", "resource": "git status *", "effect": "allow" },
    { "action": "shell", "resource": "git diff *", "effect": "allow" },
    { "action": "edit", "resource": "*", "effect": "ask" },
    { "action": "external_directory", "resource": "*", "effect": "ask" }
  ]
}
```

Last matching rule wins. `Allow always` saves a durable, project-scoped allow pattern (e.g. `shell: npm test *`); review saved rules from the TUI if needed.

## 3. Run

```sh
npm start
```

The bot logs into Discord, registers slash commands, then connects to the OpenCode background service (`Service.ensure()`, starting it if necessary).

## Usage

| Command | What it does |
|---|---|
| `/new [directory] [title]` | Creates an OpenCode session in `directory` (absolute, `~/...`, or relative to `DEFAULT_DIRECTORY`; defaults to `DEFAULT_DIRECTORY`) and a Discord thread bound to it. Inside a thread it binds the current thread. |
| `/attach session_id` | Binds a new thread to an existing session (use `/sessions` to find IDs). Great for following a session started in the TUI. |
| `/sessions` | Lists recent sessions with title, directory and ID. |
| `/status` | Shows the bound session, directory and pending permission/form counts. |
| `/abort` | Interrupts the current turn in the bound session. |
| `/detach` | Unbinds this channel/thread (the OpenCode session is kept). |
| `/voice [mode]` | Shows or toggles spoken replies for this channel (`on` / `off`). |

In a bound thread, just send a message to prompt the agent. The bot reacts with 👀 and streams the answer back.

- **Permissions** appear as a message with buttons. Only `ALLOWED_USERS` can click them. `Reject` rejects that request and other pending requests in the session.
- **Questions** appear as a header plus one message per field: selects for option questions, Yes/No buttons for booleans, and an **Answer** button that opens a modal for free text (option questions with `custom: true` also get an "Other (type your own)" option). The form is submitted automatically once every visible field is answered or skipped. **Cancel** dismisses the question.
- Permissions and forms from sessions that aren't bound to a Discord channel are posted to `NOTIFY_CHANNEL_ID` if set; otherwise they are ignored by the bot (they still show in the TUI).

## Voice mode

Two optional features, both off by default:

- **Voice notes (STT)** — send a Discord voice message (or any audio attachment) in a bound thread. The bot downloads it, transcodes it with `ffmpeg`, transcribes it with [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and prompts the agent with the transcript. It replies `🎤 heard: ...` so you can check the transcription.
- **Spoken replies (TTS)** — when enabled, each finished assistant message is also posted as a short OGG/Opus audio attachment read by [piper](https://github.com/rhasspy/piper). Toggle per channel with `/voice on|off`.

### Setup

```sh
# whisper.cpp + base.en model (~142 MB)
git clone --depth 1 https://github.com/ggml-org/whisper.cpp ~/tools/whisper.cpp
cmake -S ~/tools/whisper.cpp -B ~/tools/whisper.cpp/build -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON
cmake --build ~/tools/whisper.cpp/build -j"$(nproc)"
~/tools/whisper.cpp/models/download-ggml-model.sh base.en

# piper + a voice (~61 MB)
pipx install piper-tts
mkdir -p ~/tools/piper-voices && cd ~/tools/piper-voices
curl -LO https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx
curl -LO https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json
```

Then in `.env`:

```sh
VOICE_ENABLED=1
WHISPER_BIN=~/tools/whisper.cpp/build/bin/whisper-cli
WHISPER_MODEL=~/tools/whisper.cpp/models/ggml-base.en.bin
TTS_ENABLED=1
PIPER_BIN=~/.local/bin/piper
PIPER_MODEL=~/tools/piper-voices/en_US-lessac-medium.onnx
```

Requires `ffmpeg` and `ffprobe` on `PATH`. Binaries and model paths accept `~` or names on `PATH`.

Limits: audio up to `VOICE_MAX_BYTES` (25 MB) and `VOICE_MAX_SECONDS` (300 s); replies read up to `TTS_MAX_CHARS` characters with code blocks, links and emoji stripped. Bots cannot post Discord's native voice-message bubble, so spoken replies arrive as regular OGG attachments. Spoken replies are queued per channel and generated after each assistant message finishes; use `/voice off` if a reply is too noisy. Only `ALLOWED_USERS` can trigger either feature. The transcription and TTS engines are local; no audio leaves the machine.

## How it works

```
Discord ⇄ src/index.js ⇄ Bridge (src/bridge.js) ⇄ @opencode/client ⇄ OpenCode server
                         └─ FormManager (src/form-manager.js)
```

- `src/index.js` — Discord client, auth checks, message/command/interaction routing
- `src/bridge.js` — reconnecting event subscription, text streaming with throttled message edits, tool call messages, permission buttons, resync on reconnect
- `src/form-manager.js` — renders forms and submits answers via `session.form.reply`
- `src/commands.js` — slash commands and thread binding
- `src/store.js` — JSON map of channel ↔ session (default `data/state.json`)

Relevant OpenCode APIs used: `session.create`, `session.list`, `session.get`, `session.prompt`, `session.interrupt`, `permission.list`, `permission.reply`, `session.form.list`, `session.form.reply`, `session.form.cancel`, `event.subscribe`, `server.info`.

## Notes and limitations

- **Live-only events**: OpenCode's event stream does not replay missed events. On every (re)connect the bot re-lists pending permissions and forms for bound sessions and updates stale buttons. If the bot itself restarts, already-posted *form* controls from before the restart become inactive, while pending forms are re-posted from scratch when the session emits/resyncs; permission buttons embed their IDs and keep working.
- **Text limits**: assistant text is split into ~1900-character messages. Code fences spanning a split may render awkwardly.
- **Other apps/bots**: messages from other bots and webhooks are ignored unless their author ID/snowflake is listed in `ALLOWED_BOTS`. Oppee never replies to its own messages.
- **Attachments** (images/files from Discord) are not forwarded to the agent yet; text only. Audio attachments are transcribed when voice mode is enabled (see above).
- **Form support**: string (with/without options, `custom` single-select), number, integer, boolean, multiselect, and basic external fields. Conditional `when` conditions are evaluated for visibility. In a multiselect, choosing the custom "Other" option alone opens a modal; combining it with real options keeps only the real options. Options beyond 25 are not shown.
- **Threads**: `/new` and `/attach` create a thread per session. Pass `direct:true` to bind and talk in the current channel instead (one OpenCode session per channel). If the bot lacks thread permissions, it falls back to binding the current channel. To put oppee directly in an existing channel, run `/new direct:true` or `/attach session_id:... direct:true` there.
- **Local service version**: `Service.ensure()` starts/uses the OpenCode service matching the installed `opencode` CLI. If you use a different server, set `OPENCODE_URL` (with `OPENCODE_PASSWORD` for Basic auth or `OPENCODE_TOKEN` for Bearer auth).

## Security

- Anyone who can press **Allow** can execute shell commands or edit files with your host user's privileges. Keep `ALLOWED_USERS` tight and consider `ALLOWED_GUILDS` and `ALLOWED_DIRECTORIES`.
- The bot process needs access to the local OpenCode service; keep both on the same trusted machine/network. Do not expose the OpenCode HTTP API to the internet to make this work — Discord only needs outbound access from the bot.
- Never commit `.env` or `data/state.json`.
