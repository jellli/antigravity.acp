# Antigravity ACP

Use the official Google Antigravity CLI (`agy acp`) directly inside Pi Roam's standard Model Picker, Home, Projects, and Sessions.

This plugin spawns your local, unmodified `agy acp` binary over standard JSON-RPC 2.0 stdio and bridges its persistent sessions into Pi Roam's native chat interface. Antigravity runs its own native agent loop (file edits, search, shell execution, and context caching), while Pi Roam renders step cards, diffs, and approval prompts natively.

## Features

- **Native Pi Roam Chat Experience**: Select any discovered Antigravity model right from Pi Roam's built-in Model Picker. Native Files, Terminal, Git, Inbox, syntax-colored diffs, and permission approval cards work out of the box.
- **Persistent `agy acp` Sessions**: Keeps a warm `agy acp` process per conversation with `session/resume`, explicit model binding on session start (`session/set_config_option("model", ...)` for `agy 1.6.3+`), thinking-level mapping, and context window reporting.
- **Unified Settings & In-App Google Sign-In**: Configure everything from **Settings → Antigravity** (or via the settings icon next to the Model Picker). The settings UI and permission mode dropdown follow Pi Roam's global language automatically (English by default, Simplified Chinese when Pi Roam is in Chinese):
  - Isolated `GEMINI_HOME` profile (default) that shares your `~/.gemini` rules and `skills.json` references without modifying system credentials, or reuse your system `~/.gemini` login.
  - Built-in Google sign-in flow (`agy acp --login`) with strict OAuth URL and `state` validation.
  - Explicit HTTP/HTTPS/SOCKS proxy URL support for macOS GUI launches that do not inherit shell proxy variables.
  - Optional `agy --sandbox` flag and custom `agy` binary path.
- **Safe Permission Defaults**: Defaults to ask-before-acting (`default`), surfacing tool approval prompts in chat and Inbox. You can switch to `Allow all (YOLO)` from the composer footer when needed; interactive questions (`interaction_*`) are never auto-answered even in YOLO mode.
- **Single-Owner Guardrails**: Enforces `OwnerAccess` and fail-closed `ShareList` checks so only this Pi's owner (and single-owner sessions) can authorize or control Antigravity. Sensitive config fields (`loginUrl`, `proxyUrl`, local paths) are redacted for non-owners.

## Requirements

- [Pi Roam](https://pi.dev) `>= 1.10.0` (tested on `1.11.0`)
- Node.js `>= 26.15.1`
- Google Antigravity CLI (`agy` `>= 1.5.1`) installed locally

## Setup

1. Install and enable the plugin in Pi Roam:
   ```bash
   pi-roam plugin install https://github.com/jellli/antigravity.acp
   pi-roam restart
   ```
2. Open **Settings → Antigravity** in Pi Roam:
   - If your network requires a proxy to reach Google Antigravity, enter your **Proxy URL** (for example `http://127.0.0.1:7897`).
   - Click **Sign in with Google**, complete authorization in your browser, and paste the callback code or URL.
   - Click **Re-check** to verify the detected `agy` version and model catalog.
3. Open **Home**, any **Project**, or a **Session**, pick an **Antigravity** model from the standard Model Picker, choose a working folder, and start chatting.

## Architecture

| Path | Responsibility |
| :--- | :--- |
| `contract.ts` | `AntigravityConfigKind` (`implements: ModelProvider`), `AntigravityPermissionRequest`, and shared schemas |
| `server.ts` | Persistent global settings (`GlobalSettingsDoc`), live capability probe, `ModelDefinitions`, and owner-only access checks |
| `worker.ts` | `ModelProviderCode`, warm `BridgeChat` lifecycle, `antigravity_acp_step` display tool, and isolated temp dirs for background calls |
| `web.tsx` & `config-settings.tsx` | Unified Settings UI, composer footer mode/settings control, step cards, and permission forms |
| `acp/` | O(n) line-delimited JSON-RPC 2.0 transport (`jsonrpc.ts`), ACP parsers & secret redaction (`protocol.ts`), subprocess client (`client.ts`), and isolated login/env management (`auth.ts`) |
| `provider/` | Persistent ACP chat client (`bridge-chat.ts`), Pi Roam `AssistantMessageEventStream` bridge (`stream-response.ts`), and native UI widgets (`native-ui.tsx`) |

## Security & Google Antigravity Terms

- **Unmodified official binary**: Only launches the official local `agy acp` executable over standard ACP JSON-RPC stdio. No private HTTP endpoints or header spoofing.
- **No OAuth token extraction**: Never reads, decrypts, logs, or forwards Google OAuth tokens. Authentication and credential storage stay inside `agy`.
- **Not a raw model proxy**: Normal sessions run `agy`'s full native agent loop. Background summary calls (`plain` mode) run inside isolated empty temporary directories with `mode: "default"` and abort immediately on any tool call.
- **Personal single-owner use**: Guarded by `OwnerAccess` and single-owner session validation to prevent sharing a personal subscription across collaborators.

## Development

```bash
npm run format      # Biome format & lint fixes
npm run check       # TypeScript (tsc), Biome strict check, and `pi-roam plugin check`
npm test            # Server, bridge, and fuzz/regression unit tests
npm run test:page   # JSDOM page integration tests for Settings UI
```

## License

MIT
