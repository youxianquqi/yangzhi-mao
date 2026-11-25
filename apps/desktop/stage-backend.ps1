[CmdletBinding()]
param([Parameter(Mandatory)][string] $NodeRuntime)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$desktop = (Resolve-Path -LiteralPath $PSScriptRoot).ProviderPath
$root = (Resolve-Path -LiteralPath (Join-Path $desktop '../..')).ProviderPath
$runtime = (Resolve-Path -LiteralPath $NodeRuntime).ProviderPath
$bundle = Join-Path $desktop 'bundle'
$bundleItem = Get-Item -LiteralPath $bundle -Force
if (-not $bundleItem.PSIsContainer -or ($bundleItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Desktop bundle staging must be a regular directory.'
}
if (Get-ChildItem -LiteralPath $bundle -Force | Where-Object Name -ne '.gitkeep') {
    throw 'Desktop bundle staging is not empty. Use a clean checkout or empty the generated bundle first.'
}

# The portable packer already rejects links and checks the runtime and the
# lockfile versions. Select only the backend resources the desktop needs.
$scratch = (New-Item -ItemType Directory -Path (Join-Path $desktop ('.desktop-build-' + [Guid]::NewGuid()))).FullName
try {
    & node (Join-Path $root 'scripts/package-portable.mjs') --runtime $runtime --out $scratch --platform win32 --arch x64
    $packStatus = $LASTEXITCODE
    $archives = @(Get-ChildItem -LiteralPath $scratch -File -Filter 'Write-*-win32-x64.zip')
    if ($archives.Count -ne 1) { throw 'Backend packaging did not publish exactly one archive.' }
    $archive = $archives[0]
    $hash = (Get-FileHash -LiteralPath $archive.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $checksum = Get-Content -LiteralPath ($archive.FullName + '.sha256') -Raw
    if ($checksum.TrimEnd("`r", "`n") -cne "$hash  $($archive.Name)") { throw 'Backend archive checksum mismatch.' }
    # The verified pair is published last, before the packer's scratch cleanup.
    if ($packStatus -ne 0) { Write-Warning 'Using the completed, verified backend archive despite a portable packaging cleanup warning.' }
    & tar.exe -xf $archive.FullName -C $scratch
    if ($LASTEXITCODE -ne 0) { throw 'Backend archive extraction failed.' }
    $payload = Join-Path $scratch $archive.BaseName
    Copy-Item -LiteralPath (Join-Path $desktop 'desktop-launcher.mjs') -Destination $bundle
    foreach ($entry in @('LICENSE', 'BOOTSTRAP.md', 'SKILL.md', 'server.js', 'package.json', 'package-lock.json', 'runtime', 'node_modules', 'src', 'public', 'plugins', 'mcp')) {
        Copy-Item -LiteralPath (Join-Path $payload $entry) -Destination $bundle -Recurse
    }
} finally {
    $created = Get-Item -LiteralPath $scratch -Force
    if ($created.Parent.FullName -ne $desktop -or $created.Name -notmatch '^\.desktop-build-[0-9a-f-]{36}$' -or
        ($created.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Refusing to remove unexpected desktop staging directory.'
    }
    # Windows may briefly scan the freshly extracted executable or archive.
    for ($attempt = 1; $attempt -le 6; $attempt++) {
        try {
            Remove-Item -LiteralPath $created.FullName -Recurse -Force
            break
        } catch {
            if ($attempt -eq 6) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
}
