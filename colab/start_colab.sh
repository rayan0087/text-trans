#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

WHISPER_MODEL="large-v3-turbo"
PORT="8000"
WITH_LLM=0
LLM_MODEL="qwen2.5:7b"
NO_BUILD=0

usage() {
  cat <<'EOF'
Usage: bash colab/start_colab.sh [OPTIONS]

Options:
  --model <name>       Whisper model (default: large-v3-turbo)
                       Choices: large-v3-turbo, large-v3, medium, small, base
  --port <port>        Local server port (default: 8000)
  --with-llm           Install & start Ollama LLM for AI Summary / Polish / Actions
  --llm-model <name>   Ollama model to pull with --with-llm (default: qwen2.5:7b)
  --no-build           Skip npm build if dist/ already exists
  -h, --help           Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --model)
      WHISPER_MODEL="${2:?Missing value for --model}"
      shift 2
      ;;
    --port)
      PORT="${2:?Missing value for --port}"
      shift 2
      ;;
    --with-llm)
      WITH_LLM=1
      shift
      ;;
    --llm-model)
      LLM_MODEL="${2:?Missing value for --llm-model}"
      shift 2
      ;;
    --no-build)
      NO_BUILD=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1"
      usage
      exit 1
      ;;
  esac
done

SERVER_PID=""
TUNNEL_PID=""
OLLAMA_PID=""

cleanup() {
  echo ""
  echo "Stopping Colab server & tunnel..."
  for pid in "${TUNNEL_PID:-}" "${SERVER_PID:-}" "${OLLAMA_PID:-}"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
}
trap cleanup INT TERM EXIT

echo "============================================================"
echo "  Transkrip Kilat - Google Colab GPU Launcher"
echo "============================================================"

# 1. Check GPU
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
  GPU_INFO="$(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader | head -n 1)"
  echo "[GPU] Detected NVIDIA GPU: $GPU_INFO"
else
  echo "[WARNING] No NVIDIA GPU detected via nvidia-smi!"
  echo "          Pastikan Runtime Google Colab sudah diset ke GPU (mis. T4 GPU)."
  echo "          Server akan fallback ke CPU mode yang jauh lebih lambat."
fi

# 2. Ensure ffmpeg is available
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "[Setup] Installing ffmpeg..."
  apt-get update -qq && apt-get install -y -qq ffmpeg
fi

# 3. Install Python dependencies
echo "[Setup] Installing Python dependencies (colab/requirements.txt)..."
python3 -m pip install -q -r "$REPO_DIR/colab/requirements.txt"

# 4. Build frontend dist/ if missing
if [[ "$NO_BUILD" -eq 0 ]] && [[ ! -f "$REPO_DIR/dist/index.html" ]]; then
  echo "[Build] Building React frontend (dist/)..."
  NEED_NODE=1
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
    if [[ "$NODE_MAJOR" -ge 18 ]]; then
      NEED_NODE=0
    fi
  fi

  if [[ "$NEED_NODE" -eq 1 ]]; then
    echo "[Build] Installing Node.js v20 portable binary to /tmp/node..."
    NODE_TAR="/tmp/node-v20.18.1-linux-x64.tar.gz"
    curl -fsSL "https://nodejs.org/dist/v20.18.1/node-v20.18.1-linux-x64.tar.gz" -o "$NODE_TAR"
    rm -rf /tmp/node
    mkdir -p /tmp/node
    tar -xzf "$NODE_TAR" -C /tmp/node --strip-components=1
    rm -f "$NODE_TAR"
    export PATH="/tmp/node/bin:$PATH"
  fi

  npm install --no-audit --no-fund
  npm run build
elif [[ -f "$REPO_DIR/dist/index.html" ]]; then
  echo "[Build] Found existing dist/index.html (skipping rebuild)."
fi

# 5. Ensure cloudflared is available
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "[Setup] Downloading cloudflared..."
  curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64" \
    -o /usr/local/bin/cloudflared
  chmod +x /usr/local/bin/cloudflared
fi

# 6. Auto-discover pip-installed NVIDIA cuDNN / cuBLAS libraries for CTranslate2
NVIDIA_LIB_PATHS="$(python3 - <<'PY'
import glob, os, site
roots = []
try:
    roots.extend(site.getsitepackages())
except Exception:
    pass
try:
    roots.append(site.getusersitepackages())
except Exception:
    pass
found = []
for root in roots:
    for pattern in ("nvidia/cudnn/lib", "nvidia/cublas/lib"):
        p = os.path.join(root, pattern)
        if os.path.isdir(p) and p not in found:
            found.append(p)
        for g in glob.glob(os.path.join(root, pattern)):
            if os.path.isdir(g) and g not in found:
                found.append(g)
print(":".join(found))
PY
)"
if [[ -n "$NVIDIA_LIB_PATHS" ]]; then
  export LD_LIBRARY_PATH="${NVIDIA_LIB_PATHS}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  echo "[CUDA] Added NVIDIA lib paths to LD_LIBRARY_PATH."
fi

# 7. Optional Ollama LLM Setup (Local NVMe, never Drive FUSE)
if [[ "$WITH_LLM" -eq 1 ]]; then
  echo "[LLM] Setting up Ollama on local NVMe..."
  apt-get update -qq && apt-get install -y -qq zstd pciutils
  if ! command -v ollama >/dev/null 2>&1; then
    curl -fsSL https://ollama.com/install.sh | sh
  fi

  unset OLLAMA_MODELS || true
  export OLLAMA_HOST="0.0.0.0:11434"
  export OLLAMA_ORIGINS="*"

  ollama serve >/tmp/ollama.log 2>&1 &
  OLLAMA_PID=$!

  echo "[LLM] Waiting for Ollama daemon..."
  OLLAMA_READY=0
  for _ in $(seq 1 25); do
    if curl -fsS "http://127.0.0.1:11434/api/tags" >/dev/null 2>&1; then
      OLLAMA_READY=1
      break
    fi
    sleep 1
  done

  if [[ "$OLLAMA_READY" -eq 1 ]]; then
    echo "[LLM] Pulling model '$LLM_MODEL'..."
    ollama pull "$LLM_MODEL"
  else
    echo "[WARNING] Ollama did not respond in time. Check /tmp/ollama.log."
  fi
fi

# 8. Start FastAPI Whisper CUDA Server
export WHISPER_MODEL
export OLLAMA_MODEL="$LLM_MODEL"
export OLLAMA_URL="http://127.0.0.1:11434"

echo "[Server] Starting FastAPI Whisper server on port $PORT (model: $WHISPER_MODEL)..."
rm -f /tmp/colab_whisper.log /tmp/cloudflared.log
python3 -m uvicorn colab.server:app \
  --host 0.0.0.0 \
  --port "$PORT" \
  --ws-max-size 16777216 \
  >/tmp/colab_whisper.log 2>&1 &
SERVER_PID=$!

echo "[Server] Waiting for Whisper model load & /health (up to 180s)..."
SERVER_READY=0
for _ in $(seq 1 180); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "[ERROR] FastAPI server exited unexpectedly! Last logs:"
    tail -n 40 /tmp/colab_whisper.log || true
    exit 1
  fi
  if curl -fsS "http://127.0.0.1:$PORT/health" >/tmp/colab_health.json 2>/dev/null; then
    SERVER_READY=1
    break
  fi
  sleep 1
done

if [[ "$SERVER_READY" -ne 1 ]]; then
  echo "[ERROR] FastAPI server timed out waiting for /health. Check /tmp/colab_whisper.log"
  tail -n 40 /tmp/colab_whisper.log || true
  exit 1
fi

# 9. Start Cloudflare Quick Tunnel
echo "[Tunnel] Launching Cloudflare Quick Tunnel..."
cloudflared tunnel --url "http://127.0.0.1:$PORT" >/tmp/cloudflared.log 2>&1 &
TUNNEL_PID=$!

PUBLIC_URL=""
for _ in $(seq 1 30); do
  if [[ -f /tmp/cloudflared.log ]]; then
    PUBLIC_URL="$(grep -Eo 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' /tmp/cloudflared.log | head -n 1 || true)"
    if [[ -n "$PUBLIC_URL" ]]; then
      break
    fi
  fi
  sleep 1
done

HEALTH_SUMMARY="$(python3 - <<'PY'
import json
try:
    with open("/tmp/colab_health.json") as f:
        h = json.load(f)
    print(
        f"device={h.get('device')} ({h.get('compute_type')}), "
        f"gpu={h.get('gpu_name') or 'CPU'}, "
        f"model={h.get('whisper_model')}, "
        f"ollama={h.get('ollama_available')}"
    )
except Exception:
    print("unknown")
PY
)"

echo ""
echo "============================================================"
echo "  READY! Transkrip Kilat + Google Colab GPU"
echo "============================================================"
if [[ -n "$PUBLIC_URL" ]]; then
  echo "  Public HTTPS URL : $PUBLIC_URL"
else
  echo "  Public HTTPS URL : (Belum terdeteksi, cek /tmp/cloudflared.log)"
fi
echo "  Status           : $HEALTH_SUMMARY"
echo "  Server Log       : /tmp/colab_whisper.log"
echo "  Tunnel Log       : /tmp/cloudflared.log"
if [[ "$WITH_LLM" -eq 1 ]]; then
  echo "  Ollama Log       : /tmp/ollama.log"
fi
echo ""
echo "  Cara Pakai:"
echo "  1. Buka URL di atas langsung di Google Chrome / Edge (mic aktif otomatis via HTTPS)."
echo "  2. Atau paste URL di Pengaturan -> Colab GPU jika menjalankan frontend lokal."
echo "  3. Tekan Ctrl+C untuk menghentikan server."
echo "============================================================"
echo ""

# 10. Keep terminal alive streaming server logs
tail -n 20 -f /tmp/colab_whisper.log
