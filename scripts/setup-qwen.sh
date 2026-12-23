#!/usr/bin/env bash
# Provision the Hindi/Hinglish speech engine:
#   ~/Library/Application Support/StackyAI/qwen/venv
#   ~/Library/Application Support/StackyAI/qwen/model-qwen3-asr-0.6b-8bit
#
# The 8-bit MLX build is 801 MiB (835,619,431 bytes). Idempotent: re-running
# reuses an existing venv and model.
set -euo pipefail

ROOT="$HOME/Library/Application Support/StackyAI/qwen"
VENV="$ROOT/venv"
MODEL="$ROOT/model-qwen3-asr-0.6b-8bit"
VERSION="0.4.4"

PYTHON_BIN=""
for candidate in /opt/homebrew/bin/python3.12 /opt/homebrew/bin/python3 /usr/local/bin/python3.12 /usr/bin/python3; do
  if [ -x "$candidate" ] && "$candidate" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
    PYTHON_BIN="$candidate"
    break
  fi
done
[ -n "$PYTHON_BIN" ] || { echo "setup-qwen: Python 3.10+ is required" >&2; exit 1; }

mkdir -p "$ROOT"
if [ ! -x "$VENV/bin/python" ]; then
  echo "setup-qwen: creating Python runtime in $VENV"
  "$PYTHON_BIN" -m venv "$VENV"
fi

if ! "$VENV/bin/python" -c "import importlib.metadata as m; raise SystemExit(0 if m.version('mlx-qwen3-asr') == '$VERSION' else 1)" 2>/dev/null; then
  echo "setup-qwen: installing mlx-qwen3-asr==$VERSION (MLX for Apple Silicon)"
  "$VENV/bin/pip" install -q --upgrade pip
  "$VENV/bin/pip" install -q "mlx-qwen3-asr==$VERSION"
fi

echo "setup-qwen: checking model in $MODEL"
"$VENV/bin/python" - "$MODEL" <<'PY'
import sys
from pathlib import Path

dest = Path(sys.argv[1])
required = [
    "config.json",
    "quantization_config.json",
    "tokenizer_config.json",
    "vocab.json",
    "merges.txt",
    "weights.safetensors",
]
weights = dest / "weights.safetensors"
if all((dest / name).exists() for name in required) and weights.stat().st_size == 835619431:
    print("setup-qwen: model already present")
    raise SystemExit(0)

dest.mkdir(parents=True, exist_ok=True)
from huggingface_hub import snapshot_download

print("setup-qwen: downloading moona3k/mlx-qwen3-asr-0.6b-8bit (~836 MB)")
snapshot_download(repo_id="moona3k/mlx-qwen3-asr-0.6b-8bit", local_dir=str(dest))
missing = [name for name in required if not (dest / name).exists()]
if missing or weights.stat().st_size != 835619431:
    raise SystemExit(f"setup-qwen: model download incomplete: {missing or 'weights size mismatch'}")
print("setup-qwen: model ready")
PY

echo "setup-qwen: ready"
echo "  python: $VENV/bin/python"
echo "  model : $MODEL"
