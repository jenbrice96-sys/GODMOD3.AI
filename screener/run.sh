#!/usr/bin/env bash
# 1) llama-server -m ./models/llama-3.1-8b-instruct.Q4_K_M.gguf --port 8080 -c 4096
# 2) this script, then: cloudflared tunnel run <tunnel-name>
exec uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
