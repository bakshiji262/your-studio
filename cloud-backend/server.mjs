// Production Cloud Linux + Claude Code Multi-Agent Backend Server (port 4096)
// Runs the official @anthropic-ai/claude-code CLI harness with 4 specialized subagents
// (architect, builder, tester, reviewer), real Linux bash WebSocket, and custom Base URL gateway.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { startFormatGateway } from './gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4096);
const WORKSPACE = process.env.WORKSPACE_DIR || '/workspace';
const AUTH_TOKEN = (process.env.STUDIO_AUTH_TOKEN || '').trim();
const PUBLIC_DIR = path.join(__dirname, 'public');
const SEED_DIR = path.join(__dirname, 'workspace-seed');

// Ensure workspace, uploads, and multi-agent .claude/agents/ exist even on fresh persistent volumes
function bootstrapWorkspace() {
  fs.mkdirSync(path.join(WORKSPACE, 'uploads'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, '.claude', 'agents'), { recursive: true });
  if (fs.existsSync(SEED_DIR)) {
    const seedClaudeMd = path.join(SEED_DIR, 'CLAUDE.md');
    const dstClaudeMd = path.join(WORKSPACE, 'CLAUDE.md');
    if (fs.existsSync(seedClaudeMd) && !fs.existsSync(dstClaudeMd)) {
      fs.copyFileSync(seedClaudeMd, dstClaudeMd);
    }
    const seedAgents = path.join(SEED_DIR, '.claude', 'agents');
    if (fs.existsSync(seedAgents)) {
      for (const f of fs.readdirSync(seedAgents)) {
        const dst = path.join(WORKSPACE, '.claude', 'agents', f);
        if (!fs.existsSync(dst)) fs.copyFileSync(path.join(seedAgents, f), dst);
      }
    }
  }
}
bootstrapWorkspace();

function getClaudeVersion() {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000 }).trim();
  } catch (_) {
    return 'not-installed';
  }
}

function getAgentNames() {
  try {
    return fs.readdirSync(path.join(WORKSPACE, '.claude', 'agents'))
      .filter(f => f.endsWith('.md'))
      .map(f => f.replace(/\.md$/, ''));
  } catch (_) {
    return [];
  }
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Studio-Token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...corsHeaders() });
  res.end(JSON.stringify(data));
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true;
  const hdr = req.headers['x-studio-token'] || '';
  const auth = req.headers['authorization'] || '';
  return hdr === AUTH_TOKEN || auth === `Bearer ${AUTH_TOKEN}`;
}

async function readBody(req, maxBytes = 50 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function humanizeProviderError(status, rawText = '') {
  const lower = String(rawText).toLowerCase();
  if (status === 401 || status === 403 || lower.includes('invalid api key') || lower.includes('authentication')) {
    return 'Wrong key';
  }
  if (status === 429 || lower.includes('quota') || lower.includes('rate limit')) {
    return 'Quota or rate limit reached';
  }
  if (lower.includes('timeout') || lower.includes('abort')) {
    return 'Timeout';
  }
  return 'Server not reachable';
}

function isAnthropicNative(url = '', format = 'auto') {
  if (format === 'anthropic') return true;
  if (format === 'openai') return false;
  const u = url.toLowerCase();
  return u.includes('anthropic.com') || u.includes('/anthropic') || u.includes('freellmapi-bundle.onrender.com');
}

function listWorkspaceFiles(dir, base = '') {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const rel = base ? `${base}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (out.length < 120) out.push(...listWorkspaceFiles(full, rel));
    } else {
      out.push(rel);
    }
    if (out.length >= 120) break;
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`);

  if (reqUrl.pathname.startsWith('/api/') && !isAuthorized(req)) {
    return sendJson(res, 401, { error: 'Unauthorized: invalid X-Studio-Token' });
  }

  // 1. Live Harness Health Check (proves real Claude Code CLI + 4 subagents)
  if (req.method === 'GET' && reqUrl.pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      harness: 'claude-code',
      claudeVersion: getClaudeVersion(),
      agents: getAgentNames(),
      workspace: WORKSPACE
    });
  }

  // 2. Test Connection + Fetch Real Available Models
  if (req.method === 'POST' && reqUrl.pathname === '/api/test') {
    try {
      const { url, key, format = 'auto' } = JSON.parse((await readBody(req)).toString('utf8'));
      const clean = (url || '').trim().replace(/\/+$/, '');
      if (!clean || !/^https?:\/\//i.test(clean)) {
        return sendJson(res, 200, { state: 'failed', reason: 'Server not reachable', models: [] });
      }
      const anth = isAnthropicNative(clean, format);
      const candidates = clean.endsWith('/models')
        ? [clean]
        : (clean.endsWith('/v1') ? [clean + '/models'] : [clean + '/models', clean + '/v1/models']);
      const headers = anth
        ? { 'x-api-key': key || '', 'anthropic-version': '2023-06-01' }
        : { 'Authorization': `Bearer ${key || ''}` };

      let lastErr = 'Server not reachable';
      for (const endpoint of candidates) {
        const start = Date.now();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 10000);
        try {
          const resp = await fetch(endpoint, { headers, signal: ctrl.signal });
          clearTimeout(timer);
          const ms = Date.now() - start;
          const txt = await resp.text();
          if (resp.ok) {
            let models = [];
            try {
              const j = JSON.parse(txt);
              const arr = Array.isArray(j.data) ? j.data : (Array.isArray(j.models) ? j.models : []);
              models = arr.map(x => (typeof x === 'string' ? x : (x.id || x.name || ''))).filter(Boolean);
            } catch (_) {}
            return sendJson(res, 200, { state: 'connected', ms, models });
          }
          lastErr = humanizeProviderError(resp.status, txt);
          if (resp.status === 401 || resp.status === 403 || resp.status === 429) break;
        } catch (err) {
          clearTimeout(timer);
          lastErr = humanizeProviderError(0, err.message);
        }
      }
      return sendJson(res, 200, { state: 'failed', reason: lastErr, models: [] });
    } catch (_) {
      return sendJson(res, 400, { state: 'failed', reason: 'Invalid request', models: [] });
    }
  }

  // 3. Upload ANY file (.zip, .mp4, .mp3, images, code) into /workspace/uploads/
  if (req.method === 'POST' && reqUrl.pathname === '/api/upload') {
    try {
      const { name, base64 } = JSON.parse((await readBody(req)).toString('utf8'));
      const safeName = path.basename(name || 'upload.bin');
      const target = path.join(WORKSPACE, 'uploads', safeName);
      fs.writeFileSync(target, Buffer.from(base64 || '', 'base64'));
      return sendJson(res, 200, { ok: true, path: `uploads/${safeName}` });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 4. List real workspace files & git diff
  if (req.method === 'GET' && reqUrl.pathname === '/api/files') {
    const files = listWorkspaceFiles(WORKSPACE);
    return sendJson(res, 200, { files });
  }

  if (req.method === 'GET' && reqUrl.pathname === '/api/diff') {
    const rel = reqUrl.searchParams.get('file') || '';
    const safe = path.resolve(WORKSPACE, rel);
    if (!safe.startsWith(path.resolve(WORKSPACE)) || !fs.existsSync(safe) || !fs.statSync(safe).isFile()) {
      return sendJson(res, 404, { error: 'File not found' });
    }
    const content = fs.readFileSync(safe, 'utf8').slice(0, 80000);
    return sendJson(res, 200, { file: rel, content });
  }

  // 5. Real Claude Code Multi-Agent Harness Stream (SSE)
  if (req.method === 'POST' && reqUrl.pathname === '/api/chat') {
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8'));
    } catch (_) {
      return sendJson(res, 400, { error: 'Invalid JSON' });
    }

    const { prompt, claudeSessionId = '', provider = {}, mode = 'Code' } = body;
    if (!prompt) return sendJson(res, 400, { error: 'Prompt required' });
    const reqModel = provider.model || '';
    if (reqModel && reqModel !== 'Auto' && !/claude/i.test(reqModel)) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', ...corsHeaders() });
      res.write('event: error\ndata: ' + JSON.stringify({ message: 'Cloud wala agent Claude Code hai — woh sirf Claude models chala sakta hai. App mein provider ka model badal kar claude-opus-4-5 kar do, phir chalega. (Tumne chuna tha: ' + reqModel + ')' }) + '\n\n');
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...corsHeaders()
    });

    const emit = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    let gateway = null;
    let baseUrl = provider.url || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
    const apiKey = provider.key || process.env.ANTHROPIC_API_KEY || '';
    if (!apiKey) {
      emit('error', { message: 'No API key received by the backend. App mein Connect / API khol kar apna provider (Base URL + key + model) add karke phir try karo.' });
      res.end();
      return;
    }
    const model = provider.model || 'claude-sonnet-4-5';

    try {
      const forceNative = baseUrl.includes('freellmapi-bundle.onrender.com');
      if (!forceNative && !isAnthropicNative(baseUrl, provider.format || 'auto')) {
        gateway = await startFormatGateway({ baseUrl, apiKey, model });
        baseUrl = gateway.url;
      }
    } catch (err) {
      emit('error', { message: 'Failed to start format gateway: ' + err.message });
      res.end();
      return;
    }

    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
    if (mode === 'Plan') {
      args.push('--permission-mode', 'plan');
    } else {
      args.push('--permission-mode', 'acceptEdits');
    }
    if (model && model !== 'Auto') args.push('--model', model);
    if (claudeSessionId) args.push('--resume', claudeSessionId);

    const child = spawn('claude', args, {
      cwd: WORKSPACE,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: apiKey,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
      }
    });

    let lineBuf = '';
    const touchedHtmlFiles = new Set();
    let sentText = false;
    let sawAssistant = false;
    const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 240000);
    const noProgressTimer = setTimeout(() => {
      if (!sawAssistant) {
        emit('error', { message: '120 second mein Claude se koi jawab nahi aaya — provider/model ki setting gadbad lagti hai. FreeLLMAPI ke liye Format Anthropic aur model claude-opus-4-5 rakho.' });
        try { child.kill('SIGKILL'); } catch (_) {}
      }
    }, 120000);
    const hb = setInterval(() => { try { emit('ping', {}); } catch (_) {} }, 20000);

    child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);

          if (ev.session_id) emit('session', { claudeSessionId: ev.session_id });

          if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
            sawAssistant = true;
            if (ev.error) {
              emit('error', { message: humanizeProviderError(401, ev.error) });
            }
            for (const block of ev.message.content) {
              if (block.type === 'thinking' && block.thinking) {
                emit('thinking', { text: block.thinking });
              } else if (block.type === 'tool_use') {
                const inp = block.input || {};
                const target = inp.file_path || inp.path || inp.command || inp.subagent_type || inp.description || '';
                if (typeof target === 'string' && /\.html?$/i.test(target)) {
                  touchedHtmlFiles.add(target);
                }
                emit('tool', {
                  id: block.id,
                  name: block.name,
                  target: String(target).slice(0, 120),
                  subagent: block.name === 'Task' || block.name === 'Agent' ? (inp.subagent_type || 'subagent') : null
                });
              } else if (block.type === 'text' && block.text) {
                sentText = true;
                emit('text', { text: block.text });
              }
            }
          } else if (ev.type === 'result' && ev.is_error) {
            emit('error', { message: humanizeProviderError(400, ev.result || ev.error || 'Agent run failed') });
          }
        } catch (_) {}
      }
    });

    child.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8').trim();
      if (txt) emit('stderr', { text: txt });
    });

    const cleanup = async () => {
      if (gateway) await gateway.close();
    };

    child.on('close', async (code) => {
      clearTimeout(killTimer);
      clearTimeout(noProgressTimer);
      clearInterval(hb);
      // If Claude created or edited an HTML file, stream it for the inline Chat Preview box!
      for (const fp of touchedHtmlFiles) {
        try {
          const resolved = path.isAbsolute(fp) ? fp : path.join(WORKSPACE, fp);
          if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
            const html = fs.readFileSync(resolved, 'utf8');
            emit('preview', { name: path.basename(resolved), html });
            break;
          }
        } catch (_) {}
      }
      await cleanup();
      if (code !== 0 && !sentText) {
        emit('error', { message: 'Claude Code band ho gaya (code ' + code + ') — koi jawab nahi aaya. Provider ki key/model check karo, ya ek baar phir try karo.' });
      }
      emit('done', { code });
      res.end();
    });

    req.on('close', async () => {
      child.kill('SIGTERM');
      await cleanup();
    });
    return;
  }

  // 6. Serve Mobile UI
  const filePath = path.join(PUBLIC_DIR, reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    const mime = ext === '.html' ? 'text/html' : ext === '.js' ? 'application/javascript' : 'text/plain';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// Live Cloud Linux Terminal WebSocket (/ws/terminal)
const wss = new WebSocketServer({ server, path: '/ws/terminal' });
wss.on('connection', (ws) => {
  const sh = spawn('/bin/bash', ['-i'], { cwd: WORKSPACE, env: process.env });
  sh.stdout.on('data', d => ws.send(d.toString('utf8')));
  sh.stderr.on('data', d => ws.send(d.toString('utf8')));
  ws.on('message', msg => sh.stdin.write(msg.toString('utf8') + '\n'));
  ws.on('close', () => sh.kill('SIGTERM'));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Your Studio Claude Code Multi-Agent Backend on :${PORT} | Claude: ${getClaudeVersion()} | Agents: ${getAgentNames().join(', ')}`);
});
