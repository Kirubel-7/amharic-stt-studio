[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$BackendHost,
    [string]$BackendPort,
    [string]$FrontendHost,
    [string]$FrontendPort
)
$ErrorActionPreference = 'Stop'
$python = Join-Path $PSScriptRoot '..\backend\.venv312\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
    throw 'Missing backend/.venv312. Run scripts\setup.ps1 first.'
}

$options = @()
foreach ($name in 'BackendHost', 'BackendPort', 'FrontendHost', 'FrontendPort') {
    if ($PSBoundParameters.ContainsKey($name)) {
        $flag = ($name -creplace '(Host|Port)$', '-$1').ToLowerInvariant()
        $options += "--$flag=$($PSBoundParameters[$name])"
    }
}
& $python -E -s (Join-Path $PSScriptRoot 'start.py') @options
if ($LASTEXITCODE -ne 0) { throw 'Studio stopped with an error. Check the messages above.' }
