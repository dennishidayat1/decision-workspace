$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
$name = 'decision-workspace-p1-' + [Guid]::NewGuid().ToString('N')
$apiTestVariable = 'DECISION_WORKSPACE_P1_TEST_DB'
$previousConnection = [Environment]::GetEnvironmentVariable($apiTestVariable)
$started = $false

function Invoke-FixtureSql {
    param([string]$Path)
    Get-Content -Raw -LiteralPath (Join-Path $repo $Path) |
        docker exec -i $name psql -X -q -v ON_ERROR_STOP=1 -U postgres -d p1
    if ($LASTEXITCODE -ne 0) { throw "SQL fixture failed for $Path." }
}

try {
    docker run --detach --rm --name $name --publish '127.0.0.1::5432' --env POSTGRES_HOST_AUTH_METHOD=trust --env POSTGRES_DB=p1 postgres:17-alpine | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not start the disposable PostgreSQL container.' }
    $started = $true

    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        docker exec $name pg_isready -q -h 127.0.0.1 -U postgres -d p1
        if ($LASTEXITCODE -eq 0) { break }
        if ([DateTime]::UtcNow -ge $deadline) { throw 'Fixture database startup timed out.' }
        Start-Sleep -Milliseconds 250
    } while ($true)

    $binding = docker port $name '5432/tcp'
    if ($LASTEXITCODE -ne 0 -or $binding -notmatch '^127\.0\.0\.1:(\d+)$') {
        throw 'Expected a loopback-only fixture port.'
    }
    $connection = "Host=127.0.0.1;Port=$($Matches[1]);Database=p1;Username=postgres"
    $api = Join-Path $repo 'server/DecisionWorkspace.Api'
    $apiSettings = @(
        '--Supabase:Url=https://isolated-auth.example.test'
        '--Supabase:ServiceRoleKey=local-fixture'
        "--ConnectionStrings:DefaultConnection=$connection"
        '--Logging:LogLevel:Default=Warning'
    )
    dotnet ef database update --project $api --connection $connection -- @apiSettings
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the fixture using the existing EF migrations.' }

    Invoke-FixtureSql 'database/p1/tests/local_roles.sql'
    Invoke-FixtureSql 'database/p0/migrations/001_workspace_rls.sql'
    Invoke-FixtureSql 'database/p1/tests/seed.sql'
    Invoke-FixtureSql 'database/p1/migrations/001_workspace_contracts.sql'
    Invoke-FixtureSql 'database/p1/migrations/002_workspace_rpcs.sql'
    Invoke-FixtureSql 'database/p1/tests/contracts.sql'

    [Environment]::SetEnvironmentVariable($apiTestVariable, $connection)
    dotnet run --project (Join-Path $PSScriptRoot 'ApiRegression/ApiRegression.csproj')
    if ($LASTEXITCODE -ne 0) { throw 'Authenticated ASP.NET regression failed.' }
}
finally {
    [Environment]::SetEnvironmentVariable($apiTestVariable, $previousConnection)
    if ($started) { docker stop $name | Out-Null }
}
