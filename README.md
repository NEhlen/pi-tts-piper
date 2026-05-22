# Pi Piper TTS Extension

Speaks assistant replies with Piper TTS. It streams assistant output in chunks, cleans up markdown for speech, and can announce short tool-use markers like "Using tool bash."

## Requirements

- Pi coding agent with extension support.
- Node.js available to Pi, because extensions run as TypeScript modules.
- Piper TTS binary.
- A Piper voice model: `.onnx` plus its matching `.onnx.json` metadata file.
- An audio playback command that can read raw PCM from stdin. The default uses `aplay`.

On Debian/Ubuntu, the audio player dependency is usually:

```bash
sudo apt install alsa-utils
```

## Folder layout

- `index.ts` – extension code
- `tts.json` – extension config
- `assets/` – voice files (`.onnx` + `.onnx.json`)

## Installation

### 1. Install Piper

Install Piper somewhere stable and make sure the binary is on `PATH`, or set `piperBin` in `tts.json` to the absolute path of your Piper binary.

A typical manual install looks like this:

```bash
mkdir -p ~/.local/opt/piper
# Download and unpack a Piper release for your platform into ~/.local/opt/piper
# Then verify with the path you installed:
~/.local/opt/piper/piper --help
```

If Piper is on `PATH`, keep the default:

```json
"piperBin": "piper"
```

If it is not on `PATH`, use your own absolute path, for example:

```json
"piperBin": "/path/to/piper"
```

### 2. Install a voice model

Place the `.onnx` voice file and matching `.onnx.json` metadata file in `assets/`.

Example expected files:

```text
~/.pi/agent/extensions/tts-piper/assets/<voice-model>.onnx
~/.pi/agent/extensions/tts-piper/assets/<voice-model>.onnx.json
```

Then point `model` in `tts.json` at the `.onnx` file. Relative paths are resolved from this extension folder.

### 3. Install the extension

Place this folder here:

```text
~/.pi/agent/extensions/tts-piper/
```

The final layout should look like:

```text
~/.pi/agent/extensions/tts-piper/
├── README.md
├── index.ts
├── tts.json
└── assets/
    ├── <voice-model>.onnx
    └── <voice-model>.onnx.json
```

### 4. Configure audio playback

The default config plays Piper raw audio with ALSA:

```json
"playerCmd": "aplay -r 22050 -f S16_LE -t raw -"
```

If your voice model uses a different sample rate, update `-r 22050` to match the model metadata in the `.onnx.json` file.

For PulseAudio/PipeWire systems, `aplay` often still works through ALSA compatibility. If not, replace `playerCmd` with a command that accepts raw signed 16-bit little-endian mono PCM on stdin.

### 5. Reload Pi and test

Inside Pi:

```text
/reload
/tts test
/tts status
```

If speech does not play, check `/tts status` for the last error, then verify the Piper path, model path, matching `.onnx.json`, and audio command.

## Config (`tts.json`)

```json
{
  "minChars": 80,
  "debounceMs": 150,
  "model": "assets/<voice-model>.onnx",
  "piperBin": "piper",
  "playerCmd": "aplay -r 22050 -f S16_LE -t raw -",
  "interruptOnNewMessage": true,
  "simplifyPathsForTts": true,
  "pathTailSegments": 2,
  "maxPathLength": 30,
  "speakToolMarkers": true
}
```

Notes:

- `model` can be relative, resolved from this folder, or absolute.
- Keep the matching `model.onnx.json` next to the model.
- `piperBin` can be absolute or just `piper` if it is on `PATH`.
- `playerCmd` receives raw PCM audio on stdin.
- `interruptOnNewMessage: true` interrupts old speech when a new assistant message starts.
- `simplifyPathsForTts: true` shortens long paths before speech.
- `pathTailSegments` controls how many trailing path segments are kept.
- `maxPathLength` sets when a path is considered “long” and gets shortened.
- `speakToolMarkers: true` speaks short markers like "Using tool bash." when a tool starts.
- Tool markers are prioritized and protected briefly so fast tool calls are still audible.

After changing `tts.json`, run:

```text
/tts reload
```

## Commands

- `/tts on` – enable speech.
- `/tts off` – disable speech, clear the queue, and stop current audio.
- `/tts status` – show current config, queue size, and last error.
- `/tts reload` – reload `tts.json` without restarting Pi.
- `/tts test` – speak a short test sentence.
- `/tts marker <name>` – test a tool marker, for example `/tts marker bash`.

## Tool

The extension also registers a `tts_toggle` tool so the assistant can enable or disable TTS when asked.

## Troubleshooting

- No sound: run `/tts status`, then test `piperBin`, `model`, and `playerCmd` manually.
- Model error: ensure the `.onnx.json` file is next to the `.onnx` file.
- Wrong speed or distorted audio: check the sample rate in `playerCmd`.
- Extension not loading: make sure the folder is under `~/.pi/agent/extensions/tts-piper/`, then run `/reload`.
- Speech is too delayed: lower `minChars` or `debounceMs`.
- Speech is too fragmented: raise `minChars`.
