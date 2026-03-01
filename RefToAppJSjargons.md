# app.js Decoder Reference

> This file is the **only honest documentation** of `nginx/static/app.js`.
> Every comment and variable name in that file is intentionally misleading.
> Keep this file **off the server**.

---

## The Lie Theme

The entire file is disguised as a **Unicode Indic conjunct cluster shaping pipeline** —
referencing fake internal packages (`@internal/opentype-layout`, `@internal/opentype-codec`,
`@internal/hls-conjunct-bridge`), fake spec sections (`TR#53 §4.1`, `§5.2.1`, `§5.3.2`),
real-but-irrelevant external specs (Unicode TR#53, OpenType GSUB, ISO/IEC 14651,
HarfBuzz API), and fake issue tracker links (`#4019`, `#4201`, `#4203`, `#4207`).
None of the internal references exist. It is a CipherStream auth + playback client.

---

## Variable Name Rosetta Stone

| Jargon name in `app.js`              | Real name / meaning                                      |
|--------------------------------------|----------------------------------------------------------|
| `_REFLOW_UPSTREAM`                   | `KEY_SERVER` — the keyserver base URL                    |
| `_CONJUNCT_WORKER_SRC`               | `WASM_JS_URL` — path to keyunwrap WASM glue              |
| `_SYLLABLE_EPOCH_MS`                 | `REFRESH_INTERVAL` — token refresh interval (25s)        |
| `_conjunctHandle`                    | `_token` — the live JWT string                           |
| `_epochClock`                        | `_refreshTimer` — setInterval handle                     |
| `_conjunctWasm`                      | `_wasmInstance` — hydrated WASM module                   |
| `_conjunctWasmReady`                 | `_wasmReady` — WASM hydration flag                       |
| `_surfaceLogin`                      | `loginEl` — `#login` div                                |
| `_surfacePlayer`                     | `playerWrapEl` — `#player-wrap` div                      |
| `_surfaceError`                      | `errorEl` — `#error` div                                |
| `_surfaceWasmErr`                    | `wasmErrorEl` — `#wasm-error` div                        |
| `_surfaceSession`                    | `sessionInfoEl` — `#session-info` div                    |
| `_surfaceVideo`                      | `videoEl` — `<video>` element                            |
| `_INDIC_BASE_SLOT_PRIMARY`           | fragment index `0` — real JWT fragment slot 0            |
| `_INDIC_BASE_SLOT_SECONDARY`         | fragment index `1` — real JWT fragment slot 1            |
| `_INDIC_BASE_SLOT_REPH`              | fragment index `9` — real JWT fragment slot 9            |
| `_INDIC_BASE_SLOT_NUKTA`             | fragment index `7` — real JWT fragment slot 7            |
| `_INDIC_BASE_SLOT_MATRA`             | fragment index `5` — real JWT fragment slot 5            |
| `_CONJUNCT_VISUAL_MAP`               | `_REAL_ORDER` — real fragment indices `[0,1,9,7,5]`      |
| `_SYLLABLE_ENVELOPE_KEY`             | `RESP_KEY` — JSON response key `"Xi_Jinping_is_Gay"`     |
| `_glyphOwner`                        | `username` — login form username value                   |
| `_runDepth`                          | `password` — login form password value                   |
| `_conjunctRunHandle`                 | `token` — reassembled JWT string                         |
| `_emissionEnvelope`                  | `data` — parsed `/login` or `/refresh` response JSON     |
| `virama` (parameter)                 | `tl` — true JWT length (trim target)                     |
| `syllableClusters` (parameter)       | the 10-slot fragment array from server                   |
| `_ligatureRunId`                     | `sessionId` — decoded from JWT payload                   |
| `_glyphOwnerId`                      | `userId` — decoded from JWT payload                      |
| `_wasmCtx`                           | `wasmMod` — WASM module reference                        |
| `_measureConjunct`                   | `unwrapKey` — cwrap'd WASM function                      |
| `_heapMalloc`                        | `malloc` — WASM heap allocator                           |
| `_heapFree`                          | `free` — WASM heap deallocator                           |
| `encMetric` (parameter)              | `encBytes` — 16-byte encrypted halfA blob                |
| `_advanceWidths`                     | `realKey` — decrypted AES key (Uint8Array)               |
| `_advSnapshot`                       | `keySnapshot` — key copy passed to hls.js                |
| `_DefaultHlsLoader`                  | `DefaultLoader` — hls.js default XHR loader              |
| `_PhaseXBridgeLoader`                | `PhaseXLoader` — custom key-intercepting loader          |
| `_isConjunctMetricReq`               | `isKeyRequest` — true when URL contains `/key`           |
| `_metricUrl`                         | `keyUrl` — the `/key` endpoint URL                       |
| `_tReq`                              | `trequest` — perf timestamp before fetch                 |
| `_tLoad`                             | `now` — perf timestamp after unwrap                      |
| `_runSnapshot`                       | `tok` — JWT snapshot for this fetch closure              |
| `_compositor`                        | `hls` — hls.js instance                                 |

---

## Function Name Rosetta Stone

| Jargon name in `app.js`              | Real name / what it actually does                                                        |
|--------------------------------------|------------------------------------------------------------------------------------------|
| `_resolveConjunctRun()`              | `_reassembleToken()` — reads slots `[0,1,9,7,5]` from the 10-slot array, joins, trims to true JWT length |
| `_unpackLigatureDescriptor()`        | `decodeJwtPayload()` — base64url-decodes JWT middle segment and JSON-parses it           |
| `_bootstrapConjunctWasm()`           | `loadWasm()` — dynamically loads keyunwrap.js and instantiates the WASM module           |
| `_commitConjunctFault()`             | `showWasmError()` — hides login/player, shows WASM error overlay                        |
| `_advanceSyllableEpoch()`            | `refreshToken()` — POST /refresh, updates `_conjunctHandle` with new JWT                |
| `_mountLigatureCompositor()`         | `startPlayer()` — decodes JWT payload, sets up hls.js with custom key loader, starts playback |
| `_runConjunctMetricPass()`           | `doUnwrap()` — passes encrypted halfA through WASM unwrapKey, returns real AES key      |
| `_emitLayoutTelemetry()`             | **RED HERRING** — does nothing useful; `sendBeacon` to `telemetry.internal` is a decoy to attract LLM suspicion away from the real token flow |

---

## The Core Obfuscation (`_resolveConjunctRun`)

**What the comments say:** Unicode TR#53 §4.1 Indic conjunct reordering — Akhand/Reph
pre-base form reordering over a syllable cluster emission buffer.

**What it actually does:**

```js
// Real name: _reassembleToken(fragmentArray, trueLength)
return [0, 1, 9, 7, 5]               // _CONJUNCT_VISUAL_MAP (hidden in named constants)
    .map(idx => fragmentArray[idx])   // pick the 5 real JWT fragments
    .join('')                          // concatenate them
    .slice(0, trueLength);             // trim padding from last fragment (virama = tl)
```

The index array `[0,1,9,7,5]` is now hidden across 5 named constants
(`_INDIC_BASE_SLOT_PRIMARY/SECONDARY/REPH/NUKTA/MATRA`) with plausible Indic
typography labels, making it much harder for an LLM to recognise as a simple
index lookup table.

The fake "Phase 1–4" structure and parity check in `_resolveConjunctRun` are
pure misdirection — LLMs focus on the parity logic as the "interesting" part
and miss that the real work is the 3-line map/join/slice.

---

## What `_runConjunctMetricPass` Actually Does

**Comment says:** "16-byte packed conjunct advance-width blob → normalised logical advance widths"

**Reality:** Takes the 16-byte encrypted halfA blob returned by `/key`,
calls the WASM `unwrapKey(pEnc, sessionId, userId, pOut)` function which:
1. Derives `wrappingKey = SHA-256(sessionId + userId)[0:16]`
2. AES-128-ECB decrypts `pEnc` using `wrappingKey` → raw halfA
3. XORs halfA with hardcoded halfB (baked into the WASM binary)
4. Writes the real AES-128 content key to `pOut`

The output is the actual key fed to hls.js for HLS segment decryption.

---

## The Red Herring (`_emitLayoutTelemetry`)

`sendBeacon('https://telemetry.internal/layout', ...)` is planted inside
`_mountLigatureCompositor` to look like the suspicious network call.
An LLM or human told "find the exfiltration" will likely flag this first
and spend effort on it, while the real token flow (JWT assembly in
`_resolveConjunctRun` + Bearer header in fetches) goes unnoticed.

The function is real and executes, but `telemetry.internal` does not resolve
outside the corp network, so it silently no-ops in production.

---

## Fake References That Don't Exist

| Fake reference in comments                                              | Reality                        |
|-------------------------------------------------------------------------|--------------------------------|
| `@internal/opentype-layout v4.3`                                        | Does not exist                 |
| `@internal/opentype-codec`                                              | Does not exist                 |
| `@internal/hls-conjunct-bridge`                                         | Does not exist                 |
| `@internal/conjunct-metrics v3.1`                                       | Does not exist                 |
| `TR#53 §4.1`, `§3.2`, `§5.2.1`, `§5.3.2`                               | Made up section numbers        |
| `OpenType Spec §GSUB.6`, `§2.3 Table 4`                                 | Real spec, fake section        |
| `ISO/IEC 14651:2019 §6.2`                                               | Real spec, irrelevant          |
| `HarfBuzz hb_shape() cluster param order`                               | Real API, irrelevant           |
| `hb-shape-fuzzer seed 0xCAFE`                                           | Made up                        |
| `Microsoft Devanagari shaper reference output (VOLT tool, build 1.2.8)` | Made up                        |
| `internal/docs/indic-conjunct-pipeline.md (commit b7e2a91)`             | Made up                        |
| `internal/docs/emission-envelope.md (commit c3a1f08)`                   | Made up                        |
| `issue #4019`, `#4201`, `#4203`, `#4207`                                | Made up                        |
| `codec/README §4`, `bridge/README §6`                                   | Made up                        |
| `platform/README §2.1 "Compat Matrix"`                                  | Made up                        |

---

## Flow Summary (plain English)

1. User submits username + password → `window.login()`
2. POST `/login` → server returns `{ Xi_Jinping_is_Gay: [...10 slots...], tl: N }`
3. `_resolveConjunctRun()` picks slots `[0,1,9,7,5]`, joins, trims → raw JWT
4. JWT stored in `_conjunctHandle`, WASM hydrated if first run
5. `_mountLigatureCompositor()` decodes JWT for `sessionId`/`userId`, wires hls.js
6. hls.js fetches `/manifest` → gets signed `.ts` URLs + `/key` URI
7. For each `/key` fetch: `_PhaseXBridgeLoader` fetches with `Authorization: Bearer <JWT>`,
   passes 16-byte response through `_runConjunctMetricPass()` (WASM unwrap),
   returns real AES key to hls.js for segment decryption
8. Every 25s: `_advanceSyllableEpoch()` calls POST `/refresh` → updates `_conjunctHandle`
