[CmdletBinding()]
param(
    [ValidateSet('auto', 'cpu', 'cu128')][string]$Torch = 'auto',
    [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$scriptPath = Join-Path $PSScriptRoot 'setup.py'
$venvPython = Join-Path $PSScriptRoot '..\backend\.venv312\Scripts\python.exe'
$options = @('--torch', $Torch)
if ($VerifyOnly) { $options += '--verify-only' }

if (Test-Path -LiteralPath $venvPython -PathType Leaf) {
    & $venvPython -I $scriptPath @options
} elseif (Get-Command py.exe -ErrorAction SilentlyContinue) {
    & py.exe -3.12 -I $scriptPath @options
} elseif (Get-Command python.exe -ErrorAction SilentlyContinue) {
    & python.exe -I $scriptPath @options
} else {
    throw 'Install Python 3.12 x64 for Windows with the Python launcher. See docs/SETUP.md.'
}
if ($LASTEXITCODE -ne 0) {
    throw 'Setup failed. Check Python 3.12 x64 and the errors above. See docs/SETUP.md.'
}
