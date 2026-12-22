import http from 'node:http';
import https from 'node:https';
import { inspectCodexResponseDegradation } from '../../../core/codex-guard.mjs';
import { scheduleTimeout } from '../../../core/timeout.mjs';

const MAX_GATEWAY_RESPONSE_BYTES = 128 * 1024 * 1024;

export function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

function postGatewayJson(url, { apiKey = '', payload = {}, timeoutSec = null, signal = null } = {}) {
  if (signal?.aborted) return Promise.reject(new Error('Request aborted.'));
  let parsed;
  try {
    parsed = new URL(url);
  } catch (err) {
    return Promise.reject(new Error(`Invalid gateway URL '${url}': ${err.message}`));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.reject(new Error(`Unsupported URL scheme: ${parsed.protocol}`));
  }
  const client = parsed.protocol === 'https:' ? https : http;
  const bodyStr = JSON.stringify(payload);
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(bodyStr, 'utf-8')),
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  return new Promise((resolveReq, rejectReq) => {
    let cancelIdleTimer;
    let settled = false;
    let onAbort;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      cancelIdleTimer?.();
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) rejectReq(err);
      else resolveReq(val);
    };

    const req = client.request(parsed, { method: 'POST', headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        finish(Object.assign(new Error(`Magpie HTTP ${res.statusCode} redirect rejected at ${url}`), { statusCode: res.statusCode }));
        return;
      }
      const tooLarge = () => {
        const error = Object.assign(new Error(`Magpie response exceeds ${MAX_GATEWAY_RESPONSE_BYTES} bytes at ${url}`),
          { code: 'ERR_GEMPT_RESPONSE_TOO_LARGE' });
        finish(error);
        res.destroy(error);
      };
      res.on('error', (err) => finish(err));
      if (Number(res.headers['content-length']) > MAX_GATEWAY_RESPONSE_BYTES) return tooLarge();
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_GATEWAY_RESPONSE_BYTES) return tooLarge();
        chunks.push(chunk);
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          finish(Object.assign(new Error(`Magpie HTTP ${res.statusCode} at ${url}: ${raw}`), { statusCode: res.statusCode }));
          return;
        }
        try {
          const data = JSON.parse(raw);
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            finish(new Error(`Unexpected JSON payload from ${url}`));
            return;
          }
          finish(null, { data, headers: res.headers || {} });
        } catch (err) {
          finish(new Error(`Magpie returned non-JSON from ${url}: ${err.message}`));
        }
      });
    });

    if (timeoutSec > 0) {
      const timedOut = () => req.destroy(new Error(`Magpie request timed out after ${timeoutSec}s at ${url}`));
      // Track socket inactivity in safe timer segments, including budgets longer than 24.85 days.
      const reset = () => {
        cancelIdleTimer?.();
        if (!settled) cancelIdleTimer = scheduleTimeout(timedOut, timeoutSec);
      };
      req.on('socket', (socket) => {
        reset();
        socket.on('data', reset);
        req.once('close', () => socket.off('data', reset));
      });
      req.on('drain', reset);
      req.on('finish', reset);
    }
    req.on('error', (err) => finish(err));
    if (signal) {
      onAbort = () => req.destroy(new Error('Request aborted.'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.write(bodyStr);
    req.end();
  });
}

function extractResponsesText(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const chunks = [];
  for (const item of Array.isArray(data?.output) ? data.output : []) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.text === 'string' && item.text.trim()) chunks.push(item.text.trim());
    for (const block of Array.isArray(item.content) ? item.content : []) {
      if (!block || typeof block !== 'object') continue;
      if ((block.type === 'output_text' || block.type === 'text' || block.type === undefined) && typeof block.text === 'string' && block.text.trim()) {
        chunks.push(block.text.trim());
      }
    }
  }
  return chunks.join('\n\n').trim();
}

function extractChatText(data) {
  const choices = Array.isArray(data?.choices) ? data.choices : [];
  if (!choices.length || typeof choices[0] !== 'object') return '';
  const content = choices[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((item) => item && typeof item === 'object' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n')
      .trim();
  }
  return '';
}

export async function callResponses({ cacheKey, baseUrl, apiKey, model, messages, reasoningEffort = '', instructions = '', maxOutputTokens = null, timeoutSec = null, signal = null }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/responses`;
  const payload = { model, input: messages };
  if (maxOutputTokens != null) payload.max_output_tokens = maxOutputTokens;
  if (String(instructions || '').trim()) payload.instructions = String(instructions).trim();
  if (reasoningEffort && reasoningEffort !== 'none') payload.reasoning = { effort: reasoningEffort };

  let resp;
  try {
    resp = await postGatewayJson(url, { apiKey, timeoutSec, signal,
      payload: cacheKey ? { ...payload, prompt_cache_key: cacheKey } : payload });
  } catch (err) {
    if (!cacheKey || ![400, 422].includes(err.statusCode) || !/prompt_cache_key/i.test(err.message)) throw err;
    resp = await postGatewayJson(url, { apiKey, payload, timeoutSec, signal });
  }
  const { data, headers: resHeaders } = resp;
  if (data.error) {
    throw new Error(`Model error from ${model}: ${typeof data.error === 'string' ? data.error : JSON.stringify(data.error)}`);
  }
  const text = extractResponsesText(data);
  const usage = data.usage || {};
  const deg = inspectCodexResponseDegradation({
    requestedModel: model,
    servedModel: String(data.model || model),
    topP: data.top_p,
    headers: resHeaders,
  });
  const warnings = [];
  if (data.status === 'incomplete') {
    warnings.push(`Model output incomplete (${data.incomplete_details?.reason || 'upstream output limit'}).`);
  }
  if (deg.degraded) {
    warnings.push(`[Codex Passive Sentinel] Possible silent downgrade to luna detected (${deg.signals.join(', ')}).`);
  }
  const warning = warnings.length ? warnings.join(' ') : null;
  if (!text && !warning) {
    const rTokens = usage?.output_tokens_details?.reasoning_tokens;
    throw new Error(`Empty output from '${model}' on /v1/responses (status=${data.status}, reasoning_tokens=${rTokens ?? '-'}). Try increasing max_output_tokens.`);
  }
  return {
    text,
    warning,
    servedModel: String(data.model || model),
    usage,
    responseId: data.id || '',
    ...(deg.degraded ? { degradation: deg } : {}),
  };
}

export async function callChat({ baseUrl, apiKey, model, messages, reasoningEffort = '', instructions = '', maxOutputTokens = null, timeoutSec = null, signal = null }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`;
  const fullMessages = String(instructions || '').trim()
    ? [{ role: 'system', content: String(instructions).trim() }, ...messages]
    : [...messages];
  const payload = { model, messages: fullMessages };
  if (maxOutputTokens != null) payload.max_tokens = maxOutputTokens;
  if (reasoningEffort && reasoningEffort !== 'none') payload.reasoning_effort = reasoningEffort;

  let resp;
  try {
    resp = await postGatewayJson(url, { apiKey, payload, timeoutSec, signal });
  } catch (err) {
    const roleError = /\b(?:user|roles?|messages?)\b/i.test(err.message)
      && /\b(?:alternat(?:e|ing|ion)|consecutive|in a row|back.to.back)\b/i.test(err.message);
    if (!roleError || ![400, 422].includes(err.statusCode) || messages[0]?.role !== 'user' || messages[1]?.role !== 'user') throw err;
    const end = messages.findIndex((message) => message.role !== 'user');
    const count = end < 0 ? messages.length : end;
    const merged = { role: 'user', content: messages.slice(0, count).map((m) => m.content).join('\n\n') };
    const retry = [...fullMessages.slice(0, fullMessages.length - messages.length), merged, ...messages.slice(count)];
    resp = await postGatewayJson(url, { apiKey, payload: { ...payload, messages: retry }, timeoutSec, signal });
  }
  const { data } = resp;
  if (data.error) {
    throw new Error(`Model error from ${model}: ${typeof data.error === 'string' ? data.error : JSON.stringify(data.error)}`);
  }
  const text = extractChatText(data);
  const usage = data.usage || {};
  const warning = data.choices?.[0]?.finish_reason === 'length'
    ? 'Model output reached the upstream token limit (finish_reason=length).' : null;
  if (!text && !warning) {
    const rTokens = usage?.completion_tokens_details?.reasoning_tokens;
    throw new Error(`Empty output from '${model}' on /v1/chat/completions (reasoning_tokens=${rTokens ?? '-'}). Try increasing max_output_tokens.`);
  }
  return {
    text,
    warning,
    servedModel: String(data.model || model),
    usage,
    responseId: data.id || '',
  };
}


export function shouldRetryFallback(err) {
  if (err?.code === 'ERR_GEMPT_RESPONSE_TOO_LARGE' || err?.name === 'AbortError') return false;
  const code = err?.statusCode;
  if (code === 429) return true;
  if (Number.isFinite(code) && code >= 500) return true;
  if (code !== undefined) return false;
  return !/redirect rejected/i.test(String(err?.message || ''));
}
