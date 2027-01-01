param(
    [string]$PostgresDatabase = "eringlen_test",
    [string]$PostgresUser = "eringlen_test",
    [string]$ClinicalEncryptionKey = ""
)

$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..\..")

if ([string]::IsNullOrWhiteSpace($ClinicalEncryptionKey)) {
    $ClinicalEncryptionKey = & node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))"
}
$PostgresPassword = & node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))"

$env:POSTGRES_DB = $PostgresDatabase
$env:POSTGRES_USER = $PostgresUser
$env:POSTGRES_PASSWORD = $PostgresPassword
$env:DATABASE_MODE = "postgres"
$env:CLINICAL_DATA_ENCRYPTION_KEY = $ClinicalEncryptionKey
$env:ENABLE_CLINICAL_FEATURES = "true"

Write-Host "Starting disposable Docker PostgreSQL database '$PostgresDatabase'..."
docker compose up -d db
if ($LASTEXITCODE -ne 0) { throw "Docker PostgreSQL could not be started." }

Write-Host "Building API container..."
docker compose build api
if ($LASTEXITCODE -ne 0) { throw "API container could not be built." }

Write-Host "Applying database migrations..."
docker compose run --rm api npm run migrate
if ($LASTEXITCODE -ne 0) { throw "Database migrations failed." }

Write-Host "Seeding 100 demo patients and related records..."
docker compose run --rm `
    -e ALLOW_DEMO_SEED=true `
    -e DEMO_DATABASE_NAME=$PostgresDatabase `
    api npm run seed:demo
if ($LASTEXITCODE -ne 0) { throw "Demo database seed failed." }

Write-Host "Docker test database '$PostgresDatabase' is ready."
