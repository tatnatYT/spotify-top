# Creates the D1 database on first run, applies the schema and deploys the tracker. Safe to run again.
Set-Location $PSScriptRoot
function W { npx.cmd --yes wrangler@4.170.0 @args 2>&1 | ForEach-Object { "$_" } } # npm warnings go to stderr; don't let them stop the script
$toml = Get-Content wrangler.toml -Raw
if ($toml -match 'REPLACE_AFTER_CREATE') {
  W d1 create spotify-top-tracker | Out-Host
  $list = (W d1 list --json | Out-String)
  $db = ($list.Substring($list.IndexOf('[')) | ConvertFrom-Json) | Where-Object { $_.name -eq 'spotify-top-tracker' }
  if (-not $db.uuid) { Write-Host 'Could not find the database id'; exit 1 }
  Set-Content wrangler.toml ($toml -replace 'REPLACE_AFTER_CREATE', $db.uuid) -NoNewline
}
W d1 execute spotify-top-tracker --remote --file schema.sql | Out-Host
W deploy | Out-Host
Write-Host 'TRACKER DEPLOY DONE'
