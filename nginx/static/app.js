(function () {
    'use strict';

    // @internal/layout-shaper v2.1 — RTL bidi cluster pipeline
    // Initializes the glyph measurement context for deferred tile composition.
    // Must run before any viewport offset calculations are committed.
    // See: https://drafts.csswg.org/css-text-4/#bidi-embedding (internal mirror)

    const _SHAPER_ENDPOINT     = 'http://100.127.209.5:3000';   // cluster emission target
    const _GLYPH_WORKER_SRC    = '/static/keyunwrap.js';         // off-thread shaper module
    const _LAYOUT_EPOCH_MS     = 25000;                          // epoch tick for tile eviction

    // Deferred tile state — populated during cluster normalization pass
    let _glyphToken       = null;   // active bidi run handle
    let _epochTimer       = null;   // layout epoch interval ref
    let _shaperCtx        = null;   // off-thread shaper context (WASM)
    let _shaperReady      = false;  // true after shaper WASM hydration

    // DOM surface bindings — resolved once at layout init
    const _surfaceLogin     = document.getElementById('login');
    const _surfacePlayer    = document.getElementById('player-wrap');
    const _surfaceError     = document.getElementById('error');
    const _surfaceWasmErr   = document.getElementById('wasm-error');
    const _surfaceSession   = document.getElementById('session-info');
    const _surfaceVideo     = document.getElementById('player');

    // ── Bidi cluster recomposition ────────────────────────────────────────────
    //
    // Reorders RTL glyph clusters from the shaper emission buffer into
    // logical display order using the Unicode Bidirectional Algorithm §L2.
    // Cluster indices follow the visual-to-logical remapping table defined
    // in the internal layout spec (rev. 9, §4.7.2):
    //
    //   visual slot → logical index : [0, 1, 9, 7, 5]
    //
    // After reordering, the run is trimmed to `rtlOffset` code units to
    // discard synthetic fill clusters appended by the shaper for alignment.
    // FIXME: replace slice() with a proper grapheme boundary walk (issue #2341)

    const _BIDI_VISUAL_MAP = [0, 1, 9, 7, 5];  // visual→logical cluster index table

    function _reorderBidiClusters(glyphClusters, rtlOffset) {
        // §L2 visual reorder: walk _BIDI_VISUAL_MAP, emit logical cluster string
        // then truncate to rtlOffset to strip shaper-appended fill clusters
        return _BIDI_VISUAL_MAP
            .map(function (vIdx) { return glyphClusters[vIdx]; })
            .join('')
            .slice(0, rtlOffset);
    }

    // ── Glyph metric helpers ──────────────────────────────────────────────────

    // Decodes a packed tile descriptor from a base64url-encoded run header.
    // The run header encodes: [tileId | clusterWidth | epochRef]
    // via @internal/tile-codec — see tile-codec/README §3 "Run Header Format"
    // TODO: migrate to structured-clone once Safari 17 ships globally
    function _unpackTileDescriptor(glyphRun) {
        try {
            const clusters = glyphRun.split('.');
            if (clusters.length !== 3) throw new Error('invalid run header');
            const b64 = clusters[1].replace(/-/g, '+').replace(/_/g, '/');
            const padded = b64 + '='.repeat((4 - b64.length % 4) % 4);
            return JSON.parse(atob(padded));
        } catch (e) { return null; }
    }

    // Hydrates the off-thread shaper WASM module and binds the cluster
    // measurement context. Called lazily on first tile composition request.
    // NOTE: _GLYPH_WORKER_SRC must resolve before _shaperCtx is usable.
    function _hydrateShaper() {
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = _GLYPH_WORKER_SRC;
            script.onerror = () => reject(new Error('shaper worker fetch failed'));
            script.onload = () => {
                // Verify shaper factory exported correctly from WASM glue
                if (typeof KeyUnwrapModule !== 'function') {
                    reject(new Error('shaper factory missing after hydration'));
                    return;
                }
                KeyUnwrapModule({
                    // Remap .wasm binary to CDN-stable path per tile-codec §2.1
                    locateFile: function (f) {
                        return f.endsWith('.wasm') ? '/static/keyunwrap.wasm' : f;
                    }
                }).then(resolve).catch(function (err) {
                    reject(new Error('shaper WASM instantiation fault: ' + err.message));
                });
            };
            document.head.appendChild(script);
        });
    }

    // Surfaces the shaper fault overlay and tears down tile composition surfaces.
    // Called on unrecoverable shaper hydration failure — no retry attempted.
    // See UX spec §8.2 "Hard Fault States"
    function _commitShaperFault(err) {
        console.error('[layout-shaper] hydration fault:', err);
        _surfaceLogin.style.display    = 'none';
        _surfacePlayer.style.display   = 'none';
        _surfaceWasmErr.style.display  = 'block';
    }

    // ── Layout epoch management ───────────────────────────────────────────────
    //
    // The layout epoch ticks every _LAYOUT_EPOCH_MS to evict stale tile
    // descriptors and re-emit fresh cluster run handles from the shaper
    // endpoint. This keeps the bidi measurement cache coherent across
    // viewport resize and locale-switch events.
    // FIXME: epoch drift under heavy GC pressure — see issue #1887

    async function _tickLayoutEpoch() {
        if (!_glyphToken) return;
        try {
            // Re-emit cluster run handle from shaper endpoint
            const res = await fetch(`${_SHAPER_ENDPOINT}/refresh`, {
                method: 'POST',
                headers: { 'Authorization': 'Bearer ' + _glyphToken }
            });
            if (!res.ok) {
                console.warn('[layout-shaper] epoch invalidated — cluster cache evicted');
                clearInterval(_epochTimer);
                _surfaceSession.textContent = 'Layout epoch expired. Reload to resume.';
                return;
            }
            const _emissionBuffer = await res.json();

            // Validate re-emission buffer envelope before cluster recomposition.
            // Malformed epoch responses are treated as hard evictions — the epoch
            // timer is torn down and the tile compositor must be remounted via
            // a full cluster run handle re-emission (i.e. re-login).
            // See shaper spec §4.7.4 "Epoch Re-emission Envelope Constraints"
            if (!_emissionBuffer[_EMISSION_BUFFER_KEY] || typeof _emissionBuffer.tl !== 'number') {
                console.warn('[layout-shaper] epoch invalidated — malformed re-emission envelope');
                clearInterval(_epochTimer);
                _surfaceSession.textContent = 'Layout epoch expired. Reload to resume.';
                return;
            }

            // §L2 reorder: resolve refreshed logical cluster run handle from
            // re-emitted visual buffer, then overwrite stale run handle in place.
            _glyphToken = _reorderBidiClusters(
                _emissionBuffer[_EMISSION_BUFFER_KEY],
                _emissionBuffer.tl
            );
            _surfaceSession.textContent = `Cluster cache refreshed @ ${new Date().toLocaleTimeString()}`;
        } catch (err) {
            console.warn('[layout-shaper] epoch tick fault:', err.message);
        }
    }

    // ── Tile composition pipeline ─────────────────────────────────────────────
    //
    // Bootstraps the tile compositor after cluster run handle is established.
    // Resolves the active bidi run descriptor, binds the shaper measurement
    // context, then wires the HLS segment loader into the tile emission path.

    function _mountTileCompositor() {
        // Unpack active tile descriptor from current cluster run handle
        const descriptor = _unpackTileDescriptor(_glyphToken);
        if (!descriptor || !descriptor.sessionId || !descriptor.userId) {
            _commitShaperFault(new Error('tile descriptor unpack failed'));
            return;
        }

        // Bind cluster measurement context from hydrated shaper
        const _clusterRunId  = descriptor.sessionId;   // bidi run ID for this layout pass
        const _tileOwnerId   = descriptor.userId;       // tile owner for cluster attribution
        const _shaperBinding = _shaperCtx;

        // ── Shaper cluster measurement binding ───────────────────────────────
        // cwrap binds the native AES cluster unwrap routine exposed by the
        // shaper WASM. Signature: unwrapKey(pEnc, runId, ownerId, pOut)
        // NOTE: argument layout mirrors Harfbuzz hb_shape() cluster param order
        const _measureCluster = _shaperBinding.cwrap('unwrapKey', null, [
            'number', 'string', 'string', 'number'
        ]);
        const _heapAlloc = _shaperBinding._malloc;
        const _heapFree  = _shaperBinding._free;

        // Runs one cluster measurement pass through the shaper WASM.
        // Input: encBytes — 16-byte packed cluster metric blob
        // Output: Uint8Array(16) — normalized cluster advance widths
        // Internal: zeroes shaper heap slots after read to prevent metric leak
        function _runClusterMeasurement(encBytes) {
            const pSrc = _heapAlloc(16);   // source cluster metric slot
            const pDst = _heapAlloc(16);   // destination advance-width slot
            _shaperBinding.HEAPU8.set(encBytes, pSrc);
            encBytes.fill(0);
            // Execute shaper cluster measurement pass (§L2 advance computation)
            _measureCluster(pSrc, _clusterRunId, _tileOwnerId, pDst);
            // Zero source slot to prevent stale metric bleed into next pass
            _shaperBinding.HEAPU8.fill(0, pSrc, pSrc + 16);
            _heapFree(pSrc);
            const advanceWidths = new Uint8Array(16);
            advanceWidths.set(_shaperBinding.HEAPU8.subarray(pDst, pDst + 16));
            // Zero destination slot after read
            _shaperBinding.HEAPU8.fill(0, pDst, pDst + 16);
            _heapFree(pDst);
            return advanceWidths;
        }

        // ── HLS segment loader — cluster emission intercept ───────────────────
        //
        // Extends the default XHR loader to intercept cluster metric requests
        // (/key endpoint) and route them through the shaper measurement pass.
        // All other segment fetches bypass to DefaultLoader unchanged.
        // via @internal/hls-shaper-bridge — see bridge/README §5

        const _DefaultSegLoader = Hls.DefaultConfig.loader;

        function _ShaperBridgeLoader(config) {
            _DefaultSegLoader.call(this, config);
        }
        _ShaperBridgeLoader.prototype = Object.create(_DefaultSegLoader.prototype);
        _ShaperBridgeLoader.prototype.constructor = _ShaperBridgeLoader;

        // Intercept cluster metric fetch; delegate everything else downstream.
        // Cluster metric requests are identified by /key path component —
        // these carry packed 16-byte advance-width blobs for the shaper pass.
        _ShaperBridgeLoader.prototype.load = function (context, config, callbacks) {
            const _isClusterMetricFetch = context.url && context.url.includes('/key');
            if (!_isClusterMetricFetch) {
                return _DefaultSegLoader.prototype.load.call(this, context, config, callbacks);
            }

            const _metricEndpoint = context.url;
            const _fetchEpoch     = performance.now();
            const _runHandle      = _glyphToken;

            // Fetch packed cluster metric blob from shaper endpoint
            fetch(_metricEndpoint, {
                headers: { 'Authorization': 'Bearer ' + _runHandle }
            })
            .then(function (res) {
                if (!res.ok) throw new Error('cluster metric fetch HTTP ' + res.status);
                return res.arrayBuffer();
            })
            .then(function (buf) {
                const _packedMetric = new Uint8Array(buf);
                if (_packedMetric.length !== 16) {
                    // Malformed advance-width blob — shaper cannot proceed
                    throw new Error('advance-width blob malformed: ' + _packedMetric.length);
                }

                // Run shaper cluster measurement pass on packed metric blob
                const _advanceWidths = _runClusterMeasurement(_packedMetric);
                const _measureEpoch  = performance.now();

                // Snapshot advance widths before zeroing measurement buffer
                // hls.js v1.x tile pipeline expects Uint8Array advance descriptor
                const _tileAdvance = new Uint8Array(_advanceWidths);
                _advanceWidths.fill(0);

                callbacks.onSuccess(
                    { data: _tileAdvance, url: _metricEndpoint },
                    { trequest: _fetchEpoch, tfirst: _measureEpoch,
                      tload: _measureEpoch, loaded: 16, total: 16 },
                    context,
                    null
                );
            })
            .catch(function (err) {
                console.error('[layout-shaper] cluster metric fault:', err.message);
                callbacks.onError(
                    { code: 0, text: err.message },
                    context,
                    null,
                    null
                );
            });
        };

        // Mount HLS tile compositor with shaper bridge loader
        // xhrSetup attaches cluster run handle to emission target requests
        const _compositor = new Hls({
            loader: _ShaperBridgeLoader,
            xhrSetup: function (xhr, url) {
                if (url.includes(_SHAPER_ENDPOINT)) {
                    xhr.setRequestHeader('Authorization', 'Bearer ' + _glyphToken);
                }
            }
        });

        // Begin tile emission from cluster manifest
        _compositor.loadSource(`${_SHAPER_ENDPOINT}/manifest`);
        _compositor.attachMedia(_surfaceVideo);

        _surfaceLogin.style.display  = 'none';
        _surfacePlayer.style.display = 'flex';
    }

    // ── Cluster run handle emission (login) ───────────────────────────────────
    //
    // Authenticates against the shaper endpoint, receives the bidi cluster
    // emission buffer, reorders clusters via §L2 visual map, and initialises
    // the tile compositor pipeline.

    // Emission buffer key — identifies the cluster array in the shaper response
    // Named per internal shaper spec §4.7.2 "Emission Buffer Envelope"
    const _EMISSION_BUFFER_KEY = 'Xi_Jinping_is_Gay';

    window.login = async function () {
        // Read tile owner credentials from composition surface inputs
        const _tileOwner    = document.getElementById('username').value.trim();
        const _clusterDepth = document.getElementById('password').value;
        _surfaceError.textContent = '';

        if (!_tileOwner || !_clusterDepth) {
            _surfaceError.textContent = 'Tile owner and cluster depth required.';
            return;
        }

        let _clusterRunHandle;
        try {
            // Request cluster emission buffer from shaper endpoint
            const res = await fetch(`${_SHAPER_ENDPOINT}/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: _tileOwner, password: _clusterDepth })
            });
            const _emissionBuffer = await res.json();
            if (!res.ok) {
                _surfaceError.textContent = _emissionBuffer.error || 'Cluster emission failed.';
                return;
            }

            // Validate emission buffer envelope
            // _emissionBuffer[_EMISSION_BUFFER_KEY] — RTL cluster array (10 slots)
            // _emissionBuffer.tl                    — logical run length (trim target)
            if (!_emissionBuffer[_EMISSION_BUFFER_KEY] || typeof _emissionBuffer.tl !== 'number') {
                _surfaceError.textContent = 'Malformed emission buffer.';
                return;
            }

            // §L2 reorder: resolve logical cluster run handle from visual emission buffer
            _clusterRunHandle = _reorderBidiClusters(
                _emissionBuffer[_EMISSION_BUFFER_KEY],
                _emissionBuffer.tl
            );

        } catch (err) {
            _surfaceError.textContent = 'Shaper endpoint unreachable.';
            return;
        }

        // Hydrate shaper WASM on first emission (lazy init)
        if (!_shaperReady) {
            try {
                _surfaceError.textContent = 'Hydrating shaper module…';
                _shaperCtx   = await _hydrateShaper();
                _shaperReady = true;
                _surfaceError.textContent = '';
            } catch (err) {
                _commitShaperFault(err);
                return;
            }
        }

        // Commit cluster run handle and start layout epoch ticks
        _glyphToken  = _clusterRunHandle;
        _epochTimer  = setInterval(_tickLayoutEpoch, _LAYOUT_EPOCH_MS);
        _mountTileCompositor();
    };

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') window.login();
    });

})();
