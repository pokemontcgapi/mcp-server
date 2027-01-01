// Il trasporto HTTP e il profilo `store`: cio' che le directory di ChatGPT e di
// Claude controllano prima di elencare il server. Ogni test qui corrisponde a
// una regola loro, non a un dettaglio nostro.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/server';
import { Api, ApiError } from '../dist/api.js';
import { apiKeyVerifier, createApp, introspectionVerifier } from '../dist/http.js';
import { createServer, errorResult } from '../dist/server.js';

const PUBLIC = 'https://mcp.example.test/mcp';
const KEY = `ptcg_live_${'a'.repeat(40)}`;

function app(verifier = apiKeyVerifier(PUBLIC)) {
  return createApp({
    publicUrl: new URL(PUBLIC),
    issuer: new URL('https://example.test'),
    apiBaseUrl: 'http://api.internal',
    verifier,
  });
}

const rpc = (body, token) =>
  new Request(PUBLIC, {
    method: 'POST',
    headers: {
      // Un client vero manda sempre Host; una Request costruita a mano no.
      host: 'mcp.example.test',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
  });

/** La risposta e' JSON oppure un solo evento SSE: in entrambi i casi serve il messaggio. */
async function message(response) {
  const text = await response.text();
  const data = text.startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data: ')).slice(6);
  return JSON.parse(data);
}

function storeTools(t) {
  const register = t.mock.method(McpServer.prototype, 'registerTool');
  const server = createServer({ api: new Api('http://api.internal', KEY), profile: 'store' });
  return { server, tools: register.mock.calls.map(({ arguments: [name, config] }) => ({ name, config })) };
}

test('senza token: 401 con l indirizzo dei metadati della risorsa', async () => {
  const response = await app().fetch(rpc({ method: 'tools/list' }));
  assert.equal(response.status, 401);
  assert.match(
    response.headers.get('www-authenticate'),
    /resource_metadata="https:\/\/mcp\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/,
  );
});

test('i metadati della risorsa nominano l emittente, ai due indirizzi', async () => {
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const response = await app().fetch(new Request(`https://mcp.example.test${path}`, { headers: { host: 'mcp.example.test' } }));
    assert.equal(response.status, 200, path);
    const body = await response.json();
    assert.equal(body.resource, PUBLIC);
    assert.deepEqual(body.authorization_servers, ['https://example.test']);
  }
});

test('un Host che non e il nostro viene rifiutato', async () => {
  const response = await app().fetch(new Request(PUBLIC, { method: 'POST', headers: { host: 'evil.test' }, body: '{}' }));
  assert.equal(response.status, 403);
});

test('ogni richiesta chiama l API con il token di chi la fa', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push({ url: String(url), key: init.headers['x-api-key'] });
    return Response.json({ data: [{ slug: 'a', name: 'A', card_count: 1 }], meta: { limit: 1, count: 1, has_more: false } });
  });
  const one = app();
  const call = { method: 'tools/call', params: { name: 'ptcg_list_artists', arguments: { limit: 1 } } };
  const other = `ptcg_live_${'b'.repeat(40)}`;
  for (const token of [KEY, other]) {
    const body = await message(await one.fetch(rpc(call, token)));
    assert.equal(body.result.isError, undefined);
  }
  assert.deepEqual(seen.map((s) => s.key), [KEY, other]);
  assert.ok(seen.every((s) => s.url.startsWith('http://api.internal/v1/artists')));
});

test('una foto da 10 MiB in base64 passa il limite della libreria e arriva all API', async (t) => {
  // Il limite predefinito di createMcpHandler e' 4 MiB: sotto i 16 che il
  // nostro ingresso accetta, e sotto una foto di telefono in base64.
  const photo = Buffer.alloc(10 * 1024 * 1024, 7);
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push({ path: new URL(url).pathname, bytes: (await new Response(init.body).arrayBuffer()).byteLength });
    return Response.json({ data: null, meta: {} });
  });
  const call = {
    method: 'tools/call',
    params: { name: 'ptcg_identify_card_from_image', arguments: { image_base64: photo.toString('base64') } },
  };
  const response = await app().fetch(rpc(call, KEY));
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].path, '/v1/vision/identify');
  assert.ok(seen[0].bytes >= photo.byteLength, `arrivati ${seen[0].bytes} byte`);
});

test('tools/list su HTTP: tredici strumenti nel profilo store', async () => {
  const body = await message(await app().fetch(rpc({ method: 'tools/list' }, KEY)));
  assert.equal(body.result.tools.length, 13);
  for (const tool of body.result.tools) {
    assert.equal(typeof tool.title, 'string', tool.name);
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.annotations.openWorldHint, false, tool.name);
    assert.ok(tool.name.length <= 64, tool.name);
  }
});

test('profilo store: nessuna descrizione nomina crediti, piani, prove o prezzi', async (t) => {
  const { server, tools } = storeTools(t);
  try {
    assert.equal(tools.length, 13);
    // «price» da solo e' il dato che il catalogo serve; qui si cerca il
    // linguaggio di vendita.
    const forbidden = /credit|growth|developer|professional|enterprise|free trial|\btrial\b|pricing|subscri|upgrade|checkout|next_step|discount|€/i;
    for (const { name, config } of tools) {
      const text = JSON.stringify(config);
      assert.equal(forbidden.test(text), false, `${name}: ${text.match(forbidden)?.[0]}`);
    }
  } finally {
    await server.close();
  }
});

test('profilo store: un rifiuto commerciale non porta prezzi ne link d acquisto', () => {
  const details = {
    quota_limit: 800,
    plans_url: 'https://pokemontcgapi.com/pricing',
    next_step: { checkout_url: 'https://example.test/subscribe', handoff: 'Open https://example.test/subscribe (29 €/month).' },
  };
  const error = new ApiError(429, { code: 'QUOTA_EXCEEDED', message: 'Exhausted. Plans and prices: https://pokemontcgapi.com/pricing', details });
  const text = errorResult(error, { profile: 'store', hasKey: true }).content[0].text;
  assert.match(text, /^QUOTA_EXCEEDED: /);
  assert.match(text, /https:\/\/pokemontcgapi\.com\/account/);
  assert.doesNotMatch(text, /subscribe|pricing|€|month|800/);
});

test('profilo store: gli altri errori tengono i dettagli utili e perdono il listino', () => {
  const error = new ApiError(400, {
    code: 'INVALID_PARAMETER',
    message: 'Wrong field. Plans and prices: https://pokemontcgapi.com/pricing',
    details: { valid_fields: ['name'], plans_url: 'https://pokemontcgapi.com/pricing' },
  });
  const text = errorResult(error, { profile: 'store', hasKey: true }).content[0].text;
  assert.equal(text, 'INVALID_PARAMETER: Wrong field.\n{"valid_fields":["name"]}');
});

test('introspezione: token inattivo o emesso per un altra risorsa non passa', async (t) => {
  const answers = [{ active: false }, { active: true, aud: 'https://other.test/mcp', exp: 4102444800 }];
  t.mock.method(globalThis, 'fetch', async () => Response.json(answers.shift()));
  const verifier = introspectionVerifier({ url: 'http://api.internal/v1/oauth/introspect', resource: PUBLIC });
  await assert.rejects(verifier.verifyAccessToken('t1'), /not active/);
  await assert.rejects(verifier.verifyAccessToken('t2'), /not issued for this server/);
});

test('introspezione: una risposta buona resta in cache, un guasto dell API non e un 401', async (t) => {
  let calls = 0;
  let clock = 1_000_000;
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return Response.json({ active: true, aud: PUBLIC, client_id: 'c', scope: 'catalog:read prices:read', exp: 4102444800 });
  });
  const verifier = introspectionVerifier({ url: 'http://api.internal/i', resource: PUBLIC, now: () => clock });
  const info = await verifier.verifyAccessToken('good');
  assert.deepEqual(info.scopes, ['catalog:read', 'prices:read']);
  await verifier.verifyAccessToken('good');
  assert.equal(calls, 1);
  clock += 61_000;
  await verifier.verifyAccessToken('good');
  assert.equal(calls, 2);

  fetchMock.mock.mockImplementation(async () => new Response('down', { status: 503 }));
  const error = await verifier.verifyAccessToken('other').catch((e) => e);
  assert.equal(error.constructor.name, 'Error');
  assert.match(error.message, /503/);
});

test('il pacchetto ha un solo eseguibile', () => {
  // Con due `bin` nessuno dei quali si chiama come il pacchetto, `npx -y
  // @pokemontcgapi/mcp` non sa quale lanciare e fallisce: e' il comando che
  // ogni installazione esistente ha in configurazione.
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(pkg.bin), ['pokemontcgapi-mcp']);
});

test("il segreto del proxy accompagna l'introspezione e le chiamate all'API", async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push({ url: String(url), secret: init.headers['x-mcp-proxy-secret'] });
    if (String(url).endsWith('/introspect')) {
      return Response.json({ active: true, client_id: 'c', scope: 'catalog:read', exp: Math.floor(Date.now() / 1000) + 600, aud: PUBLIC });
    }
    return Response.json({ data: { rarities: ['Common'] } });
  });

  const verifier = introspectionVerifier({ url: 'http://api.internal/v1/oauth/introspect', resource: PUBLIC, proxySecret: 's3' });
  await verifier.verifyAccessToken('ptcgoat_x');
  await new Api('http://api.internal', 'ptcgoat_x', { 'x-mcp-proxy-secret': 's3' }).reference();
  // Il server stdio non ne ha: una chiave API non deve portarsi dietro l'header.
  await new Api('http://api.internal', 'ptcg_live_x').reference();

  assert.deepEqual(seen.map((call) => call.secret), ['s3', 's3', undefined]);
});

test('il profilo store toglie anche la coda del rimando al listino', () => {
  const error = new ApiError(403, {
    code: 'INVALID_QUERY',
    message: 'Wrong field. Plans and prices: https://pokemontcgapi.com/pricing (also GET /v1/billing/plans).',
  });
  const text = errorResult(error, { profile: 'store', hasKey: true }).content[0].text;
  assert.doesNotMatch(text, /pricing|billing|Plans/);
});

test('ogni profilo riusa i suoi tredici schemi compilati', async (t) => {
  const register = t.mock.method(McpServer.prototype, 'registerTool');
  const options = { api: new Api('http://api.internal', KEY) };
  const servers = ['local', 'local', 'store', 'store'].map((profile) => createServer({ ...options, profile }));
  try {
    const calls = register.mock.calls;
    assert.equal(calls.length, 52);
    for (const offset of [0, 26]) {
      for (let index = offset; index < offset + 13; index += 1) {
        const [name, first] = calls[index].arguments;
        const [otherName, second] = calls[index + 13].arguments;
        assert.equal(name, otherName);
        assert.ok(first.inputSchema, name);
        assert.equal(first.inputSchema, second.inputSchema, name);
      }
    }
    const [local, , store] = servers;
    for (const [name, property] of [
      ['ptcg_search_sealed', 'language'],
      ['ptcg_identify_card_from_image', 'include'],
    ]) {
      assert.match(local.toolInputSchemaJson(name).properties[property].description, /credits/i);
      assert.doesNotMatch(store.toolInputSchemaJson(name).properties[property].description, /credits/i);
    }
  } finally {
    await Promise.all(servers.map((server) => server.close()));
  }
});

test('admit rifiuta una richiesta senza token senza leggere lo stream', async () => {
  let pulls = 0;
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.close();
    },
  }, { highWaterMark: 0 });
  const transport = app();
  const response = await transport.admit(new Request(PUBLIC, {
    method: 'POST',
    headers: { host: 'mcp.example.test' },
    body,
    duplex: 'half',
  }));
  assert.equal(response.status, 401);
  assert.equal(pulls, 0);
});

test('fetch chiama il verificatore una volta sola per una richiesta ammessa', async (t) => {
  const verifier = apiKeyVerifier(PUBLIC);
  const verify = t.mock.method(verifier, 'verifyAccessToken');
  const transport = app(verifier);
  const response = await transport.fetch(rpc({ method: 'tools/list' }, KEY));
  assert.equal(response.status, 200);
  assert.equal((await message(response)).result.tools.length, 13);
  assert.equal(verify.mock.callCount(), 1);
});

test('handle restituisce lo stesso challenge di admit se il token è scaduto', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const authInfo = { token: KEY, clientId: 'test', scopes: [], expiresAt: Math.floor(Date.now() / 1000) - 1 };
  const verifier = { verifyAccessToken: async () => authInfo };
  const transport = app(verifier);
  t.after(() => transport.close());
  const request = rpc({ method: 'tools/call', params: { name: 'ptcg_list_artists', arguments: {} } }, KEY);

  const normal = await transport.admit(request);
  const response = await transport.handle(request, authInfo);
  const challenge = response.headers.get('www-authenticate');
  assert.equal(response.status, 401);
  assert.match(challenge, /^Bearer error="invalid_token".*resource_metadata=/);
  assert.equal(challenge, normal.headers.get('www-authenticate'));
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('handle usa il token ancora valido senza verificare di nuovo', async (t) => {
  const verifier = apiKeyVerifier(PUBLIC);
  const verify = t.mock.method(verifier, 'verifyAccessToken');
  const transport = app(verifier);
  t.after(() => transport.close());
  const request = rpc({ method: 'tools/list' }, KEY);
  const authInfo = await transport.admit(request);
  assert.equal(authInfo.token, KEY);

  const response = await transport.handle(request, authInfo);
  assert.equal(response.status, 200);
  assert.equal((await message(response)).result.tools.length, 13);
  assert.equal(verify.mock.callCount(), 1);
});

test('il preflight consente gli header mcp-method e mcp-name', async () => {
  const response = await app().fetch(new Request(PUBLIC, {
    method: 'OPTIONS',
    headers: { host: 'mcp.example.test', 'access-control-request-headers': 'mcp-method, mcp-name' },
  }));
  assert.equal(response.status, 204);
  assert.match(response.headers.get('access-control-allow-headers'), /, mcp-method, mcp-name$/);
});

test('i metadati dichiarano i metodi consentiti nel 405', async () => {
  const response = await app().fetch(new Request('https://mcp.example.test/.well-known/oauth-protected-resource/mcp', {
    method: 'POST',
    headers: { host: 'mcp.example.test' },
  }));
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET, OPTIONS');
});

test('il client predefinito omette la politica dei redirect su tutte le richieste', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const api = new Api('http://api.internal', KEY);
  await api.get('/get');
  await api.postImage('/image', new Uint8Array([1]));
  await api.postJson('/json', {});
  assert.equal(fetchMock.mock.callCount(), 3);
  for (const { arguments: [, options] } of fetchMock.mock.calls) {
    assert.equal(Object.hasOwn(options, 'redirect'), false);
  }
});

test('il trasporto HTTP rifiuta i redirect per introspezione, GET e i due tipi di POST', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    if (pathname === '/introspect') {
      return Response.json({ active: true, aud: PUBLIC, exp: Math.floor(Date.now() / 1000) + 600 });
    }
    if (pathname === '/v1/artists') return Response.json({ data: [] });
    return Response.json({ data: {} });
  });
  const transport = app(introspectionVerifier({ url: 'http://api.internal/introspect', resource: PUBLIC }));
  for (const [name, args] of [
    ['ptcg_list_artists', {}],
    ['ptcg_measure_centering', { image_base64: 'YQ==', face: 'front' }],
    ['ptcg_grade_centering', { front_lr: '55/45' }],
  ]) {
    const call = { method: 'tools/call', params: { name, arguments: args } };
    const response = await transport.fetch(rpc(call, KEY));
    assert.equal(response.status, 200);
    const body = await message(response);
    assert.equal(body.error, undefined);
    assert.equal(body.result.isError, undefined, name);
  }
  assert.deepEqual(
    fetchMock.mock.calls.map(({ arguments: [url, options] }) => [new URL(url).pathname, options.redirect]),
    [
      ['/introspect', 'error'],
      ['/v1/artists', 'error'],
      ['/v1/centering/measure', 'error'],
      ['/v1/centering/grade', 'error'],
    ],
  );
});
