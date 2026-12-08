# Your Studio — Production Claude Code Multi-Agent Cloud Backend

## Architecture
- **Harness:** Official `@anthropic-ai/claude-code` CLI running inside Ubuntu 24.04 Linux.
- **Multi-Agent Team (`.claude/agents/`):**
  - `architect` — Read-only architecture & codebase exploration
  - `builder` — Full-stack file creation & editing
  - `tester` — Linux build/test verification
  - `reviewer` — Git diff bug & security audit
- **Custom API Support:** Works with any Anthropic- or OpenAI-compatible Base URL (`gateway.mjs` automatically translates OpenAI endpoints for Claude Code).
- **Live Features:** Real SSE thinking/tool/subagent streaming, automatic inline HTML Preview, real `/api/upload` (`.zip`, `.mp4`, `.mp3`, images, code), and real Linux `/ws/terminal`.

## Deploy to Fly.io (Recommended — Free/Low-Cost Persistent Linux)
```bash
cd cloud-backend
fly launch --no-deploy
fly volumes create studio_workspace --size 5 --region sin
fly secrets set STUDIO_AUTH_TOKEN="choose-a-strong-password"
fly deploy
```
Then paste your `https://<your-app>.fly.dev` URL + token into **Connect / API → Cloud Linux Harness** inside your Android APK!

## Or Run on Any Linux VPS / Docker
```bash
cd cloud-backend
docker build -t your-studio-cloud .
docker run -d -p 4096:4096 -e STUDIO_AUTH_TOKEN="secret" -v studio_workspace:/workspace your-studio-cloud
```

## Verify It's Real
1. Tap **Check Harness** in **Connect / API** → shows live `Claude Code vX.Y.Z · 4 agents`.
2. Open **Terminal** in the app and type `claude --version` → prints the live Ubuntu container's Claude Code version.
