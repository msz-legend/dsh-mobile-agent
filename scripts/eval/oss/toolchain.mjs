// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 外部开源工具链探测（方向二~五的真实接入层）。
 *
 * 设计约束：
 *  - 确定性契约层（contract）永远可跑，不依赖外部工具，CI 里只门禁这一层；
 *  - 开源接入层（oss）只在工具链就绪时执行；`npm run eval:oss` 会强制要求四个方向都有 oss 证据；
 *  - 工具链放在仓库内 .toolchain/ 与 .venv-eval/（均在 .gitignore），不进版本库、不进 npm 包。
 *
 * 每个方向的 oss 结果形状：{ available, ok, tool, version?, evidence, skipped? }
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
// 允许测试或其它机器把本地工具链放到别处：EVAL_TOOLCHAIN_ROOT / EVAL_PYTHON。
export const TOOLCHAIN = process.env.EVAL_TOOLCHAIN_ROOT
  ? resolve(process.env.EVAL_TOOLCHAIN_ROOT)
  : join(ROOT, '.toolchain')
export const VENV_PYTHON = process.env.EVAL_PYTHON
  ? resolve(process.env.EVAL_PYTHON)
  : join(ROOT, '.venv-eval', 'Scripts', 'python.exe')
export const LLAMA_DIR = join(TOOLCHAIN, 'llama.cpp')
export const MODELS_DIR = join(TOOLCHAIN, 'models')
export const PY_DIR = join(ROOT, 'scripts', 'eval', 'oss', 'python')

export const pythonBin = () => {
  const candidates = [process.env.EVAL_PYTHON, VENV_PYTHON, 'python'].filter(Boolean)
  return candidates.find((candidate) => candidate === 'python' || existsSync(candidate)) ?? null
}

export const llamaBin = (name) => {
  const file = join(LLAMA_DIR, name)
  return existsSync(file) ? file : null
}

/** 统一执行外部工具：返回 {status, stdout, stderr}，不抛异常。 */
export const execTool = (bin, args, { timeoutMs = 600_000, input } = {}) => {
  if (!bin) return { status: null, stdout: '', stderr: 'missing-binary' }
  const result = spawnSync(bin, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    input,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? String(result.error.message ?? result.error) : null,
  }
}

/** 用评测 venv 的 Python 跑一个 OSS 集成脚本，最后一个 stdout 行必须是 JSON。 */
export const runPythonIntegration = (script, payload, { timeoutMs = 900_000 } = {}) => {
  const python = pythonBin()
  if (!python) return { available: false, error: 'python-missing' }
  if (!existsSync(join(PY_DIR, script))) return { available: false, error: `script-missing:${script}` }
  const argFile = join(TOOLCHAIN, 'tmp', `${script}.input.json`)
  mkdirSync(join(TOOLCHAIN, 'tmp'), { recursive: true })
  writeFileSync(argFile, JSON.stringify(payload), 'utf8')
  const result = execTool(python, [join(PY_DIR, script), argFile], { timeoutMs })
  const lines = String(result.stdout ?? '').trim().split(/\r?\n/).filter(Boolean)
  const last = lines.at(-1) ?? ''
  try {
    const parsed = JSON.parse(last)
    return { available: true, data: parsed, status: result.status }
  } catch {
    return {
      available: true,
      data: null,
      status: result.status,
      error: (result.stderr || last || result.error || 'no-json-output').slice(-600),
    }
  }
}

export const isTruthyFlag = (value) => value === true || value === '1' || value === 'true'
