'use strict';

// Speech-model locations and readiness checks. Both models live outside the
// app bundle so reinstalling the app never re-downloads them:
//
//   English : ~/Library/Application Support/FluidAudio/Models/bark-3.0-clean
//   Hindi   : <userData>/qwen/model-qwen3-asr-0.6b-8bit  (mlx-community 8-bit)
//
// The Qwen runtime is a small Python/MLX venv under <userData>/qwen/venv,
// provisioned by `npm run setup:qwen`.

const fs = require('fs');
const os = require('os');
const path = require('path');

const QWEN_MODEL_FILES = [
  'config.json',
  'quantization_config.json',
  'tokenizer_config.json',
  'vocab.json',
  'merges.txt',
  'weights.safetensors',
];

const BARK_MODELS = [
  'Preprocessor.mlmodelc',
  'Encoder.mlmodelc',
  'Decoder.mlmodelc',
  'JointDecisionv3.mlmodelc',
  'parakeet_vocab.json',
];

function qwenRoot() {
  return path.join(os.homedir(), 'Library', 'Application Support', 'StackyAI', 'qwen');
}

function defaultQwenPython() {
  return path.join(qwenRoot(), 'venv', 'bin', 'python');
}

function defaultQwenModelDir() {
  return path.join(qwenRoot(), 'model-qwen3-asr-0.6b-8bit');
}

function barkModelDir() {
  return path.join(
    os.homedir(),
    'Library',
    'Application Support',
    'FluidAudio',
    'Models',
    'bark-3.0-clean'
  );
}

function hasAll(dir, names) {
  try {
    return names.every((name) => fs.existsSync(path.join(dir, name)));
  } catch {
    return false;
  }
}

function qwenModelReady(dir) {
  return hasAll(dir, QWEN_MODEL_FILES);
}

function barkModelReady() {
  return hasAll(barkModelDir(), BARK_MODELS);
}

function resolveQwen(cfg = {}) {
  const python = cfg.qwenPython || defaultQwenPython();
  const modelPath = cfg.qwenModelPath || defaultQwenModelDir();
  const hasPython = fs.existsSync(python);
  const hasModel = qwenModelReady(modelPath);
  return {
    python,
    modelPath,
    hasPython,
    hasModel,
    ready: hasPython && hasModel,
    problem: !hasPython
      ? 'Qwen runtime is not installed. Run: npm run setup:qwen'
      : !hasModel
        ? `Qwen3-ASR model is missing at ${modelPath}. Run: npm run setup:qwen`
        : '',
  };
}

module.exports = {
  QWEN_MODEL_FILES,
  BARK_MODELS,
  qwenRoot,
  defaultQwenPython,
  defaultQwenModelDir,
  barkModelDir,
  qwenModelReady,
  barkModelReady,
  resolveQwen,
};
