/**
 * dsh-agent-notify — host half.
 *
 * Fires real Windows notifications (WinRT toast, i.e. Action Center + banner,
 * attributed to the DeepSeek Harness app) for three moments of a root session:
 *
 *   1. run finished   — the agent goes `running` → `idle` after closing a turn;
 *   2. permission wait — a tool call is blocked on user approval (`approval/asked`);
 *   3. user choice wait — the agent asks the user (`ask_user_question` tool call).
 *
 * Subagent sessions are ignored so delegation never spams the desktop.
 *
 * Detection uses documented host extension points:
 *   - `session/event` carries every durable session event: `turn/end`
 *     ({ turn, reason: { kind, message? } }), `approval/asked`
 *     ({ id, toolName, callId?, reason? }), and `tool/call`
 *     ({ turn, step, callId, name, arguments });
 *   - `agent/status` ({ agent, status }) is the harness "run ended" signal the
 *     web UI's running indicator is derived from.
 *
 * `ask_user_question` reaches the log through two execution paths, both of which
 * mean "the question is now waiting on the user": an ordinary native call logs
 * `tool/call` (arguments as a JSON string), while a nested/parallel PTC dispatch
 * logs `tool/ptc-dispatch-start` (arguments already an object) when the tool body
 * is entered. The paired `tool/ptc-dispatch` is that sub-call SETTLING (the answer
 * or a closed pending wait), so it is deliberately NOT a trigger — alerting there
 * would be a late re-send after the wait is over.
 *
 * Delivery is fire-and-forget: lib/notify.ps1 receives a UTF-8 JSON payload (so
 * CJK text survives), shows the WinRT toast for the first AppUserModelID that
 * accepts it, and falls back to a bundled native card if the toast API is
 * unavailable. Every failure is logged without ever throwing into the loop.
 *
 * Idempotency: config reloads and plugin re-activation can call `apply` again on
 * the same context, and a second live listener set would deliver every event
 * twice (two banners for one finished run). Registration therefore goes through
 * a per-context guard plus `ctx.effect`, so re-applying replaces the previous
 * listeners instead of stacking them, and a disposed fiber tears them down.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Plugin identity for profile rows. */
export const name = 'agent-notify'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/**
 * Locate a support file next to the implementation, walking up a few levels:
 * the canonical source lives in `lib/`, while the installed copy runs as a
 * versioned build in `lib/releases/` and keeps the scripts one level up.
 */
function supportPath(fileName) {
  let directory = HERE
  for (let depth = 0; depth < 4; depth += 1) {
    const candidate = path.join(directory, fileName)
    if (existsSync(candidate)) return candidate
    const parent = path.dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return path.join(HERE, fileName)
}

const NOTIFY_SCRIPT = supportPath('notify.ps1')
const LOG_MAX_BYTES = 256 * 1024

const DEFAULTS = {
  enabled: true,
  /** Only notify when the run lasted at least this many seconds. */
  minDurationSec: 0,
  /** WinRT toast duration: 'long' (≈25 s) or 'short' (≈5 s). */
  duration: 'long',
  /** Mute the toast sound (silent="true"). */
  silent: false,
  /**
   * Explicit AppUserModelID to send under; empty = discover the id the app's own
   * Start Menu shortcut registers (keeps name, icon and click working when the
   * app build changes identity).
   */
  appId: '',
  /** Optional toast `launch` argument; '' = the AUMID shortcut's own activation. */
  launch: '',
  /** Draw the native fallback card when the toast API is unavailable. */
  fallbackCard: true,
  /** How long the fallback card stays on screen. */
  cardSeconds: 8,
  /** Skip when the DSH window title already shows this session. */
  skipWhenForeground: false,
  /** Override the headline (e.g. "任务完成"). */
  title: '',
  /** Notify when a tool call waits for the user to grant permission. */
  notifyApprovals: true,
  /** Notify when the agent asks the user a question (ask_user_question). */
  notifyQuestions: true,
  /** Minimum seconds between two waiting alerts for the same session+kind. */
  alertCooldownSec: 20,
}

/** `turn/end` reason kind → headline + fallback-card accent color. */
const REASONS = {
  completed: { headline: '任务完成', accent: '#3DB86E' },
  error: { headline: '任务出错', accent: '#E85454' },
  blocked: { headline: '任务被拦截', accent: '#E89A3D' },
  interrupted: { headline: '任务被中断', accent: '#E89A3D' },
  aborted: { headline: '任务已取消', accent: '#E89A3D' },
  'max-tokens': { headline: '任务达到长度上限', accent: '#E89A3D' },
  forked: { headline: '任务已结束', accent: '#548CE8' },
  unknown: { headline: '任务结束', accent: '#548CE8' },
}

/** Waiting-on-the-user alert kinds → headline + fallback-card accent color. */
const ALERTS = {
  approval: { headline: '需要你的授权', accent: '#E89A3D' },
  question: { headline: '需要你的选择', accent: '#548CE8' },
}

/** Tool names the harness uses for "ask the user a question". */
const TOOL_QUESTION_NAMES = new Set(['ask_user_question', 'request_user_input'])

function debugLogPath() {
  return path.join(tmpdir(), 'dsh-agent-notify.log')
}

/** Append one line to the temp log, rotating once it grows past the cap. */
function logLine(text) {
  try {
    const file = debugLogPath()
    if (existsSync(file) && statSync(file).size > LOG_MAX_BYTES) writeFileSync(file, '')
    appendFileSync(file, `${new Date().toISOString()} ${text}\n`, 'utf8')
  } catch {
    // Logging is diagnostics only.
  }
}

/** Locate Windows PowerShell 5.1 (the only host with the WinRT projection). */
function resolvePowerShell() {
  const root = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
  const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(candidate) ? candidate : 'powershell.exe'
}

/** Pure fold over session events: latest `session/title` snapshot, else cwd name. */
export function sessionTitleOf(session) {
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'session/title') continue
      const title = event.data?.title
      if (typeof title === 'string' && title.trim() !== '') return title.trim()
    }
  } catch {
    // Fall through to the cwd-based label.
  }
  const cwd = session?.header?.cwd
  if (typeof cwd === 'string' && cwd !== '') {
    const base = path.basename(cwd)
    if (base !== '') return base
  }
  return '当前会话'
}

/** Human duration: 45 秒 / 3 分 12 秒 / 1 小时 4 分. */
export function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(totalSeconds))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`
  const hours = Math.floor(minutes / 60)
  return `${hours} 小时 ${minutes % 60} 分`
}

/** Build the notification copy for one finished run. */
export function buildNotification({ reasonKind, reasonMessage, title, elapsedSeconds, cfg }) {
  const reason = REASONS[reasonKind] ?? REASONS.unknown
  const headline = cfg.title !== '' ? cfg.title : reason.headline
  const parts = [`「${title}」`]
  if (reasonKind === 'completed') parts.push('已完成')
  else if (reasonKind === 'error') parts.push('出错')
  else if (reasonKind === 'blocked') parts.push('被拦截')
  else if (reasonKind === 'interrupted') parts.push('被中断')
  else if (reasonKind === 'aborted') parts.push('已取消')
  else if (reasonKind === 'max-tokens') parts.push('达到长度上限')
  else parts.push('已结束')
  if (typeof reasonMessage === 'string' && reasonMessage.trim() !== '') {
    const message = reasonMessage.trim().replace(/\s+/g, ' ')
    parts.push(`：${message.length > 120 ? `${message.slice(0, 120)}…` : message}`)
  }
  if (elapsedSeconds >= 1) parts.push(`，用时 ${formatDuration(elapsedSeconds)}`)
  return { headline, body: parts.join(''), accent: reason.accent }
}

/** Pull the first question of an `ask_user_question` tool-call argument JSON. */
export function extractQuestionText(rawArguments) {
  try {
    const parsed = typeof rawArguments === 'string' ? JSON.parse(rawArguments) : rawArguments
    const first = Array.isArray(parsed?.questions) ? parsed.questions[0] : undefined
    if (first === undefined) {
      // Tolerate the flat single-question shape as well.
      if (typeof parsed?.question === 'string' && parsed.question.trim() !== '') return parsed.question.trim()
      return ''
    }
    const header = typeof first.header === 'string' && first.header.trim() !== '' ? `${first.header.trim()}：` : ''
    const question = typeof first.question === 'string' ? first.question.trim() : ''
    const text = `${header}${question}`.trim()
    if (text === '') return ''
    return text.length > 160 ? `${text.slice(0, 160)}…` : text
  } catch {
    return ''
  }
}

/** Build the copy for "the run is waiting on you" alerts. */
export function buildAlert({ kind, title, detail }) {
  const alert = ALERTS[kind] ?? ALERTS.question
  const parts = [`「${title}」`]
  parts.push(kind === 'approval' ? '请求你的授权' : '在等你回答')
  if (typeof detail === 'string' && detail.trim() !== '') {
    const text = detail.trim().replace(/\s+/g, ' ')
    parts.push(`：${text.length > 160 ? `${text.slice(0, 160)}…` : text}`)
  }
  return { headline: alert.headline, body: parts.join(''), accent: alert.accent }
}

/** Fire one notification; never throws. */
export function notify({ headline, body, kind, accent, cfg, skipIfForegroundTitle }) {
  const summary = `notify kind=${kind} title=${JSON.stringify(headline)} body=${JSON.stringify(body)}`
  try {
    if (!existsSync(NOTIFY_SCRIPT)) {
      logLine(`error: missing ${NOTIFY_SCRIPT}`)
      return
    }
    const payload = {
      title: headline,
      body,
      kind,
      silent: cfg.silent === true,
      duration: cfg.duration === 'short' ? 'short' : 'long',
      fallbackCard: cfg.fallbackCard !== false,
      cardSeconds: Math.max(2, Math.round(cfg.cardSeconds)),
      cardAccent: accent,
      // Empty = let notify.ps1 discover the app's registered AUMID from its own
      // Start Menu shortcut; a hardcoded id silently breaks name/icon/click when
      // the app build changes its identity.
      appIds: cfg.appId !== '' ? [cfg.appId] : [],
      // Empty = let Windows activate the AUMID's own Start Menu shortcut on
      // click, which is the identity Windows already uses for this toast.
      launch: cfg.launch ?? '',
      skipIfForegroundTitle: skipIfForegroundTitle ?? '',
    }
    const payloadPath = path.join(tmpdir(), `dsh-agent-notify-${process.pid}-${Date.now()}.json`)
    writeFileSync(payloadPath, JSON.stringify(payload), 'utf8')

    // Attached spawn with ignored stdio: the notifier outlives this call without
    // holding the host open (`unref`), and a non-detached child keeps the
    // console handles a detached one loses on Windows.
    const child = spawn(resolvePowerShell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', NOTIFY_SCRIPT, '-PayloadPath', payloadPath], {
      stdio: 'ignore',
      windowsHide: true,
    })
    child.on('error', (error) => logLine(`${summary} spawn-error=${error instanceof Error ? error.message : String(error)}`))
    child.unref()
    logLine(summary)
  } catch (error) {
    logLine(`${summary} failed=${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Per-context registration state, keyed by the Cordis context object.
 *
 * A WeakMap keeps it garbage-collectable with the context, and gives `apply` a
 * place to find (and dispose) the listeners a previous activation installed.
 */
const activeRegistrations = new WeakMap()

/**
 * Every activation still holding listeners, across contexts.
 *
 * The WeakMap above only answers "was *this* context applied before". A config
 * reload can hand `apply` a *new* context for the same plugin row while the
 * previous fiber is still alive: the WeakMap lookup misses, the old listener set
 * is never disposed, and one finished run then notifies once per surviving
 * activation (the reported duplicate toasts).
 *
 * This set closes that hole. Each entry carries the owning fiber (when the host
 * exposes one) so a new activation disposes the *previous generation of the same
 * fiber* — the reload case — without touching a different fiber that legitimately
 * runs this plugin concurrently. Cordis allows that: a plugin's runtime keeps
 * "every live fiber of this plugin (one per `ctx.plugin()` call)", so a blanket
 * "dispose all other contexts" would silence an independent host.
 */
const liveRegistrations = new Set()

/** The fiber behind a context, when the host exposes one (`ctx.fiber`). */
function fiberOf(ctx) {
  const fiber = ctx?.fiber
  return fiber !== undefined && fiber !== null && typeof fiber === 'object' ? fiber : undefined
}

/**
 * Cordis plugin entry: track root-session runs and notify when they go idle.
 *
 * Re-entrant by design: applying again on the same context disposes the previous
 * listener set first, so a config reload can never leave two live listeners that
 * deliver every notification twice.
 *
 * @param ctx - the plugin context.
 * @param config - row config from the profile patch.
 */
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }

  // Drop any listener set installed by an earlier activation on this context…
  const previous = activeRegistrations.get(ctx)
  if (previous !== undefined) {
    previous.dispose()
    activeRegistrations.delete(ctx)
  }
  // …and the previous generation of the SAME fiber, which is the reload case: a
  // config reload builds a fresh context for the row while the old fiber object
  // is reused, so the WeakMap lookup above misses but the fiber still matches.
  // A different fiber keeps its own listeners — two fibers may legitimately run
  // this plugin side by side, and silencing one of them would be collateral
  // damage. Without a fiber identity the host gives us nothing to match on, so
  // only the same-context guard applies.
  const ownFiber = fiberOf(ctx)
  if (ownFiber !== undefined) {
    for (const registration of [...liveRegistrations]) {
      if (registration.fiber === ownFiber && registration !== previous) registration.dispose()
    }
  }

  if (cfg.enabled === false) return

  const logger = ctx?.logger
  const warn = (message) => {
    logLine(`warn ${message}`)
    try {
      logger?.warn?.(`[agent-notify] ${message}`)
    } catch {
      // Logger absence is fine.
    }
  }

  /** sessionId → { startedAt, reasonKind, reasonMessage, title } */
  const runs = new Map()
  const MAX_TRACKED = 128

  const prune = () => {
    while (runs.size > MAX_TRACKED) {
      const oldest = runs.keys().next().value
      if (oldest === undefined) return
      runs.delete(oldest)
    }
  }

  const isRoot = (session) => session !== undefined && session !== null && session.header?.origin !== 'subagent'

  /** `${sessionId}:${kind}` → last alert timestamp, so retries cannot spam the desktop. */
  const alertedAt = new Map()
  /**
   * `${sessionId}:${kind}:${callId}` → already alerted. One real call is one
   * alert even if the host replays its event, and independently of the
   * time-based cooldown (which alone would let a late repeat through).
   */
  const alertedCalls = new Set()
  const MAX_ALERTED_CALLS = 512
  const alert = (kind, session, detail, callId) => {
    if (kind === 'approval' && cfg.notifyApprovals === false) return false
    if (kind === 'question' && cfg.notifyQuestions === false) return false
    const now = Date.now()
    const callKey = typeof callId === 'string' && callId !== '' ? `${session.id}:${kind}:${callId}` : ''
    if (callKey !== '' && alertedCalls.has(callKey)) return false
    const key = `${session.id}:${kind}`
    const cooldownMs = Math.max(0, Number(cfg.alertCooldownSec) || 0) * 1000
    if (now - (alertedAt.get(key) ?? -Infinity) < cooldownMs) return false
    alertedAt.set(key, now)
    while (alertedAt.size > 256) {
      const oldest = alertedAt.keys().next().value
      if (oldest === undefined) break
      alertedAt.delete(oldest)
    }
    if (callKey !== '') {
      alertedCalls.add(callKey)
      while (alertedCalls.size > MAX_ALERTED_CALLS) {
        const oldest = alertedCalls.values().next().value
        if (oldest === undefined) break
        alertedCalls.delete(oldest)
      }
    }
    const title = sessionTitleOf(session)
    const { headline, body, accent } = buildAlert({ kind, title, detail })
    notify({
      headline,
      body,
      kind,
      accent,
      cfg,
      skipIfForegroundTitle: cfg.skipWhenForeground ? title : undefined,
    })
    return true
  }

  // Every listener below is collected so a re-apply or fiber disposal can remove
  // exactly what this activation installed.
  const disposers = []
  const listen = (event, handler) => {
    const off = ctx.on(event, handler)
    if (typeof off === 'function') disposers.push(off)
  }

  listen('session/event', (session, event) => {
    try {
      if (!isRoot(session)) return
      const type = event?.type

      // 1. How this turn ended — recorded so the idle notification can explain it.
      if (type === 'turn/end') {
        const sessionId = session.id
        const kind = event.data?.reason?.kind
        const state = runs.get(sessionId) ?? { startedAt: Date.now(), title: sessionTitleOf(session) }
        state.reasonKind = typeof kind === 'string' ? kind : 'unknown'
        const message = event.data?.reason?.message
        state.reasonMessage = typeof message === 'string' ? message : undefined
        state.title = sessionTitleOf(session)
        runs.set(sessionId, state)
        prune()
        return
      }

      // 2. A tool call is blocked waiting for the user to grant permission.
      if (type === 'approval/asked') {
        const toolName = typeof event.data?.toolName === 'string' ? event.data.toolName.trim() : ''
        const reason = typeof event.data?.reason === 'string' ? event.data.reason.trim() : ''
        const detail = [toolName === '' ? '' : `工具 ${toolName}`, reason].filter((part) => part !== '').join(' · ')
        alert('approval', session, detail)
        return
      }

      // 3. The agent asked the user a question — two execution paths reach the
      //    same "now waiting on you" moment. An ordinary native call logs
      //    `tool/call` (arguments a JSON string, keyed by `callId`); a nested or
      //    parallel PTC dispatch logs `tool/ptc-dispatch-start` once its tool body
      //    is entered (arguments already an object, keyed by `subCallId`). Both
      //    alert; the call id makes one question one alert despite replays.
      if (type === 'tool/call' && TOOL_QUESTION_NAMES.has(event.data?.name)) {
        alert('question', session, extractQuestionText(event.data?.arguments), event.data?.callId)
        return
      }
      // The paired `tool/ptc-dispatch` is that sub-call SETTLING (answer or closed
      // pending wait), never the ask — alerting there would be a late re-send.
      if (type === 'tool/ptc-dispatch-start' && TOOL_QUESTION_NAMES.has(event.data?.name)) {
        alert('question', session, extractQuestionText(event.data?.arguments), event.data?.subCallId)
      }
    } catch (error) {
      warn(`session/event handler failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  // `running` starts the clock; the first `idle` after a closed turn notifies once.
  listen('agent/status', ({ agent, status } = {}) => {
    try {
      const session = agent?.session
      if (!isRoot(session)) return
      const sessionId = session.id

      if (status === 'running') {
        const existing = runs.get(sessionId)
        if (existing === undefined) runs.set(sessionId, { startedAt: Date.now(), title: sessionTitleOf(session) })
        prune()
        return
      }
      if (status !== 'idle') return

      const state = runs.get(sessionId)
      runs.delete(sessionId)
      // No observed `running` transition → nothing actually ran (blank session),
      // never notify for that.
      if (state === undefined) return
      const reasonKind = state.reasonKind ?? 'unknown'
      const elapsedSeconds = (Date.now() - state.startedAt) / 1000
      if (elapsedSeconds < cfg.minDurationSec) return
      const title = state.title ?? sessionTitleOf(session)
      const { headline, body, accent } = buildNotification({
        reasonKind,
        reasonMessage: state?.reasonMessage,
        title,
        elapsedSeconds,
        cfg,
      })
      notify({
        headline,
        body,
        kind: reasonKind in REASONS ? reasonKind : 'unknown',
        accent,
        cfg,
        skipIfForegroundTitle: cfg.skipWhenForeground ? title : undefined,
      })
    } catch (error) {
      warn(`agent/status handler failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  const dispose = () => {
    liveRegistrations.delete(registration)
    if (activeRegistrations.get(ctx) === registration) activeRegistrations.delete(ctx)
    while (disposers.length > 0) {
      const off = disposers.pop()
      try {
        off()
      } catch {
        // A listener already removed by the host is not an error.
      }
    }
  }

  // Track this activation so a later apply() — on this context, or on a rebuilt
  // context of the same fiber — can replace it, and let the host tear it down
  // when this fiber is disposed. `registration` exists before anything can call
  // `dispose`.
  const registration = { dispose, fiber: ownFiber }
  activeRegistrations.set(ctx, registration)
  liveRegistrations.add(registration)
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => dispose, 'agent-notify: event listeners')
    } catch (error) {
      warn(`ctx.effect registration failed: ${error instanceof Error ? error.message : String(error)}`)
      // `dispose` is still tracked in both registries, so a re-apply stays clean.
    }
  }

  logLine(`plugin activated (minDurationSec=${cfg.minDurationSec}, duration=${cfg.duration}, approvals=${cfg.notifyApprovals !== false}, questions=${cfg.notifyQuestions !== false}, listeners=${disposers.length})`)
}
