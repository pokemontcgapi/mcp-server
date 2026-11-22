#!/usr/bin/env node
/**
 * Entry HTTP: mette `createApp` dietro `node:http`.
 *
 * L'adattatore fra `node:http` e Request/Response e' scritto qui invece di
 * aggiungere `@modelcontextprotocol/node`: chi installa il
 * pacchetto per usarlo su stdio non deve scaricare una dipendenza che serve
 * solo al nostro container.
 *
 * Non e' un secondo `bin` del pacchetto: con due, `npx -y @pokemontcgapi/mcp`
 * non saprebbe quale lanciare. Il container lo avvia con `node dist/http-main.js`.
 *
 * Ambiente:
 *   PORT                        default 8080
 *   PTCG_MCP_PUBLIC_URL         default https://mcp.pokemontcgapi.com/mcp
 *   PTCG_OAUTH_ISSUER           default https://pokemontcgapi.com
 *   PTCG_BASE_URL               default https://api.pokemontcgapi.com
 *   PTCG_MCP_INTROSPECTION_URL  default <PTCG_BASE_URL>/v1/oauth/introspect
 *   PTCG_MCP_PROXY_SECRET       obbligatorio: lo stesso valore di MCP_PROXY_SECRET dell'API
 *                               (si legge anche con quel nome)
 *   PTCG_MCP_ALLOWED_HOSTS      nomi host in piu', separati da virgola
 *   PTCG_MCP_ACCEPT_API_KEYS=1  solo in locale: una chiave API come Bearer
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DEFAULT_BASE_URL } from './api.js';
import { apiKeyVerifier, createApp, introspectionVerifier } from './http.js';

// Il corpo piu' grande e' una foto in base64 dentro un JSON-RPC: l'API accetta
// 10 MiB di immagine, che in base64 sono poco piu' di 13.
const MAX_BODY = 16 * 1024 * 1024;

const log = (message: string): void => {
  process.stderr.write(`[pokemontcgapi-mcp-http] ${message}\n`);
};

const env = (name: string, fallback: string): string => {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
};

const publicUrl = new URL(env('PTCG_MCP_PUBLIC_URL', 'https://mcp.pokemontcgapi.com/mcp'));
const apiBaseUrl = env('PTCG_BASE_URL', DEFAULT_BASE_URL).replace(/\/+$/, '');
const acceptApiKeys = process.env['PTCG_MCP_ACCEPT_API_KEYS'] === '1';
// `MCP_PROXY_SECRET` e' il nome che legge l'API: accettarlo anche qui permette
// ai due container di caricare lo stesso file, e un valore solo non diverge.
const proxySecret = env('PTCG_MCP_PROXY_SECRET', env('MCP_PROXY_SECRET', ''));
// Senza segreto l'API rifiuta ogni token e ogni introspezione: meglio non
// partire che rispondere 401 a tutti senza dire perche'.
if (!acceptApiKeys && proxySecret === '') {
  log('PTCG_MCP_PROXY_SECRET is required (the same value as MCP_PROXY_SECRET on the API).');
  process.exit(1);
}

const app = createApp({
  publicUrl,
  issuer: new URL(env('PTCG_OAUTH_ISSUER', 'https://pokemontcgapi.com')),
  apiBaseUrl,
  proxySecret,
  verifier: acceptApiKeys
    ? apiKeyVerifier(publicUrl.href)
    : introspectionVerifier({
        url: env('PTCG_MCP_INTROSPECTION_URL', `${apiBaseUrl}/v1/oauth/introspect`),
        resource: publicUrl.href,
        proxySecret,
      }),
  allowedHosts: env('PTCG_MCP_ALLOWED_HOSTS', '').split(',').map((host) => host.trim()).filter((host) => host !== ''),
  onerror: (error) => log(error.message),
});

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Se si supera il limite, il socket serve ancora per consegnare il 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function payloadTooLarge(res: ServerResponse): void {
  res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end('{"error":"payload_too_large"}');
}

async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  let sourceFailed = false;
  const contentLength = Number(req.headers['content-length']);
  let unreadBody = contentLength > 0 || req.headers['transfer-encoding'] !== undefined;

  const writeHead = (status: number, headers: Record<string, string>): ServerResponse => {
    // La connessione non è riutilizzabile finché il corpo resta da leggere.
    if (unreadBody) headers['connection'] = 'close';
    return res.writeHead(status, headers);
  };

  try {
    const method = req.method ?? 'GET';
    // Fetch rifiuta questi metodi nel costruttore di Request.
    if (method === 'TRACE' || method === 'TRACK' || method === 'CONNECT') {
      writeHead(405, { 'content-type': 'application/json', allow: 'GET, POST, OPTIONS' }).end(
        '{"error":"method_not_allowed"}',
      );
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }

    // L'origine e' quella pubblica, non l'header Host: dietro il proxy l'Host
    // puo' essere il nome del container, e la risorsa dichiarata deve restare una.
    const url = new URL(req.url ?? '/', publicUrl.origin);
    const init = { method, headers, signal: abort.signal };
    const request = new Request(url, init);
    const admission = await app.admit(request);
    if (abort.signal.aborted) return;

    let response: Response;
    if (admission instanceof Response) {
      response = admission;
    } else {
      if (contentLength > MAX_BODY) return payloadTooLarge(res);
      // Request vieta un corpo su GET e HEAD: rispondiamo senza aspettare l'upload.
      const body = unreadBody && method !== 'GET' && method !== 'HEAD' ? await readBody(req) : undefined;
      if (abort.signal.aborted) return;
      if (body === null) return payloadTooLarge(res);
      if (body !== undefined) unreadBody = false;
      const admittedRequest = body === undefined ? request : new Request(url, { ...init, body });
      response = await app.handle(admittedRequest, admission);
      if (abort.signal.aborted) {
        await response.body?.cancel();
        return;
      }
    }

    writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body === null) {
      res.end();
      return;
    }
    // Una risposta SSE resta aperta. Se la sorgente fallisce, pipeline puo'
    // chiudere la risposta e far scattare lo stesso segnale del client.
    const source = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
    source.once('error', () => { sourceFailed = !abort.signal.aborted; });
    await pipeline(source, res);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (!sourceFailed && abort.signal.aborted &&
        (code === 'ERR_STREAM_PREMATURE_CLOSE' || (code === 'ECONNRESET' && !req.complete))) return;
    log(error instanceof Error ? error.message : String(error));
    if (res.headersSent) {
      res.destroy();
    } else if (!res.destroyed) {
      writeHead(500, { 'content-type': 'application/json' }).end('{"error":"server_error"}');
    }
  }
}

const server = createServer(serve);

const port = Number(env('PORT', '8080'));
server.listen(port, acceptApiKeys ? '127.0.0.1' : undefined, () => {
  const bound = server.address();
  if (bound === null || typeof bound === 'string') return;
  const address = bound.family === 'IPv6' ? `[${bound.address}]` : bound.address;
  const notice = acceptApiKeys ? ' (API KEYS ACCEPTED AS BEARER, local testing only)' : '';
  log(`listening on ${address}:${bound.port} for ${publicUrl.href}${notice}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close();
    void app.close().finally(() => process.exit(0));
  });
}
