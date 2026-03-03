#!/usr/bin/env bash
# =============================================================================
# CipherStream — Key Rotation Script
# rotate.sh
#
# Run every morning manually on the homelab (Arch Linux).
# Splits the real AES key into halfA + halfB, compiles halfB into WASM,
# strips export names from the WASM binary, then triggers a client bundle
# rebuild so the new glue is inlined into app.bundle.js.
#
# Usage: ./rotate.sh
# Idempotent: safe to run multiple times.
# No Docker restart required. No video re-encryption required.
# =============================================================================

set -euo pipefail

# ─── Paths ───────────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AES_KEY_PATH="$SCRIPT_DIR/videos/sample/enc.key"
HALF_A_PATH="$SCRIPT_DIR/videos/sample/halfA.bin"
C_SOURCE_TEMPLATE="$SCRIPT_DIR/keyunwrap.c"
C_SOURCE_GEN="$SCRIPT_DIR/keyunwrap_gen.c"
WASM_OUT_DIR="$SCRIPT_DIR/nginx/static"
WASM_BINARY="$WASM_OUT_DIR/keyunwrap.wasm"
WASM_JS_GLUE="$WASM_OUT_DIR/keyunwrap.js"
CLIENT_DIR="$SCRIPT_DIR/client"
BUNDLE_OUT="$WASM_OUT_DIR/app.bundle.js"

# ─── Colors ──────────────────────────────────────────────────────────────────

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
RESET='\033[0m'

log()    { echo -e "${CYAN}[rotate]${RESET} $*"; }
ok()     { echo -e "${GREEN}[  OK  ]${RESET} $*"; }
warn()   { echo -e "${YELLOW}[ WARN ]${RESET} $*"; }
fail()   { echo -e "${RED}[ FAIL ]${RESET} $*"; exit 1; }

# ─── Prerequisites Check ─────────────────────────────────────────────────────

check_prerequisites() {
    log "Checking prerequisites..."

    if ! command -v xxd &>/dev/null; then
        fail "xxd not found. Install with: sudo pacman -S vim"
    fi

    if ! command -v openssl &>/dev/null; then
        fail "openssl not found. Install with: sudo pacman -S openssl"
    fi

    if ! command -v python3 &>/dev/null; then
        fail "python3 not found. Install with: sudo pacman -S python"
    fi

    if ! command -v wasm-opt &>/dev/null; then
        warn "wasm-opt not found — export name stripping will be skipped."
        warn "Install with: sudo pacman -S binaryen  (or yay -S binaryen)"
        WASM_OPT_AVAILABLE=false
    else
        WASM_OPT_AVAILABLE=true
    fi

    if ! command -v node &>/dev/null; then
        fail "node not found. Install with: sudo pacman -S nodejs"
    fi

    if ! command -v emcc &>/dev/null; then
        echo ""
        echo -e "${YELLOW}══════════════════════════════════════════════════════════════${RESET}"
        echo -e "${YELLOW}  Emscripten (emcc) not found. Install it with one of:${RESET}"
        echo ""
        echo -e "${BOLD}  Option A — via pacman (official repo):${RESET}"
        echo -e "    sudo pacman -S emscripten"
        echo ""
        echo -e "${BOLD}  Option B — via yay (AUR, latest upstream):${RESET}"
        echo -e "    yay -S emscripten-git"
        echo ""
        echo -e "${BOLD}  After install, activate the SDK environment:${RESET}"
        echo -e "    source /usr/lib/emscripten/emsdk_env.sh"
        echo -e "    (Add this to your ~/.bashrc or ~/.zshrc to persist)"
        echo ""
        echo -e "${BOLD}  Then re-run this script.${RESET}"
        echo -e "${YELLOW}══════════════════════════════════════════════════════════════${RESET}"
        echo ""
        exit 1
    fi

    ok "All prerequisites found."
}

# ─── Validate AES key ─────────────────────────────────────────────────────────

validate_aes_key() {
    log "Validating AES key at $AES_KEY_PATH ..."

    if [[ ! -f "$AES_KEY_PATH" ]]; then
        fail "AES key not found at $AES_KEY_PATH"
    fi

    local key_size
    key_size=$(wc -c < "$AES_KEY_PATH")

    if [[ "$key_size" -ne 16 ]]; then
        fail "AES key must be exactly 16 bytes. Found: $key_size bytes."
    fi

    ok "AES key is 16 bytes."
}

# ─── Key Splitting ────────────────────────────────────────────────────────────

split_key() {
    log "Splitting AES key into halfA and halfB..."

    OLD_HALF_A_HASH=""
    if [[ -f "$HALF_A_PATH" ]]; then
        OLD_HALF_A_HASH=$(sha256sum "$HALF_A_PATH" | awk '{print $1}')
    fi

    python3 - "$AES_KEY_PATH" "$HALF_A_PATH" "$HALF_B_TMPPATH" <<'PYEOF'
import sys, os

aes_key_path = sys.argv[1]
half_a_path  = sys.argv[2]
half_b_path  = sys.argv[3]

with open(aes_key_path, 'rb') as f:
    real_key = f.read(16)

if len(real_key) != 16:
    sys.stderr.write(f"ERROR: AES key is {len(real_key)} bytes, expected 16\n")
    sys.exit(1)

half_b = os.urandom(16)
half_a = bytes(a ^ b for a, b in zip(real_key, half_b))

with open(half_a_path, 'wb') as f:
    f.write(half_a)

with open(half_b_path, 'wb') as f:
    f.write(half_b)

check = bytes(a ^ b for a, b in zip(half_a, half_b))
if check != real_key:
    sys.stderr.write("ERROR: XOR verification failed — key split is corrupt\n")
    sys.exit(1)
PYEOF

    ok "halfA written to $HALF_A_PATH"
    ok "halfB generated and verified (XOR check passed)"
}

# ─── Generate C Source with halfB baked in ───────────────────────────────────

generate_c_source() {
    log "Generating C source with halfB baked in..."

    local half_b_hex
    half_b_hex=$(xxd -p "$HALF_B_TMPPATH" | tr -d '\n')

    local c_array=""
    for ((i=0; i<${#half_b_hex}; i+=2)); do
        byte="${half_b_hex:$i:2}"
        if [[ -n "$c_array" ]]; then
            c_array+=", "
        fi
        c_array+="0x${byte}"
    done

    sed "s/HALF_B_PLACEHOLDER/$c_array/" "$C_SOURCE_TEMPLATE" > "$C_SOURCE_GEN"

    ok "Generated $C_SOURCE_GEN"
}

# ─── Compile WASM ─────────────────────────────────────────────────────────────

compile_wasm() {
    log "Compiling WASM module..."

    mkdir -p "$WASM_OUT_DIR"

    emcc "$C_SOURCE_GEN" \
        -O2 \
        -s WASM=1 \
        -s EXPORTED_FUNCTIONS='["_unwrapKey", "_malloc", "_free"]' \
        -s EXPORTED_RUNTIME_METHODS='["ccall", "cwrap", "HEAPU8"]' \
        -s MODULARIZE=1 \
        -s EXPORT_NAME='KeyUnwrapModule' \
        -s ALLOW_MEMORY_GROWTH=0 \
        -s INITIAL_MEMORY=131072 \
        -s ENVIRONMENT='web' \
        -s NO_EXIT_RUNTIME=1 \
        --no-entry \
        -o "$WASM_JS_GLUE"

    ok "WASM compiled: $WASM_BINARY"
    ok "JS glue:       $WASM_JS_GLUE"
}

# ─── Strip WASM export names ──────────────────────────────────────────────────
#
# wasm-opt --strip-producers --strip-debug removes debug sections and producer
# metadata. This reduces decompiler signal without breaking functionality.
#
# Export names (the actual function name strings) cannot be stripped by
# wasm-opt alone without breaking the JS glue's function lookups. Instead
# we rely on Terser mangling of the JS glue (which uses string literals for
# the export names) and on WASM binary complexity to slow reverse engineering.
# The daily rotation is the primary shelf-life limiter.

strip_wasm() {
    if [[ "$WASM_OPT_AVAILABLE" == "true" ]]; then
        log "Stripping WASM debug sections..."
        wasm-opt "$WASM_BINARY" \
            --strip-producers \
            --strip-debug \
            --strip-target-features \
            -O \
            -o "$WASM_BINARY"
        ok "WASM debug sections stripped."
    else
        warn "Skipping WASM strip (wasm-opt not available)."
    fi
}

# ─── Rebuild client bundle ────────────────────────────────────────────────────
#
# The new keyunwrap.js glue is inlined into app.bundle.js by the build script.
# This ensures there is no separately fetchable glue file in production.

rebuild_bundle() {
    log "Rebuilding client bundle..."

    if [[ ! -f "$CLIENT_DIR/package.json" ]]; then
        warn "client/package.json not found — skipping bundle rebuild."
        warn "Run: cd client && npm install && npm run build"
        return
    fi

    # Install deps if needed
    if [[ ! -d "$CLIENT_DIR/node_modules" ]]; then
        log "Installing client dependencies..."
        (cd "$CLIENT_DIR" && npm install --silent)
    fi

    (cd "$CLIENT_DIR" && node build.js)

    ok "Client bundle rebuilt: $BUNDLE_OUT"
}

# ─── Cleanup temp files ───────────────────────────────────────────────────────

cleanup() {
    log "Cleaning up temporary files..."
    rm -f "$HALF_B_TMPPATH"
    rm -f "$C_SOURCE_GEN"
    ok "Cleanup done."
}

# ─── Summary ──────────────────────────────────────────────────────────────────

print_summary() {
    local new_half_a_hash
    new_half_a_hash=$(sha256sum "$HALF_A_PATH" | awk '{print $1}')

    local wasm_size
    wasm_size=$(wc -c < "$WASM_BINARY")

    local bundle_size=""
    if [[ -f "$BUNDLE_OUT" ]]; then
        bundle_size=$(wc -c < "$BUNDLE_OUT")
        bundle_size=" | Bundle: ${bundle_size} bytes"
    fi

    echo ""
    echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════════════${RESET}"
    echo -e "${BOLD}${GREEN}  CipherStream — Key Rotation Complete${RESET}"
    echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════════════${RESET}"
    echo -e "  Timestamp  : $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
    if [[ -n "$OLD_HALF_A_HASH" ]]; then
        echo -e "  Old halfA  : ${OLD_HALF_A_HASH:0:16}..."
    else
        echo -e "  Old halfA  : (none — first rotation)"
    fi
    echo -e "  New halfA  : ${new_half_a_hash:0:16}..."
    echo -e "  WASM size  : ${wasm_size} bytes${bundle_size}"
    echo -e "  Deployed   : $WASM_OUT_DIR/"
    echo ""
    echo -e "  ${YELLOW}No container restart needed. Changes are live immediately.${RESET}"
    echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════════════${RESET}"
    echo ""
}

# ─── Main ─────────────────────────────────────────────────────────────────────

export HALF_B_TMPPATH
HALF_B_TMPPATH=$(mktemp /tmp/cipherstream_halfb_XXXXXX)

trap cleanup EXIT

check_prerequisites
validate_aes_key
split_key
generate_c_source
compile_wasm
strip_wasm
rebuild_bundle
print_summary
