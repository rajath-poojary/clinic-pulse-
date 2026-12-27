$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$envFile = Join-Path $PSScriptRoot '.env.local'
if (-not (Test-Path -LiteralPath $envFile)) {
  $keyOutput = & node -e "process.stdout.write(JSON.stringify(require('web-push').generateVAPIDKeys()))"
  if ($LASTEXITCODE -ne 0) { throw 'Unable to generate local VAPID keys.' }
  $keys = $keyOutput | ConvertFrom-Json
  if (-not $keys.publicKey -or -not $keys.privateKey) { throw 'Generated VAPID keys are incomplete.' }
  @(
    "VAPID_PUBLIC_KEY=$($keys.publicKey)"
    "VAPID_PRIVATE_KEY=$($keys.privateKey)"
    'VAPID_SUBJECT=mailto:clinic-local@example.invalid'
  ) | Set-Content -LiteralPath $envFile -Encoding Ascii
}

Remove-Item Env:VAPID_PUBLIC_KEY,Env:VAPID_PRIVATE_KEY,Env:VAPID_SUBJECT -ErrorAction SilentlyContinue
$loaded = @{}
foreach ($line in Get-Content -LiteralPath $envFile) {
  if ($line -match '^(STAFF_PIN|CLINIC_TIMEZONE|VAPID_PUBLIC_KEY|VAPID_PRIVATE_KEY|VAPID_SUBJECT)=(.+)$') {
    [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process')
    $loaded[$matches[1]] = $true
  }
}
foreach ($name in @('VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT')) {
  if (-not $loaded.ContainsKey($name)) { throw 'Local VAPID settings are incomplete in server/.env.local.' }
}

& node index.js
