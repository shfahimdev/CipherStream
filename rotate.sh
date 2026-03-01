#!/usr/bin/env bash
# =============================================================================
# CipherStream — Phase X Key Rotation Script
# rotate.sh
#
# Run every morning manually on the homelab (Arch Linux).
# Splits the real AES key into halfA + halfB, compiles halfB into WASM,
# encrypts halfA for the key server.
#
# Usage: ./rotate.sh
# Idempotent: safe to run multiple times.
# No Docker restart required. No video re-encryption required.
# =============================================================================

set -euo pipefail

# Load SERVER_PEPPER from .env if not already in environment
if [[ -z "${SERVER_PEPPER:-}" ]]; then
    if [[ -f "$(dirname "${BASH_SOURCE[0]}")/.env" ]]; then
        export $(grep -v '^#' "$(dirname "${BASH_SOURCE[0]}")/.env" | grep SERVER_PEPPER | xargs)
    fi
fi
if [[ -z "${SERVER_PEPPER:-}" ]]; then
    fail "SERVER_PEPPER is not set. Export it or add it to .env"
fi

# ─── Paths ───────────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AES_KEY_PATH="$SCRIPT_DIR/videos/sample/enc.key"
HALF_A_PATH="$SCRIPT_DIR/videos/sample/halfA.bin"
C_SOURCE_TEMPLATE="$SCRIPT_DIR/keyunwrap.c"
C_SOURCE_GEN="$SCRIPT_DIR/keyunwrap_gen.c"
WASM_OUT_DIR="$SCRIPT_DIR/nginx/static"
WASM_BINARY="$WASM_OUT_DIR/keyunwrap.wasm"
WASM_JS_GLUE="$WASM_OUT_DIR/keyunwrap.js"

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

    # xxd (part of vim package on Arch)
    if ! command -v xxd &>/dev/null; then
        fail "xxd not found. Install with: sudo pacman -S vim"
    fi

    # openssl
    if ! command -v openssl &>/dev/null; then
        fail "openssl not found. Install with: sudo pacman -S openssl"
    fi

    # python3 (used for byte manipulation)
    if ! command -v python3 &>/dev/null; then
        fail "python3 not found. Install with: sudo pacman -S python"
    fi

    # emcc (Emscripten compiler)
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

    # Capture old halfA hash for summary (if exists)
    OLD_HALF_A_HASH=""
    if [[ -f "$HALF_A_PATH" ]]; then
        OLD_HALF_A_HASH=$(sha256sum "$HALF_A_PATH" | awk '{print $1}')
    fi

    # Compute halfA = XOR(realKey, halfB) in Python for reliable binary handling
    # Pass paths as arguments — no heredoc env var issues
    python3 - "$AES_KEY_PATH" "$HALF_A_PATH" "$HALF_B_TMPPATH" "$SERVER_PEPPER" <<'PYEOF'
import sys, os, hashlib

aes_key_path = sys.argv[1]
half_a_path  = sys.argv[2]
half_b_path  = sys.argv[3]
pepper       = sys.argv[4]

with open(aes_key_path, 'rb') as f:
    real_key = f.read(16)

if len(real_key) != 16:
    sys.stderr.write(f"ERROR: AES key is {len(real_key)} bytes, expected 16\n")
    sys.exit(1)

half_b = os.urandom(16)
raw_half_a = bytes(a ^ b for a, b in zip(real_key, half_b))

# XOR in pepper mask so halfA.bin is useless without SERVER_PEPPER
pepper_mask = hashlib.sha256(pepper.encode()).digest()[:16]
half_a = bytes(a ^ p for a, p in zip(raw_half_a, pepper_mask))

with open(half_a_path, 'wb') as f:
    f.write(half_a)

with open(half_b_path, 'wb') as f:
    f.write(half_b)

# Verify: XOR(halfA ^ pepperMask, halfB) should equal realKey
check = bytes(a ^ p ^ b for a, p, b in zip(half_a, pepper_mask, half_b))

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

    # Read halfB as hex bytes for C array initializer
    local half_b_hex
    half_b_hex=$(xxd -p "$HALF_B_TMPPATH" | tr -d '\n')

    # Convert hex string to C array bytes: "0a1b2c..." → "0x0a, 0x1b, 0x2c, ..."
    local c_array=""
    for ((i=0; i<${#half_b_hex}; i+=2)); do
        byte="${half_b_hex:$i:2}"
        if [[ -n "$c_array" ]]; then
            c_array+=", "
        fi
        c_array+="0x${byte}"
    done

    # Read the template and substitute the HALF_B_PLACEHOLDER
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

    # emcc outputs both .js and .wasm alongside the .js output
    ok "WASM compiled: $WASM_BINARY"
    ok "JS glue:       $WASM_JS_GLUE"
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

    echo ""
    echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════════════${RESET}"
    echo -e "${BOLD}${GREEN}  CipherStream — Phase X Key Rotation Complete${RESET}"
    echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════════════${RESET}"
    echo -e "  Timestamp  : $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
    if [[ -n "$OLD_HALF_A_HASH" ]]; then
        echo -e "  Old halfA  : ${OLD_HALF_A_HASH:0:16}..."
    else
        echo -e "  Old halfA  : (none — first rotation)"
    fi
    echo -e "  New halfA  : ${new_half_a_hash:0:16}..."
    echo -e "  WASM size  : ${wasm_size} bytes"
    echo -e "  Deployed   : $WASM_OUT_DIR/"
    echo ""
    echo -e "  ${YELLOW}No container restart needed. Changes are live immediately.${RESET}"
    echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════════════${RESET}"
    echo ""
}

# ─── Main ─────────────────────────────────────────────────────────────────────

# Temp file for halfB bytes (deleted in cleanup)
export AES_KEY_PATH
export HALF_A_PATH
export HALF_B_TMPPATH
HALF_B_TMPPATH=$(mktemp /tmp/cipherstream_halfb_XXXXXX)

# Trap to ensure cleanup on any exit
trap cleanup EXIT

check_prerequisites
validate_aes_key
split_key
generate_c_source
compile_wasm
print_summary
