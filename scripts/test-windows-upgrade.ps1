param([Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string]$Arch)

$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:RUNNER_KIND -ne 'github-hosted' -or $env:GITHUB_ACTIONS -ne 'true') {
  throw 'Installer tests require a disposable GitHub-hosted Windows runner.'
}

$version = $env:RELEASE_TAG.Substring(1)
$preview = $version.Contains('-')
$brand = if ($preview) { 'MissionOS Preview' } else { 'MissionOS' }
$channel = if ($preview) { 'latest-lechun-preview' } else { 'latest-lechun' }
$dist = Join-Path $PSScriptRoot '../apps/desktop/dist'
$installer = Get-Item -LiteralPath "$dist/$($brand.Replace(' ', '-'))-$version-windows-$Arch.exe"
if ($Arch -eq 'arm64') {
  # The hosted x64 runner cannot execute the ARM64 application.
  $pe = [IO.File]::ReadAllBytes("$dist/win-arm64-unpacked/$brand.exe")
  $header = [BitConverter]::ToInt32($pe, 60)
  if ([BitConverter]::ToUInt16($pe, $header + 4) -ne 0xAA64) { throw 'Expected ARM64 executable' }
  return
}

$legacyId = 'd8b75c36-d208-59aa-9acd-26838c159dc3'
$currentId = '20930dd6-6fc7-5307-bd24-e69c84603ccd'
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$legacyData = "$env:APPDATA\Multica"
$currentData = "$env:APPDATA\Multica Lechun"
$marker = "$currentData\.use-multica-profile"
$shell = New-Object -ComObject WScript.Shell

function Show-SetupCrash([datetime]$Since) {
  # Windows logs event 1000 asynchronously. Do not print raw event messages,
  # command lines, profile paths or memory dumps on a public build.
  try {
    Start-Sleep -Seconds 5
    $filter = @{ LogName = 'Application'; Id = 1000; StartTime = $Since }
    foreach ($event in Get-WinEvent -FilterHashtable $filter -MaxEvents 8 -ErrorAction Stop) {
      $fields = @{}
      foreach ($field in ([xml]$event.ToXml()).Event.EventData.Data) {
        $fields[$field.Name] = $field.InnerText
      }
      Write-Host ("Crash app={0} module={1} version={2} code={3} offset={4} pid={5}" -f
        $fields.AppName, $fields.ModuleName, $fields.ModuleVersion,
        $fields.ExceptionCode, $fields.FaultingOffset, $fields.ProcessId)
    }
  } catch {
    Write-Host 'No Windows application crash details available.'
  }
}

function Invoke-Setup([string]$Stage, [string]$File, [string[]]$Options, [int]$Expected = 0) {
  $hash = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash
  Write-Host "[$version / $Stage] file=$(Split-Path -Leaf $File) sha256=$hash expected=$Expected"
  $started = Get-Date
  $process = Start-Process -FilePath $File -ArgumentList $Options -Wait -PassThru
  Write-Host ("[{0} / {1}] pid=0x{2:X} exit=0x{3:X8} elapsed={4:N1}s" -f
    $version, $Stage, $process.Id, $process.ExitCode, ((Get-Date) - $started).TotalSeconds)
  if ($process.ExitCode -ne $Expected) {
    Show-SetupCrash $started
    throw "[$version / $Stage] $File returned $($process.ExitCode), expected $Expected"
  }
}

function Get-InstallEntries {
  # A fresh runner may have no per-user uninstall key until its first install.
  try {
    $null = Get-Item -LiteralPath $uninstall -ErrorAction Stop
  } catch [System.Management.Automation.ItemNotFoundException] {
    return
  }
  Get-ItemProperty "$uninstall\*" | Where-Object {
    $_.PSChildName -in $legacyId, $currentId -or $_.DisplayName -match '^(Multica|MissionOS)( |$)'
  }
}

function Assert-Installation([bool]$Migrated) {
  $entries = @(Get-InstallEntries)
  if ($entries.Count -ne 1 -or $entries[0].DisplayName -cne $brand -or $entries[0].DisplayVersion -ne $version) {
    throw "Expected a single $brand $version uninstall entry"
  }
  $id = $entries[0].PSChildName
  if (!$preview -and ($id -ne $currentId -or (Test-Path "HKCU:\Software\$legacyId"))) {
    throw 'Stale or incorrect stable installation identity'
  }
  $directory = Get-ItemPropertyValue "HKCU:\Software\$id" InstallLocation
  if (!(Test-Path "$directory\$brand.exe") -or (Test-Path "$directory\Multica.exe")) {
    throw "Incorrect executable in $directory"
  }
  foreach ($folder in 'DesktopDirectory', 'Programs') {
    $path = [Environment]::GetFolderPath($folder)
    if ((Test-Path "$path\Multica.lnk") -or $shell.CreateShortcut("$path\$brand.lnk").TargetPath -ine "$directory\$brand.exe") {
      throw "Incorrect shortcut in $path"
    }
  }
  if (!(Select-String -LiteralPath "$directory\resources\app-update.yml" -Pattern "^channel: $channel$" -Quiet)) {
    throw 'Unexpected update channel'
  }
  if ((Test-Path -LiteralPath $marker -PathType Container) -ne $Migrated) { throw 'Wrong profile selection' }
  return $directory
}

function Remove-TestInstall([string]$Directory, [string]$Stage) {
  Invoke-Setup "$Stage uninstall" "$Directory\Uninstall $brand.exe" @('/currentuser', '/S')
  if (@(Get-InstallEntries).Count) { throw 'Uninstall left registered applications' }
}

if (@(Get-InstallEntries).Count -or (Test-Path $legacyData) -or (Test-Path $currentData)) {
  throw 'Refusing to test with existing installations or profiles'
}
Invoke-Setup 'fresh install' $installer.FullName @('/S')
$installed = Assert-Installation $false
if ($preview) { return }
Remove-TestInstall $installed 'fresh'

$update = @('--updated', '/S')
foreach ($baseline in 'legacy.exe', 'current.exe') {
  $legacy = $baseline -eq 'legacy.exe'
  $id = if ($legacy) { $legacyId } else { $currentId }
  $data = if ($legacy) { $legacyData } else { $currentData }
  Invoke-Setup "$baseline install baseline" "$env:RUNNER_TEMP\$baseline" @('/S')
  $original = Get-ItemPropertyValue "HKCU:\Software\$id" InstallLocation
  New-Item -ItemType Directory -Path $data | Out-Null
  Set-Content "$data\upgrade-test.txt" $baseline

  if ($legacy) {
    # A second registered install must block migration even with one profile.
    $registration = "HKCU:\Software\$currentId"
    New-Item -Path $registration | Out-Null
    New-ItemProperty -Path $registration -Name InstallLocation -Value "$env:RUNNER_TEMP\other" | Out-Null
    Invoke-Setup 'duplicate registration' $installer.FullName $update 2
    if (!(Test-Path "$uninstall\$legacyId") -or (Test-Path $marker) -or
        (Get-ItemPropertyValue $registration InstallLocation) -ne "$env:RUNNER_TEMP\other") {
      throw 'Conflicting installations were modified'
    }
    Remove-Item -LiteralPath $registration

    # Conflicting profiles must fail before the old uninstaller runs.
    New-Item -ItemType Directory -Path $currentData | Out-Null
    Set-Content "$currentData\conflict-test.txt" 'preserve'
    Invoke-Setup 'duplicate profile' $installer.FullName $update 2
    if (!(Test-Path "$original\Multica.exe") -or !(Test-Path "$uninstall\$legacyId") -or
        (Test-Path $marker) -or (Get-Content "$currentData\conflict-test.txt") -ne 'preserve') {
      throw 'Profile conflict modified the original installation'
    }
    Remove-Item -LiteralPath "$currentData\conflict-test.txt"
    [IO.Directory]::Delete($currentData)
  }

  # Reapply the same artifact to exercise both migration and later updates.
  foreach ($attempt in 1, 2) {
    Invoke-Setup "$baseline upgrade $attempt" $installer.FullName $update
    $installed = Assert-Installation $legacy
    if ($installed -ine $original -or (Get-Content "$data\upgrade-test.txt") -ne $baseline) {
      throw "Failed to preserve $baseline installation and profile on attempt $attempt"
    }
  }
  Remove-TestInstall $installed $baseline
  Remove-Item -LiteralPath "$data\upgrade-test.txt"
  [IO.Directory]::Delete($data)
  if ($legacy) {
    [IO.Directory]::Delete($marker)
    [IO.Directory]::Delete($currentData)
  }
}
