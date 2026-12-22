# Screener

A small app that runs on your own computer. You enter a phone number (and, if you like, a name, username or email) and it shows a short list of facts, each with its source. It is separate from the main app in this repository and shares no code with it.

**What it does**
- Reads line type, region and original carrier from the offline `phonenumbers` library.
- Links to official registries (NSOPW, PACER) for you to open and check yourself.
- Asks a local `llama-server` to restate those facts. Every line must cite a fact number like `[2]`; lines without a valid citation are dropped. If the model is off, you see the plain facts.

**What it does not do**
- It does not scrape people-search sites, or fetch or parse registry results.
- It does not say who someone is, or whether they are safe. An empty result is not a sign of safety.
- It does not store lookups or write phone numbers to its logs.

Region and carrier describe where the number was first issued. Ported numbers can differ.

## Windows setup

1. Install Python 3.10 or later from [python.org](https://www.python.org/downloads/windows/) and tick **Add python.exe to PATH**.
2. Have `llama-server.exe` somewhere under `Documents\llama.cpp`. The Windows zip from the [llama.cpp releases](https://github.com/ggml-org/llama.cpp/releases) contains it; keep it together with its `.dll` files.
3. Put an instruct model in `.gguf` format in `Documents\llama.cpp\models`, such as Llama 3.1 8B Instruct Q4_K_M (about 5 GB). The `ggml-vocab-*.gguf` files that come with llama.cpp are not models, and the script skips them.
4. In PowerShell, from this folder:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\start.ps1
   ```

5. Open <http://127.0.0.1:8000>. Press Ctrl+C in PowerShell to stop the app and the model.

The first run creates `.venv` in this folder and installs the requirements. The script uses the first model by path. To choose:

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Model C:\path\to\model.gguf
powershell -ExecutionPolicy Bypass -File .\start.ps1 -LlamaDir D:\llama.cpp
```

## Mac and Linux setup

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
llama-server -m /path/to/model.gguf --host 127.0.0.1 --port 8080 -c 4096   # in another terminal
./run.sh
```

## API

`GET /api/lookup?phone=+12025550143` with optional `first_name`, `last_name`, `username` and `email` (encode `+` as `%2B`). It returns `facts`, `summary` (`items` with citations, and `mode`: `llm` or `raw`) and `caveat`. Set `LLAMA_URL` to use a model server at another address.

## Tests

```bash
pip install pytest
python -m pytest
```

## Reaching it from your phone (optional)

The app has no login of its own, so set up Access before you use the address.

1. `cloudflared tunnel create screener`, then route `lookup.yourdomain.com` to `http://127.0.0.1:8000`.
2. In Cloudflare, go to Zero Trust > Access > Applications, add that subdomain and allow only your email.
3. `cloudflared tunnel run screener`, on the same computer as the app.

Cloudflare decrypts traffic on its way through, so it can see lookups made this way.
