// Shared isolation harness for the plugin's JS regression tests.
//
// The plugin fires REAL Windows toasts: `notify()` spawns `lib/notify.ps1`,
// which shows a WinRT banner. A test must never be able to do that, and must
// never touch the user's real log or temp files. Earlier versions of these
// tests tried to suppress the spawn by breaking `SystemRoot`/`PATH`, which is
// fragile — Node itself can fail to start under a bogus SystemRoot, and any
// mistake leaks a real notification.
//
// So isolation here is structural, not environmental:
//
//   1. A private sandbox directory is created with `mkdtempSync`, and this
//      process's TEMP/TMP/TMPDIR point at it BEFORE the plugin is imported, so
//      every log line and payload file lands inside it (`notify.ps1` resolves
//      its log via `[System.IO.Path]::GetTempPath()`, fixed at process start).
//   2. The plugin is imported from a COPY: `lib/index.js` plus an inert
//      `notify.ps1` stub that just exits. The copy is what the module resolves
//      next to itself (`supportPath`), so the real notifier is never executed
//      even if the spawn succeeds — no real script, no toast.
//   3. Cleanup removes only the directory this module created.
//
// Nothing here deletes or reads a path outside the sandbox.

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REAL_LIB = path.join(HERE, '..', 'lib')

/** Private sandbox: log, payloads and the plugin copy all live here. */
export const SANDBOX = mkdtempSync(path.join(tmpdir(), 'dsh-notify-test-'))
export const LOG = path.join(SANDBOX, 'dsh-agent-notify.log')
const PLUGIN_DIR = path.join(SANDBOX, 'plugin')

// Point this process's temp at the sandbox before anything imports the plugin,
// so `notify()` writes its payload and log inside the sandbox.
process.env.TEMP = SANDBOX
process.env.TMP = SANDBOX
process.env.TMPDIR = SANDBOX

/**
 * Build the sandboxed plugin copy and import it.
 *
 * The copy holds the canonical `index.js` verbatim and an inert `notify.ps1`.
 * `supportPath()` resolves the notifier next to the module, so the stub is what
 * any spawn reaches; the real script is never invoked.
 */
export async function loadIsolatedPlugin() {
  mkdirSync(PLUGIN_DIR, { recursive: true })
  copyFileSync(path.join(REAL_LIB, 'index.js'), path.join(PLUGIN_DIR, 'index.js'))
  // Inert stand-in: exits immediately, shows nothing, writes nothing.
  writeFileSync(path.join(PLUGIN_DIR, 'notify.ps1'), 'exit 0\r\n', 'utf8')
  const moduleUrl = new URL(`file:///${path.join(PLUGIN_DIR, 'index.js').replace(/\\/g, '/')}`)
  return import(moduleUrl.href)
}

/**
 * Remove only the sandbox this module created.
 *
 * A spawned stub can still be exiting when the test finishes, and Windows keeps
 * a directory locked for a moment while a process holds a handle inside it, so
 * removal can fail with EPERM/EACCES briefly. Retry with a short delay, then give
 * up silently: leaving one uniquely-named temp directory behind is harmless,
 * whereas throwing here would mask an otherwise passing run.
 *
 * @returns true when the sandbox is gone.
 */
export function cleanupSandbox() {
  // A stub that was just spawned needs a moment to exit; wait before the first
  // attempt so the common case succeeds on the first try.
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  for (let attempt = 0; attempt < 15; attempt += 1) {
    pause()
    try {
      rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 })
      return true
    } catch {
      // Still held by an exiting stub; try again.
    }
  }
  console.log(`[isolation] sandbox left in place: ${SANDBOX}`)
  return false
}

/** Read the sandbox log as lines (empty when nothing was written yet). */
export function logLines() {
  try {
    return readFileSync(LOG, 'utf8').split('\n')
  } catch {
    return []
  }
}

/**
 * Count real notifier traces. The inert stub cannot produce these, so a
 * non-zero count proves the REAL `notify.ps1` ran — the exact failure this
 * harness exists to prevent.
 */
export function realNotifierTraces() {
  return logLines().filter((line) => line.includes('[notify.ps1]') || line.includes('toast shown')).length
}
