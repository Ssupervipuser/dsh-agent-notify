# dsh-agent-notify — real Windows notification entry point.
#
# Sends a genuine WinRT toast (Windows Action Center + banner) for a finished or
# blocked agent run. The payload travels through a UTF-8 JSON file, never through
# command-line arguments or the console codepage, so CJK titles/bodies arrive
# intact.
#
# Identity: a toast is only attributed (app name + icon + click target) when its
# AppUserModelID is registered by a Start Menu shortcut. The id is therefore
# discovered from the running app's own shortcut instead of being hardcoded;
# `com.deepseek.dsh` and other stale ids are gone, because sending to an
# unregistered id silently yields a banner titled with the raw id, no icon, and a
# click that activates nothing.
#
# Click: an unpackaged toast activates whatever `launch` names, else the Start
# Menu shortcut that owns its AUMID. The shortcut activation only exists while
# that shortcut is present and its target is still the app, so the click is
# unreliable exactly when AUMID discovery failed. When the app's own `dsh`
# protocol handler is registered and points at the DeepSeek Harness executable,
# this script therefore defaults `launch` to `dsh://open` — the app's own
# single-instance focus path — which keeps working for an unattributed toast.
# An explicit `launch` in the payload always wins.
#
# Fallback: if no toast API or no registered id is available, the bundled native
# card (card.ps1) is shown instead — still a desktop notification, never a popup.
#
# One toast per notification: showing the toast and *reporting* it are separate.
# A failure while reading `ToastNotifier.Setting` or while appending to the log
# must never look like a rejected app id and must never make the loop try the
# next candidate — that produced a second banner for the same event whenever the
# log file was briefly locked.
#
# Any failure exits quietly: a finished run must never surface a script error.
param(
  [string]$PayloadPath = '',
  # Define the functions below and stop. Lets test/ dot-source this script to
  # exercise the selection and single-send logic without showing a notification.
  [switch]$LibraryOnly
)

function Get-LogPath {
  # `DSH_AGENT_NOTIFY_LOG` lets a test keep its diagnostics out of the user's log;
  # [System.IO.Path]::GetTempPath() is fixed when the process starts, so a test
  # cannot redirect it by assigning $env:TEMP in-process.
  if ($env:DSH_AGENT_NOTIFY_LOG) { return [string]$env:DSH_AGENT_NOTIFY_LOG }
  return (Join-Path ([System.IO.Path]::GetTempPath()) 'dsh-agent-notify.log')
}

# Logging is diagnostics only: a locked or full log file must never change the
# control flow of a notification. Retry briefly, then give up silently.
function Write-Trace([string]$text) {
  $line = "{0:o} [notify.ps1] {1}" -f (Get-Date), $text
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    try {
      Add-Content -LiteralPath (Get-LogPath) -Value $line -Encoding UTF8 -ErrorAction Stop
      return
    } catch {
      Start-Sleep -Milliseconds 40
    }
  }
}

function Read-Payload([string]$path) {
  try {
    $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
    return ($raw | ConvertFrom-Json)
  } catch {
    Write-Trace ("payload read failed: {0}" -f $_.Exception.Message)
    return $null
  } finally {
    Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
  }
}

function Get-ForegroundTitle {
  try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class DshNotifyForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  public static string Title() {
    var sb = new StringBuilder(1024);
    GetWindowText(GetForegroundWindow(), sb, sb.Capacity);
    return sb.ToString();
  }
}
'@ -ErrorAction SilentlyContinue
    return [DshNotifyForeground]::Title()
  } catch {
    return ''
  }
}

<#
  Read the app's own `dsh` protocol registration.

  Windows launches the registered command with the URL as its only argument, so
  `dsh://open` reaches the running app as a second instance and its single-instance
  handler focuses the existing window (this DSH build handles exactly
  `dsh://open` / `dsh://open/`; there is no session-level deep link).

  `Valid` is only true when the registered command points at an existing
  DeepSeek Harness executable, so a hijacked or stale handler can never make the
  click start an unrelated program.
#>
function Get-DshProtocolInfo {
  $info = [pscustomobject]@{
    Registered = $false
    Command    = ''
    ExePath    = ''
    Url        = 'dsh://open'
    Valid      = $false
  }
  try {
    $base = 'HKCU:\Software\Classes\dsh'
    if (-not (Test-Path -LiteralPath $base)) { return $info }
    $info.Registered = $true
    $command = ''
    try {
      $command = [string](Get-ItemProperty -Path "$base\shell\open\command" -ErrorAction Stop).'(default)'
    } catch { }
    $info.Command = $command
    if ($command -match '^\s*"([^"]+)"') { $info.ExePath = $Matches[1] }
    elseif ($command -match '^\s*(\S+)') { $info.ExePath = $Matches[1] }
    if (Test-DshExecutablePath -Path $info.ExePath) { $info.Valid = $true }
  } catch { }
  return $info
}

<#
  Strictly decide whether one path is the DeepSeek Harness executable.

  A loose `-match 'DeepSeek'` on the file name accepts any program that merely
  contains the word (C:\tools\DeepSeekMiner.exe), which would let a stale or
  hijacked protocol registration launch something unrelated. Only the app's own
  executable name, in a file that exists, qualifies.
#>
function Test-DshExecutablePath {
  param([string]$Path = '')
  if ($Path -eq '') { return $false }
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $leaf = [System.IO.Path]::GetFileNameWithoutExtension($Path)
    return [string]::Equals($leaf, 'DeepSeek Harness', [System.StringComparison]::OrdinalIgnoreCase)
  } catch {
    return $false
  }
}

<#
  Attributes a toast's <toast> root needs for one click target.

  Windows only performs a protocol activation when the root carries BOTH
  `launch` and `activationType="protocol"`; `launch` alone is passed to the app's
  own (foreground) activation, which an unpackaged app never receives — the click
  then does nothing. A non-URI `launch` is an app-defined argument string, so it
  keeps the default foreground activation and gets no `activationType`.

  https://learn.microsoft.com/en-us/windows/apps/design/shell/tiles-and-notifications/toast-schema
  (`ActivationType`: "Specifies what activation type will be used when the user
  clicks the body of this Toast"; Protocol = "Launch a different app using
  protocol activation".)
#>
function Get-ToastActivationAttributes {
  param([string]$Launch = '')
  $attributes = [ordered]@{}
  if ($Launch -eq '') { return $attributes }
  $attributes['launch'] = $Launch
  if ($Launch -match '^[A-Za-z][A-Za-z0-9+.-]*://') { $attributes['activationType'] = 'protocol' }
  return $attributes
}

<#
  Apply Get-ToastActivationAttributes to a <toast> root element.

  Works with both the WinRT IXmlNode the notifier uses and a plain
  System.Xml.XmlDocument root, so tests can assert the exact XML without WinRT.
#>
function Set-ToastActivationAttributes {
  param(
    [Parameter(Mandatory = $true)]$Root,
    [string]$Launch = ''
  )
  $attributes = Get-ToastActivationAttributes -Launch $Launch
  foreach ($name in $attributes.Keys) {
    $null = $Root.SetAttribute($name, [string]$attributes[$name])
  }
  return $attributes
}

<#
  Discover AppUserModelIDs that Windows can actually attribute.

  A toast's identity comes from a Start Menu shortcut whose System.AppUserModel.ID
  is set; without it CreateToastNotifier still succeeds but Windows renders the
  raw id as the app name, drops the icon, and gives the click no target. Only ids
  that a Start Menu shortcut registers are returned, so the caller never sends to
  an id that would look broken.
#>
function Get-RegisteredAppIds {
  $found = New-Object System.Collections.Generic.List[string]
  $shell = $null
  try { $shell = New-Object -ComObject Shell.Application } catch { return $found }
  $roots = @(
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
    'C:\ProgramData\Microsoft\Windows\Start Menu\Programs'
  )
  foreach ($root in $roots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    $shortcuts = Get-ChildItem -LiteralPath $root -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue |
      Where-Object { $_.BaseName -match 'DeepSeek|(?<![a-z])dsh(?![a-z])' }
    foreach ($shortcut in $shortcuts) {
      try {
        $folder = $shell.NameSpace($shortcut.DirectoryName)
        if ($null -eq $folder) { continue }
        $item = $folder.ParseName($shortcut.Name)
        if ($null -eq $item) { continue }
        $id = [string]$item.ExtendedProperty('System.AppUserModel.ID')
        if ($id -ne '' -and -not $found.Contains($id)) { $found.Add($id) }
      } catch { }
    }
  }
  return $found
}

<#
  Ordered, de-duplicated candidate AppUserModelIDs for one toast.

  Explicit config ids come first, then the built-in defaults, then every id a
  Start Menu shortcut registers. When at least one candidate is attributable the
  list is narrowed to those, so a toast is never sent to an id Windows would
  render unattributed. `Attributable` reports whether that narrowing happened.
#>
function Select-ToastAppIds {
  param(
    [string[]]$Explicit = @(),
    [string[]]$Defaults = @('electron.app.DeepSeek Harness', 'com.deepseek.dsh'),
    [string[]]$Registered = @()
  )
  $candidates = New-Object System.Collections.Generic.List[string]
  foreach ($group in @($Explicit, $Defaults, $Registered)) {
    foreach ($id in @($group)) {
      $text = [string]$id
      if ($text -ne '' -and -not $candidates.Contains($text)) { $candidates.Add($text) }
    }
  }
  $attributable = $false
  if ($Registered.Count -gt 0) {
    $filtered = New-Object System.Collections.Generic.List[string]
    foreach ($id in $candidates) {
      if ($Registered -contains $id) { $filtered.Add($id) }
    }
    if ($filtered.Count -gt 0) {
      $candidates = $filtered
      $attributable = $true
    }
  }
  return [pscustomobject]@{
    Candidates   = [string[]]$candidates.ToArray()
    Attributable = $attributable
  }
}

<#
  Show the toast at most once.

  `-Show` is called with one app id and returns $true when Windows accepted the
  toast. The first accepted id wins and the loop stops immediately; reporting
  that success (reading `Setting`, appending the log) is wrapped so a diagnostic
  failure can neither look like a rejection nor fall through to the next id.
  Returns the app id that was accepted, or $null when every candidate failed.
#>
function Send-ToastOnce {
  param(
    [string[]]$Candidates = @(),
    [Parameter(Mandatory = $true)][scriptblock]$Show
  )
  foreach ($id in $Candidates) {
    $accepted = $false
    try {
      $accepted = (& $Show $id) -eq $true
    } catch {
      $accepted = $false
      try { Write-Trace ("toast attempt failed appId={0}: {1}" -f $id, $_.Exception.Message) } catch { }
    }
    if ($accepted) {
      try { Write-Trace ("toast shown appId={0}" -f $id) } catch { }
      return $id
    }
    try { Write-Trace ("toast rejected appId={0}" -f $id) } catch { }
  }
  return $null
}

function Invoke-NotifyMain {
  $ErrorActionPreference = 'Stop'

  # Never let a script failure surface anywhere: record it and exit quietly.
  trap {
    try {
      Add-Content -LiteralPath (Get-LogPath) -Value ("{0:o} [notify.ps1] fatal: {1}" -f (Get-Date), $_.Exception.Message) -Encoding UTF8
    } catch { }
    exit 0
  }

  # NB: do not name this `$payload` — the string-typed parameter above owns that
  # name and would coerce the parsed object back into text.
  $data = Read-Payload $PayloadPath
  if ($null -eq $data) { exit 0 }

  $title = [string]$data.title
  $body = [string]$data.body
  $kind = if ($data.kind) { [string]$data.kind } else { 'completed' }
  $silent = $data.silent -eq $true
  $duration = if ($data.duration -eq 'short') { 'short' } else { 'long' }
  $skipTitle = if ($data.skipIfForegroundTitle) { [string]$data.skipIfForegroundTitle } else { '' }
  $launch = if ($data.launch) { [string]$data.launch } else { '' }
  if ($title -eq '') { $title = 'DeepSeek Harness' }

  if ($skipTitle -ne '') {
    $foreground = Get-ForegroundTitle
    if ($foreground -ne '' -and $foreground.Contains($skipTitle)) {
      Write-Trace 'skipped: foreground already shows this session'
      exit 0
    }
  }

  # Candidate ids: an explicit config override, the built-in defaults, then every id
  # a Start Menu shortcut registers (so a renamed app build keeps working).
  $explicit = @()
  if ($data.appIds) { $explicit = @($data.appIds) }
  $registered = Get-RegisteredAppIds
  Write-Trace ("registered AUMIDs: {0}" -f (($registered | ForEach-Object { [string]$_ }) -join ' | '))

  $selection = Select-ToastAppIds -Explicit $explicit -Registered @($registered | ForEach-Object { [string]$_ })
  $candidates = @($selection.Candidates)
  if (-not $selection.Attributable -and $registered.Count -gt 0) {
    Write-Trace ("no candidate matches a registered shortcut; keeping {0} as best effort" -f $candidates[0])
  } elseif ($registered.Count -eq 0) {
    Write-Trace 'no Start Menu shortcut exposed an AUMID; toasted identity may be unattributed'
  }

  # Click target: keep an explicit payload/config launch, otherwise use the app's
  # own protocol focus path when it is registered and points at the app. Without
  # that, an unattributed toast has no activation target at all and the click
  # silently does nothing.
  if ($launch -eq '') {
    $protocol = Get-DshProtocolInfo
    if ($protocol.Valid) {
      $launch = $protocol.Url
      Write-Trace ("launch default -> {0} (protocol -> {1})" -f $launch, $protocol.ExePath)
    } else {
      Write-Trace 'launch default -> shortcut activation (no usable dsh protocol)'
    }
  }

  # ── 1. Real Windows toast (Action Center + banner) ────────────────────────────
  $shown = $null
  try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
    $template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
    $texts = $template.GetElementsByTagName('text')
    $null = $texts.Item(0).AppendChild($template.CreateTextNode($title))
    $null = $texts.Item(1).AppendChild($template.CreateTextNode($body))
    $root = $template.DocumentElement
    $null = $root.SetAttribute('duration', $duration)
    if ($silent) { $null = $root.SetAttribute('silent', 'true') }
    # Activate the app itself on click. A protocol target needs BOTH `launch` and
    # `activationType="protocol"`; `launch` alone never reaches an unpackaged app.
    $null = Set-ToastActivationAttributes -Root $root -Launch $launch

    $showBlock = {
      param([string]$appId)
      $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
      $notifier.Show([Windows.UI.Notifications.ToastNotification]::new($template))
      # Diagnostic only: reading Setting must never decide whether this succeeded.
      try { Write-Trace ("toast setting appId={0} setting={1}" -f $appId, $notifier.Setting) } catch { }
      return $true
    }
    $shown = Send-ToastOnce -Candidates $candidates -Show $showBlock
  } catch {
    Write-Trace ("toast unavailable: {0}" -f $_.Exception.Message)
  }

  # ── 2. Native card fallback (systems without the toast API) ───────────────────
  if ($null -eq $shown -and $data.fallbackCard -ne $false) {
    $cardScript = Join-Path $PSScriptRoot 'card.ps1'
    if (Test-Path -LiteralPath $cardScript) {
      $cardArgs = @{
        Title   = $title
        Body    = $body
        Kind    = if ($kind -in @('completed', 'error', 'blocked', 'interrupted', 'max-tokens', 'approval', 'question')) { $kind } else { 'unknown' }
        Seconds = if ($data.cardSeconds) { [int]$data.cardSeconds } else { 8 }
        NoSound = $silent
      }
      if ($data.cardAccent) { $cardArgs.Accent = [string]$data.cardAccent }
      if ($launch -ne '') { $cardArgs.Launch = $launch }
      try {
        & $cardScript @cardArgs
      } catch {
        Write-Trace ("card fallback failed: {0}" -f $_.Exception.Message)
      }
    }
  }
}

if (-not $LibraryOnly) {
  if ($PayloadPath -eq '') { exit 0 }
  Invoke-NotifyMain
}
