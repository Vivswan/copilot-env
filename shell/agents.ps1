# Dot-sourced from the PowerShell $PROFILE; the twin of shell/agents.bashrc.
# It adds only what a subprocess cannot do: eval `agent profile env` into the current session.

# An ISE or embedded host is not a console host, so the edition's console executable stands in.
function Resolve-AgentHost {
    param([string]$ProcessPath)
    $leaf = Split-Path -Leaf $ProcessPath
    if ($leaf -in 'powershell.exe', 'pwsh.exe', 'pwsh') { return $ProcessPath }
    if ($PSVersionTable.PSEdition -eq 'Desktop') { return Join-Path $PSHOME 'powershell.exe' }
    if ($IsWindows) { return Join-Path $PSHOME 'pwsh.exe' }
    return Join-Path $PSHOME 'pwsh'
}

$script:AgentsDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$script:AgentPs1 = Join-Path $AgentsDir 'bin\agent.ps1'
$script:AgentHost = Resolve-AgentHost (Get-Process -Id $PID).Path

# BUN_INSTALL is the same override scripts/ensure-bun.ps1 honors, so the bun that bin/agent.ps1
# installed once is the bun this session finds too.
$BunHome = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $HOME '.bun' }
$BunDir = Join-Path $BunHome 'bin'
$BunExe = Join-Path $BunDir 'bun.exe'
if ((Test-Path $BunExe) -and (-not (Get-Command bun -ErrorAction SilentlyContinue))) {
    $env:Path = "$BunDir;$env:Path"
}

# --- low-level helpers -----------------------------------------------------

function Invoke-Agent {
    & $script:AgentHost -NoProfile -ExecutionPolicy Bypass -File $script:AgentPs1 @args
}

# `agent profile env` stdout carries only shell directives (src/commands/run/env.ts; the default
# profile's), so every line is safe to Invoke-Expression. -Quiet drops stderr for the eager
# startup call alone, matching agents.bashrc: the wrapper's refresh stays audible, the
# first-source call is silent.
function Import-CopilotEnv {
    param([switch]$Quiet)
    $lines = if ($Quiet) { Invoke-Agent profile env --format powershell 2>$null } else { Invoke-Agent profile env --format powershell }
    if ($LASTEXITCODE -ne 0) { return }
    foreach ($line in $lines) {
        if (-not [string]::IsNullOrWhiteSpace($line)) { Invoke-Expression $line }
    }
}

# `agent profile env` is the ONLY output this file ever evals, so a new subcommand never touches
# this wrapper. The refresh is not -Quiet: a failed refresh should be visible, but the command's
# own success is what the caller sees, so the refresh's exit status does not stay behind.
function agent {
    Invoke-Agent @args
    if ($LASTEXITCODE -ne 0) { return }
    Import-CopilotEnv
    $global:LASTEXITCODE = 0
}

# --- shell-startup side effects --------------------------------------------

# -Quiet: bootstrap output on first source would disrupt the prompt; a failed resolution
# surfaces on the next `agent` call instead.
Import-CopilotEnv -Quiet
