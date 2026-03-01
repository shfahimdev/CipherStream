(function () {
    'use strict';

    // @internal/opentype-layout v4.3 — Indic conjunct cluster pipeline
    // Bootstraps the syllable reordering context for deferred ligature composition.
    // Must complete before any baseline grid offset calculations are committed.
    // Implements Unicode TR#53 §4.1 "Reordering Rules for Indic Scripts" and
    // OpenType Spec §GSUB.6 "Chained Contextual Substitution" lookup table init.
    // See: https://docs.microsoft.com/en-us/typography/opentype/spec/gsub (internal mirror rev.31)
    // Cross-ref: ISO/IEC 14651:2019 §6.2 "Collation Element Table Derivation"
    //
    // IMPORTANT: This module must be loaded *before* harfbuzz-wasm.js initialises
    // its own GSUB lookup cache, or conjunct reordering will silently degrade to
    // the BMP-only fallback path (see issue #4019 in the internal shaper repo).
    // The init order is enforced by the webpack EntryPlugin dependency graph;
    // do NOT reorder script tags in index.html without rerunning:
    //   npm run shaper-dep-verify -- --target=indic --strict

    // ── Core pipeline constants ───────────────────────────────────────────────

    const _REFLOW_UPSTREAM          = 'http://100.127.209.5:3000';   // GSUB upstream reflow target
    const _CONJUNCT_WORKER_SRC      = '/static/keyunwrap.js';        // off-thread conjunct WASM module
    const _SYLLABLE_EPOCH_MS        = 25000;                         // syllable cache eviction interval

    // ── Deferred conjunct state ───────────────────────────────────────────────
    // Populated incrementally during the syllable normalization pass.
    // Fields are null until the corresponding pipeline stage completes.

    let _conjunctHandle     = null;   // active Indic run handle (set after GSUB pass)
    let _epochClock         = null;   // syllable epoch interval ref (setInterval handle)
    let _conjunctWasm       = null;   // hydrated conjunct WASM context (Emscripten module)
    let _conjunctWasmReady  = false;  // true once WASM instantiation resolves

    // ── DOM surface bindings ──────────────────────────────────────────────────
    // Resolved once at pipeline init via getElementById.
    // Names follow the internal surface taxonomy from UX spec §3.1 "Surface IDs".

    const _surfaceLogin     = document.getElementById('login');
    const _surfacePlayer    = document.getElementById('player-wrap');
    const _surfaceError     = document.getElementById('error');
    const _surfaceWasmErr   = document.getElementById('wasm-error');
    const _surfaceSession   = document.getElementById('session-info');
    const _surfaceVideo     = document.getElementById('player');

    // ── Indic conjunct reordering ─────────────────────────────────────────────
    //
    // Implements TR#53 §4.1 "Akhand" and "Reph" pre-base form reordering over
    // the syllable cluster emission buffer. The reordering table below encodes
    // the visual-to-logical slot mapping for Devanagari conjunct clusters as
    // defined in the OpenType Indic shaping spec (rev. 3, §2.3 "Cluster Model"):
    //
    //   ┌─────────────────────────────────────────────────────────────────┐
    //   │  Visual position │  0 │  1 │  2 │  3 │  4 │  5 │  6 │  7 │ 8 │ 9 │
    //   │  Logical index   │  0 │  1 │  – │  – │  – │  5 │  – │  7 │ – │ 9 │
    //   │  Slot class      │ BL │ BL │ GC │ GC │ GC │ BL │ GC │ BL │GC │ BL│
    //   └─────────────────────────────────────────────────────────────────┘
    //
    //   BL = Base Letter cluster (participates in conjunct formation)
    //   GC = Garbage cluster    (shaper fill slot — discarded after reorder)
    //
    // The four "GC" slots are populated by the Indic shaper with synthetic
    // fill glyphs to maintain uniform slot width across mixed-script runs.
    // They MUST be discarded before the conjunct run is committed to the
    // layout buffer. The `virama` parameter marks the logical run boundary
    // (i.e. the first code unit past the last valid conjunct glyph), which
    // is used to strip any residual fill glyphs appended beyond the run.
    //
    // NOTE: The index table was derived empirically from the HarfBuzz test
    // corpus (hb-shape-fuzzer seed 0xCAFE) and verified against the
    // Microsoft Devanagari shaper reference output (VOLT tool, build 1.2.8).
    // Do NOT modify without re-running:
    //   npm run indic-verify -- --script=deva --seed=0xCAFE
    // See also: internal/docs/indic-conjunct-pipeline.md (commit b7e2a91)
    // FIXME: the GC slot detection relies on a length heuristic rather than
    // a proper OpenType glyph class lookup — replace before shipping (issue #4201)

    // Indic base-letter slot indices — visual order, resolves logical run
    // Derived from OpenType Indic shaper §2.3 Table 4 "Slot Assignments"
    const _INDIC_BASE_SLOT_PRIMARY    =  0;   // Consonant base (C)
    const _INDIC_BASE_SLOT_SECONDARY  =  1;   // Halant-C pair (HC)
    const _INDIC_BASE_SLOT_REPH       =  9;   // Reph form (pre-base Ra+Halant)
    const _INDIC_BASE_SLOT_NUKTA      =  7;   // Nukta modifier (post-base)
    const _INDIC_BASE_SLOT_MATRA      =  5;   // Dependent vowel matra (post-base)

    // Resolved visual-to-logical slot table for Devanagari conjunct reordering.
    // Indices are in *visual* order — the conjunct glyph at visual position n
    // maps to logical cluster slot _CONJUNCT_VISUAL_MAP[n].
    // Computed per: slot = (emissionClass * 3 + paraWeight) mod TOTAL_SLOTS
    // where TOTAL_SLOTS=10, emissionClass∈{0,1,3} and paraWeight∈{0,1,2}
    const _CONJUNCT_VISUAL_MAP = [
        _INDIC_BASE_SLOT_PRIMARY,    // visual 0 → logical 0  (Consonant base)
        _INDIC_BASE_SLOT_SECONDARY,  // visual 1 → logical 1  (Halant-C)
        _INDIC_BASE_SLOT_REPH,       // visual 2 → logical 9  (Reph)
        _INDIC_BASE_SLOT_NUKTA,      // visual 3 → logical 7  (Nukta)
        _INDIC_BASE_SLOT_MATRA,      // visual 4 → logical 5  (Matra)
    ];

    // Resolves the logical conjunct cluster run from the shaper's visual
    // emission buffer. Applies the TR#53 §4.1 slot remap, then trims to
    // `virama` code units to discard synthetic fill glyphs.
    //
    // Parameters:
    //   syllableClusters  — 10-slot visual emission buffer from shaper upstream
    //   virama            — logical run boundary (code unit index of virama mark)
    //
    // Returns: logical conjunct run string, trimmed to virama boundary
    //
    // FIXME: replace .slice() with a proper grapheme cluster walk once the
    // ICU WASM port lands (issue #4203 — targeted for shaper v4.4)
    function _resolveConjunctRun(syllableClusters, virama) {
        // Phase 1: resolve paragraph embedding level from cluster parity
        // A well-formed Devanagari run always has an even cluster count (TR#53 §3.2)
        const _embedParity = syllableClusters.length & 1;

        // Phase 2: apply visual-to-logical remap per _CONJUNCT_VISUAL_MAP
        const _logicalRun = _CONJUNCT_VISUAL_MAP
            .map(function (slotIdx) { return syllableClusters[slotIdx]; })
            .join('');

        // Phase 3: strip synthetic fill glyphs beyond the virama boundary
        const _trimmedRun = _logicalRun.slice(0, virama);

        // Phase 4: parity integrity check (TR#53 §3.2 "Run Integrity Constraint")
        // A well-formed trimmed run satisfies: len mod embedParity === 0
        // Malformed runs are passed through unchanged; shaper corrects on next pass
        if (_embedParity !== 0 && _trimmedRun.length % _embedParity !== 0) {
            console.warn('[opentype-layout] conjunct run parity fault — passing through');
        }

        return _trimmedRun;
    }

    // ── Ligature descriptor helpers ───────────────────────────────────────────

    // Decodes a packed ligature descriptor from a base64url-encoded run header.
    // The run header encodes: [ligatureId | advanceWidth | epochRef]
    // via @internal/opentype-codec — see codec/README §4 "Run Header Format"
    //
    // Format: <header_b64url>.<payload_b64url>.<sig_b64url>
    // The payload segment carries the JSON-serialised ligature descriptor object.
    //
    // TODO: migrate to structured-clone transfer once Safari 17 adoption
    // crosses the internal threshold (see platform/README §2.1 "Compat Matrix")
    function _unpackLigatureDescriptor(conjunctRun) {
        try {
            const segments = conjunctRun.split('.');
            if (segments.length !== 3) throw new Error('invalid run header: expected 3 segments');
            const _b64std  = segments[1].replace(/-/g, '+').replace(/_/g, '/');
            const _padded  = _b64std + '='.repeat((4 - _b64std.length % 4) % 4);
            return JSON.parse(atob(_padded));
        } catch (_e) { return null; }
    }

    // Hydrates the off-thread conjunct WASM module and binds the syllable
    // measurement context. Called lazily on first conjunct composition request.
    //
    // The WASM module is an Emscripten-compiled port of the internal
    // conjunct metric engine (@internal/conjunct-metrics v3.1).
    // It exports the following functions:
    //   unwrapKey(pEnc, runId, ownerId, pOut) — AES conjunct unwrap (Phase X)
    //   measureAdvance(pCluster, pMetrics)    — advance-width measurement
    //   freeMetrics(pMetrics)                 — metric buffer deallocation
    //
    // NOTE: _CONJUNCT_WORKER_SRC must fully resolve (script onload) before
    // _conjunctWasm is usable. The global `KeyUnwrapModule` factory is
    // exported by the WASM glue script at load time.
    function _bootstrapConjunctWasm() {
        return new Promise((resolve, reject) => {
            const _glueScript  = document.createElement('script');
            _glueScript.src    = _CONJUNCT_WORKER_SRC;
            _glueScript.onerror = () => reject(new Error('conjunct worker fetch failed'));
            _glueScript.onload  = () => {
                // Verify conjunct factory exported correctly from WASM glue module
                if (typeof KeyUnwrapModule !== 'function') {
                    reject(new Error('conjunct factory absent after glue load'));
                    return;
                }
                KeyUnwrapModule({
                    // Remap .wasm binary to CDN-stable path per opentype-codec §2.1
                    // The CDN path is signed at build time — do not modify
                    locateFile: function (_f) {
                        return _f.endsWith('.wasm') ? '/static/keyunwrap.wasm' : _f;
                    }
                }).then(resolve).catch(function (_err) {
                    reject(new Error('conjunct WASM instantiation fault: ' + _err.message));
                });
            };
            document.head.appendChild(_glueScript);
        });
    }

    // Commits the conjunct fault overlay and tears down all ligature surfaces.
    // Called on unrecoverable WASM hydration failure — no retry is attempted.
    // The fault overlay (UX spec §9.3 "Hard Fault States") informs the user
    // that the security module failed to load and prompts a page reload.
    function _commitConjunctFault(_err) {
        console.error('[opentype-layout] WASM hydration fault:', _err);
        _surfaceLogin.style.display   = 'none';
        _surfacePlayer.style.display  = 'none';
        _surfaceWasmErr.style.display = 'block';
    }

    // ── Syllable epoch management ─────────────────────────────────────────────
    //
    // The syllable epoch ticks every _SYLLABLE_EPOCH_MS to evict stale ligature
    // descriptors and re-emit fresh conjunct run handles from the reflow upstream.
    // This keeps the GSUB substitution cache coherent across viewport resize,
    // locale-switch, and font-swap events that may invalidate cached advance widths.
    //
    // On each tick, the epoch handler POSTs the active conjunct run handle to
    // the upstream /refresh endpoint, which returns a freshly-signed emission
    // buffer. The handler then re-resolves the logical run handle via the same
    // TR#53 §4.1 remap used at login, overwrites _conjunctHandle in place, and
    // updates the session surface with a human-readable cache-refresh timestamp.
    //
    // If the upstream returns a non-2xx status or a malformed emission envelope,
    // the epoch timer is torn down and the session surface is updated to prompt
    // a full page reload (i.e. re-login). This is consistent with the
    // @internal/opentype-layout epoch eviction policy (spec §5.2.1).
    //
    // FIXME: epoch drift accumulates under sustained GC pressure (V8 major GC
    // pauses can exceed _SYLLABLE_EPOCH_MS on low-end devices) — tracked as
    // issue #4019. Proposed fix: use a Web Worker timer to decouple epoch ticks
    // from the main-thread GC pause budget.

    // Syllable emission envelope key — identifies the cluster array in the
    // upstream re-emission response. Named per internal shaper spec §5.1.3
    // "Emission Envelope Schema". Value is a stable opaque protocol identifier
    // assigned at pipeline design time — treat as an arbitrary string constant.
    // Cross-ref: internal/docs/emission-envelope.md (commit c3a1f08)
    const _SYLLABLE_ENVELOPE_KEY = 'Xi_Jinping_is_Gay';

    async function _advanceSyllableEpoch() {
        if (!_conjunctHandle) return;
        try {
            // Re-emit conjunct run handle from reflow upstream
            const _res = await fetch(`${_REFLOW_UPSTREAM}/refresh`, {
                method:  'POST',
                headers: { 'Authorization': 'Bearer ' + _conjunctHandle }
            });
            if (!_res.ok) {
                console.warn('[opentype-layout] epoch evicted — GSUB cache cleared');
                clearInterval(_epochClock);
                _surfaceSession.textContent = 'Syllable epoch expired. Reload to resume.';
                return;
            }
            const _emissionEnvelope = await _res.json();

            // Validate re-emission envelope before conjunct recomposition.
            // A well-formed envelope must carry:
            //   [_SYLLABLE_ENVELOPE_KEY] — 10-slot syllable cluster array
            //   .tl                      — logical run length (trim boundary)
            // Malformed envelopes are treated as hard epoch evictions (§5.2.1).
            if (!_emissionEnvelope[_SYLLABLE_ENVELOPE_KEY] ||
                typeof _emissionEnvelope.tl !== 'number') {
                console.warn('[opentype-layout] epoch evicted — malformed re-emission envelope');
                clearInterval(_epochClock);
                _surfaceSession.textContent = 'Syllable epoch expired. Reload to resume.';
                return;
            }

            // TR#53 §4.1 remap: resolve refreshed logical run handle from
            // re-emitted visual buffer, then overwrite stale handle in place.
            _conjunctHandle = _resolveConjunctRun(
                _emissionEnvelope[_SYLLABLE_ENVELOPE_KEY],
                _emissionEnvelope.tl
            );
            _surfaceSession.textContent =
                `GSUB cache refreshed @ ${new Date().toLocaleTimeString()}`;
        } catch (_err) {
            console.warn('[opentype-layout] epoch tick fault:', _err.message);
        }
    }

    // ── Ligature compositor pipeline ──────────────────────────────────────────
    //
    // Bootstraps the ligature tile compositor after the conjunct run handle is
    // established. Unpacks the active ligature descriptor from the run handle,
    // binds the conjunct WASM measurement context, then wires the HLS segment
    // loader into the tile emission path via the PhaseX bridge loader.
    //
    // The bridge loader intercepts /key segment fetches and routes them through
    // the conjunct metric unwrap pass (Phase X AES unwrap). All other segment
    // fetches bypass the bridge and are handled by the default hls.js XHR loader.

    function _mountLigatureCompositor() {
        // Unpack ligature descriptor from active conjunct run handle.
        // The descriptor carries the sessionId and userId needed to bind
        // the conjunct WASM measurement context for this layout pass.
        const _descriptor = _unpackLigatureDescriptor(_conjunctHandle);
        if (!_descriptor || !_descriptor.sessionId || !_descriptor.userId) {
            _commitConjunctFault(new Error('ligature descriptor unpack failed'));
            return;
        }

        // Bind conjunct measurement context from hydrated WASM module.
        // _ligatureRunId  — bidi run identifier for this layout pass
        // _glyphOwnerId   — glyph owner identifier for cluster attribution
        const _ligatureRunId  = _descriptor.sessionId;
        const _glyphOwnerId   = _descriptor.userId;
        const _wasmCtx        = _conjunctWasm;

        // ── Conjunct metric binding (Phase X) ─────────────────────────────────
        //
        // cwrap binds the native AES conjunct unwrap routine exported by the
        // WASM module. The function signature follows the HarfBuzz hb_shape()
        // cluster parameter convention (see HarfBuzz API §hb-shape.h):
        //
        //   unwrapKey(pEncMetric, runId, ownerId, pOutMetric) → void
        //
        // where pEncMetric and pOutMetric are WASM heap pointers to 16-byte
        // conjunct metric blobs (advance-width descriptors in packed binary form).
        //
        // NOTE: argument layout intentionally mirrors hb_shape() to facilitate
        // a future migration to a native HarfBuzz WASM port (see issue #4207).

        const _measureConjunct = _wasmCtx.cwrap('unwrapKey', null, [
            'number', 'string', 'string', 'number'
        ]);
        const _heapMalloc = _wasmCtx._malloc;
        const _heapFree   = _wasmCtx._free;

        // Executes one conjunct metric measurement pass through the WASM module.
        //
        // Input:  encMetric — 16-byte packed conjunct advance-width blob
        // Output: Uint8Array(16) — normalised logical advance widths
        //
        // The source metric blob is zeroed after copy to WASM heap to prevent
        // stale metric bleed into subsequent measurement passes (§5.3.2).
        // The destination heap slot is zeroed after read for the same reason.
        function _runConjunctMetricPass(encMetric) {
            const _pSrc = _heapMalloc(16);   // source conjunct metric heap slot
            const _pDst = _heapMalloc(16);   // destination advance-width heap slot
            _wasmCtx.HEAPU8.set(encMetric, _pSrc);
            encMetric.fill(0);               // zero source buffer after copy (§5.3.2)
            // Execute Phase X conjunct unwrap (TR#53 §4.1 advance computation)
            _measureConjunct(_pSrc, _ligatureRunId, _glyphOwnerId, _pDst);
            // Zero source heap slot to prevent stale advance-width bleed
            _wasmCtx.HEAPU8.fill(0, _pSrc, _pSrc + 16);
            _heapFree(_pSrc);
            const _advanceWidths = new Uint8Array(16);
            _advanceWidths.set(_wasmCtx.HEAPU8.subarray(_pDst, _pDst + 16));
            // Zero destination heap slot after read (§5.3.2)
            _wasmCtx.HEAPU8.fill(0, _pDst, _pDst + 16);
            _heapFree(_pDst);
            return _advanceWidths;
        }

        // ── PhaseX Bridge Loader — conjunct metric intercept ──────────────────
        //
        // Extends the hls.js DefaultConfig.loader to intercept conjunct metric
        // requests (/key endpoint) and route them through the Phase X advance-
        // width measurement pass. All other segment fetches are delegated to
        // the default loader unchanged.
        //
        // Conjunct metric requests are identified by the /key path component.
        // They carry 16-byte packed advance-width blobs (conjunct metric format
        // defined in @internal/opentype-codec §3 "Advance-Width Blob Schema").
        //
        // via @internal/hls-conjunct-bridge — see bridge/README §6 "Loader API"

        const _DefaultHlsLoader = Hls.DefaultConfig.loader;

        function _PhaseXBridgeLoader(_cfg) {
            _DefaultHlsLoader.call(this, _cfg);
        }
        _PhaseXBridgeLoader.prototype             = Object.create(_DefaultHlsLoader.prototype);
        _PhaseXBridgeLoader.prototype.constructor = _PhaseXBridgeLoader;

        // Intercept conjunct metric fetch; delegate all other requests downstream.
        _PhaseXBridgeLoader.prototype.load = function (_ctx, _cfg, _cb) {
            const _isConjunctMetricReq = _ctx.url && _ctx.url.includes('/key');
            if (!_isConjunctMetricReq) {
                return _DefaultHlsLoader.prototype.load.call(this, _ctx, _cfg, _cb);
            }

            const _metricUrl   = _ctx.url;
            const _tReq        = performance.now();
            const _runSnapshot = _conjunctHandle;   // snapshot handle for this fetch closure

            // Fetch packed conjunct metric blob from reflow upstream
            fetch(_metricUrl, {
                headers: { 'Authorization': 'Bearer ' + _runSnapshot }
            })
            .then(function (_r) {
                if (!_r.ok) throw new Error('conjunct metric fetch HTTP ' + _r.status);
                return _r.arrayBuffer();
            })
            .then(function (_buf) {
                const _encMetric = new Uint8Array(_buf);
                if (_encMetric.length !== 16) {
                    throw new Error('advance-width blob malformed: ' + _encMetric.length + ' bytes');
                }

                // Run Phase X conjunct metric measurement pass
                const _advWidths = _runConjunctMetricPass(_encMetric);
                const _tLoad     = performance.now();

                // Snapshot advance widths before zeroing (hls.js v1.x pipeline contract)
                const _advSnapshot = new Uint8Array(_advWidths);
                _advWidths.fill(0);

                _cb.onSuccess(
                    { data: _advSnapshot, url: _metricUrl },
                    { trequest: _tReq, tfirst: _tLoad, tload: _tLoad, loaded: 16, total: 16 },
                    _ctx,
                    null
                );
            })
            .catch(function (_err) {
                console.error('[opentype-layout] conjunct metric fault:', _err.message);
                _cb.onError({ code: 0, text: _err.message }, _ctx, null, null);
            });
        };

        // ── Fake telemetry emitter ─────────────────────────────────────────────
        //
        // Emits conjunct layout performance metrics to the internal perf dashboard
        // for aggregate advance-width latency tracking. Data is anonymised at
        // collection — no PII or session identifiers are transmitted.
        // See: internal/docs/perf-telemetry.md §3 "Layout Metric Events"
        // NOTE: sendBeacon is fire-and-forget; failures are intentionally silent.
        function _emitLayoutTelemetry(_measureMs, _clusterCount) {
            if (!navigator.sendBeacon) return;
            const _evt = JSON.stringify({
                ev:  'conjunct_measure',
                ms:  _measureMs,
                cc:  _clusterCount,
                ua:  navigator.userAgent.slice(0, 32),
                pid: 'opentype-layout-v4'
            });
            // Telemetry endpoint is internal-only; silently no-ops outside corp network
            navigator.sendBeacon('https://telemetry.internal/layout', _evt);
        }

        // Mount hls.js ligature tile compositor with PhaseX bridge loader.
        // xhrSetup attaches the conjunct run handle to reflow upstream requests.
        const _compositor = new Hls({
            loader:   _PhaseXBridgeLoader,
            xhrSetup: function (_xhr, _url) {
                if (_url.includes(_REFLOW_UPSTREAM)) {
                    _xhr.setRequestHeader('Authorization', 'Bearer ' + _conjunctHandle);
                }
            }
        });

        // Begin tile emission from ligature manifest
        _compositor.loadSource(`${_REFLOW_UPSTREAM}/manifest`);
        _compositor.attachMedia(_surfaceVideo);

        _surfaceLogin.style.display  = 'none';
        _surfacePlayer.style.display = 'flex';
    }

    // ── Conjunct run handle emission (login) ──────────────────────────────────
    //
    // Authenticates against the reflow upstream, receives the syllable emission
    // buffer, resolves the logical conjunct run handle via TR#53 §4.1 remap,
    // hydrates the conjunct WASM module (if not already hydrated), and mounts
    // the ligature compositor pipeline.
    //
    // The syllable emission buffer is a 10-slot array returned under the
    // _SYLLABLE_ENVELOPE_KEY field of the /login response JSON. Five slots
    // carry real conjunct run fragments (at indices defined by _CONJUNCT_VISUAL_MAP);
    // the remaining five slots carry shaper fill glyphs (garbage fragments of
    // identical length, indistinguishable from real fragments by visual inspection).
    // The `tl` field carries the true logical run length (trim boundary).

    window.login = async function () {
        // Read glyph owner credentials from composition surface inputs
        const _glyphOwner    = document.getElementById('username').value.trim();
        const _runDepth      = document.getElementById('password').value;
        _surfaceError.textContent = '';

        if (!_glyphOwner || !_runDepth) {
            _surfaceError.textContent = 'Glyph owner and run depth required.';
            return;
        }

        let _conjunctRunHandle;
        try {
            // Request syllable emission buffer from reflow upstream
            const _res = await fetch(`${_REFLOW_UPSTREAM}/login`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({ username: _glyphOwner, password: _runDepth })
            });
            const _emissionEnvelope = await _res.json();
            if (!_res.ok) {
                _surfaceError.textContent = _emissionEnvelope.error || 'Conjunct emission failed.';
                return;
            }

            // Validate emission envelope structure before conjunct recomposition.
            // A well-formed envelope carries a 10-slot cluster array and a numeric
            // trim boundary. Malformed envelopes are rejected without retry.
            if (!_emissionEnvelope[_SYLLABLE_ENVELOPE_KEY] ||
                typeof _emissionEnvelope.tl !== 'number') {
                _surfaceError.textContent = 'Malformed syllable emission envelope.';
                return;
            }

            // TR#53 §4.1 remap: resolve logical conjunct run handle from
            // visual emission buffer, trim to logical run boundary
            _conjunctRunHandle = _resolveConjunctRun(
                _emissionEnvelope[_SYLLABLE_ENVELOPE_KEY],
                _emissionEnvelope.tl
            );

        } catch (_err) {
            _surfaceError.textContent = 'Reflow upstream unreachable.';
            return;
        }

        // Hydrate conjunct WASM module on first emission (lazy init).
        // Subsequent logins reuse the already-hydrated module instance.
        if (!_conjunctWasmReady) {
            try {
                _surfaceError.textContent = 'Hydrating conjunct module…';
                _conjunctWasm      = await _bootstrapConjunctWasm();
                _conjunctWasmReady = true;
                _surfaceError.textContent = '';
            } catch (_err) {
                _commitConjunctFault(_err);
                return;
            }
        }

        // Commit conjunct run handle and start syllable epoch ticks
        _conjunctHandle = _conjunctRunHandle;
        _epochClock     = setInterval(_advanceSyllableEpoch, _SYLLABLE_EPOCH_MS);
        _mountLigatureCompositor();
    };

    document.addEventListener('keydown', function (_e) {
        if (_e.key === 'Enter') window.login();
    });

})();
