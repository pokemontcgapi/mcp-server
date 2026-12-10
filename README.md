# @pokemontcgapi/mcp

[![npm](https://img.shields.io/npm/v/%40pokemontcgapi%2Fmcp)](https://www.npmjs.com/package/@pokemontcgapi/mcp) [![license](https://img.shields.io/npm/l/%40pokemontcgapi%2Fmcp)](./LICENSE) [![Glama](https://glama.ai/mcp/servers/pokemontcgapi/mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/pokemontcgapi/mcp-server)

An [MCP](https://modelcontextprotocol.io) server for the Pokémon TCG API at
[pokemontcgapi.com](https://pokemontcgapi.com/?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server). It gives an agent thirteen tools over the whole
catalogue: international, Japanese and Simplified Chinese print lines, card names in
eight locales, illustrators, images, and prices that carry their source, basis, grade and sample
size. The current counts are live at
[/v1/status](https://api.pokemontcgapi.com/v1/status) and broken down on
[coverage.json](https://pokemontcgapi.com/coverage.json).

Unofficial. Not produced, endorsed, supported by or affiliated with Nintendo, Creatures Inc.,
GAME FREAK inc. or The Pokémon Company International. Pokémon and all related marks are trademarks of
their respective owners.

## Get a key

In a browser: [pokemontcgapi.com/free-api-key](https://pokemontcgapi.com/free-api-key?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server&utm_content=get_key)
shows a real response next to the signup form and gives you the key on the spot, with no payment
card. If you already know the plan you need, pick it on the same page: save your key, then select
Continue to checkout. From a terminal, use the request below.

Generate the Idempotency-Key once per signup and keep it with the request body:

```bash
IDEM=$(uuidgen)
```

```bash
curl -s -X POST "https://api.pokemontcgapi.com/v1/accounts/free" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $IDEM" \
  -d '{"email":"you@example.com","source":"mcp-server-readme"}'
```

Lost the response? Repeat the exact same request (same Idempotency-Key, same body byte for byte, same network: same public IPv4 or the same IPv6 /64) within 24 hours and the response comes back, if stored, secret included; it is the original response, so a key rotated or revoked since then is not revived. A new Idempotency-Key for the same email returns 409 ACCOUNT_EXISTS; the same key with a different body returns 409 IDEMPOTENCY_CONFLICT.

We store only a hash of the key; the signup response is kept for 24 hours so the same request can be replayed. Save `data.key.secret` now.

If replay is unavailable, [sign in](https://pokemontcgapi.com/account?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server) and rotate the key, or use /v1/accounts/recover with an already verified email to get a new secret.

The key comes back in `data.key.secret`. Confirming the address we email raises the trial from
80 to 800 credits, and the trial ends 30 days after signup. Paid plans start at 29 EUR a month:
[pricing](https://pokemontcgapi.com/pricing?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server).

## Install

Claude Code, as a plugin. It asks for the key once, keeps it in secure storage, and adds a skill
that tells Claude how to read the price rows:

```
/plugin install pokemontcgapi --marketplace pokemontcgapi/mcp-server
```

Claude Code, the server alone:

```bash
claude mcp add pokemontcgapi --env PTCG_API_KEY=your-key -- npx -y @pokemontcgapi/mcp
```

Claude Desktop — `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "pokemontcgapi": {
      "command": "npx",
      "args": ["-y", "@pokemontcgapi/mcp"],
      "env": { "PTCG_API_KEY": "your-key" }
    }
  }
}
```

Cursor — `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "pokemontcgapi": {
      "command": "npx",
      "args": ["-y", "@pokemontcgapi/mcp"],
      "env": { "PTCG_API_KEY": "${env:PTCG_API_KEY}" }
    }
  }
}
```

VS Code — `.vscode/mcp.json`. Note the top-level key is `servers`, not `mcpServers`, and `inputs`
keeps the key out of the committed file:

```json
{
  "inputs": [
    { "id": "ptcg-key", "type": "promptString", "description": "pokemontcgapi key", "password": true }
  ],
  "servers": {
    "pokemontcgapi": {
      "command": "npx",
      "args": ["-y", "@pokemontcgapi/mcp"],
      "env": { "PTCG_API_KEY": "${input:ptcg-key}" }
    }
  }
}
```

Environment: `PTCG_API_KEY`, needed by twelve of the thirteen tools, and `PTCG_BASE_URL` (defaults to
`https://api.pokemontcgapi.com`). Node ≥ 20. The exception is `ptcg_get_reference`, which reads a
public route. `ptcg_get_catalogue_status` is not an exception: it starts on the public `/v1/status`
and then reads one set per print region, which needs the key. Without it the server starts and lists
its tools, then those twelve calls come back asking for it.

## The tools

Thirteen tools, not one per endpoint. `tools/list` sits in the model's context on every turn, so the
whole surface is about 13 KB, and each tool is shaped like a question rather than like a route —
the model does not have to chain four calls to answer one thing.

| Tool | Answers |
|---|---|
| `ptcg_search_cards` | "Charizard cards from Japanese sets", by name, set, region, rarity, artist or release window |
| `ptcg_get_cards` | Up to 100 ids in one call; `base1-4` and `bs-4` both resolve |
| `ptcg_get_card_prices` | Every current observation for a card, with printing, grade, `as_of` and `sample_n` |
| `ptcg_list_sets` | "Every Japanese set released in 2024" |
| `ptcg_get_reference` | The exact strings for types, supertypes and rarities, so filters are not guessed |
| `ptcg_list_artists` | Illustrators and how many cards each drew |
| `ptcg_get_catalogue_status` | What the catalogue does and does **not** contain, measured live |
| `ptcg_search_sealed` | Booster boxes, packs, ETBs, tins, blisters and collections by name, set, kind or language, with the languages each exists in and its euro index. 1 credit per 50 rows |
| `ptcg_get_sealed_prices` | Every current observation for one sealed product, with the language the box is printed in and its `as_of`. 3 credits |
| `ptcg_measure_centering` | Photo of one face to ratios, uncertainty and geometry. 25 credits; needs-review without ceilings is expected |
| `ptcg_grade_centering` | Centering-only ceilings from known face/axis ratios. 1 credit |
| `ptcg_get_centering_standards` | PSA/BGS/CGC/SGC thresholds, source status and URLs. 1 credit |
| `ptcg_identify_card_from_image` | "Which card is this a photo of?" — ranked candidates, and an explicit refusal when reprints share the artwork. 25 credits a call, and included from the Growth plan up |

Every tool is annotated `readOnlyHint: true` and `destructiveHint: false`. Nothing here writes.
`ptcg_identify_card_from_image` and the three centering tools are marked `idempotentHint: false`:
each invocation consumes credits. Do not retry paid work automatically.

Centering is included on Growth and higher; Developer is excluded. A verified Free trial includes
5 measure and 5 confirm calls, independently. Grade and standards have no separate trial call counter.
Measure accepts base64 image bytes, explicit front/back face, optional standard/small card_size and
corrected corners (TL, TR, BR, BL in EXIF-oriented pixels reduced to longest edge <=2560 px).
It returns ratios, uncertainty and editable geometry; needs-review with null ceilings is expected.
After correcting corners with another measure, a person checks or moves cut and print lines in the
app. Grade ceilings arrive after that app calls confirm, or from known ratios through grade.

There is deliberately **no confirm tool**. An assistant cannot assert that a person reviewed the
lines. Only the app collecting that person's explicit acceptance may send confirmed_by: person.
Always display **ceiling from centering alone, not a prediction of the final grade**. Never label a
result verified or certified. Keep source status, incomplete flags and uncertainty visible.
See the [two-step guide](https://pokemontcgapi.com/docs/centering?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server).

Commercial refusals put `next_step.handoff` on the first line of the tool result, followed by the API message and complete details. Show that sentence and its URL to the account owner verbatim and do not retry. The owner completes checkout, email verification or the contact step. `CARD_ALLOWANCE_EXCEEDED` is one of them: the period has retrieved its distinct-card allowance (1,000 for the trial, 30,000 a month on Developer); cards already retrieved keep answering, new ones need the next period or Growth.

## Importing a card catalogue

For a complete card import, use the REST API directly:
`GET /v1/cards?limit=250&orderBy=id`, then follow `links.next` verbatim. The flat list fills pages
across set boundaries and uses fewer requests than a separate card loop for every set.
Add `include=translations` for names at the plain catalogue cost. Priced includes have separate tariffs.
For a single print region, add `q=set.region:JP` or `q=set.region:CN`; `lang` only selects a name translation.
Use `/v1/sets/{code}/cards` when you need a particular set and `/v1/sets?region=JP` to browse set metadata.

The [quickstart](https://pokemontcgapi.com/docs/quickstart?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server#page-the-whole-catalogue) contains both
paging loops and dated measurements. The
[migration guide](https://pokemontcgapi.com/docs/migrate-from-pokemontcg-io?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server) explains how to capture
a change feed watermark before importing and maintain the replica afterwards.
The MCP search tool is intended for bounded interactive searches; its `region` argument is sent to
the API as `set.region:JP` (or `CN`, `WEST`), so a Japanese search reads Japanese rows only. Use REST
for a complete import.

## What this API does not have

The last tool exists because of this section, and it returns these facts from a live call rather
than leaving a model to infer them:

- **No Korean cards.** Zero `KR` sets and zero `ko` translations. The print region and the locale are
  modelled in the schema and carry no data, so filtering on them returns an empty result, not an error.
- **Card game text is English, and uneven.** `attacks`, `abilities`, `weaknesses`, `resistances`,
  `subtypes`, `retreat_cost`, `rules` and `flavor_text` carry rows since 3 September 2026, on the
  20,725 Western printings. Measured on 16 September 2026 against 57,450 cards: `attacks` on 29.9% of
  the whole catalogue and 82.9% of the Western part, `subtypes` 35.0%, `weaknesses` 28.0%,
  `flavor_text` 17.9%, `abilities` 7.0%, `rules` 5.1%. Japanese and Chinese printings carry none, so a
  null `attacks` means we do not hold it, never that the card has no attack.
- **No format legalities.** The card object carries no `legalities` field, and `level` is empty. If the
  question is about deck legality, this API cannot answer it.

All three are measured, dated in the source, and repeated verbatim in the tool descriptions, so an
agent is told before it calls rather than after.

## Reading prices correctly

There is no printing filter. First Edition, Unlimited, holofoil, reverse holofoil and graded rows all
come back together, so read `printing`, `condition` and `grading` on each row rather than taking the
first number. `basis` separates `GUIDE` (published upstream) from `DERIVED` (computed by us);
`PTCG_INDEX` is our own composite in EUR and carries `sample_n`. Every observation has an `as_of`
date and is delayed by at least a day — never quote a price without it.

What the plan withholds is named rather than hidden: `graded` and `non_english_locales` for a trial
key, `graded` on Developer, nothing from Growth up. The API says so in `meta.withheld` on the prices
route, in the `X-Plan-Withheld` header when prices ride on a card, and in a top-level `withheld`
field on the batch. So a card with no graded rows may be the plan speaking, not the catalogue.

For `ptcg_get_cards`, the API's `missing` field is authoritative when present, including its
`suggested_id` values. The tool keeps its existing `missing` array of strings and adds
`missing_details`, an array of `{ id, suggested_id? }`; the text also shows each suggestion.
If the API omits `missing`, the tool falls back to comparing requested ids with returned `id`
and `legacy_id`, ignoring case and repeated ids. This supports older API versions without
another request, but cannot discover their unreported canonical-set collisions or suggestions.
The current API omits `missing` when every id resolves, so that fallback then returns an empty array.
`ptcg_get_card_prices` reads a card with its prices, so the exclusions arrive in that header.

## Sealed products

`/v1/sealed` carries booster boxes, booster packs, elite trainer boxes, tins, blisters and
collections across the international, Japanese and Simplified Chinese lines. Each product carries
`languages`, the languages it physically exists in; the Simplified Chinese line, 273 products added
on 30 October 2026 in the `cn-` sets, carries `["zh"]`. The API has no language filter on that list,
so `ptcg_search_sealed` with `language` scans pages of 100 at 2 credits each, keeps the rows whose
`languages` contain it, and says when it stopped before the end of the catalogue. Without `language`
it is one page, 1 credit per 50 rows, cursor included.

`ptcg_get_sealed_prices` reads the product (1 credit) and then its quotes (2 credits). Sealed rows
carry no `condition`, `printing` or `grading`; `locale` is the language the box is printed in, and the
Chinese line carries Cardmarket `LOW` and `TREND` under `zh`. `index` is the catalogue price of the
product in euro with its date, the same `index_eur` as on the product row, with `sample_n` null and
`by_locale` empty, because the composite is computed for cards only. Rows under a locale other than
`en` follow the plan rules of the cards, and the tool names them in the same withheld line.

## Context discipline

Results are capped at 50 rows regardless of what the API allows, sent as aligned tables rather than
JSON, with a compact field projection. A table is shorter than the same rows as JSON because the keys
are not repeated on every row; we do not publish a percentage, because we have no reproducible
measurement to show next to it.
Truncation is always announced along with the cursor to continue. Price rows are the one thing never
truncated.

## Protocol

Built on `@modelcontextprotocol/server` v2, which negotiates the
[2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25) revision and accepts clients
down to `2024-10-07`. stdio transport.

The revision is the library's, not a claim of our own: `SUPPORTED_PROTOCOL_VERSIONS` in
`@modelcontextprotocol/server@2.0.0` tops out at `2025-11-25`, so a client that asks for anything
newer is answered with that. Verified against the published package, not read off a changelog.

## Hosted server: connect by URL

The same thirteen tools are also served from a hosted endpoint. Clients that support remote MCP
over Streamable HTTP with OAuth can connect with this URL: there is no package to run and no key in
a config file.

```
https://mcp.pokemontcgapi.com/mcp
```

1. Use a pokemontcgapi account you can sign in to on pokemontcgapi.com.
   [The trial is free and needs no card.](https://pokemontcgapi.com/free-api-key?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server&utm_content=hosted)
   An account created with the terminal command above has no password yet: verify its email, then
   set one from the [key recovery page](https://pokemontcgapi.com/account/recover).
2. In a Grok Bot chat, send: `Connect the MCP server https://mcp.pokemontcgapi.com/mcp`
3. A Connect card appears in the chat. Sign in with your pokemontcgapi account and approve the three
   read scopes: `catalog:read`, `prices:read` and `vision:read`.
4. Ask for something real, for example: `Find three Japanese Charizard cards with pokemontcgapi and show their index price.`

Checked with Grok Bot on 28 November 2026: the server listed 13 tools, and a catalogue status call,
a card search, a price lookup and a sealed product search used 8 trial credits in total.

**If the trial has ended:** You can still connect and list the tools. Calls that use trial credits
return `TRIAL_EXPIRED`, while `ptcg_get_reference` keeps working. Your plan and balance are on your
[account page](https://pokemontcgapi.com/account).

## Over HTTP

The package carries a second entry, `dist/http-main.js`, that serves the same thirteen tools over
streamable HTTP. It is what runs behind the hosted server; the stdio entry above is unchanged.

Over HTTP the server holds no key of its own. Each request carries a Bearer token, the server checks
it against the API's token introspection endpoint, and calls the API with it, so usage lands on the
account of whoever is calling. A request without a token gets a `401` whose `WWW-Authenticate` header
points at `/.well-known/oauth-protected-resource/mcp`, which names the authorization server. The same
metadata is also available at `/.well-known/oauth-protected-resource`.

To try it from a clone, with an API key in place of an OAuth token:

```bash
npm ci && npm run build
PTCG_MCP_ACCEPT_API_KEYS=1 PTCG_MCP_PUBLIC_URL=http://localhost:8080/mcp node dist/http-main.js

# in a second terminal
claude mcp add --transport http pokemontcgapi-http http://localhost:8080/mcp --header "Authorization: Bearer your-key"
```

It is not a second `bin`: with two, `npx -y @pokemontcgapi/mcp` could no longer tell which one to run.
`PTCG_MCP_ACCEPT_API_KEYS` is for local testing only. With `PTCG_MCP_ACCEPT_API_KEYS=1`, the server
listens only on `127.0.0.1`. The other settings are `PORT`,
`PTCG_MCP_PUBLIC_URL`, `PTCG_OAUTH_ISSUER`, `PTCG_BASE_URL`, `PTCG_MCP_INTROSPECTION_URL`, `PTCG_MCP_PROXY_SECRET` and
`PTCG_MCP_ALLOWED_HOSTS`; `src/http-main.ts` lists their defaults.

## Also available

- **TypeScript SDK**, zero runtime dependencies: [`@pokemontcgapi/sdk`](https://www.npmjs.com/package/@pokemontcgapi/sdk) — [source](https://github.com/pokemontcgapi/sdk-typescript)
- **Docs**: [pokemontcgapi.com/docs](https://pokemontcgapi.com/docs?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server)
- **Coverage, measured live**: [pokemontcgapi.com/coverage](https://pokemontcgapi.com/coverage?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server)

## Build from source

```bash
npm ci
npm run typecheck
npm run build
```

Node >= 20. `npm test` runs the unit tests in `tests/`. What CI enforces is that the package
typechecks and builds on both Node 20 and Node 22, and that `npm pack` produces
the file list the registry is meant to receive.

This package is developed inside the private monorepo that runs
[pokemontcgapi.com](https://pokemontcgapi.com/?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server) and mirrored here on each release,
so a merged pull request travels back by hand rather than by merge button. That
is not a reason to send patches elsewhere — open the issue or the PR here, it is
the address that gets read.

## Licence

MIT. Data served by the API carries per-source redistribution terms — see
[pokemontcgapi.com/legal/attribution](https://pokemontcgapi.com/legal/attribution?utm_source=npm&utm_medium=readme&utm_campaign=mcp_server).
