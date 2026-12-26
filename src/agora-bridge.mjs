// Zero-dependency stdio-to-Streamable-HTTP bridge for Agora MCP.
// stdout is reserved strictly for valid JSON-RPC lines; diagnostics go to stderr.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

function getBaseUrl() {
  const raw = process.argv[2] || process.env.AGORA_URL || '';
  if (!raw) {
    throw new Error('Set AGORA_URL (or pass URL as first argument).');
  }
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash) throw new Error('Credentials and parameters do not belong in the URL.');
  const isLoopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    throw new Error('AGORA_URL must use https:// (or http:// on loopback).');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function getToken() {
  if (process.env.AGORA_TOKEN_FILE) {
    return readFileSync(process.env.AGORA_TOKEN_FILE, 'utf8').trim();
  }
  if (process.env.AGORA_TOKEN) {
    return process.env.AGORA_TOKEN.trim();
  }
  throw new Error('Set AGORA_TOKEN or AGORA_TOKEN_FILE.');
}

export async function bridge(input, output, base, token) {
  const endpoint = base.endsWith('/mcp') ? base : base + '/mcp';
  const sendStdout = obj => output.write(JSON.stringify(obj) + '\n');
  let version;
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      sendStdout({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    const isNotification = msg && typeof msg === 'object' && !Object.hasOwn(msg, 'id');
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
        headers: {
          ...(version ? { 'MCP-Protocol-Version': version } : {}),
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(msg),
      });
      const body = await response.text();
      if (isNotification) continue;
      if (!response.ok) {
        console.error(`[agora-bridge] HTTP ${response.status} from ${endpoint}`);
        sendStdout({
          jsonrpc: '2.0',
          id: msg?.id ?? null,
          error: { code: -32001, message: `Agora server returned HTTP ${response.status}.` },
        });
        continue;
      }
      if (response.status === 202 || response.status === 204 || !body.trim()) {
        sendStdout({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'No JSON-RPC result received.' } });
        continue;
      }
      const result = JSON.parse(body);
      if (result?.jsonrpc !== '2.0' || result.id !== msg.id || !('result' in result || 'error' in result)) {
        throw new Error('Invalid JSON-RPC response');
      }
      if (msg.method === 'initialize') version = result.result?.protocolVersion;
      sendStdout(result);
    } catch (err) {
      console.error('[agora-bridge] request failed:', err instanceof Error ? err.message : err);
      if (!isNotification) {
        sendStdout({
          jsonrpc: '2.0',
          id: msg?.id ?? null,
          error: { code: -32001, message: 'Failed to reach Agora server.' },
        });
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await bridge(process.stdin, process.stdout, getBaseUrl(), getToken());
  } catch {
    console.error('[agora-bridge] Check AGORA_URL and AGORA_TOKEN_FILE or AGORA_TOKEN.');
    process.exitCode = 1;
  }
}
