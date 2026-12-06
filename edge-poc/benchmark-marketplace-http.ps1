[CmdletBinding()]
param(
    [ValidateRange(2, 10)]
    [int]$RequestsPerMarketplace = 2
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http

$endpoint = 'https://odxyokdewpjptmdtzahu.supabase.co/functions/v1/marketplace-http'
$listings = @(
    @{
        Name = 'TikTok Shop'
        Url = 'https://vt.tokopedia.com/t/ZS95r8m1tNwjj-630tx/'
        Fields = @('name', 'price', 'original_price', 'image', 'description')
    },
    @{
        Name = 'Shopee'
        Url = 'https://shopee.co.id/Elaris-Jeans-Flared-Jeans-Regular-Celana-Jeans-Cutbray-Wanita-Highwaist-i.1495469161.41968647632'
        Fields = @('name', 'image', 'description')
    }
)

function Get-ResponseHeader {
    param($Response, [string]$Name)
    [System.Collections.Generic.IEnumerable[string]]$values = $null
    if ($Response.Headers.TryGetValues($Name, [ref]$values)) {
        return ($values -join ', ')
    }
}

function Set-RequestCredentials {
    param($Request, [securestring]$SessionJwt, [securestring]$InvocationKey)
    $jwtBuffer = [IntPtr]::Zero
    $keyBuffer = [IntPtr]::Zero
    try {
        $jwtBuffer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SessionJwt)
        $keyBuffer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($InvocationKey)
        $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($jwtBuffer)
        $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($keyBuffer)
        if ($token -notmatch '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' -or
            $key -match '[\x00-\x20\x7f]' -or [string]::IsNullOrEmpty($key)) {
            throw 'Enter a three-part test-session JWT and a nonempty invocation key.'
        }
        $Request.Headers.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $token)
        $Request.Headers.Add('X-API-Key', $key)
    }
    finally {
        if ($jwtBuffer -ne [IntPtr]::Zero) {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($jwtBuffer)
        }
        if ($keyBuffer -ne [IntPtr]::Zero) {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($keyBuffer)
        }
        $token = $null
        $key = $null
    }
}

$sessionJwt = $null
$invocationKey = $null
$client = $null
$handler = $null
$workers = @{}
try {
    $sessionJwt = Read-Host 'Test-session JWT' -AsSecureString
    $invocationKey = Read-Host 'MARKETPLACE_EDGE_API_KEY' -AsSecureString
    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseCookies = $false
    $client = [System.Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(35)

    foreach ($listing in $listings) {
        for ($attempt = 1; $attempt -le $RequestsPerMarketplace; $attempt++) {
            $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Post, $endpoint)
            $response = $null
            $status = $null
            $extraction = 'Unknown'
            $handlerMs = $null
            $worker = 'Unknown'
            $workerLabel = '-'
            $note = ''
            $watch = $null
            try {
                Set-RequestCredentials $request $sessionJwt $invocationKey
                $json = @{ url = $listing.Url } | ConvertTo-Json -Compress
                $request.Content = [System.Net.Http.StringContent]::new($json, [Text.Encoding]::UTF8, 'application/json')
                $watch = [Diagnostics.Stopwatch]::StartNew()

                try {
                    # The default completion mode includes the response body in the measured time.
                    $response = $client.SendAsync($request).GetAwaiter().GetResult()
                }
                catch {
                    $cause = $_.Exception.GetBaseException()
                    $note = if ($cause -is [OperationCanceledException]) { 'Client timeout' } else { 'Transport error' }
                }
                finally {
                    $watch.Stop()
                }

                if ($response) {
                    $status = [int]$response.StatusCode
                    $timing = Get-ResponseHeader $response 'Server-Timing'
                    if ($timing -match '(^|,)\s*scrape\s*;\s*dur=(\d+(?:\.\d+)?)') {
                        $handlerMs = [double]::Parse($Matches[2], [Globalization.CultureInfo]::InvariantCulture)
                    }
                    $workerId = Get-ResponseHeader $response 'X-POC-Worker'
                    if ($workerId -match '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
                        if (-not $workers.ContainsKey($workerId)) {
                            $workers[$workerId] = $workers.Count + 1
                        }
                        $workerLabel = "W$($workers[$workerId])"
                    }
                    switch (Get-ResponseHeader $response 'X-POC-First-Request') {
                        'true' { $worker = 'First' }
                        'false' { $worker = 'Reused' }
                    }
                    $complete = Get-ResponseHeader $response 'X-Extraction-Completeness'
                    if ($complete -match '^[0-9]+/[0-9]+$') {
                        $extraction = $complete
                    }

                    # Inspect only field presence. Never echo the body or arbitrary headers.
                    try {
                        $payload = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
                        if ($payload.product) {
                            $found = 0
                            foreach ($field in $listing.Fields) {
                                if (-not [string]::IsNullOrWhiteSpace([string]$payload.product.$field)) { $found++ }
                            }
                            $extraction = "$found/$($listing.Fields.Count)"
                            if ($listing.Name -eq 'Shopee') {
                                $prices = @('price', 'original_price')
                                $nonNullPrices = @($prices | Where-Object {
                                    $property = $payload.product.PSObject.Properties[$_]
                                    $null -eq $property -or $null -ne $property.Value
                                })
                                $note = if ($nonNullPrices.Count -eq 0) { 'Both prices null' } else { 'Unexpected price fields' }
                            }
                        }
                        elseif ($payload.error.code -in @('upstream_error', 'upstream_timeout', 'unauthorized', 'scraper_unavailable')) {
                            $note = $payload.error.code
                        }
                    }
                    catch {
                        $note = 'No usable JSON response'
                    }
                }

                [pscustomobject]@{
                    Marketplace = $listing.Name
                    Attempt = $attempt
                    HTTP = $status
                    Fields = $extraction
                    TotalMs = [Math]::Round($watch.Elapsed.TotalMilliseconds, 1)
                    HandlerMs = $handlerMs
                    Worker = $workerLabel
                    Reuse = $worker
                    Note = $note
                }
            }
            finally {
                if ($response) { $response.Dispose() }
                $request.Dispose()
            }
        }
    }
}
finally {
    if ($client) { $client.Dispose() }
    elseif ($handler) { $handler.Dispose() }
    if ($sessionJwt) { $sessionJwt.Dispose() }
    if ($invocationKey) { $invocationKey.Dispose() }
}
