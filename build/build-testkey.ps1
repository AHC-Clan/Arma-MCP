# build-testkey.ps1: builds server\native\arma_mcp_key_x64.dll, the key input DLL for test games.
# The daemon ships it and copies it into the stack folder of a game it launched.
# It never goes into the mod folder. The packaging scripts must not pick it up.
# Commit the DLL after changing extension\testkey.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = if (Test-Path $vswhere) {
    & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
}
$vcvars = if ($vs) { Join-Path $vs 'VC\Auxiliary\Build\vcvars64.bat' }
if (-not $vcvars -or -not (Test-Path $vcvars)) { throw "No Visual Studio C++ toolset found. Install 'Desktop development with C++'." }

$obj = Join-Path $root 'build\bin\obj-key'
$out = Join-Path $root 'server\native'
New-Item -ItemType Directory -Force -Path $obj, $out | Out-Null

# /Brepro: the same source gives the same bytes, so git shows a change only when the source changed.
$cmd = "call `"$vcvars`" >nul 2>nul && cl /nologo /std:c++17 /EHsc /utf-8 /MT /W4 /WX /O2 /LD `"$root\extension\testkey\arma_mcp_key.cpp`" " +
    "/Fo`"$obj\\`" /Fe`"$obj\arma_mcp_key_x64.dll`" /link /Brepro /INCREMENTAL:NO user32.lib"
cmd /c $cmd
if ($LASTEXITCODE -ne 0) { throw "Build failed (exit $LASTEXITCODE)" }
Copy-Item "$obj\arma_mcp_key_x64.dll" $out -Force
Write-Host "Built: $out\arma_mcp_key_x64.dll"
