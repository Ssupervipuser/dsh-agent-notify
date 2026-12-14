# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **A reload that rebuilt the plugin context left the old listeners alive.** The
  registration guard was a WeakMap keyed by the context object, so a config
  reload or HMR pass that handed `apply` a *new* context disposed nothing: the
  previous `session/event` + `agent/status` listeners kept running and one
  finished run delivered one toast per surviving activation. A new activation now
  replaces the previous listeners on the same fiber, falling back to context
  identity when no fiber is available. Independent fibers retain their listeners.
  (`test/reload-duplicate.mjs` covers this.)
- **A protocol click never activated.** The toast set only `launch`, but Windows
  performs a protocol activation only when the `<toast>` root carries **both**
  `launch` and `activationType="protocol"`; with `launch` alone it hands the
  string to the app's own foreground activation, which an unpackaged app never
  receives — so the click did nothing. Both attributes are now set together for a
  URI `launch`, while a non-URI `launch` (an app-defined argument string) keeps
  the default foreground activation and gets no `activationType`.
- **The fallback card could start an arbitrary program.** Clicking the card body
  passed `Launch` straight to `Start-Process -FilePath`, so any string reaching it
  was treated as an executable path. The card now honours only a `dsh://` protocol
  URI, ignores anything else, and resolves its own target instead of trusting the
  value it was given.
- The protocol handler check matched `DeepSeek` loosely, so a stale or hijacked
  registration pointing at something like `DeepSeekMiner.exe` was accepted. It now
  requires the exact `DeepSeek Harness` executable name in an existing file.
- **A parallel/nested question raised no notification.** `ask_user_question` can
  reach the session log through a nested/parallel PTC dispatch, which records
  `tool/ptc-dispatch-start` (tool body entered - the real "asking" moment) and
  then `tool/ptc-dispatch` (the sub-call settling). The plugin only listened to
  the ordinary `tool/call`, so every question raised that way was silently
  dropped. It now notifies on `tool/ptc-dispatch-start` too (whose `arguments`
  is already an object, which `extractQuestionText` handles), and deliberately
  does **not** notify on `tool/ptc-dispatch`, so a finished wait is never
  re-sent.
- **One question could notify more than once.** Waiting alerts are now also
  de-duplicated per real call (`callId` / PTC `subCallId`) per session, on top of
  the time-based cooldown, so a replayed/repeated event can never raise a second
  banner for the same question.
- **One event could show two notifications.** The toast loop read
  `ToastNotifier.Setting` *inside* the same `try` as `Show`, so a failure while
  merely reporting a successful toast was caught as "this app id was rejected"
  and the loop sent the same toast again under the next candidate id. Showing and
  reporting are now separate: the first accepted id wins and the loop stops, and
  a diagnostic read/log failure can neither look like a rejection nor fall
  through to another id. Logging also retries and then gives up instead of
  throwing when the log file is briefly locked.
- **Clicking a notification sometimes did nothing.** The click relied on the
  AUMID's Start Menu shortcut activation, which only exists while that shortcut
  is present and still targets the app - exactly the case where AUMID discovery
  had already failed. When the app's own `dsh` protocol handler is registered and
  still points at a DeepSeek Harness executable, `launch` now defaults to
  `dsh://open` (the focus path this DSH build handles), so an unattributed toast
  still brings the window forward. An explicit `launch` still wins.
- The native fallback card ignored clicks entirely; clicking its body now
  activates the app through the same validated `dsh://open` path.

### Added

- `test/notify-ps.ps1` — isolated PowerShell regression tests (no notification is
  shown, nothing on the desktop is clicked) for the single-send loop, including a
  reproduction of the old double-show shape, AUMID candidate selection, click
  target resolution, and the card's activation contract.
- `test/toast-activation.ps1` — isolated pwsh 7 tests asserting, against a plain
  XML document, that the default `dsh://open` target sets `launch` **and**
  `activationType="protocol"`, that a plain `launch` stays compatible, and that
  the protocol handler is matched strictly; no notification is shown.
- `test/ptc-question-notify.mjs` — isolated regression test (no real
  notification escapes: a private TEMP plus an unresolvable PowerShell make
  `spawn` fail harmlessly) covering both question paths, object `arguments`,
  different sessions, duplicate events, the `notifyQuestions` switch, subagent
  filtering, approval and run-finished paths, and idempotent re-apply.
- `notify.ps1` gained `-LibraryOnly` so tests can load its functions without
  sending anything.

## [0.2.1] - 2026-11-12

### Fixed

- A single event could deliver **two** notifications. Listener registration was not
  idempotent: every `apply()` (config reload, HMR re-activation) added another
  `session/event` + `agent/status` listener set to the same Cordis context, so each
  event was handled and delivered twice. Registration now disposes the previous set
  before installing a new one, and the listeners are owned by `ctx.effect()` so a
  torn-down fiber removes them. (`test/double-notify.mjs` covers this.)

### Added

- `test/double-notify.mjs` — regression test proving repeated `apply()` keeps exactly
  one listener set and one notification per finished run, plus fiber-disposal,
  re-enable, `enabled:false` and subagent-skip cases.
- Activation log now reports `listeners=N` so duplicate mounting is visible.

## [0.2.0] - 2026-11-06

### Fixed

- Toasts were attributed to a hardcoded `com.deepseek.dsh`, which the installed app
  build does not register: Windows rendered the raw id as the app name, drew no icon,
  and the click had no activation target. The AppUserModelID is now discovered from
  the app's own Start Menu shortcut, and only registered ids are used.
- Clicking a notification now brings the existing window to the front (the app's
  single-instance lock turns the AUMID shortcut activation into a focus).

### Added

- End-to-end click verification (`test/click-focus.ps1`), script syntax checking
  (`test/parse-check.ps1`), and privacy-safe screenshot capture
  (`docs/capture-crop.ps1`).

## [0.1.0] - 2026-10-17

### Added

- First release: real Windows notifications (WinRT toast, attributed to the DeepSeek
  Harness app) when an agent run finishes, waits for tool approval, or asks the user
  a question. Subagent sessions are skipped, and waiting alerts are rate-limited per
  session and kind.
- Native WPF card fallback for systems without the toast API.
- UTF-8 JSON task file between the host and `notify.ps1`, so CJK text survives.

[0.2.1]: https://github.com/Ssupervipuser/dsh-agent-notify/releases/tag/v0.2.1
[0.2.0]: https://github.com/Ssupervipuser/dsh-agent-notify/releases/tag/v0.2.0
[0.1.0]: https://github.com/Ssupervipuser/dsh-agent-notify/releases/tag/v0.1.0
