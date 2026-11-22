import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { test } from 'node:test';

const STARTUP_TIMEOUT = 10_000;
const RESPONSE_TIMEOUT = 2000;
const EXIT_TIMEOUT = 3000;
const MAX_BODY = 16 * 1024 * 1024;
const KEY = `ptcg_test_${'a'.repeat(40)}`;
const PAYLOAD_TOO_LARGE = '{"error":"payload_too_large"}';
const RPC_HEADERS = {
  authorization: `Bearer ${KEY}`,
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
  'mcp-protocol-version': '2025-06-18',
};

function within(promise, timeout, message) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeout);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function launch(t, env = {}) {
  const child = spawn(process.execPath, ['dist/http-main.js'], {
    cwd: new URL('../', import.meta.url),
    env: {
      PATH: process.env.PATH,
      PORT: '0',
      PTCG_MCP_PUBLIC_URL: 'http://localhost/mcp',
      PTCG_BASE_URL: 'http://127.0.0.1:9',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'close');
  void exited.catch(() => {});
  child.stderr.setEncoding('utf8');
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    try {
      await within(exited, EXIT_TIMEOUT, 'HTTP child did not exit');
    } catch (error) {
      child.kill('SIGKILL');
      await within(exited, EXIT_TIMEOUT, 'HTTP child survived SIGKILL');
      throw error;
    }
  });
  return { child, exited, stderr: () => stderr };
}

function startHttp(t, apiBaseUrl) {
  return waitForAddress(launch(t, {
    PTCG_MCP_ACCEPT_API_KEYS: '1',
    ...(apiBaseUrl === undefined ? {} : { PTCG_BASE_URL: apiBaseUrl }),
  }));
}

async function waitForAddress({ child, exited, stderr }) {
  let onStderr;
  const listening = new Promise((resolve) => {
    onStderr = () => {
      const match = /listening on (\[[^\]]+\]|[^:\s]+):(\d+) for http:\/\/localhost\/mcp/.exec(stderr());
      if (match !== null) resolve({ address: match[1], port: Number(match[2]) });
    };
    child.stderr.on('data', onStderr);
  });
  try {
    return await within(Promise.race([
      listening,
      exited.then(([code, signal]) => {
        throw new Error(`HTTP child exited (${code ?? signal}): ${stderr()}`);
      }),
    ]), STARTUP_TIMEOUT, 'HTTP child did not report its address');
  } finally {
    child.stderr.off('data', onStderr);
  }
}

const endpoint = (port, path = '/mcp') => `http://127.0.0.1:${port}${path}`;
const rpc = (method, params) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });

function post(port, body, headers = RPC_HEADERS) {
  return fetch(endpoint(port), {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(RESPONSE_TIMEOUT),
  });
}

async function connect(t, port) {
  const socket = createConnection({ host: '127.0.0.1', port });
  t.after(() => socket.destroy());
  await once(socket, 'connect', { signal: AbortSignal.timeout(STARTUP_TIMEOUT) });
  return socket;
}

async function rawResponse(t, port, method, headers, upload) {
  const socket = await connect(t, port);
  let raw = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => { raw += chunk; });
  socket.write([`${method} /mcp HTTP/1.1`, 'Host: localhost', ...headers, '', ''].join('\r\n'));
  const signal = AbortSignal.timeout(RESPONSE_TIMEOUT);
  await Promise.all([
    once(socket, 'end', { signal }),
    once(socket, 'close', { signal }),
    upload?.(socket, signal),
  ]);
  return raw;
}

function assertPayloadTooLarge(raw) {
  assert.match(raw, /^HTTP\/1\.1 413 /);
  assert.match(raw, /^connection: close\r$/im);
  const separator = raw.indexOf('\r\n\r\n');
  const headers = raw.slice(0, separator);
  const body = raw.slice(separator + 4);
  if (/^transfer-encoding: chunked\r?$/im.test(headers)) {
    assert.equal(body, `${Buffer.byteLength(PAYLOAD_TOO_LARGE).toString(16)}\r\n${PAYLOAD_TOO_LARGE}\r\n0\r\n\r\n`);
  } else {
    assert.equal(body, PAYLOAD_TOO_LARGE);
  }
}

async function assertHealthy(port) {
  const health = await fetch(endpoint(port, '/healthz'), { signal: AbortSignal.timeout(RESPONSE_TIMEOUT) });
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok\n');
}

async function readRpcEvent(response) {
  assert.match(response.headers.get('content-type'), /^text\/event-stream(?:;|$)/i);
  const event = /^data: ?(.+)$/m.exec(await response.text());
  assert.ok(event, 'Manca un evento SSE con dati');
  return JSON.parse(event[1]);
}

test('il processo rifiuta di partire senza segreto in modalità OAuth', async (t) => {
  const { exited, stderr } = launch(t);
  assert.deepEqual(await within(exited, EXIT_TIMEOUT, 'HTTP child did not reject startup'), [1, null]);
  assert.match(stderr(), /PTCG_MCP_PROXY_SECRET is required/);
});

test('la modalità con chiave API ascolta su loopback e riporta la porta effettiva', async (t) => {
  const { address, port } = await startHttp(t);
  assert.equal(address, '127.0.0.1');
  assert.ok(port > 0);
});

test('la modalità OAuth ascolta su tutte le interfacce e inoltra il token all’API', async (t) => {
  const publicUrl = 'http://localhost/mcp';
  const secret = 'test-proxy-secret';
  const token = 'test-oauth-token';
  const publicFixture = new URL('./fixtures/reference.json', import.meta.url);
  const fixture = existsSync(publicFixture) ? publicFixture : new URL('../../fixtures/reference.json', import.meta.url);
  const { body } = JSON.parse(readFileSync(fixture, 'utf8'));
  const referenceHeaders = [];
  const upstream = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/oauth/introspect') {
      req.resume();
      const active = req.headers['x-mcp-proxy-secret'] === secret;
      const result = active ? { active, aud: publicUrl, exp: Math.floor(Date.now() / 1000) + 600 } : { active };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } else if (req.method === 'GET' && req.url === '/v1/reference') {
      referenceHeaders.push(req.headers);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    } else {
      res.writeHead(404).end();
    }
  });
  t.after(() => new Promise((resolve) => {
    upstream.close(resolve);
    upstream.closeAllConnections();
  }));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening', { signal: AbortSignal.timeout(STARTUP_TIMEOUT) });

  const { child, exited, stderr } = launch(t, {
    PTCG_MCP_PUBLIC_URL: publicUrl,
    PTCG_MCP_PROXY_SECRET: secret,
    PTCG_BASE_URL: endpoint(upstream.address().port, ''),
  });
  const { address, port } = await waitForAddress({ child, exited, stderr });
  assert.match(address, /^(?:\[::\]|0\.0\.0\.0)$/);
  await assertHealthy(port);

  const call = rpc('tools/call', { name: 'ptcg_get_reference', arguments: { vocabulary: 'rarities' } });
  const response = await post(port, call, { ...RPC_HEADERS, authorization: `Bearer ${token}` });
  assert.equal(response.status, 200);
  assert.equal((await readRpcEvent(response)).result.isError, undefined);
  assert.equal(referenceHeaders.length, 1);
  assert.equal(referenceHeaders[0]['x-mcp-proxy-secret'], secret);
  assert.equal(referenceHeaders[0]['x-api-key'], token);

  child.kill('SIGTERM');
  assert.deepEqual(await within(exited, EXIT_TIMEOUT, 'HTTP child did not exit after SIGTERM'), [0, null]);
});

test('senza token il server risponde 401 e chiude senza attendere il corpo dichiarato', async (t) => {
  const { port } = await startHttp(t);
  const raw = await rawResponse(t, port, 'POST', ['Content-Length: 1000000']);
  assert.match(raw, /^HTTP\/1\.1 401 /);
  assert.match(raw, /^connection: close\r$/im);
});

test('un Content-Length oltre il limite riceve 413 prima di inviare il corpo', async (t) => {
  const { port } = await startHttp(t);
  const raw = await rawResponse(t, port, 'POST', [`Authorization: Bearer ${KEY}`, `Content-Length: ${MAX_BODY + 1}`]);
  assertPayloadTooLarge(raw);
});

test('il corpo a blocchi oltre il limite riceve il 413 completo mentre il client sta ancora inviando', async (t) => {
  const { port } = await startHttp(t);
  const raw = await rawResponse(t, port, 'POST', [`Authorization: Bearer ${KEY}`, 'Transfer-Encoding: chunked'], async (socket, signal) => {
    const size = 1024 * 1024;
    const chunk = Buffer.concat([Buffer.from(`${size.toString(16)}\r\n`), Buffer.alloc(size), Buffer.from('\r\n')]);
    for (let sent = 0; sent < MAX_BODY; sent += size) {
      if (!socket.write(chunk)) await once(socket, 'drain', { signal });
    }
    // Il client lascia aperto l'upload per provare che il server non aspetta l'ultimo blocco.
    socket.write('1\r\nx\r\n');
  });
  assertPayloadTooLarge(raw);
});

test('GET autenticato risponde e chiude senza aspettare il corpo dichiarato', async (t) => {
  const { port } = await startHttp(t);
  const raw = await rawResponse(t, port, 'GET', [`Authorization: Bearer ${KEY}`, 'Content-Length: 1000']);
  assert.match(raw, /^HTTP\/1\.1 405 /);
  assert.match(raw, /^connection: close\r$/im);
});

test('TRACE riceve 405 e chiude senza aspettare il corpo dichiarato', async (t) => {
  const { port } = await startHttp(t);
  const raw = await rawResponse(t, port, 'TRACE', ['Content-Length: 10']);
  assert.match(raw, /^HTTP\/1\.1 405 /);
  assert.match(raw, /^allow: GET, POST, OPTIONS\r$/im);
  assert.match(raw, /^connection: close\r$/im);
  assert.match(raw, /\{"error":"method_not_allowed"\}/);
  await assertHealthy(port);
});

test('tools/list autenticato restituisce tredici strumenti sul processo HTTP', async (t) => {
  const { port } = await startHttp(t);
  const response = await post(port, rpc('tools/list'));
  assert.equal(response.status, 200);
  assert.equal((await readRpcEvent(response)).result.tools.length, 13);
});

test('dopo un JSON malformato il processo continua a rispondere', async (t) => {
  const { port } = await startHttp(t);
  const response = await post(port, '{');
  assert.equal(response.status, 400);
  await response.text();
  await assertHealthy(port);
});

test('il preflight senza corpo mantiene la connessione keep-alive', async (t) => {
  const { port } = await startHttp(t);
  const socket = await connect(t, port);
  socket.setEncoding('utf8');
  let raw = '';
  const preflight = new Promise((resolve) => {
    socket.on('data', (chunk) => {
      raw += chunk;
      if (raw.includes('\r\n\r\n')) resolve(raw);
    });
  });
  socket.write('OPTIONS /mcp HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
  const first = await within(preflight, RESPONSE_TIMEOUT, 'HTTP child did not answer preflight');
  assert.match(first, /^HTTP\/1\.1 204 /);
  assert.doesNotMatch(first, /^connection: close\r$/im);

  const ended = once(socket, 'end', { signal: AbortSignal.timeout(RESPONSE_TIMEOUT) });
  socket.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  await ended;
  assert.match(raw.slice(first.length), /^HTTP\/1\.1 200 /);
});

test('il processo resta disponibile quando il client si disconnette durante un tool', async (t) => {
  const upstream = createServer();
  t.after(() => new Promise((resolve) => {
    upstream.close(resolve);
    upstream.closeAllConnections();
  }));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening', { signal: AbortSignal.timeout(STARTUP_TIMEOUT) });
  const { port } = await startHttp(t, endpoint(upstream.address().port, ''));
  const socket = await connect(t, port);
  const call = rpc('tools/call', { name: 'ptcg_list_artists', arguments: {} });
  const received = once(upstream, 'request', { signal: AbortSignal.timeout(RESPONSE_TIMEOUT) });
  socket.write([
    'POST /mcp HTTP/1.1', 'Host: localhost', `Content-Length: ${Buffer.byteLength(call)}`,
    ...Object.entries(RPC_HEADERS).map(([name, value]) => `${name}: ${value}`),
    '', call,
  ].join('\r\n'));
  const [request] = await received;
  assert.match(request.url, /^\/v1\/artists\?/);

  const closed = once(socket, 'close', { signal: AbortSignal.timeout(RESPONSE_TIMEOUT) });
  socket.destroy();
  await closed;
  await assertHealthy(port);
});
