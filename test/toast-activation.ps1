# Isolated PowerShell tests for the toast activation contract and card safety.
#
# Nothing here shows a notification, touches the desktop, or writes the real
# log: notify.ps1 is loaded with -LibraryOnly (functions only) and card.ps1 is
# only ever parsed, never run. Run with pwsh 7:
#
#   pwsh -NoProfile -File test/toast-activation.ps1
#
# Why activationType matters: a toast only performs a protocol activation when
# the <toast> root carries BOTH `launch` and `activationType="protocol"`.
# `launch` alone is handed to the app's own foreground activation, which an
# unpackaged app never receives, so the click does nothing.
# https://learn.microsoft.com/en-us/windows/apps/design/shell/tiles-and-notifications/toast-schema
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$notify = Join-Path $repo 'lib\notify.ps1'
$card = Join-Path $repo 'lib\card.ps1'
foreach ($file in @($notify, $card)) {
  if (-not (Test-Path -LiteralPath $file)) { throw "missing $file" }
}

# Point the log at a sandbox file so nothing this test does can reach the user's
# own %TEMP%\dsh-agent-notify.log.
$sandbox = Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-notify-activation-{0}" -f [guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Path $sandbox -Force | Out-Null
$originalLog = $env:DSH_AGENT_NOTIFY_LOG
$env:DSH_AGENT_NOTIFY_LOG = Join-Path $sandbox 'dsh-agent-notify.log'

$results = New-Object System.Collections.Generic.List[object]
function Check([string]$name, [bool]$ok, [string]$detail = '') {
  $results.Add([pscustomobject]@{ Name = $name; Ok = $ok; Detail = $detail })
  $suffix = if ($detail -ne '') { " [$detail]" } else { '' }
  Write-Output ("{0}  {1}{2}" -f $(if ($ok) { 'PASS' } else { 'FAIL' }), $name, $suffix)
}

# Build the same ToastText02-shaped document the notifier uses, as plain XML so
# the exact attributes can be asserted without WinRT.
function New-ToastDocument {
  $xml = New-Object System.Xml.XmlDocument
  $xml.LoadXml(@'
<toast><visual><binding template="ToastText02"><text id="1">标题</text><text id="2">正文</text></binding></visual></toast>
'@)
  return $xml
}

try {
  . $notify -LibraryOnly

  # ── 1. Default dsh://open carries launch AND activationType=protocol ───────
  $doc = New-ToastDocument
  $null = Set-ToastActivationAttributes -Root $doc.DocumentElement -Launch 'dsh://open'
  $root = $doc.DocumentElement
  Check 'default dsh://open sets launch' ($root.GetAttribute('launch') -eq 'dsh://open') $root.GetAttribute('launch')
  Check 'default dsh://open sets activationType=protocol' `
    ($root.GetAttribute('activationType') -eq 'protocol') $root.GetAttribute('activationType')
  Check 'the two attributes live on the <toast> root' `
    ($doc.SelectSingleNode('/toast/@launch') -ne $null -and $doc.SelectSingleNode('/toast/@activationType') -ne $null) ''

  # An empty launch must add neither attribute (shortcut activation path).
  $empty = New-ToastDocument
  $null = Set-ToastActivationAttributes -Root $empty.DocumentElement -Launch ''
  Check 'empty launch adds no launch attribute' (-not $empty.DocumentElement.HasAttribute('launch')) ''
  Check 'empty launch adds no activationType attribute' (-not $empty.DocumentElement.HasAttribute('activationType')) ''

  # ── 2. A plain explicit launch stays compatible ────────────────────────────
  # A non-URI launch is an app-defined argument string: it keeps the default
  # foreground activation, so forcing activationType=protocol would break it.
  $plain = New-ToastDocument
  $null = Set-ToastActivationAttributes -Root $plain.DocumentElement -Launch 'view=session'
  Check 'plain launch is preserved verbatim' ($plain.DocumentElement.GetAttribute('launch') -eq 'view=session') $plain.DocumentElement.GetAttribute('launch')
  Check 'plain launch gets no activationType (keeps foreground default)' `
    (-not $plain.DocumentElement.HasAttribute('activationType')) $plain.DocumentElement.GetAttribute('activationType')

  # Any other protocol target is a URI too, so it also needs the attribute.
  $other = New-ToastDocument
  $null = Set-ToastActivationAttributes -Root $other.DocumentElement -Launch 'https://example.invalid/x'
  Check 'any protocol URI launch gets activationType=protocol' `
    ($other.DocumentElement.GetAttribute('activationType') -eq 'protocol') $other.DocumentElement.GetAttribute('activationType')

  # The attribute set is computed, not hardcoded per call site.
  $attrs = Get-ToastActivationAttributes -Launch 'dsh://open'
  Check 'attribute helper returns exactly launch + activationType' `
    ($attrs.Count -eq 2 -and $attrs['launch'] -eq 'dsh://open' -and $attrs['activationType'] -eq 'protocol') `
    (($attrs.Keys | ForEach-Object { "$_=$($attrs[$_])" }) -join ', ')

  # ── 3. Protocol handler must match DSH strictly ────────────────────────────
  $fakeDir = Join-Path $sandbox 'fake'
  New-Item -ItemType Directory -Path $fakeDir -Force | Out-Null
  # Exists, but is not the app: a loose -match 'DeepSeek' would wrongly accept it.
  $imposter = Join-Path $fakeDir 'DeepSeekMiner.exe'
  [System.IO.File]::WriteAllText($imposter, 'not really a harness')
  Check 'a file merely containing "DeepSeek" is not accepted' (-not (Test-DshExecutablePath -Path $imposter)) $imposter

  $realName = Join-Path $fakeDir 'DeepSeek Harness.exe'
  [System.IO.File]::WriteAllText($realName, 'stub')
  Check 'the exact app file name is accepted' (Test-DshExecutablePath -Path $realName) $realName

  Check 'a missing path is not accepted' (-not (Test-DshExecutablePath -Path (Join-Path $fakeDir 'nope.exe'))) ''
  Check 'an empty path is not accepted' (-not (Test-DshExecutablePath -Path '')) ''
  Check 'a directory is not accepted' (-not (Test-DshExecutablePath -Path $fakeDir)) $fakeDir

  # The live registration on this machine, reported but not required.
  $protocol = Get-DshProtocolInfo
  Write-Output ("INFO  dsh protocol: registered={0} valid={1} exe={2}" -f $protocol.Registered, $protocol.Valid, $protocol.ExePath)
  if ($protocol.Registered) {
    $expected = Test-DshExecutablePath -Path $protocol.ExePath
    Check 'live registration is valid only when it is the exact app' ($protocol.Valid -eq $expected) "valid=$($protocol.Valid)"
  }

  # ── 4. card.ps1 never starts an arbitrary launch as an executable ──────────
  $cardText = Get-Content -LiteralPath $card -Raw -Encoding UTF8
  Check 'card.ps1 still exposes a Launch parameter' ($cardText -match '\[string\]\$Launch') ''
  Check 'card.ps1 only accepts a dsh:// protocol URI' `
    ($cardText -match "\^\(\[A-Za-z\]\[A-Za-z0-9\+\.-\]\*\)://" -and $cardText -match "-ieq 'dsh'") ''
  Check 'card.ps1 ignores a non-protocol launch instead of starting it' `
    ($cardText -match 'activate ignored non-protocol launch') ''
  Check 'card.ps1 validates the handler by exact file name' `
    ($cardText -match "Equals\(\`$leaf, 'DeepSeek Harness'") ''
  Check 'card.ps1 no longer matches DeepSeek loosely' `
    (-not ($cardText -match "GetFileNameWithoutExtension\(\`$exe\) -match 'DeepSeek'")) ''
  Check 'card.ps1 resolves its own target rather than trusting Launch' `
    ($cardText -match 'Test-DshProtocolHandler') ''

  # ── 5. Both scripts parse; notify.ps1 sets the attribute from one helper ───
  $notifyText = Get-Content -LiteralPath $notify -Raw -Encoding UTF8
  Check 'notify.ps1 applies activation through the helper' `
    ($notifyText -match 'Set-ToastActivationAttributes -Root \$root') ''
  Check 'notify.ps1 no longer sets a bare launch attribute' `
    (-not ($notifyText -match "\`$root\.SetAttribute\('launch'")) ''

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
