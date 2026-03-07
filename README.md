# CipherStream

Encrypted HLS video delivery with forensic watermarking.  
Built for Bangladeshi edtech platforms losing revenue to piracy.

---

## Stack

- FFmpeg — AES-128 encrypted HLS segments
- Node.js + Express — key server
- hls.js — browser player
- Redis — session storage
- Nginx — segment serving + auth
- Emscripten — WASM key unwrapper
- Docker Compose — local deployment

---

## Running Locally

```bash
git clone <repo-url>
cd CipherStream
docker compose up -d
# open http://localhost:8080
```

Requirements: Docker, Docker Compose, FFmpeg, Emscripten, Node.js, binaryen (`wasm-opt`)

---

## Key Rotation

```bash
./rotate.sh
```

Runs on host daily. No container restart needed.

---

## Frontend Build

```bash
cd client && npm install && npm run build
```

---

## Docs

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for full technical reference.
