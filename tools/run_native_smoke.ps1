param(
    [switch]$Preflight
)

$ErrorActionPreference = 'Stop'

$WorkspaceRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not (Test-Path -LiteralPath (Join-Path $WorkspaceRoot '.git'))) {
    throw "Refusing to run outside a ProcOrbit Git workspace: $WorkspaceRoot"
}

$EntryPoint = Join-Path $WorkspaceRoot 'app\main.py'
if (-not (Test-Path -LiteralPath $EntryPoint -PathType Leaf)) {
    throw "ProcOrbit entry point not found: $EntryPoint"
}
if ($env:OS -ne 'Windows_NT') {
    throw 'This smoke launcher requires native Windows.'
}

$Candidates = @((Join-Path $WorkspaceRoot '.venv\Scripts\python.exe'))
if ($env:USERPROFILE) {
    $Candidates += Join-Path $env:USERPROFILE 'source\PythonWatch\.venv\Scripts\python.exe'
}
$PathPython = Get-Command python.exe -ErrorAction SilentlyContinue
if ($PathPython) {
    $Candidates += $PathPython.Source
}
$Candidates = $Candidates | Where-Object { $_ } | Select-Object -Unique

$Python = $null
foreach ($Candidate in $Candidates) {
    if (-not (Test-Path -LiteralPath $Candidate -PathType Leaf)) {
        continue
    }
    & $Candidate -B -c 'import psutil, PySide6'
    if ($LASTEXITCODE -eq 0) {
        $Python = $Candidate
        break
    }
}
if (-not $Python) {
    throw 'No existing Python environment with PySide6 and psutil was found; no dependencies were installed.'
}

function Test-NamedMutexExists {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    $openedMutex = $null
    try {
        # OpenExisting only opens a handle. The launcher never waits on,
        # acquires, releases, creates, or signals this mutex.
        $openedMutex = [System.Threading.Mutex]::OpenExisting($Name)
        return $true
    }
    catch {
        # PowerShell 5.1 wraps exceptions from static .NET calls.
        $cause = $_.Exception
        while (
            $cause -is [System.Management.Automation.MethodInvocationException] -and
            $null -ne $cause.InnerException
        ) {
            $cause = $cause.InnerException
        }

        if ($cause -is [System.Threading.WaitHandleCannotBeOpenedException]) {
            return $false
        }
        if (
            $cause -is [System.UnauthorizedAccessException] -or
            $cause -is [System.Security.SecurityException]
        ) {
            throw "Access denied while checking mutex '$Name'; refusing to launch."
        }
        throw "Could not safely check mutex '$Name' ($($cause.GetType().FullName)): $($cause.Message)"
    }
    finally {
        if ($null -ne $openedMutex) {
            $openedMutex.Dispose()
        }
    }
}

# Do not signal an existing ProcOrbit instance. Its runtime may be isolated
# under a different LOCALAPPDATA directory.
$MutexName = 'Local\ProcOrbit.Instance'
if (Test-NamedMutexExists -Name $MutexName) {
    throw 'A ProcOrbit instance is already running. Close it manually before starting the isolated smoke run.'
}
Write-Host 'ProcOrbit mutex check: no existing instance found.'

if ($Preflight) {
    Write-Host "Preflight passed. Python: $Python"
    Write-Host 'No application process or runtime directory was started.'
    return
}

$RuntimeRoot = Join-Path $WorkspaceRoot ('.test-runtime-native-smoke-' + [guid]::NewGuid().ToString('N'))
$IsolatedLocalAppData = Join-Path $RuntimeRoot 'LocalAppData'
$IsolatedAppData = Join-Path $RuntimeRoot 'RoamingAppData'
[System.IO.Directory]::CreateDirectory($IsolatedLocalAppData) | Out-Null
[System.IO.Directory]::CreateDirectory($IsolatedAppData) | Out-Null

$PreviousLocalAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA', 'Process')
$PreviousAppData = [Environment]::GetEnvironmentVariable('APPDATA', 'Process')
$PreviousQtPlatform = [Environment]::GetEnvironmentVariable('QT_QPA_PLATFORM', 'Process')
$AppExitCode = 1
try {
    $env:LOCALAPPDATA = $IsolatedLocalAppData
    $env:APPDATA = $IsolatedAppData
    $env:QT_QPA_PLATFORM = 'windows'
    Write-Host "Workspace: $WorkspaceRoot"
    Write-Host "Python: $Python"
    Write-Host "Isolated runtime: $RuntimeRoot"
    Write-Host 'Starting ProcOrbit with --show. Exit through the ProcOrbit tray menu.'
    & $Python -B $EntryPoint --show
    $AppExitCode = $LASTEXITCODE
}
finally {
    foreach ($Entry in @(
        @{ Name = 'LOCALAPPDATA'; Value = $PreviousLocalAppData },
        @{ Name = 'APPDATA'; Value = $PreviousAppData },
        @{ Name = 'QT_QPA_PLATFORM'; Value = $PreviousQtPlatform }
    )) {
        if ($null -eq $Entry.Value) {
            [Environment]::SetEnvironmentVariable($Entry.Name, $null, 'Process')
        }
        else {
            [Environment]::SetEnvironmentVariable($Entry.Name, $Entry.Value, 'Process')
        }
    }
}
exit $AppExitCode
