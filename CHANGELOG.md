# Changelog

## [0.5.2]

- **Settings & Permission Mode UI**:
  - Rebuilt the global Antigravity Settings page with unified cards, real left-aligned inputs, sticky save/test bar, collapsible diagnostics with copy buttons, and localized read-only labels.
  - Localized all permission modes (Ask, Accept edits, Auto, Plan, Allow all/YOLO) with short composer trigger labels and descriptions that follow Pi Roam's global language automatically (English default, Simplified Chinese in Chinese workspaces).
  - Added coarse-pointer sizing, reduced-motion handling, and keyboard focus rings across settings and composer controls.

- **Performance & Reliability (from fuzzing + benchmark suite)**:
  - Rewrote `JsonRpcSession.feed` to O(n) incremental chunk buffering (eliminating the O(n²) event-loop stall on large frames), added UTF-8 BOM stripping, and isolated synchronous `onNotification` throws.
  - Fixed `AgyCodeLoginFlow.start` stdout chunk-split bug that could prematurely match a truncated Google OAuth URL / `state`.
  - Bounded `flattenSelectEntries` recursion depth (`MAX_OPTION_DEPTH = 16`) to prevent stack overflow on deeply nested option payloads.
  - Tightened `validateGoogleLoginUrl` to exact `/o/oauth2/auth` & `/o/oauth2/v2/auth` paths plus `client_id`/`redirect_uri`, added `validateProxyUrl` validation (rejecting control chars & unsupported schemes), and broadened `redactText` coverage (`access_token`, `refresh_token`, `id_token`, `api_key`, and passwords containing `@`).
  - Converted `waitForStepTitles` from 40ms polling to event-driven `BridgeStep.subscribe`, and pruned orphaned `steps` entries when chats are evicted.
  - Added permanent fuzz & regression test suite (`test/fuzz-regression.test.ts`).

## [0.5.1]

- **Security & ToS Hardening (all P1 & P2 audit findings fixed)**:
  - Redacted sensitive `config` fields (`loginUrl`, `proxyUrl`, `profileDir`, `resolvedBinary`, `statusDetail`, `loginError`) for non-owner callers (`P1-1`).
  - Hardened `isExclusiveOwnerSession` to fail-closed on external-session `agent` rows and release `OwnerAccess` references cleanly (`P1-2`, `P2-6`).
  - Tightened `AntigravityPermissionRequest` to `atLeast: admin` and immediately evicted warm `BridgeChat` processes on logout or authorization failure (`P1-3`).
  - Isolated `plain: true` background calls in empty temp directories with explicit `mode: "default"` and immediate abort on any tool call (`P1-4`).
  - Added owner check + bounds validation to `learned` (`P2-1`), authoritative `authMethod` forwarding (`P2-2`), strict `authMethod`-scoped env allowlist (`P2-3`), safe handling of `isQuestion` under YOLO (`P2-4`), strict Google OAuth URL/`state`/newline validation + RPC logout (`P2-5`), enhanced secret redaction, unified `PLUGIN_VERSION`, non-symlink `skills.json` sync, and probe abort on shutdown (`P2-6`).

## [0.5.0]

- Removed the legacy custom sidebar rail section (`rail-section.tsx`), standalone thread UI (`thread-view.tsx`), `AntigravityThreadKind`, `AntigravityRegistry`, and `acp/manager.ts`.
- Streamlined the plugin into a pure, clean native Pi Roam `ModelProvider` + unified Settings page (`AntigravityConfigKind`) + native chat ACP bridge (`provider/`).
- Preserved `GlobalSettingsDoc` v1 and isolated Google login credentials untouched across upgrades.

## 0.4.0

- Native Pi Roam Chat ACP-to-Stream Bridge (`ModelProvider` + `ModelProviderCode` + `antigravity_acp_step` display card + `AntigravityPermissionRequest` + composer footer mode/settings control).
- Explicit `session/set_config_option("model", ...)` binding on every session start (fixes `agy 1.6.3` `plan model not specified`).
- Strict single-owner ToS enforcement (`OwnerAccess` + `ShareList`).

## 0.3.0

- Unified Settings (`AntigravityConfigKind`) with in-app `agy acp --login`, isolated `GEMINI_HOME`, proxy URL propagation, and live capability probing.

## 0.1.0

- Initial release.
