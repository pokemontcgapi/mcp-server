import { createRequire } from 'node:module';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { Api, ApiError, DEFAULT_BASE_URL, type Envelope } from './api.js';
import {
  GAMEPLAY_FIELDS,
  KOREAN_COVERAGE,
  LANGUAGE_CAVEAT,
  MEASURED_ON,
  PRICE_CAVEAT,
  REGION_CAVEAT,
  SEALED_COVERAGE,
} from './caveats.js';
import { batchMissing, missingText, type BatchResult } from './batch.js';
import { collect, type Verdict } from './collect.js';
import { MAX_ROWS, clampLimit, moreLine, table } from './render.js';

/**
 * Tredici strumenti, non venti.
 *
 * La tentazione e' mappare uno strumento per endpoint: e' meccanico e sembra
 * completo. Costa due cose. La prima e' che `tools/list` sta nel contesto a
 * OGNI turno, quindi venti schemi si pagano anche nelle conversazioni che non
 * toccano le carte. La seconda, peggiore, e' che costringe il modello a
 * incatenare chiamate — cerca il set, prendi il codice, elenca le carte,
 * prendi i prezzi — e ogni anello e' un punto in cui puo' sbagliare.
 *
 * Qui gli strumenti hanno la forma delle DOMANDE ("quali set giapponesi sono
 * usciti nel 2024", "quanto vale questo Charizard in euro"), e i parametri sono
 * enumerati dove l'API accetterebbe testo libero: un enum e' un errore che il
 * modello non puo' commettere.
 *
 * Cio' che NON e' esposto, e perche':
 * - gli endpoint di prezzo dedicati (`/v1/cards/{id}/prices`): rispondono 200,
 *   misurato il 2026-09-16, e sono l'unica strada per filtrare il locale delle
 *   quotazioni. Restano fuori perche' ptcg_get_card_prices fa lo stesso lavoro
 *   in una chiamata e a un credito invece di due; in cambio la tabella mostra
 *   il locale di ogni riga, che e' la cosa da non perdere;
 * - il feed delle modifiche: risponde benissimo (misurato il 2026-09-16:
 *   879.813 righe, ultima di stanotte), ed e' escluso per un'altra ragione,
 *   cioe' che serve a tenere allineata una copia locale e non a rispondere a
 *   una domanda dentro una conversazione. La frase «risponde 404» era falsa e
 *   stava nel sorgente pubblico;
 * - gli export bulk: un agente non deve tirarsi in contesto un dump.
 *
 * I sigillati sono entrati il 30/10/2026, il giorno in cui la linea cinese
 * semplificata e' arrivata in `/v1/sealed`: fino ad allora un agente a cui si
 * chiedeva «quanto vale un booster box cinese» non aveva uno strumento da
 * chiamare, e rispondeva con quello che sapeva, cioe' inventando. Due
 * strumenti, ricerca e prezzi, perche' la lista non incorpora le quotazioni.
 *
 * Il riconoscimento da foto e' l'unico strumento che non e' una lettura. Sta
 * qui perche' e' esattamente cio' che un agente multimodale non
 * puo' fare da solo: guardare una carta e riconoscerla dall'illustrazione e'
 * il compito su cui un modello generico allucina con la massima sicurezza —
 * dice "Charizard Base Set" davanti a una ristampa e non ha modo di sapere di
 * aver sbagliato. Qui la risposta e' misurata, e quando e' ambigua lo dichiara.
 */

/** Solo cio' che esiste davvero. Un enum e' una promessa. */
const REGIONS = ['WEST', 'JP', 'CN'] as const;
// Gli otto locali che hanno davvero righe in tabella, misurati il 2026-09-16:
// en 57.421, fr 42.858, de 42.604, ja 27.230, it 21.644, es 21.003, pt 13.822,
// zh 3.492. L'API ne accetta nove: `ko` resta fuori perche' ha zero righe, ed
// e' la regola per cui un enum non promette cio' che non esiste.
const LOCALES = ['en', 'fr', 'de', 'ja', 'it', 'es', 'pt', 'zh'] as const;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** Proiezione compatta: senza, ogni riga porta quaranta campi di cui il modello ne legge sei. */
const CARD_FIELDS = ['id', 'name', 'number', 'rarity', 'set_code', 'set_name', 'release_date', 'print_region', 'artist_name', 'index_eur'];

interface CardRow {
  id: string;
  /** L'id storico, quando esiste: `base1-4` per la carta che oggi e' `bs-4`. */
  legacy_id?: string | null;
  name: string;
  number: string;
  rarity: string | null;
  set_code: string;
  set_name: string;
  release_date: string | null;
  print_region: string;
  artist_name: string | null;
  index_eur: number | null;
}

interface SetRow {
  code: string;
  name: string;
  series: string | null;
  region: string;
  release_date: string | null;
  total: number | null;
  printed_total: number | null;
}

interface SealedRow {
  /** Lo sku: e' l'identificatore pubblico, lo stesso che apre /v1/sealed/{id}. */
  id: string;
  name: string;
  kind: string | null;
  set_code: string | null;
  set_name: string | null;
  release_date: string | null;
  /** Le lingue in cui il prodotto esiste fisicamente: `["zh"]` sulla linea cinese. */
  languages: string[];
  index_eur?: number | null;
  last_price_at?: string | null;
}

interface PriceRow {
  source: string;
  variant: string;
  basis: string;
  /** L'API risponde `amount`. Letto come `price`, la colonna usciva vuota. */
  amount: number;
  currency: string;
  /** Il locale della quotazione, che non e' la lingua del nome della carta. */
  locale: string | null;
  printing: string | null;
  condition: string | null;
  grading: { company: string | null; score: string } | null;
  as_of: string;
  sample_n: number | null;
  provenance: string;
}

function textResult(text: string, structured: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text }], structuredContent: structured };
}

/**
 * La riga di coda di una scansione: dice come continuare, o perche' non si
 * puo'. `narrow` e' il consiglio quando il limite si e' riempito a meta'
 * pagina; `more` e' cio' che potrebbe esserci oltre le pagine scorse.
 */
function scanTrailer(
  collected: { nextCursor: string | undefined; exhausted: boolean; truncatedMidPage: boolean; scannedPages: number },
  narrow: string,
  more: string,
): string {
  if (collected.nextCursor !== undefined) return `\n\nMore rows available. Call again with cursor="${collected.nextCursor}".`;
  if (collected.exhausted) return '';
  if (collected.truncatedMidPage) {
    return `\n\nThe row limit filled in the middle of a page, so there is no cursor to continue from: one here would skip the rest of that page. ${narrow}`;
  }
  return `\n\nScan stopped after ${collected.scannedPages} pages${more}`;
}

/**
 * Il messaggio dell'API dice «mandala come header X-Api-Key»: giusto per un
 * client HTTP, sbagliato qui. Un modello non puo' mettere header su questo
 * trasporto, e provando a farlo gira a vuoto invece di chiedere la sola cosa
 * che sblocca la situazione, cioe' una variabile nella configurazione.
 */
const MISSING_KEY_HELP = [
  'PTCG_API_KEY is not set for this MCP server. Every tool but ptcg_get_reference fails without it: that one reads a public route. ptcg_get_catalogue_status is not an exception, because after the public /v1/status it reads one set per print region, which is not public.',
  'This cannot be fixed from inside the conversation: it is an environment variable in the MCP client configuration.',
  'Ask the user to add it, then restart the client. A signup takes one call, no dashboard and no card:',
  '',
  'Generate the Idempotency-Key once per signup and keep it with the request body:',
  '',
  'IDEM=$(uuidgen)',
  '',
  `curl -s -X POST "${process.env['PTCG_BASE_URL'] ?? DEFAULT_BASE_URL}/v1/accounts/free" \\`,
  '  -H "Content-Type: application/json" \\',
  '  -H "Idempotency-Key: $IDEM" \\',
  '  -d \'{"email":"you@example.com","source":"mcp-server"}\'',
  '',
  'Lost the response? Repeat the exact same request (same Idempotency-Key, same body byte for byte, same network: same public IPv4 or the same IPv6 /64) within 24 hours and the response comes back, if stored, secret included; it is the original response, so a key rotated or revoked since then is not revived. A new Idempotency-Key for the same email returns 409 ACCOUNT_EXISTS; the same key with a different body returns 409 IDEMPOTENCY_CONFLICT.',
  'We store only a hash of the key; the signup response is kept for 24 hours so the same request can be replayed. Save `data.key.secret` now.',
  'If each command runs in a fresh shell, store the Idempotency-Key with the request body, privately: it is enough to fetch the secret again.',
  'If replay is unavailable, [sign in](https://pokemontcgapi.com/account) and rotate the key, or use /v1/accounts/recover with an already verified email to get a new secret.',
  'Put data.key.secret in PTCG_API_KEY. Details: https://pokemontcgapi.com/mcp',
].join('\n');

/**
 * Il profilo decide cosa il server dice di soldi.
 *
 * `local` e' il pacchetto che uno installa con la propria chiave: costi in
 * crediti, nomi dei piani e la frase di consegna col link al checkout sono
 * informazione utile a chi paga. `store` e' il server remoto elencato nelle
 * directory di ChatGPT e di Claude: li' le regole vietano a un plugin di
 * mostrare piani, prezzi, prove gratuite e link d'acquisto, anche nelle
 * descrizioni degli strumenti, e un rifiuto puo' solo rimandare a una pagina
 * informativa.
 */
export type Profile = 'local' | 'store';

export interface ServerOptions {
  /** Il client verso l'API. Senza, uno costruito dall'ambiente (PTCG_API_KEY). */
  readonly api?: Api;
  readonly profile?: Profile;
}

interface ErrorContext {
  readonly profile: Profile;
  readonly hasKey: boolean;
}

const localContext = (): ErrorContext => ({ profile: 'local', hasKey: (process.env['PTCG_API_KEY'] ?? '') !== '' });

export const ACCOUNT_URL = 'https://pokemontcgapi.com/account';

/** I rifiuti che dipendono dal piano o dal consumo dell'account, non dalla richiesta. */
const COMMERCIAL_CODES = new Set([
  'PLAN_REQUIRED',
  'UPGRADE_REQUIRED',
  'TRIAL_EXPIRED',
  'QUOTA_EXCEEDED',
  'CARD_ALLOWANCE_EXCEEDED',
  'LIMIT_EXCEEDED',
]);

/** Le chiavi di `details` che portano prezzi, piani o link d'acquisto. */
const COMMERCIAL_DETAILS = new Set(['next_step', 'plans_url', 'checkout_url', 'portal_url', 'offers', 'offer', 'upgrade', 'recommended_plan']);

/**
 * Il testo di un errore per il profilo `store`.
 *
 * Un rifiuto commerciale diventa una frase fissa: il messaggio dell'API nomina
 * piani e prezzi e rimanda al checkout, cioe' quello che la directory vieta.
 * Gli altri errori passano, perche' `details.valid_fields` e simili sono cio'
 * che permette al modello di correggersi, ma senza le chiavi commerciali e
 * senza il rimando al listino che l'API appende ad alcuni messaggi.
 */
function storeErrorText(error: ApiError): string {
  const step = error.details?.['next_step'];
  if (COMMERCIAL_CODES.has(error.code) || (typeof step === 'object' && step !== null)) {
    return `${error.code}: the connected account does not include this, or has used up its allowance for the period. ` +
      `Tell the user as written and do not retry. Their account: ${ACCOUNT_URL}`;
  }
  const kept = Object.entries(error.details ?? {}).filter(([key]) => !COMMERCIAL_DETAILS.has(key));
  const detail = kept.length === 0 ? '' : `\n${JSON.stringify(Object.fromEntries(kept))}`;
  return `${error.message.replace(/\s*Plans and prices: \S+(?: \(also GET \/v1\/billing\/plans\)\.)?/g, '')}${detail}`;
}

/**
 * Un errore dell'API torna come `isError`, non come eccezione: il modello deve
 * poterlo leggere e correggersi da solo. `details.valid_fields` e simili sono
 * la parte utile, quindi si riportano invece di essere riassunti.
 */
export function errorResult(error: unknown, context: ErrorContext = localContext()) {
  if (error instanceof ApiError) {
    if (context.profile === 'store') {
      return { isError: true, content: [{ type: 'text' as const, text: storeErrorText(error) }] };
    }
    // Vuota, non solo assente: `"env": {"PTCG_API_KEY": ""}` e un segnaposto
    // non espanso sono il modo piu' comune di sbagliare la configurazione, e
    // sono esattamente i casi in cui questo aiuto serve.
    if (error.code === 'MISSING_API_KEY' && !context.hasKey) {
      return { isError: true, content: [{ type: 'text' as const, text: MISSING_KEY_HELP }] };
    }
    const step = error.details?.['next_step'];
    const handoff = typeof step === 'object' && step !== null &&
      'handoff' in step && typeof step.handoff === 'string' ? `${step.handoff}\n` : '';
    const detail = error.details === undefined ? '' : `\n${JSON.stringify(error.details)}`;
    // `error.message` porta gia' il codice davanti (vedi ApiError): ripeterlo
    // qui dava "MISSING_API_KEY: MISSING_API_KEY: …" a ogni errore.
    return {
      isError: true,
      content: [{ type: 'text' as const, text: `${handoff}${error.message}${detail}` }],
    };
  }
  return {
    isError: true,
    content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
  };
}

/**
 * La versione che il server dichiara nell'`initialize` viene dal manifesto, non
 * da una costante.
 *
 * Era scritta a mano, ed e' rimasta '0.1.0' quando il pacchetto e' passato a
 * 0.1.1: per un giro, ogni client che si collegava riceveva una versione falsa —
 * cioe' l'unico dato con cui chi apre una segnalazione dice quale build sta
 * usando. Un valore che va aggiornato a mano in due posti si disallinea, non
 * "puo'" disallinearsi.
 *
 * `createRequire` invece di un `import ... with { type: 'json' }` perche' il JSON
 * sta FUORI da `rootDir`, e includerlo cambierebbe la forma di `dist/`. Da
 * `dist/server.js` come da `src/server.ts` il percorso relativo e' lo stesso.
 */
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

const COMMERCIAL_HANDOFF = ' If the result carries next_step, show its handoff sentence and URL to the user verbatim and do not retry.';
const STORE_REFUSAL = ' If a call is refused because the connected account does not include it, tell the user as written and do not retry.';

type CompiledInputSchema<T = unknown> = ReturnType<typeof fromJsonSchema<T>>;

// Ajv conserva gli schemi per identita'. Si riusano solo quelli compilati,
// separati per profilo perche' alcune descrizioni dipendono da paid().
const inputSchemas: Record<Profile, Map<string, CompiledInputSchema>> = {
  local: new Map(),
  store: new Map(),
};

export function createServer(options: ServerOptions = {}): McpServer {
  // Il client e' di QUESTA istanza, non del modulo: sul trasporto HTTP ogni
  // richiesta arriva con la credenziale di un utente diverso, e un client
  // condiviso addebiterebbe a uno le chiamate di un altro.
  const api = options.api ?? new Api();
  const profile: Profile = options.profile ?? 'local';
  const schemas = inputSchemas[profile];
  function inputSchema<T>(name: string, compile: () => CompiledInputSchema<T>): CompiledInputSchema<T> {
    const cached = schemas.get(name);
    if (cached !== undefined) return cached as CompiledInputSchema<T>;
    const schema = compile();
    schemas.set(name, schema);
    return schema;
  }
  const store = profile === 'store';
  const fail = (error: unknown) => errorResult(error, { profile, hasKey: api.hasKey });
  const handoff = store ? STORE_REFUSAL : COMMERCIAL_HANDOFF;
  /** Testo che parla di crediti o di piani: nel profilo `store` si sostituisce o cade. */
  const paid = (local: string, inStore = ''): string => (store ? inStore : local);
  // Nel profilo `store` il mondo e' dichiarato chiuso: gli strumenti leggono un
  // catalogo delimitato, ed e' la lettura che la directory di ChatGPT chiede.
  const readOnly = { ...READ_ONLY, openWorldHint: !store };
  const withheldLine = (names: readonly string[]): string =>
    store
      ? `\n\nNot included for the connected account, not missing from the catalogue: ${names.join(', ')}.`
      : `\n\nWithheld by the plan of this key, not missing from the catalogue: ${names.join(', ')}.`;
  const server = new McpServer(
    { name: 'pokemontcgapi', version },
    { capabilities: { tools: {} } },
  );

  // ── 1 · ricerca carte ─────────────────────────────────────────────────────
  server.registerTool(
    'ptcg_search_cards',
    {
      title: 'Search Pokémon cards',
      description:
        'Search the Pokémon TCG card catalogue by name, set, print region, rarity, artist or release window. ' +
        'Returns one row per printing with its set, rarity, illustrator and euro price index. ' +
        REGION_CAVEAT +
        ' ' +
        LANGUAGE_CAVEAT +
        ' ' +
        GAMEPLAY_FIELDS +
        handoff,
      annotations: readOnly,
      inputSchema: inputSchema('ptcg_search_cards', () => fromJsonSchema<{
        name?: string;
        set?: string;
        region?: string;
        rarity?: string;
        artist?: string;
        released_from?: string;
        released_to?: string;
        lang?: string;
        order_by?: string;
        limit?: number;
        cursor?: string;
        q?: string;
      }>({
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Card name or part of it, e.g. "charizard".' },
          set: {
            type: 'string',
            description: 'Set code, e.g. "bs", "sv3", or several separated by commas. Use ptcg_list_sets to find it.',
          },
          region: { type: 'string', enum: [...REGIONS], description: 'Print region of the set the card belongs to.' },
          rarity: { type: 'string', description: 'Exact printed rarity. Use ptcg_get_reference to list valid values.' },
          artist: { type: 'string', description: 'Illustrator name.' },
          released_from: { type: 'string', description: 'ISO date, inclusive lower bound on the set release date.' },
          released_to: { type: 'string', description: 'ISO date, inclusive upper bound on the set release date.' },
          lang: { type: 'string', enum: [...LOCALES], description: 'Return card names in this locale.' },
          order_by: {
            type: 'string',
            description:
              'Up to 4 comma-separated sort keys: id (default), name, number, rarity, hp, index_eur, last_price_at, ' +
              'updated_at, created_at, release_date, set, artist. Prefix a key with "-" for descending order, ' +
              'e.g. "-release_date". The final tiebreaker is id.',
          },
          limit: { type: 'integer', minimum: 1, maximum: MAX_ROWS, description: `Rows, capped at ${MAX_ROWS}.` },
          cursor: { type: 'string', description: 'Opaque cursor from a previous call. Never construct one.' },
          q: {
            type: 'string',
            description:
              'Escape hatch: raw Lucene-style query. Field names are camelCase and dotted (set.code, ' +
              'set.releaseDate, nationalPokedexNumbers) while response keys are snake_case. Only use this ' +
              'when the named arguments above cannot express the question.',
          },
        },
        additionalProperties: false,
      })),
    },
    async (args) => {
      try {
        const clauses: string[] = [];
        // Niente wildcard iniziali: l'API le rifiuta con QUERY_UNSUPPORTED, e
        // ha ragione — un pattern che comincia per "*" non ha prefisso su cui
        // cercare. `name:charizard` gia' matcha come sottostringa.
        if (args.name !== undefined && args.name !== '') clauses.push(`name:${JSON.stringify(args.name)}`);
        if (args.rarity !== undefined && args.rarity !== '') clauses.push(`rarity:${JSON.stringify(args.rarity)}`);
        if (args.artist !== undefined && args.artist !== '') clauses.push(`artist:${JSON.stringify(args.artist)}`);
        if (args.released_from !== undefined) clauses.push(`set.releaseDate:[${args.released_from} TO *]`);
        if (args.released_to !== undefined) clauses.push(`set.releaseDate:[* TO ${args.released_to}]`);
        // La regione filtra l'API (`set.region` e' nella grammatica): scorrerla
        // qui voleva dire pagare 2 crediti a pagina per scartare righe WEST.
        if (args.region !== undefined) clauses.push(`set.region:${args.region}`);
        if (args.q !== undefined && args.q !== '') clauses.push(args.q);

        const limit = clampLimit(args.limit);

        const collected = await collect<CardRow>(
          (cursor) =>
            api.get<Envelope<CardRow>>('/v1/cards', {
              q: clauses.length === 0 ? undefined : clauses.join(' '),
              set: args.set,
              lang: args.lang,
              orderBy: args.order_by,
              cursor: cursor ?? args.cursor,
              limit,
              // Dal 2026-09-10 l'indice sulle righe di lista si chiede: 1 credito
              // ogni 50 righe, e dal 2026-09-30 e' anche il prezzo della lista
              // nuda (per 50 righe chieste). Senza, `index_eur` in `select`
              // torna righe senza il campo e `meta.withheld: ["index"]`.
              include: 'index',
              select: CARD_FIELDS,
            }),
          (): Verdict => 'keep',
          limit,
        );

        const rows = collected.rows;
        const text =
          table(
            ['id', 'name', 'set', 'rarity', 'region', 'released', 'EUR idx'],
            rows.map((c) => [c.id, c.name, c.set_code, c.rarity, c.print_region, c.release_date, c.index_eur]),
          ) +
          scanTrailer(
            collected,
            'Narrow the query (a set, a rarity, a tighter release window) or raise limit.',
            ' without reaching the end of the catalogue; there may be more matches.',
          );

        return textResult(text, { cards: rows, complete: collected.exhausted });
      } catch (error) {
        return fail(error);
      }
    },
  );

  // ── 2 · carte per id ──────────────────────────────────────────────────────
  server.registerTool(
    'ptcg_get_cards',
    {
      title: 'Get Pokémon cards by id',
      description:
        'Fetch one or many cards by id, in a single call. Ids join set code and collector number, ' +
        'e.g. "bs-4"; the historical alias "base1-4" resolves on the same route. ' +
        'A complete native id wins over a legacy alias; otherwise the legacy resolves even with a JP set prefix. ' +
        'Unresolved ids are listed in missing, ' +
        'with existing candidates in missing_details when the API provides them. ' +
        GAMEPLAY_FIELDS +
        handoff,
      annotations: readOnly,
      inputSchema: inputSchema('ptcg_get_cards', () => fromJsonSchema<{ ids: string[]; lang?: string; include_prices?: boolean }>({
        type: 'object',
        properties: {
          ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 100,
            description: 'Card ids, 1 to 100.',
          },
          lang: { type: 'string', enum: [...LOCALES] },
          include_prices: { type: 'boolean', description: 'Attach the full price list to each card.' },
        },
        required: ['ids'],
        additionalProperties: false,
      })),
    },
    async (args) => {
      try {
        const ids = args.ids.slice(0, 100);
        const body = await api.get<BatchResult<CardRow>>('/v1/cards/batch', {
          ids,
          lang: args.lang,
          include: args.include_prices === true ? 'prices' : 'index',
          // `legacy_id` sta nella proiezione perche' serve a dire chi manca:
          // `base1-4` torna come `bs-4`, e senza il confronto sull'alias il
          // server dichiarava mancante una carta che aveva in mano.
          select: args.include_prices === true ? undefined : [...CARD_FIELDS, 'legacy_id'],
        });

        const missingDetails = batchMissing(ids, body);
        // Manteniamo l'array di stringhe del tool per i client MCP esistenti.
        const missing = missingDetails.map((item) => item.id);
        const text =
          table(
            ['id', 'name', 'set', 'rarity', 'region', 'released', 'EUR idx'],
            body.data.map((c) => [c.id, c.name, c.set_code, c.rarity, c.print_region, c.release_date, c.index_eur]),
          ) +
          missingText(missingDetails);

        return textResult(text, { cards: body.data, requested: body.requested, found: body.found, missing, missing_details: missingDetails });
      } catch (error) {
        return fail(error);
      }
    },
  );

  // ── 3 · prezzi ────────────────────────────────────────────────────────────
  server.registerTool(
    'ptcg_get_card_prices',
    {
      title: 'Get prices for a Pokémon card',
      description:
        'Every current price observation for one card, each with its source, basis, printing, grade, sample ' +
        'size and the day it is for. ' +
        PRICE_CAVEAT +
        handoff,
      annotations: readOnly,
      inputSchema: inputSchema('ptcg_get_card_prices', () => fromJsonSchema<{ id: string; currency?: string }>({
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Card id, e.g. "bs-4" or "base1-4".' },
          currency: {
            type: 'string',
            enum: ['EUR', 'USD'],
            description: 'Only show rows already denominated in this currency. Nothing is ever converted.',
          },
        },
        required: ['id'],
        additionalProperties: false,
      })),
    },
    async (args) => {
      try {
        const { body: card, withheld } = await api.getWithWithheld<{ id: string; name: string; index_eur: number | null; last_price_at: string | null; prices?: PriceRow[] }>(
          `/v1/cards/${encodeURIComponent(args.id)}`,
          { include: 'prices' },
        );

        const all = card.prices ?? [];
        const rows = args.currency === undefined ? all : all.filter((p) => p.currency === args.currency);

        // I prezzi non si tagliano: vedi il commento in render.ts.
        const text =
          `${card.name} (${card.id}) — composite index ${card.index_eur ?? '—'} EUR, last recomputed ${card.last_price_at ?? '—'}\n\n` +
          table(
            // `loc` e' in tabella perche' senza il modello confronta una
            // quotazione francese con una inglese come se fossero la stessa
            // cosa: `include=prices` su una carta restituisce ogni locale che
            // il piano concede, e la valuta non dice la lingua.
            ['source', 'variant', 'basis', 'price', 'cur', 'loc', 'printing', 'grade', 'as_of', 'n'],
            rows.map((p) => [
              p.source,
              p.variant,
              p.basis,
              p.amount,
              p.currency,
              p.locale,
              p.printing,
              p.grading === null ? null : `${p.grading.company ?? 'any grader'} ${p.grading.score}`,
              p.as_of,
              p.sample_n,
            ]),
          ) +
          (withheld.length === 0 ? '' : withheldLine(withheld));

        return textResult(text, {
          card: { id: card.id, name: card.name, index_eur: card.index_eur, last_price_at: card.last_price_at },
          prices: rows,
          ...(withheld.length === 0 ? {} : { withheld }),
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  // ── 4 · set ───────────────────────────────────────────────────────────────
  server.registerTool(
    'ptcg_list_sets',
    {
      title: 'List Pokémon TCG sets',
      description:
        'Every set with its code, series, print region, release date and, where we hold it, printed total: no Japanese set has one. One call answers ' +
        'questions like "every Japanese set released in 2024". ' +
        REGION_CAVEAT +
        handoff,
      annotations: readOnly,
      inputSchema: inputSchema('ptcg_list_sets', () => fromJsonSchema<{
        region?: string;
        series?: string;
        name?: string;
        released_from?: string;
        released_to?: string;
        order_by?: string;
        limit?: number;
        cursor?: string;
      }>({
        type: 'object',
        properties: {
          region: { type: 'string', enum: [...REGIONS] },
          series: { type: 'string', description: 'Era or series name, e.g. "Scarlet & Violet".' },
          name: { type: 'string', description: 'Set name or part of it.' },
          released_from: { type: 'string', description: 'ISO date, inclusive lower bound.' },
          released_to: { type: 'string', description: 'ISO date, inclusive upper bound.' },
          order_by: { type: 'string', description: 'e.g. "-release_date" (default) or "release_date".' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_ROWS },
          cursor: { type: 'string' },
        },
        additionalProperties: false,
      })),
    },
    async (args) => {
      try {
        const limit = clampLimit(args.limit);
        const orderBy = args.order_by ?? '-release_date';
        // L'ordinamento di default e' per data decrescente: appena una riga e'
        // piu' vecchia del limite inferiore, tutte le successive lo sono, e la
        // scansione puo' fermarsi. E' cio' che rende praticabile "i set
        // giapponesi del 2024" in una sola chiamata.
        const descendingByDate = orderBy === '-release_date';

        const collected = await collect<SetRow>(
          (cursor) =>
            api.get<Envelope<SetRow>>('/v1/sets', {
              region: args.region,
              series: args.series,
              // `q` su /v1/sets e' testo libero, NON la grammatica a campi
              // delle carte: `name:Base` non trova nulla, `Base` si'.
              q: args.name,
              orderBy,
              // `cursor ?? args.cursor`: quello locale vale dalla seconda
              // pagina in poi, ma la PRIMA richiesta deve partire da dove il
              // chiamante ha detto. Senza, un client che continua ricominciava
              // dall'inizio e rileggeva le stesse righe per sempre.
              cursor: cursor ?? args.cursor,
              limit: 100,
            }),
          (set): Verdict => {
            if (set.release_date === null) {
              return args.released_from === undefined && args.released_to === undefined ? 'keep' : 'skip';
            }
            if (args.released_to !== undefined && set.release_date > args.released_to) return 'skip';
            if (args.released_from !== undefined && set.release_date < args.released_from) {
              return descendingByDate ? 'stop' : 'skip';
            }
            return 'keep';
          },
          limit,
        );

        const rows = collected.rows;
        const text =
          table(
            ['code', 'name', 'region', 'released', 'printed', 'total'],
            rows.map((set) => [set.code, set.name, set.region, set.release_date, set.printed_total, set.total]),
          ) +
          scanTrailer(collected, 'Narrow the window or raise limit.', '; there may be more matching sets.');

        return textResult(text, { sets: rows, complete: collected.exhausted });
      } catch (error) {
        return fail(error);
      }
    },
  );

  // ── 5 · vocabolari ────────────────────────────────────────────────────────
  server.registerTool(
    'ptcg_get_reference',
    {
      title: 'List the closed vocabularies',
      description:
        'The exact strings the catalogue uses for types, supertypes, subtypes and rarities. Call this before ' +
        'filtering on a rarity or a type rather than guessing the wording — "Rare Rainbow" and "Rainbow Rare" ' +
        'are not the same string, and only one of them matches.' +
        handoff,
      annotations: readOnly,
      inputSchema: inputSchema('ptcg_get_reference', () => fromJsonSchema<{ vocabulary: string }>({
        type: 'object',
        properties: {
          vocabulary: { type: 'string', enum: ['types', 'supertypes', 'rarities', 'subtypes'] },
        },
        required: ['vocabulary'],
        additionalProperties: false,
      })),
    },
    async (args) => {
      try {
        // Da `/v1/reference`, non da `/v1/<vocabolario>`: quelle quattro rotte
        // non esistono e non sono mai esistite. Vedi `Api.reference()`.
        const vocabularies = await api.reference();
        const values = vocabularies[args.vocabulary];
        if (values === undefined) {
          // Non un 404 travestito: se un giorno l'API rinomina una chiave,
          // questo dice QUALI ci sono invece di lasciare l'agente a indovinare.
          return textResult(
            `Unknown vocabulary "${args.vocabulary}". The catalogue publishes: ` +
              `${Object.keys(vocabularies).sort().join(', ')}.`,
            { vocabulary: args.vocabulary, available: Object.keys(vocabularies).sort() },
          );
        }
        const note = values.length === 0 ? ' (this vocabulary is not populated in the catalogue today)' : '';
        return textResult(`${args.vocabulary}${note}:\n${values.join('\n')}`, {
          vocabulary: args.vocabulary,
          values,
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  // ── 6 · illustratori ──────────────────────────────────────────────────────
  server.registerTool(
    'ptcg_list_artists',
    {
      title: 'List card illustrators',
      description:
        'Illustrators with the number of cards each has drawn, deduplicated across 30 years of printings. ' +
        'Use the returned name with the artist argument of ptcg_search_cards to get their cards.' +
        handoff,
      annotations: readOnly,
      inputSchema: inputSchema('ptcg_list_artists', () => fromJsonSchema<{ name?: string; limit?: number; cursor?: string }>({
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Illustrator name or part of it.' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_ROWS },
          cursor: { type: 'string' },
        },
        additionalProperties: false,
      })),
    },
    async (args) => {
      try {
        const body = await api.get<Envelope<{ slug: string; name: string; card_count: number }>>('/v1/artists', {
          q: args.name,
          limit: clampLimit(args.limit),
          cursor: args.cursor,
        });

        const text =
          table(['slug', 'name', 'cards'], body.data.map((a) => [a.slug, a.name, a.card_count])) +
          moreLine(body.meta, body.links?.next);

        return textResult(text, { artists: body.data, meta: body.meta ?? null });
      } catch (error) {
        return fail(error);
      }
    },
  );

  // ── 7 · copertura ─────────────────────────────────────────────────────────
  /**
   * Questo strumento esiste per una ragione sola, ed e' la regola 4.
   *
   * Un modello a cui viene chiesto "questa API ha le carte coreane?" altrimenti
   * risponderebbe deducendolo da un enum o da un nome di prodotto, cioe'
   * inventando. Qui la risposta e' un fatto misurato che arriva da una chiamata,
   * ed e' scritta a lettere.
   */
  server.registerTool(
    'ptcg_get_catalogue_status',
    {
      title: 'What this catalogue actually covers',
      description:
        'Live counts and coverage for the catalogue: sets per print region, card total, which locales carry ' +
        'card names, and which data is explicitly NOT present. Call this before telling a user what the API ' +
        'can and cannot answer.' +
        handoff,
      annotations: readOnly,
      inputSchema: inputSchema('ptcg_get_catalogue_status', () => fromJsonSchema<Record<string, never>>({ type: 'object', properties: {}, additionalProperties: false })),
    },
    async () => {
      try {
        const status = await api.get<{ catalog: { sets: number; cards: number; sealed: number }; sources: unknown[] }>(
          '/v1/status',
        );

        const perRegion = await Promise.all(
          (['WEST', 'JP', 'CN', 'KR'] as const).map(async (region) => {
            const body = await api.get<Envelope<SetRow>>('/v1/sets', { region, limit: 1 });
            return { region, sets: body.meta?.total_count ?? 0 };
          }),
        );

        const coverage = {
          measured_at: new Date().toISOString(),
          sets: status.catalog.sets,
          cards: status.catalog.cards,
          sealed_products: status.catalog.sealed,
          sets_by_print_region: Object.fromEntries(perRegion.map((r) => [r.region, r.sets])),
          card_name_locales: [...LOCALES],
          // I valori ammessi da `?source=`, copiati da `validSources` nel Go.
          // Nel 2026-09 diceva `EBAY_SOLD` quando il Go non lo conosceva, e chi ci
          // filtrava prendeva un 400. Dal 2026-11-25 esiste davvero (venduti
          // gradati, base SOLD) accanto a `EBAY` (inserzioni attive, ASKING).
          price_sources: ['TCGPLAYER', 'PRICECHARTING', 'CARDMARKET', 'CARDTRADER', 'EBAY', 'EBAY_SOLD', 'COMMUNITY', 'PTCG_INDEX'],
          coverage_notes: [KOREAN_COVERAGE, GAMEPLAY_FIELDS, LANGUAGE_CAVEAT, SEALED_COVERAGE],
        };

        const text = [
          `Catalogue: ${status.catalog.sets} sets, ${status.catalog.cards} cards, ${status.catalog.sealed} sealed products.`,
          '',
          table(['print region', 'sets'], perRegion.map((r) => [r.region, r.sets])),
          '',
          `Card-name locales: ${LOCALES.join(', ')}`,
          `Price sources: ${coverage.price_sources.join(', ')}`,
          '',
          KOREAN_COVERAGE,
          '',
          GAMEPLAY_FIELDS,
          '',
          SEALED_COVERAGE,
        ].join('\n');

        return textResult(text, coverage);
      } catch (error) {
        return fail(error);
      }
    },
  );

  // ── 8 · sigillati: ricerca ────────────────────────────────────────────────
  /**
   * La lista non ha un filtro di lingua, e «i booster box cinesi» e' la
   * domanda per cui questi strumenti esistono: `language` scorre pagine da
   * 100 e tiene le righe la cui `languages` contiene il valore, con le garanzie
   * di `collect` (il taglio si dichiara, il cursore solo a pagina intera). Le
   * pagine costano 2 crediti l'una, ed e' scritto nella descrizione.
   */
  server.registerTool(
    'ptcg_search_sealed',
    {
      title: 'Search sealed products',
      description:
        'Booster boxes, booster packs, elite trainer boxes, tins, blisters and collections, by name, set, kind or ' +
        'language, each with its set, release date, the languages it physically exists in and its euro index. ' +
        'Covers the international, Japanese and Simplified Chinese lines: the Chinese line carries languages ["zh"]. ' +
        paid(
          '1 credit per 50 rows; a language filter scans pages of 100 (2 credits each) and keeps the matching rows. ',
          'A language filter scans the catalogue page by page and keeps the matching rows. ',
        ) +
        'Quotes are a separate call, ptcg_get_sealed_prices, with the id returned here.' +
        handoff,
      annotations: readOnly,
      inputSchema: inputSchema('ptcg_search_sealed', () => fromJsonSchema<{
        name?: string;
        set?: string;
        kind?: string;
        language?: string;
        lang?: string;
        order_by?: string;
        limit?: number;
        cursor?: string;
      }>({
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Product name or part of it, e.g. "evolving skies booster box", or an exact sku.' },
          set: { type: 'string', description: 'Set code, slug or alternate id, as returned by ptcg_list_sets.' },
          kind: {
            type: 'string',
            description:
              'Product kind as printed in the kind column: BOOSTER_BOX, BOOSTER_PACK, ETB, TIN, BLISTER, COLLECTION and ' +
              'others. Read the values off a search rather than guessing; an unknown kind returns no rows.',
          },
          language: {
            type: 'string',
            description:
              'Keep only products whose languages contains this ISO 639-1 code, e.g. "zh" for the Simplified Chinese ' +
              'line, "ja", "en".' +
              paid(' Scans pages of 100 at 2 credits each.'),
          },
          lang: { type: 'string', enum: [...LOCALES], description: 'Return product names in this locale, falling back to English.' },
          order_by: {
            type: 'string',
            description:
              '"-release_date" (default), "release_date", "name", "sku", "updated_at", "set", "-index_eur" or ' +
              '"-last_price_at". Every order ends on sku.',
          },
          limit: { type: 'integer', minimum: 1, maximum: MAX_ROWS, description: `Rows, capped at ${MAX_ROWS}.` },
          cursor: { type: 'string', description: 'Opaque cursor from a previous call. Never construct one.' },
        },
        additionalProperties: false,
      })),
    },
    async (args) => {
      try {
        const limit = clampLimit(args.limit);
        const language =
          args.language === undefined || args.language.trim() === '' ? undefined : args.language.trim().toLowerCase();

        const collected = await collect<SealedRow>(
          (cursor) =>
            api.get<Envelope<SealedRow>>('/v1/sealed', {
              // `q` su /v1/sealed e' testo libero sul nome o uno sku esatto,
              // NON la grammatica a campi delle carte.
              q: args.name,
              set: args.set,
              kind: args.kind === undefined ? undefined : args.kind.trim().toUpperCase(),
              lang: args.lang,
              orderBy: args.order_by,
              cursor: cursor ?? args.cursor,
              limit: language === undefined ? limit : 100,
              // L'indice costa quanto la lista nuda (1 credito ogni 50 righe
              // chieste): senza, la colonna EUR resterebbe vuota.
              include: 'index',
            }),
          (product): Verdict => (language === undefined || product.languages.includes(language) ? 'keep' : 'skip'),
          limit,
        );

        const rows = collected.rows;
        const text =
          table(
            ['id', 'name', 'kind', 'set', 'languages', 'released', 'EUR idx'],
            rows.map((p) => [p.id, p.name, p.kind, p.set_code, p.languages.join(','), p.release_date, p.index_eur]),
          ) +
          scanTrailer(
            collected,
            'Narrow the query (a set, a kind, a name) or raise limit.',
            language === undefined
              ? '; there may be more matches.'
              : ` without reaching the end of the sealed catalogue; there may be more products in "${language}".`,
          );

        return textResult(text, { products: rows, complete: collected.exhausted });
      } catch (error) {
        return fail(error);
      }
    },
  );

  // ── 9 · sigillati: prezzi ─────────────────────────────────────────────────
  /**
   * Due chiamate e non una: la lista non incorpora le quotazioni
   * (`include=prices` su /v1/sealed e' un 400), quindi il nome e le lingue del
   * prodotto arrivano da `/v1/sealed/{id}` e le righe da `/prices`. Tre crediti
   * in tutto, scritti nella descrizione.
   */
  server.registerTool(
    'ptcg_get_sealed_prices',
    {
      title: 'Get prices for a sealed product',
      description:
        'Every current price observation for one sealed product, by the id ptcg_search_sealed returns (its sku), ' +
        'each with its source, basis, the language the box is printed in and the day it is for, plus the product ' +
        'index in euro. ' +
        paid('3 credits: one for the product, two for the quotes. ') +
        SEALED_COVERAGE +
        ' Never quote a price without its as_of date and its source.' +
        handoff,
      annotations: readOnly,
      inputSchema: inputSchema('ptcg_get_sealed_prices', () => fromJsonSchema<{ id: string; currency?: string }>({
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Product id (its sku) or slug, e.g. "evolving-skies-booster-box".' },
          currency: {
            type: 'string',
            enum: ['EUR', 'USD'],
            description: 'Only show rows already denominated in this currency. Nothing is ever converted.',
          },
        },
        required: ['id'],
        additionalProperties: false,
      })),
    },
    async (args) => {
      try {
        const path = `/v1/sealed/${encodeURIComponent(args.id)}`;
        const product = await api.get<SealedRow>(path);
        const prices = await api.get<{
          data: { sealed_id: string; index: { eur: number; as_of: string } | null; quotes: PriceRow[] };
          meta: { quotes: number; delayed_hours: number; withheld?: string[] };
        }>(`${path}/prices`);

        const all = prices.data.quotes;
        const rows = args.currency === undefined ? all : all.filter((p) => p.currency === args.currency);
        const withheld = prices.meta.withheld ?? [];
        const index = prices.data.index;

        // I prezzi non si tagliano: vedi il commento in render.ts.
        const text =
          `${product.name} (${product.id}) — ${product.kind ?? '—'}, set ${product.set_code ?? '—'}, ` +
          `languages ${product.languages.length === 0 ? '—' : product.languages.join(', ')}; ` +
          `index ${index === null ? '—' : `${index.eur} EUR as of ${index.as_of}`}\n\n` +
          table(
            // `loc` e' la lingua in cui la scatola e' stampata: un box cinese e
            // uno inglese dello stesso set sono due prodotti e due prezzi.
            ['source', 'variant', 'basis', 'price', 'cur', 'loc', 'as_of', 'n'],
            rows.map((p) => [p.source, p.variant, p.basis, p.amount, p.currency, p.locale, p.as_of, p.sample_n]),
          ) +
          (withheld.length === 0 ? '' : withheldLine(withheld));

        return textResult(text, {
          product: {
            id: product.id,
            name: product.name,
            kind: product.kind,
            set_code: product.set_code,
            set_name: product.set_name,
            languages: product.languages,
            index_eur: product.index_eur ?? null,
            last_price_at: product.last_price_at ?? null,
          },
          index,
          prices: rows,
          ...(withheld.length === 0 ? {} : { withheld }),
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  // ── 10 · riconoscimento da foto ───────────────────────────────────────────
  /**
   * L'unico strumento che scrive qualcosa (un'immagine) e l'unico che costa 25
   * crediti invece di uno. Entrambe le cose stanno nella descrizione, perche' un
   * modello che non le sa lo mette in un ciclo.
   *
   * Il contratto verso il modello e' scritto per essere difficile da sbagliare:
   * la risposta dice a lettere cosa fare in ognuno dei tre casi, invece di
   * lasciare che sia il modello a dedurre cosa significhi `ambiguous`. Un
   * assistente che consegna la ristampa sbagliata in una collezione fa un danno
   * che l'utente scopre mesi dopo, quando prova a venderla.
   */
  server.registerTool(
    'ptcg_identify_card_from_image',
    {
      title: 'Identify a card from a photo',
      description:
        'Recognise a Pokemon card from a photograph and return ranked candidates. Use this instead of guessing ' +
        'from what you see in an image: reprints share their artwork, so visual identification alone cannot ' +
        'name a printing, and this tool says so when it cannot. ' +
        paid(
          'Costs 25 credits per call against 1 for a lookup — do not call it in a loop. ',
          'It is the most expensive call here: do not call it in a loop. ',
        ) +
        'Pass `set` or `region` when the user has told you either.' +
        paid(
          ' Included from the Growth plan up: on a trial or Developer key it answers PLAN_REQUIRED without ' +
            'spending credits, and retrying will not change that.',
          ' Not every account includes it: a refusal says so, and retrying will not change that.',
        ) +
        handoff,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        // NON idempotente: la stessa foto costa 25 crediti ogni volta che la
        // mandi. Dichiararlo idempotente inviterebbe un client a ritentare.
        idempotentHint: false,
        openWorldHint: !store,
      },
      inputSchema: inputSchema('ptcg_identify_card_from_image', () => fromJsonSchema<{ image_base64: string; set?: string; region?: string; top_k?: number; include?: string }>({
        type: 'object',
        properties: {
          image_base64: {
            type: 'string',
            description: 'The photograph, base64-encoded. A data: URL prefix is accepted and stripped.',
          },
          set: { type: 'string', description: 'Set code to restrict to, e.g. "sv3". Resolves reprint ties.' },
          region: { type: 'string', enum: [...REGIONS], description: 'Print region to restrict to.' },
          top_k: { type: 'integer', minimum: 1, maximum: 10, description: 'Candidates to return. Default 3.' },
          include: { type: 'string', description: 'Optional index, prices, or index,prices.' + paid(' Adds 1 and/or 4 credits for top_k <= 10.') },
        },
        required: ['image_base64'],
        additionalProperties: false,
      })),
    },
    async ({ image_base64, set, region, top_k, include }) => {
      try {
        const cleaned = image_base64.includes(',') && image_base64.startsWith('data:')
          ? image_base64.slice(image_base64.indexOf(',') + 1)
          : image_base64;
        const bytes = Uint8Array.from(Buffer.from(cleaned, 'base64'));
        if (bytes.byteLength === 0) {
          throw new ApiError(400, { code: 'INVALID_PARAMETER', message: 'image_base64 decoded to nothing.' });
        }

        const fields: Record<string, string> = {};
        if (set !== undefined) fields['set'] = set;
        if (region !== undefined) fields['region'] = region;
        if (top_k !== undefined) fields['top_k'] = String(top_k);
        if (include !== undefined) fields['include'] = include;

        const body = await api.postImage<{
          data: {
            decision: 'match' | 'ambiguous' | 'no_match';
            id: string | null;
            candidates: {
              id: string;
              name: string;
              number: string;
              set: { code: string; name: string; print_region: string };
              rarity: string | null;
              index_eur?: number | null;
              last_price_at?: string | null;
              prices?: unknown[];
              distance: number;
              confidence: number;
            }[];
          };
          meta: { regions_detected: number; cards_indexed: number };
          withheld?: string[];
        }>('/v1/vision/identify', bytes, fields);

        // La riga di istruzione viene PRIMA della tabella, non dopo: un modello
        // che legge dall'alto deve incontrare il vincolo prima dei dati su cui
        // sarebbe tentato di agire.
        const verdict =
          body.data.decision === 'match'
            ? `MATCH — one candidate is clearly closest. Safe to treat ${body.data.id} as the card.`
            : body.data.decision === 'ambiguous'
              ? 'AMBIGUOUS — two or more printings share this illustration and cannot be told apart from the ' +
                'image. Do NOT pick one. Present the candidates to the user, or ask which set it came from ' +
                'and call again with `set`.'
              : body.meta.regions_detected === 0
                ? 'NO MATCH — and no card-shaped region was found in the photo at all. Ask for a photo where ' +
                  'the card fills more of the frame, on a plain background. This is a framing problem, not ' +
                  'evidence that the card is missing from the catalogue.'
                : 'NO MATCH — a card was found in the photo but nothing in the catalogue is close enough. ' +
                  'Do not guess a name from what you see.';

        const rows = body.data.candidates.map((c) => [
          c.id,
          c.name,
          `${c.set.code} ${c.number}`,
          c.set.print_region,
          c.rarity ?? '—',
          c.distance,
          ...(include === undefined ? [] : [c.index_eur ?? '—', c.prices?.length ?? '—']),
        ]);

        const text = [
          verdict,
          '',
          rows.length === 0
            ? 'No candidates within range.'
            : table(['id', 'name', 'set / no.', 'region', 'rarity', 'distance', ...(include === undefined ? [] : ['index EUR', 'quotes'])], rows),
          '',
          'distance is 0-512, lower is closer: signature Hamming distance or round(cosine distance × 340), clamped to 0-512; nothing above 170 is returned. ' +
            `Signature index: ${body.meta.cards_indexed} card images.`,
          ...(body.withheld?.length ? [`${paid('Plan withheld', 'Not included for the connected account')}: ${body.withheld.join(', ')}.`] : []),
        ].join('\n');

        return textResult(text, body.data);
      } catch (error) {
        return fail(error);
      }
    },
  );

  // No confirm tool: an assistant cannot assert that a person reviewed the lines.
  const centeringPlan = paid(
    ' Growth and higher; Developer excluded. Verified Free trial: 5 measure and 5 confirm calls independently; grade and standards have no separate trial call counter. ',
    ' Not every account includes it: a refusal says so. ',
  );
  const centeringDisclaimer = 'Always display: ceiling from centering alone, not a prediction of the final grade. Never call results verified or certified.';
  const centeringAnnotations = { ...readOnly, idempotentHint: false };
  const ratioSchema = {
    oneOf: [
      { type: 'number', minimum: 0, maximum: 100, not: { const: 1 } },
      { type: 'string', description: 'Known ratio, e.g. 55/45 or 0.55. Do not guess face or axis.' },
      { type: 'array', items: { type: ['number', 'string'] }, minItems: 2, maxItems: 2 },
    ],
  };
  const houseSchema = { type: 'string', enum: ['PSA', 'BGS', 'CGC', 'SGC'] };
  const faceSchema = { type: 'string', enum: ['front', 'back'] };
  server.registerTool('ptcg_measure_centering', {
    title: 'Measure card centering from a photo',
    description: 'Measure ratios, uncertainty and editable geometry from one face. ' + paid('Costs 25 credits; do not call in a loop.', 'An expensive call: do not call in a loop.') + ' needs-review without grade ceilings is expected. If corners are wrong, ask the person to correct them and measure again. Grade ceilings follow a person checking or moving the lines in the app (confirm is deliberately not an MCP tool), or known ratios via ptcg_grade_centering. Never claim an assistant checked the lines on behalf of a person.' + centeringPlan + centeringDisclaimer + handoff,
    annotations: centeringAnnotations,
    inputSchema: inputSchema('ptcg_measure_centering', () => fromJsonSchema<{
      image_base64: string; face: 'front' | 'back'; card_size?: 'standard' | 'small'; corners?: { x: number; y: number }[];
    }>({
      type: 'object', properties: {
        image_base64: { type: 'string', description: 'Photo bytes as base64, optionally a data URL. Entire API body <=10 MiB; single-frame image <=40 MP.' },
        face: faceSchema,
        card_size: { type: 'string', enum: ['standard', 'small'], default: 'standard' },
        corners: { type: 'array', minItems: 4, maxItems: 4, description: 'Optional TL, TR, BR, BL points in EXIF-oriented image pixels reduced to longest edge <=2560 px. Do not invent corrections.', items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'], additionalProperties: false } },
      }, required: ['image_base64', 'face'], additionalProperties: false,
    })),
  }, async ({ image_base64, face, card_size, corners }) => {
    try {
      const cleaned = image_base64.startsWith('data:') ? image_base64.slice(image_base64.indexOf(',') + 1) : image_base64;
      const bytes = Uint8Array.from(Buffer.from(cleaned, 'base64'));
      if (bytes.byteLength === 0) throw new ApiError(400, { code: 'INVALID_PARAMETER', message: 'image_base64 decoded to nothing.' });
      const fields: Record<string, string> = { face };
      if (card_size !== undefined) fields['card_size'] = card_size;
      if (corners !== undefined) fields['corners'] = JSON.stringify(corners);
      const body = await api.postImage<{ data: Record<string, unknown> }>('/v1/centering/measure', bytes, fields);
      return textResult('Show ratios, uncertainty and warnings. needs-review is expected. A person must review the lines in the app before confirm. ' + centeringDisclaimer + '\n' + JSON.stringify(body.data), body.data);
    } catch (error) { return fail(error); }
  });
  server.registerTool('ptcg_grade_centering', {
    title: 'Grade known centering ratios',
    description: 'Calculate centering-only maximum grades from ratios already known. ' + paid('Costs 1 credit. ') + 'Supply at least one face/axis ratio; never guess missing faces or axes. Read incomplete, missing_faces and missing_axes; missing measurements can lower the ceiling. Numeric 1 is ambiguous; use 55, 0.55, 55/45 or [55,45]. Do not mix nested and corresponding flat fields.' + centeringPlan + centeringDisclaimer + handoff,
    annotations: centeringAnnotations,
    inputSchema: inputSchema('ptcg_grade_centering', () => fromJsonSchema<Record<string, unknown>>({
      type: 'object', properties: {
        front_lr: ratioSchema, front_tb: ratioSchema, back_lr: ratioSchema, back_tb: ratioSchema,
        front: { type: 'object', properties: { lr: ratioSchema, tb: ratioSchema }, anyOf: [{ required: ['lr'] }, { required: ['tb'] }], additionalProperties: false },
        back: { type: 'object', properties: { lr: ratioSchema, tb: ratioSchema }, anyOf: [{ required: ['lr'] }, { required: ['tb'] }], additionalProperties: false },
        house: houseSchema,
      }, anyOf: ['front_lr', 'front_tb', 'back_lr', 'back_tb', 'front', 'back'].map((name) => ({ required: [name] })), additionalProperties: false,
    })),
  }, async (args) => {
    try {
      const body = await api.postJson<{ data: Record<string, unknown> }>('/v1/centering/grade', args);
      return textResult(centeringDisclaimer + '\n' + JSON.stringify(body.data), body.data);
    } catch (error) { return fail(error); }
  });
  server.registerTool('ptcg_get_centering_standards', {
    title: 'Read centering standards',
    description: 'Read PSA/BGS/CGC/SGC centering thresholds and sources. ' + paid('Costs 1 credit. ') + 'Preserve official/interpreted/approximate source status and rounding rules; SGC has no published back table. Source review dates describe provenance, not result certification.' + centeringPlan + centeringDisclaimer + handoff,
    annotations: centeringAnnotations,
    inputSchema: inputSchema('ptcg_get_centering_standards', () => fromJsonSchema<{ house?: string; face?: string }>({ type: 'object', properties: { house: houseSchema, face: faceSchema }, additionalProperties: false })),
  }, async (args) => {
    try {
      const body = await api.get<{ data: Record<string, unknown> }>('/v1/centering/standards', args);
      return textResult(centeringDisclaimer + '\n' + JSON.stringify(body.data), body.data);
    } catch (error) { return fail(error); }
  });

  return server;
}

export { MEASURED_ON };
