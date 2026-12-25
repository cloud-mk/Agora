// Zero-dependency stdio-to-Streamable-HTTP bridge for Agora MCP.
// stdout is reserved strictly for valid JSON-RPC lines; diagnostics go to stderr.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

function getBaseUrl() {
  const raw = process.argv[2] || process.env.AGORA_URL || '';
  if (!raw) {
    throw new Error('Set AGORA_URL (or pass URL as first argument).');
  }
  const url = new URL(raw);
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

function sendStdout(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main() {
  const base = getBaseUrl();
  const endpoint = base.endsWith('/mcp') ? base : `${base}/mcp`;
  const token = getToken();

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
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
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(msg),
      });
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
      const result = await response.json();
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

main().catch((err) => {
  console.error('[agora-bridge] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
