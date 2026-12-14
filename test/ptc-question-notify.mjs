// Regression test: "the agent asks you" must fire for BOTH question paths,
// exactly once per real question, and never after the wait is over.
//
// DSH raises `ask_user_question` through two distinct execution paths:
//   - the ordinary native tool call  -> a `tool/call` Session event, whose
//     `arguments` is a JSON string;
//   - a nested/parallel PTC dispatch -> `tool/ptc-dispatch-start` when the tool
//     body is entered (the real "asking" moment; `arguments` already an object),
//     followed by `tool/ptc-dispatch` when that sub-call settles (i.e. AFTER the
//     user answered / the pending wait closed).
// Notifying on the settle path would be a late "re-send after finish"; notifying
// on neither PTC event (the pre-fix behaviour) silently drops every parallel
// question. See @deepseek-ai/dsh-tool-executor-ptc `PtcDispatchStartEventData` /
// `PtcDispatchEventData` and @deepseek-ai/dsh-user-questions `applyUserQuestionEvent`.
//
// Isolation: `test/isolation.mjs` points this process's TEMP at a private
// sandbox and imports the plugin from a copy whose `notify.ps1` is an inert
// stub, so no real toast can appear and the user's log is never touched.
//
// Run: node test/ptc-question-notify.mjs
import { cleanupSandbox, loadIsolatedPlugin, logLines, realNotifierTraces, SANDBOX } from './isolation.mjs'

const { apply } = await loadIsolatedPlugin()

// ── harness ─────────────────────────────────────────────────────────────────
let fiberSeq = 0
function createContext() {
  const handlers = new Map()
  const effects = []
  fiberSeq += 1
  return {
    handlers,
    // Cordis injects `fiber` into every plugin context; a distinct one per
    // context keeps these cases independent of the cross-reload guard.
    fiber: { uid: fiberSeq },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return () => {
        const list = handlers.get(event)
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return dispose
    },
    emit(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    },
    logger: { warn: (m) => console.log('[logger.warn]', m) },
  }
}

let sessionSeq = 0
function makeSession(marker, extraHeader = {}) {
  sessionSeq += 1
  const id = `s-${sessionSeq}-${marker}`
  return {
    id,
    header: { id, cwd: 'C:\\tmp', ...extraHeader },
    snapshotEvents: () => [{ type: 'session/title', data: { title: marker } }],
  }
}

const emitEvent = (ctx, session, type, data) => ctx.emit('session/event', session, { type, data })

const PT = 'tool/ptc-dispatch-start'
const PD = 'tool/ptc-dispatch'
const TC = 'tool/call'

/** Count `notify kind=` summary lines for one marker. */
function notifiesFor(marker) {
  return logLines().filter((line) => line.includes('notify kind=') && line.includes(marker))
}

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok || detail === undefined ? '' : `  <- ${detail}`}`)
}

// ── A. PTC parallel path notifies (the fixed gap) ────────────────────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  const s = makeSession('PTC-ASK')
  emitEvent(ctx, s, PT, {
    rootCallId: 'r1', parentCallId: 'p1', subCallId: 'sub-A1', name: 'ask_user_question',
    // PTC `arguments` is already an object, not a JSON string.
    arguments: { questions: [{ header: '确认', question: '是否继续部署？' }] },
  })
  const hits = notifiesFor('PTC-ASK')
  check('A1 PTC tool/ptc-dispatch-start produces one question notify', hits.length === 1, `got ${hits.length}`)
  check('A2 PTC object arguments are parsed into the body', hits.some((l) => l.includes('是否继续部署')), JSON.stringify(hits))
}

// ── B. PTC settle (tool/ptc-dispatch) must NOT re-notify ─────────────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  const s = makeSession('PTC-SETTLE')
  const args = { questions: [{ question: '继续吗？' }] }
  emitEvent(ctx, s, PT, { rootCallId: 'r', parentCallId: 'p', subCallId: 'sub-B1', name: 'ask_user_question', arguments: args })
  emitEvent(ctx, s, PD, {
    rootCallId: 'r', parentCallId: 'p', subCallId: 'sub-B1', name: 'ask_user_question', arguments: args,
    isError: false, content: [{ type: 'text', text: '{"answers":[{"id":"q","selected":["是"]}]}' }],
  })
  const hits = notifiesFor('PTC-SETTLE')
  check('B1 start+settle yields exactly one notify (no late re-send)', hits.length === 1, `got ${hits.length}`)
}

// ── C. ordinary tool/call path still notifies ───────────────────────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  const s = makeSession('NORMAL')
  emitEvent(ctx, s, TC, { callId: 'call-C1', name: 'ask_user_question', arguments: '{"questions":[{"question":"继续吗？"}]}' })
  const hits = notifiesFor('NORMAL')
  check('C1 tool/call question still produces one notify', hits.length === 1, `got ${hits.length}`)
}

// ── D. different sessions each notify (dedupe is per session) ────────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  const s1 = makeSession('DIFF-1')
  const s2 = makeSession('DIFF-2')
  emitEvent(ctx, s1, PT, { rootCallId: 'r', parentCallId: 'p', subCallId: 'sub-D1', name: 'ask_user_question', arguments: { questions: [{ question: 'A?' }] } })
  emitEvent(ctx, s2, PT, { rootCallId: 'r', parentCallId: 'p', subCallId: 'sub-D2', name: 'ask_user_question', arguments: { questions: [{ question: 'B?' }] } })
  check('D1 session one notified', notifiesFor('DIFF-1').length === 1, `got ${notifiesFor('DIFF-1').length}`)
  check('D2 session two notified', notifiesFor('DIFF-2').length === 1, `got ${notifiesFor('DIFF-2').length}`)
}

// ── E. duplicate events (same call id) notify once, cooldown disabled ────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  const sP = makeSession('DUP-PTC')
  const args = { questions: [{ question: '重复？' }] }
  for (let i = 0; i < 3; i += 1) {
    emitEvent(ctx, sP, PT, { rootCallId: 'r', parentCallId: 'p', subCallId: 'sub-E1', name: 'ask_user_question', arguments: args })
  }
  check('E1 repeated PTC start (same subCallId) notifies once', notifiesFor('DUP-PTC').length === 1, `got ${notifiesFor('DUP-PTC').length}`)

  const sN = makeSession('DUP-CALL')
  for (let i = 0; i < 2; i += 1) {
    emitEvent(ctx, sN, TC, { callId: 'call-E2', name: 'ask_user_question', arguments: '{"questions":[{"question":"重复？"}]}' })
  }
  check('E2 repeated tool/call (same callId) notifies once', notifiesFor('DUP-CALL').length === 1, `got ${notifiesFor('DUP-CALL').length}`)
}

// ── F. notifyQuestions:false switch still suppresses both paths ──────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0, notifyQuestions: false })
  const s = makeSession('OFF')
  emitEvent(ctx, s, PT, { rootCallId: 'r', parentCallId: 'p', subCallId: 'sub-F1', name: 'ask_user_question', arguments: { questions: [{ question: 'x' }] } })
  emitEvent(ctx, s, TC, { callId: 'call-F2', name: 'ask_user_question', arguments: '{"questions":[{"question":"y"}]}' })
  check('F1 notifyQuestions:false suppresses PTC and native questions', notifiesFor('OFF').length === 0, `got ${notifiesFor('OFF').length}`)
}

// ── G. subagent sessions remain filtered ─────────────────────────────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  const s = makeSession('SUB', { origin: 'subagent' })
  emitEvent(ctx, s, PT, { rootCallId: 'r', parentCallId: 'p', subCallId: 'sub-G1', name: 'ask_user_question', arguments: { questions: [{ question: 'x' }] } })
  check('G1 subagent PTC question produces no notify', notifiesFor('SUB').length === 0, `got ${notifiesFor('SUB').length}`)
}

// ── H. non-question PTC tool is ignored ──────────────────────────────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  const s = makeSession('OTHER')
  emitEvent(ctx, s, PT, { rootCallId: 'r', parentCallId: 'p', subCallId: 'sub-H1', name: 'bash', arguments: { command: 'ls' } })
  check('H1 non-question PTC start produces no question notify', notifiesFor('OTHER').length === 0, `got ${notifiesFor('OTHER').length}`)
}

// ── I. approval wait still notifies ─────────────────────────────────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  const s = makeSession('APPROVE')
  emitEvent(ctx, s, 'approval/asked', { id: 'a1', toolName: 'bash', reason: 'needs permission' })
  check('I1 approval/asked still produces one approval notify', notifiesFor('APPROVE').length === 1, `got ${notifiesFor('APPROVE').length}`)
}

// ── J. run-finished notification still works ────────────────────────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  const s = makeSession('RUN')
  ctx.emit('agent/status', { agent: { session: s }, status: 'running' })
  emitEvent(ctx, s, 'turn/end', { reason: { kind: 'completed' } })
  ctx.emit('agent/status', { agent: { session: s }, status: 'idle' })
  check('J1 run finished still produces one completed notify', notifiesFor('RUN').length === 1, `got ${notifiesFor('RUN').length}`)
}

// ── K. re-apply must not stack listeners; one run → one notify ──────────────
{
  const ctx = createContext()
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  apply(ctx, { duration: 'long', minDurationSec: 0, alertCooldownSec: 0 })
  check('K1 re-apply keeps exactly one session/event handler', (ctx.handlers.get('session/event') ?? []).length === 1, `got ${(ctx.handlers.get('session/event') ?? []).length}`)
  check('K2 re-apply keeps exactly one agent/status handler', (ctx.handlers.get('agent/status') ?? []).length === 1, `got ${(ctx.handlers.get('agent/status') ?? []).length}`)
  const s = makeSession('REAPPLY')
  ctx.emit('agent/status', { agent: { session: s }, status: 'running' })
  emitEvent(ctx, s, 'turn/end', { reason: { kind: 'completed' } })
  ctx.emit('agent/status', { agent: { session: s }, status: 'idle' })
  check('K3 one finished run after re-apply → one notify', notifiesFor('REAPPLY').length === 1, `got ${notifiesFor('REAPPLY').length}`)
}

// ── L. enabled:false registers nothing ──────────────────────────────────────
{
  const ctx = createContext()
  apply(ctx, { enabled: false })
  check('L1 enabled:false registers no handlers', (ctx.handlers.get('agent/status') ?? []).length === 0, `got ${(ctx.handlers.get('agent/status') ?? []).length}`)
}

// ── M. isolation self-check ─────────────────────────────────────────────────
{
  const traces = realNotifierTraces()
  check('M1 isolation: real notifier never ran', traces === 0, `${traces} real notifier trace(s)`)
}

cleanupSandbox()

const failed = checks.filter((entry) => !entry.ok).length
console.log(`\n${checks.length} checks, ${failed} failed  (sandbox ${SANDBOX})`)
console.log(failed === 0 ? 'ALL CHECKS PASSED' : `${failed} CHECK(S) FAILED`)
process.exitCode = failed === 0 ? 0 : 1
