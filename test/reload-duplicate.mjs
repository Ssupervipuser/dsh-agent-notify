// Regression test: a config reload that REBUILDS the plugin context must not
// leave the previous listener set alive.
//
// Before the fix `apply` only consulted a WeakMap keyed by the context object,
// so a reload that handed in a fresh context disposed nothing: the old
// `session/event` + `agent/status` listeners kept running and one finished run
// delivered one toast per surviving activation — the reported duplicate toasts.
//
// Isolation: `test/isolation.mjs` points this process's TEMP at a private
// sandbox and imports the plugin from a copy whose `notify.ps1` is an inert
// stub, so nothing can reach the desktop and the user's real log is never read,
// truncated or written. The final check proves that held.
//
// Run: node test/reload-duplicate.mjs
import { cleanupSandbox, loadIsolatedPlugin, logLines, realNotifierTraces, SANDBOX } from './isolation.mjs'

const { apply } = await loadIsolatedPlugin()

/** Minimal Cordis context: real on/off semantics plus effect disposal. */
function createContext(fiber) {
  const handlers = new Map()
  const effects = []
  return {
    handlers,
    effects,
    // Cordis injects `fiber` into every plugin context (`parent.extend({ fiber })`).
    fiber,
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
    disposeFiber() {
      for (const dispose of effects.splice(0)) dispose()
    },
    logger: { warn: (message) => console.log('[logger.warn]', message) },
  }
}

/** One session with a stable id and a title the log can be filtered by. */
function makeSession(id, title) {
  return {
    id,
    header: { id, cwd: 'C:\\tmp' },
    snapshotEvents: () => [{ type: 'session/title', data: { title } }],
  }
}

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok || detail === undefined ? '' : `  <- ${detail}`}`)
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Replay one finished run through one context's live handlers. */
function finishRun(ctx, session) {
  ctx.emit('agent/status', { agent: { session }, status: 'running' })
  ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent: { session }, status: 'idle' })
}

/**
 * Notifications this test produced for one marker. `notify()` logs its summary
 * line whether or not the spawn succeeds, so the count is independent of the
 * inert stub.
 */
function notifiesFor(marker) {
  return logLines().filter((line) => line.includes('notify kind=') && line.includes(marker))
}

// 1. Same context re-applied: still exactly one listener set (original guard).
{
  const ctx = createContext({ uid: `u-${Date.now()}-1` })
  apply(ctx, {})
  apply(ctx, {})
  apply(ctx, {})
  check('same ctx: one session/event handler', (ctx.handlers.get('session/event') ?? []).length === 1,
    `got ${(ctx.handlers.get('session/event') ?? []).length}`)
  check('same ctx: one agent/status handler', (ctx.handlers.get('agent/status') ?? []).length === 1,
    `got ${(ctx.handlers.get('agent/status') ?? []).length}`)
}

// 2. THE REGRESSION: a reload rebuilds the context for the SAME fiber. The old
//    context is still alive (a live fiber), so its listeners must be torn down
//    by the new apply — otherwise one run notifies once per activation.
{
  const marker = `重载重复 ${Date.now()}`
  const session = makeSession('session-reload', marker)
  const fiber = { uid: 1 }
  const oldCtx = createContext(fiber)
  apply(oldCtx, {})
  check('reload: old ctx installed listeners', (oldCtx.handlers.get('session/event') ?? []).length === 1)

  const newCtx = createContext(fiber)
  apply(newCtx, {})
  check('reload: old ctx listeners were removed', (oldCtx.handlers.get('session/event') ?? []).length === 0,
    `got ${(oldCtx.handlers.get('session/event') ?? []).length}`)
  check('reload: old ctx status listener was removed', (oldCtx.handlers.get('agent/status') ?? []).length === 0,
    `got ${(oldCtx.handlers.get('agent/status') ?? []).length}`)
  check('reload: new ctx has exactly one listener set', (newCtx.handlers.get('session/event') ?? []).length === 1)

  // Fire the same run at both: only the new context may answer.
  finishRun(oldCtx, session)
  finishRun(newCtx, session)
  await wait(2500)
  const hits = notifiesFor(marker)
  check('reload: one finished run produced exactly one notification', hits.length === 1, `got ${hits.length}`)
}

// 2b. A DIFFERENT fiber running the plugin must NOT be silenced. Cordis keeps
//     "every live fiber of this plugin (one per ctx.plugin() call)", so two
//     fibers can serve side by side; a reload in one may not disarm the other.
{
  const markerA = `独立甲 ${Date.now()}`
  const markerB = `独立乙 ${Date.now()}`
  const ctxA = createContext({ uid: 101 })
  apply(ctxA, {})
  const ctxB = createContext({ uid: 102 })
  apply(ctxB, {})

  check('two fibers: first keeps its listeners', (ctxA.handlers.get('session/event') ?? []).length === 1,
    `got ${(ctxA.handlers.get('session/event') ?? []).length}`)
  check('two fibers: second keeps its listeners', (ctxB.handlers.get('session/event') ?? []).length === 1,
    `got ${(ctxB.handlers.get('session/event') ?? []).length}`)

  finishRun(ctxA, makeSession('fiber-a', markerA))
  finishRun(ctxB, makeSession('fiber-b', markerB))
  await wait(2500)
  check('two fibers: first fiber still notifies', notifiesFor(markerA).length === 1, `got ${notifiesFor(markerA).length}`)
  check('two fibers: second fiber still notifies', notifiesFor(markerB).length === 1, `got ${notifiesFor(markerB).length}`)
}

// 3. Repeated reloads (three rebuilt contexts of ONE fiber) still converge to one.
{
  const marker = `连续重载 ${Date.now()}`
  const session = makeSession('session-reload3', marker)
  const fiber = { uid: 2 }
  const ctxs = [createContext(fiber), createContext(fiber), createContext(fiber)]
  for (const ctx of ctxs) apply(ctx, {})
  check('3 reloads: only the last ctx holds listeners',
    ctxs.slice(0, 2).every((c) => (c.handlers.get('session/event') ?? []).length === 0)
    && (ctxs[2].handlers.get('session/event') ?? []).length === 1)

  for (const ctx of ctxs) finishRun(ctx, session)
  await wait(2500)
  check('3 reloads: one finished run produced exactly one notification', notifiesFor(marker).length === 1,
    `got ${notifiesFor(marker).length}`)
}

// 4. Distinct sessions and distinct quick runs still each notify (no over-merge).
{
  const stamp = Date.now()
  const a = makeSession('session-a', `并行甲 ${stamp}`)
  const b = makeSession('session-b', `并行乙 ${stamp}`)
  const ctx = createContext({ uid: `u-${Date.now()}-1` })
  apply(ctx, {})

  finishRun(ctx, a)
  finishRun(ctx, b)
  await wait(2500)
  check('two sessions each notified',
    notifiesFor(`并行甲 ${stamp}`).length === 1 && notifiesFor(`并行乙 ${stamp}`).length === 1,
    `got ${notifiesFor(`并行甲 ${stamp}`).length}/${notifiesFor(`并行乙 ${stamp}`).length}`)

  // Two consecutive runs in the SAME session are two runs, not a duplicate.
  finishRun(ctx, a)
  await wait(2500)
  check('a later run in the same session notifies again', notifiesFor(`并行甲 ${stamp}`).length === 2,
    `got ${notifiesFor(`并行甲 ${stamp}`).length}`)
}

// 5. Disposal after a reload still works, and a later apply re-arms the plugin.
{
  const ctx = createContext({ uid: `u-${Date.now()}-1` })
  apply(ctx, {})
  ctx.disposeFiber()
  check('fiber disposal removed session/event handlers', (ctx.handlers.get('session/event') ?? []).length === 0)

  const again = createContext({ uid: `again-${Date.now()}` })
  apply(again, {})
  check('re-apply after disposal registers one handler', (again.handlers.get('agent/status') ?? []).length === 1)
}

// 6. `enabled: false` on the same fiber leaves nothing registered and kills the
//    previous set (turning the row off must disarm the listeners it installed).
{
  const fiber = { uid: `toggle-${Date.now()}` }
  const live = createContext(fiber)
  apply(live, {})
  check('enabled:false: previous set was installed', (live.handlers.get('agent/status') ?? []).length === 1)

  const off = createContext(fiber)
  apply(off, { enabled: false })
  check('enabled:false registers nothing', (off.handlers.get('agent/status') ?? []).length === 0)
  check('enabled:false also drops the previous set', (live.handlers.get('agent/status') ?? []).length === 0)
}

// 7. Subagent sessions stay silent.
{
  const ctx = createContext({ uid: `u-${Date.now()}-1` })
  apply(ctx, {})
  const child = {
    id: 'session-child',
    header: { id: 'session-child', cwd: 'C:\\tmp', origin: 'subagent' },
    snapshotEvents: () => [],
  }
  finishRun(ctx, child)
  await wait(1200)
  check('subagent session produced no notification', notifiesFor('session-child').length === 0,
    `got ${notifiesFor('session-child').length}`)
}

// 8. Isolation self-check: the real notifier must never have run.
{
  const traces = realNotifierTraces()
  check('isolation: real notifier never ran', traces === 0, `${traces} real notifier trace(s)`)
}

cleanupSandbox()

const failed = checks.filter((entry) => !entry.ok).length
console.log(`\n${checks.length} checks, ${failed} failed  (sandbox ${SANDBOX})`)
console.log(failed === 0 ? 'ALL CHECKS PASSED' : `${failed} CHECK(S) FAILED`)
process.exitCode = failed === 0 ? 0 : 1
