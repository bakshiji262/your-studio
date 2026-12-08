// Anthropic /v1/messages <-> OpenAI /v1/chat/completions loopback gateway
// Inspired by techjarves/Mobile-Harness LocalFormatGateway.kt so Claude Code
// works seamlessly with ANY OpenAI-compatible or Anthropic-compatible provider.
import http from 'node:http';

function toOpenAiMessages(anthropicBody) {
  const out = [];
  if (anthropicBody.system) {
    const sysText = Array.isArray(anthropicBody.system)
      ? anthropicBody.system.map(b => b.text || '').join('\n')
      : String(anthropicBody.system);
    if (sysText.trim()) out.push({ role: 'system', content: sysText });
  }
  for (const msg of anthropicBody.messages || []) {
    if (typeof msg.content === 'string') {
      out.push({ role: msg.role, content: msg.content });
      continue;
    }
    if (Array.isArray(msg.content)) {
      const textParts = msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
      const toolResults = msg.content.filter(b => b.type === 'tool_result');
      const toolUses = msg.content.filter(b => b.type === 'tool_use');
      if (toolUses.length && msg.role === 'assistant') {
        out.push({
          role: 'assistant',
          content: textParts || null,
          tool_calls: toolUses.map(t => ({
            id: t.id,
            type: 'function',
            function: { name: t.name, arguments: JSON.stringify(t.input || {}) }
          }))
        });
      } else if (toolResults.length) {
        for (const tr of toolResults) {
          out.push({
            role: 'tool',
            tool_call_id: tr.tool_use_id,
            content: typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content || '')
          });
        }
      } else {
        out.push({ role: msg.role, content: textParts });
      }
    }
  }
  return out;
}

function toOpenAiTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  return tools.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.input_schema || { type: 'object', properties: {} }
    }
  }));
}

function fromOpenAiResponse(oai, modelName) {
  const choice = (oai.choices && oai.choices[0]) || {};
  const msg = choice.message || {};
  const content = [];
  if (msg.reasoning_content) {
    content.push({ type: 'thinking', thinking: msg.reasoning_content });
  }
  if (msg.content) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let parsed = {};
      try { parsed = JSON.parse(tc.function?.arguments || '{}'); } catch (_) {}
      content.push({
        type: 'tool_use',
        id: tc.id || 'tool_' + Date.now(),
        name: tc.function?.name || 'unknown',
        input: parsed
      });
    }
  }
  const stopReason = choice.finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn';
  return {
    id: oai.id || 'msg_' + Date.now(),
    type: 'message',
    role: 'assistant',
    model: modelName,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: oai.usage?.prompt_tokens || 0,
      output_tokens: oai.usage?.completion_tokens || 0
    }
  };
}

export async function startFormatGateway({ baseUrl, apiKey, model }) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const endpoint = cleanBase.endsWith('/chat/completions')
    ? cleanBase
    : `${cleanBase}/chat/completions`;

  const server = http.createServer(async (req, res) => {
    if (req.url && req.url.includes('/count_tokens')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 256 }));
      return;
    }
    if (req.method !== 'POST' || !req.url?.includes('/messages')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'not_found', message: 'Unsupported gateway path' } }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}

    const payload = {
      model: model || body.model,
      messages: toOpenAiMessages(body),
      max_tokens: body.max_tokens || 4096,
      stream: false
    };
    const tools = toOpenAiTools(body.tools);
    if (tools) payload.tools = tools;

    try {
      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(payload)
      });
      const text = await upstream.text();
      if (!upstream.ok) {
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'api_error', message: text.slice(0, 300) } }));
        return;
      }
      const oaiJson = JSON.parse(text);
      const translated = fromOpenAiResponse(oaiJson, model || body.model);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(translated));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'api_error', message: err.message || 'Upstream failed' } }));
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve))
  };
}
