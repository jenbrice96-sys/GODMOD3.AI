# Starts the local model server and the screener on Windows. Works with Windows PowerShell 5.1 and later.
#   powershell -ExecutionPolicy Bypass -File .\start.ps1
#   powershell -ExecutionPolicy Bypass -File .\start.ps1 -Model C:\path\to\model.gguf
param(
    [string]$Model = "",
    [string]$LlamaDir = (Join-Path $env:USERPROFILE "Documents\llama.cpp")
)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Test-Port([int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try { $client.Connect("127.0.0.1", $Port); return $true }
    catch { return $false }
    finally { $client.Close() }
}

if (Test-Port 8000) { throw "Port 8000 is already in use. Is the screener already running?" }

# --- Python environment (kept inside this folder) ---
$python = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"
if (-not (Test-Path -LiteralPath $python)) {
    if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
        throw "Python was not found. Install Python 3.10 or later from python.org and tick 'Add python.exe to PATH'."
    }
    & python -m venv .venv
    if ($LASTEXITCODE -ne 0) { throw "Could not create the Python environment." }
}
& $python -m pip install --quiet --disable-pip-version-check -r requirements.txt
if ($LASTEXITCODE -ne 0) { throw "Could not install the Python requirements." }

# --- Model server ---
$llama = $null
try {
    if (Test-Port 8080) {
        Write-Warning "Port 8080 is already in use, so no model server was started. The screener will use whatever is running there."
    }
    else {
        $server = Get-ChildItem -LiteralPath $LlamaDir -Recurse -File -Filter "llama-server.exe" -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if (-not $server) { throw "llama-server.exe was not found under $LlamaDir. Use -LlamaDir to point to another folder." }

        if ($Model) {
            if (-not (Test-Path -LiteralPath $Model -PathType Leaf)) { throw "Model file not found: $Model" }
            $Model = (Resolve-Path -LiteralPath $Model).ProviderPath
        }
        else {
            # The llama.cpp source ships ggml-vocab-*.gguf files. They hold no weights and cannot run.
            # mmproj files are image add-ons, not models.
            $modelsDir = Join-Path $LlamaDir "models"
            $found = Get-ChildItem -LiteralPath $modelsDir -Recurse -File -Filter "*.gguf" -ErrorAction SilentlyContinue |
                Where-Object { $_.Extension -eq ".gguf" -and $_.Name -notlike "ggml-vocab-*" -and $_.Name -notlike "*mmproj*" } |
                Sort-Object FullName |
                Select-Object -First 1
            if (-not $found) {
                throw "No usable .gguf model under $modelsDir (ggml-vocab-*.gguf files are not models). Download one, or pass -Model C:\path\to\model.gguf."
            }
            $Model = $found.FullName
        }

        Write-Host "Model server: $($server.FullName)"
        Write-Host "Model:        $Model"
        $llama = Start-Process -FilePath $server.FullName -WindowStyle Minimized -PassThru -ArgumentList @(
            "-m", "`"$Model`"", "--host", "127.0.0.1", "--port", "8080", "-c", "4096"
        )
    }

    # --- Screener ---
    Write-Host "Open http://127.0.0.1:8000 (Ctrl+C here stops everything)."
    Write-Host "While the model is still loading, lookups show the plain facts."
    # Access logs stay off so phone numbers are never written to the console or a file.
    & $python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
}
finally {
    if ($llama -and -not $llama.HasExited) { Stop-Process -Id $llama.Id }
}
