param(
  [int]$Port = 8765,
  [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Prefix = "http://localhost:$Port/"

$MimeTypes = @{
  '.html' = 'text/html; charset=utf-8'
  '.css'  = 'text/css; charset=utf-8'
  '.js'   = 'application/javascript; charset=utf-8'
  '.mjs'  = 'application/javascript; charset=utf-8'
  '.json' = 'application/json; charset=utf-8'
  '.svg'  = 'image/svg+xml'
  '.png'  = 'image/png'
  '.jpg'  = 'image/jpeg'
  '.wasm' = 'application/wasm'
  '.ico'  = 'image/x-icon'
}

$Listener = New-Object System.Net.HttpListener
$Listener.Prefixes.Add($Prefix)
$Listener.Start()

Write-Host ""
Write-Host "  AIR LUTHIER running at $Prefix" -ForegroundColor Yellow
Write-Host "  Press Ctrl+C to stop." -ForegroundColor DarkGray
Write-Host ""

if (-not $NoOpen) {
  Start-Process $Prefix | Out-Null
}

try {
  while ($Listener.IsListening) {
    $Context = $Listener.GetContext()
    $ReqPath = [System.Uri]::UnescapeDataString($Context.Request.Url.AbsolutePath)
    if ($ReqPath -eq '/' -or $ReqPath -eq '') { $ReqPath = '/index.html' }

    # Safe path resolution inside $Root
    $RelPath = $ReqPath.TrimStart('/').Replace('/', [System.IO.Path]::DirectorySeparatorChar)
    $FullPath = [System.IO.Path]::GetFullPath((Join-Path $Root $RelPath))

    if (-not $FullPath.StartsWith($Root, [System.StringComparison]::OrdinalIgnoreCase)) {
      $Context.Response.StatusCode = 403
      $Context.Response.Close()
      continue
    }

    if (Test-Path $FullPath -PathType Leaf) {
      $Ext = [System.IO.Path]::GetExtension($FullPath).ToLowerInvariant()
      $ContentType = if ($MimeTypes.ContainsKey($Ext)) { $MimeTypes[$Ext] } else { 'application/octet-stream' }
      $Bytes = [System.IO.File]::ReadAllBytes($FullPath)
      $Context.Response.ContentType = $ContentType
      $Context.Response.ContentLength64 = $Bytes.Length
      $Context.Response.AddHeader('Cache-Control', 'no-store')
      $Context.Response.OutputStream.Write($Bytes, 0, $Bytes.Length)
      $Context.Response.StatusCode = 200
    } else {
      $Context.Response.StatusCode = 404
    }
    $Context.Response.Close()
  }
} finally {
  $Listener.Stop()
  $Listener.Close()
}
