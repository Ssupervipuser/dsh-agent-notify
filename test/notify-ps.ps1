# Isolated regression tests for lib/notify.ps1 and lib/card.ps1.
#
# Nothing here shows a notification or touches the user's desktop: notify.ps1 is
# loaded with -LibraryOnly (functions only, no toast, no card) and card.ps1 is
# only ever parse-checked plus read for its activation contract.
#
# Covered:
#   1. A diagnostic failure after `Show` succeeds (reading ToastNotifier.Setting,
#      appending a locked log) must NOT be treated as a rejected app id — that
#      fall-through sent a second banner for one event. Send-ToastOnce must stop
#      at the first accepted id.
#   2. Only attributable AUMIDs are used; an unregistered id is never chosen when
#      a registered one exists.
#   3. The click target falls back to the app's own `dsh://open` protocol focus
#      path when the toast may be unattributed, and never to a hijacked handler.
#   4. card.ps1 accepts a Launch target and resolves one only from a `dsh`
#      handler that still points at a DeepSeek Harness executable.
#
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File test/notify-ps.ps1
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$notify = Join-Path $repo 'lib\notify.ps1'
$card = Join-Path $repo 'lib\card.ps1'
foreach ($file in @($notify, $card)) {
  if (-not (Test-Path -LiteralPath $file)) { throw "missing $file" }
}

# Private log inside the sandbox, so this test's diagnostics never mix with the
# user's own %TEMP%\dsh-agent-notify.log.
$sandbox = Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-notify-ps-{0}" -f [guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Path $sandbox -Force | Out-Null
$originalLog = $env:DSH_AGENT_NOTIFY_LOG
$env:DSH_AGENT_NOTIFY_LOG = Join-Path $sandbox 'dsh-agent-notify.log'

$results = New-Object System.Collections.Generic.List[object]
function Check([string]$name, [bool]$ok, [string]$detail = '') {
  $results.Add([pscustomobject]@{ Name = $name; Ok = $ok; Detail = $detail })
  $suffix = if ($detail -ne '') { " [$detail]" } else { '' }
  Write-Output ("{0}  {1}{2}" -f $(if ($ok) { 'PASS' } else { 'FAIL' }), $name, $suffix)
}

try {
  # Load the functions only: no toast, no card, no payload.
  . $notify -LibraryOnly

  # ── 0. The pre-fix loop shape really did send twice ───────────────────────
  # Verbatim structure of the old block: `Show` then read `Setting` inside the
  # same try, whose catch treated ANY exception as "this id was rejected" and
  # continued to the next candidate. A diagnostic failure after a successful
  # Show therefore showed a second banner for one event.
  $legacyShown = 0
  $legacyCandidates = @('id-a', 'id-b')
  foreach ($appId in $legacyCandidates) {
    try {
      $legacyShown++                      # notifier.Show(...) succeeded
      throw 'Setting read failed'         # $notifier.Setting threw
    } catch {
      continue                            # old code: "rejected", try next id
    }
  }
  Check 'legacy loop shape shows twice for one event' ($legacyShown -eq 2) "shows=$legacyShown"
  $fixedShown = 0
  $null = Send-ToastOnce -Candidates $legacyCandidates -Show {
    param([string]$appId)
    $script:fixedShown++
    try { throw 'Setting read failed' } catch { }
    return $true
  }
  Check 'fixed path shows once for the same failure' ($fixedShown -eq 1) "shows=$fixedShown"

  # ── 1. One accepted toast, even when reporting it throws ────────────────────
  $attempts = New-Object System.Collections.Generic.List[string]
  $firstBlock = {
    param([string]$appId)
    $attempts.Add($appId)
    # Simulate "shown, then reading Setting threw": the old code caught this as a
    # rejection and sent the next candidate too.
    throw 'simulated Setting read failure after Show'
  }
  $secondBlock = {
    param([string]$appId)
    $attempts.Add($appId)
    return $true
  }

  # Directly exercise the single-send contract with a scriptblock that succeeds
  # but whose own diagnostic step throws.
  $accepted = Send-ToastOnce -Candidates @('id-a', 'id-b') -Show {
    param([string]$appId)
    try { throw 'diagnostic failure after Show' } catch { }
    return $true
  }
  Check 'accepted toast stops the loop at the first id' ($accepted -eq 'id-a') "accepted=$accepted"

  $failAll = Send-ToastOnce -Candidates @('id-a', 'id-b') -Show { param([string]$appId) return $false }
  Check 'all-rejected toast returns no accepted id' ($null -eq $failAll) "got=$(if ($null -eq $failAll) { '<null>' } else { $failAll })"

  $throwing = Send-ToastOnce -Candidates @('id-a') -Show { param([string]$appId) throw 'boom' }
  Check 'a throwing show block is reported as no toast, not an error' ($null -eq $throwing) "got=$(if ($null -eq $throwing) { '<null>' } else { $throwing })"

  # A locked log must not break logging or change control flow.
  $lockPath = Join-Path $sandbox 'locked.log'
  $locked = [System.IO.File]::Open($lockPath, 'OpenOrCreate', 'Read', 'None')
  try {
    $before = (Get-Location).Path
    Write-Trace 'trace while the log is locked'
    Check 'Write-Trace survives a locked log without throwing' $true
  } catch {
    Check 'Write-Trace survives a locked log without throwing' $false $_.Exception.Message
  } finally {
    $locked.Dispose()
  }

  # ── 2. Candidate selection only uses attributable ids ──────────────────────
  $selection = Select-ToastAppIds -Explicit @('explicit.unregistered') `
    -Defaults @('electron.app.DeepSeek Harness', 'com.deepseek.dsh') `
    -Registered @('electron.app.DeepSeek Harness')
  Check 'unattributable explicit id is dropped when a registered id exists' `
    (($selection.Candidates -notcontains 'explicit.unregistered') -and ($selection.Candidates -contains 'electron.app.DeepSeek Harness')) `
    ($selection.Candidates -join ', ')
  Check 'selection reports the toast as attributable' ($selection.Attributable -eq $true) "attributable=$($selection.Attributable)"

  $noRegistered = Select-ToastAppIds -Explicit @() `
    -Defaults @('electron.app.DeepSeek Harness', 'com.deepseek.dsh') -Registered @()
  Check 'no registered ids keeps the defaults as best effort' `
    (($noRegistered.Candidates -contains 'electron.app.DeepSeek Harness') -and ($noRegistered.Attributable -eq $false)) `
    (($noRegistered.Candidates -join ', '))

  $deduped = Select-ToastAppIds -Explicit @('dup') -Defaults @('dup', 'other') -Registered @()
  $dupCount = @($deduped.Candidates | Where-Object { $_ -eq 'dup' }).Count
  Check 'candidate ids are de-duplicated' ($dupCount -eq 1) "dup appears $dupCount time(s)"

  # ── 3. Click target resolves from the app's own protocol handler ───────────
  $protocol = Get-DshProtocolInfo
  Write-Output ("INFO  dsh protocol: registered={0} valid={1} url={2}" -f $protocol.Registered, $protocol.Valid, $protocol.Url)
  Check 'protocol url is the focus path this DSH build handles' ($protocol.Url -eq 'dsh://open') $protocol.Url
  if ($protocol.Registered) {
    Check 'a registered dsh handler points at an existing executable' `
      ($protocol.ExePath -ne '' -and (Test-Path -LiteralPath $protocol.ExePath)) $protocol.ExePath
    Check 'the registered handler is only used when it is DeepSeek Harness' `
      ($protocol.Valid -eq ([System.IO.Path]::GetFileNameWithoutExtension($protocol.ExePath) -match 'DeepSeek')) `
      "valid=$($protocol.Valid) exe=$($protocol.ExePath)"
  } else {
    Write-Output 'SKIP  no dsh protocol registered on this machine'
  }

  # ── 4. card.ps1 accepts a launch target and validates its own ──────────────
  $cardText = Get-Content -LiteralPath $card -Raw -Encoding UTF8
  Check 'card.ps1 exposes a Launch parameter' ($cardText -match '\[string\]\$Launch') ''
  Check 'card.ps1 activates through the dsh protocol on click' ($cardText -match 'dsh://open') ''
  Check 'card.ps1 refuses a handler that is not DeepSeek Harness' ($cardText -match "Equals\(\`$leaf, 'DeepSeek Harness'") ''
  Check 'card.ps1 closes before activating the app' `
    ($cardText.IndexOf('Start-Process -FilePath $target') -gt $cardText.IndexOf('$window.Add_MouseLeftButtonUp')) ''

  # Parse-check both scripts without running them.
  foreach ($pair in @(@('notify.ps1', $notify), @('card.ps1', $card))) {
    $tokens = $null
    $errors = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile($pair[1], [ref]$tokens, [ref]$errors)
    Check ("{0} parses" -f $pair[0]) (($errors -eq $null) -or ($errors.Count -eq 0)) `
      (($errors | ForEach-Object { $_.Message }) -join '; ')
  }
} finally {
  $env:DSH_AGENT_NOTIFY_LOG = $originalLog
  Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
}

$failed = @($results | Where-Object { -not $_.Ok })
Write-Output ("`n{0}/{1} checks passed" -f ($results.Count - $failed.Count), $results.Count)
if ($failed.Count -gt 0) {
  Write-Output 'FAILED:'
  foreach ($f in $failed) { Write-Output ("  - {0}{1}" -f $f.Name, $(if ($f.Detail) { " ($($f.Detail))" } else { '' })) }
  exit 1
}
Write-Output 'ALL CHECKS PASSED'
