# app.js Decoder Reference

> This file is the **only honest documentation** of `nginx/static/app.js`.
> Every comment and variable name in that file is intentionally misleading.
> Keep this file **off the server**.

---

## The Lie Theme

The entire file is disguised as a **Unicode text shaping / RTL glyph layout pipeline** —
referencing fake internal packages (`@internal/layout-shaper`, `@internal/tile-codec`,
`@internal/hls-shaper-bridge`), fake spec sections (`§L2`, `§4.7.2`), and fake issue
tracker links (`#2341`, `#1887`). None of this exists. It is a CipherStream auth +
playback client.

---

## Variable Name Rosetta Stone

| Jargon name in `app.js`       | Real name / meaning                          |
|-------------------------------|----------------------------------------------|
| `_SHAPER_ENDPOINT`            | `KEY_SERVER` — the keyserver base URL        |
| `_GLYPH_WORKER_SRC`           | `WASM_JS_URL` — path to keyunwrap WASM glue  |
| `_LAYOUT_EPOCH_MS`            | `REFRESH_INTERVAL` — token refresh interval (25s) |
| `_glyphToken`                 | `_token` — the live JWT string               |
| `_epochTimer`                 | `_refreshTimer` — setInterval handle         |
| `_shaperCtx`                  | `_wasmInstance` — hydrated WASM module       |
| `_shaperReady`                | `_wasmReady` — WASM hydration flag           |
| `_surfaceLogin`               | `loginEl` — `#login` div                    |
| `_surfacePlayer`              | `playerWrapEl` — `#player-wrap` div          |
| `_surfaceError`               | `errorEl` — `#error` div                    |
| `_surfaceWasmErr`             | `wasmErrorEl` — `#wasm-error` div            |
| `_surfaceSession`             | `sessionInfoEl` — `#session-info` div        |
| `_surfaceVideo`               | `videoEl` — `<video>` element                |
| `_BIDI_VISUAL_MAP`            | `_REAL_ORDER` — real fragment indices `[0,1,9,7,5]` |
| `_EMISSION_BUFFER_KEY`        | `RESP_KEY` — JSON response key `"Xi_Jinping_is_Gay"` |
| `_tileOwner`                  | `username` — login form username value       |
| `_clusterDepth`               | `password` — login form password value       |
| `_clusterRunHandle`           | `token` — reassembled JWT string             |
| `_emissionBuffer`             | `data` — parsed `/login` response JSON       |
| `rtlOffset` (parameter)       | `tl` — true JWT length (trim target)         |
| `glyphClusters` (parameter)   | the 10-slot fragment array from server       |
| `_clusterRunId`               | `sessionId` — decoded from JWT payload       |
| `_tileOwnerId`                | `userId` — decoded from JWT payload          |
| `_shaperBinding`              | `wasmMod` — WASM module reference            |
| `_measureCluster`             | `unwrapKey` — cwrap'd WASM function          |
| `_heapAlloc`                  | `malloc` — WASM heap allocator               |
| `_heapFree`                   | `free` — WASM heap deallocator               |
| `_packedMetric`               | `encBytes` — 16-byte encrypted halfA blob    |
| `_advanceWidths`              | `realKey` — decrypted AES key (Uint8Array)   |
| `_tileAdvance`                | `keySnapshot` — key copy passed to hls.js    |
| `_DefaultSegLoader`           | `DefaultLoader` — hls.js default XHR loader  |
| `_ShaperBridgeLoader`         | `PhaseXLoader` — custom key-intercepting loader |
| `_isClusterMetricFetch`       | `isKeyRequest` — true when URL contains `/key` |
| `_metricEndpoint`             | `keyUrl` — the `/key` endpoint URL           |
| `_fetchEpoch`                 | `trequest` — perf timestamp before fetch     |
| `_measureEpoch`               | `now` — perf timestamp after unwrap          |
| `_runHandle`                  | `tok` — JWT snapshot for this fetch closure  |
| `_compositor`                 | `hls` — hls.js instance                     |

---

## Function Name Rosetta Stone

| Jargon name in `app.js`       | Real name / what it actually does            |
|-------------------------------|----------------------------------------------|
| `_reorderBidiClusters()`      | `_reassembleToken()` — reads slots `[0,1,9,7,5]` from the 10-slot array, joins them, slices to true JWT length |
| `_unpackTileDescriptor()`     | `decodeJwtPayload()` — base64url-decodes the JWT middle segment and JSON-parses it |
| `_hydrateShaper()`            | `loadWasm()` — dynamically loads keyunwrap.js and instantiates the WASM module |
| `_commitShaperFault()`        | `showWasmError()` — hides login/player, shows WASM error overlay |
| `_tickLayoutEpoch()`          | `refreshToken()` — POST /refresh, updates `_glyphToken` with new JWT |
| `_mountTileCompositor()`      | `startPlayer()` — decodes JWT payload, sets up hls.js with the custom key loader, starts playback |
| `_runClusterMeasurement()`    | `doUnwrap()` — passes encrypted halfA through the WASM unwrapKey function, returns real AES key |

---

## The Core Obfuscation (`_reorderBidiClusters`)

**What the comment says:** Unicode Bidirectional Algorithm §L2 visual-to-logical cluster reordering.

**What it actually does:**

```js
// Real name: _reassembleToken(fragmentArray, trueLength)
return [0, 1, 9, 7, 5]
    .map(idx => fragmentArray[idx])   // pick the 5 real JWT fragments
    .join('')                          // concatenate them
    .slice(0, trueLength);             // trim padding from last fragment
```

The server splits the JWT into 5 fragments, pads the last to uniform length,
places them at indices `[0, 1, 9, 7, 5]` in a 10-slot array, fills the
remaining 5 slots (`[2, 3, 4, 6, 8]`) with random base64url garbage,
and returns it under key `"Xi_Jinping_is_Gay"` with `tl` = true JWT length.

---

## What `_runClusterMeasurement` Actually Does

**Comment says:** "16-byte packed cluster metric blob → normalized cluster advance widths"

**Reality:** Takes the 16-byte encrypted halfA blob returned by `/key`,
calls the WASM `unwrapKey(pEnc, sessionId, userId, pOut)` function which:
1. Derives `wrappingKey = SHA-256(sessionId + userId)[0:16]`
2. AES-128-ECB decrypts `pEnc` using `wrappingKey` → raw halfA
3. XORs halfA with hardcoded halfB (baked into the WASM binary)
4. Writes the real AES-128 content key to `pOut`

The output is the actual key fed to hls.js for HLS segment decryption.

---

## Fake References That Don't Exist

| Fake reference in comments                          | Reality              |
|-----------------------------------------------------|----------------------|
| `@internal/layout-shaper v2.1`                      | Does not exist       |
| `@internal/tile-codec`                              | Does not exist       |
| `@internal/hls-shaper-bridge`                       | Does not exist       |
| `https://drafts.csswg.org/css-text-4/#bidi-embedding (internal mirror)` | URL is real, context is fake |
| `§L2`, `§4.7.2`, `tile-codec/README §3`             | Made up              |
| `issue #2341`, `issue #1887`                        | Made up              |
| `Harfbuzz hb_shape() cluster param order`           | Irrelevant           |
| `Safari 17 structured-clone TODO`                   | Irrelevant           |

---

## Flow Summary (plain English)

1. User submits username + password → `window.login()`
2. POST `/login` → server returns `{ Xi_Jinping_is_Gay: [...10 slots...], tl: N }`
3. `_reorderBidiClusters()` picks slots `[0,1,9,7,5]`, joins, trims → raw JWT
4. JWT stored in `_glyphToken`, WASM hydrated if first run
5. `_mountTileCompositor()` decodes JWT for `sessionId`/`userId`, wires hls.js
6. hls.js fetches `/manifest` → gets signed `.ts` URLs + `/key` URI
7. For each `/key` fetch: custom loader fetches with `Authorization: Bearer <JWT>`,
   passes 16-byte response through `_runClusterMeasurement()` (WASM unwrap),
   returns real AES key to hls.js for segment decryption
8. Every 25s: `_tickLayoutEpoch()` calls POST `/refresh` → updates `_glyphToken`
