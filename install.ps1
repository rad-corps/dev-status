# Puts dev's bin\ on the current user's PATH; -Uninstall takes it off again.
# Run via install.bat / uninstall.bat. No admin rights, nothing else changed.
# Windows PowerShell 5.1 compatible.
param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$Bin = Join-Path $PSScriptRoot 'bin'

# Read and written raw, so %VAR% references already in PATH survive.
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
try {
    $path = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    $entries = @($path -split ';' | Where-Object { $_ })
    $others = @($entries | Where-Object { $_.TrimEnd('\') -ine $Bin.TrimEnd('\') })
    $present = $others.Count -ne $entries.Count
    $new = if ($Uninstall) { $others } elseif ($present) { $entries } else { $entries + $Bin }
    if ($new.Count -ne $entries.Count) {
        $value = $new -join ';'
        $kind = if ($value -match '%') { 'ExpandString' } else { 'String' }
        $key.SetValue('Path', $value, $kind)
        # Setting a variable through .NET broadcasts the change to new terminals.
        [Environment]::SetEnvironmentVariable('DEV_INSTALL_REFRESH', '1', 'User')
        [Environment]::SetEnvironmentVariable('DEV_INSTALL_REFRESH', $null, 'User')
    }
} finally { $key.Close() }

Write-Host ''
if ($Uninstall) {
    if ($present) { Write-Host "  removed  $Bin from your PATH" -ForegroundColor Green }
    else { Write-Host "  $Bin was not on your PATH" }
    return
}

foreach ($tool in @(
    @{ Name = 'node'; Why = 'required: https://nodejs.org' }
    @{ Name = 'git';  Why = 'required: https://git-scm.com' }
    @{ Name = 'svn';  Why = 'optional: only for svn working copies' }
)) {
    if (Get-Command $tool.Name -ErrorAction SilentlyContinue) {
        Write-Host "  found    $($tool.Name)" -ForegroundColor Green
    } else {
        Write-Host "  missing  $($tool.Name)  ($($tool.Why))" -ForegroundColor Yellow
    }
}
if ($present) { Write-Host "  PATH     already has $Bin" }
else { Write-Host "  PATH     added $Bin" -ForegroundColor Green }
Write-Host ''
Write-Host 'Done. Open a new terminal and run: dev' -ForegroundColor Cyan
