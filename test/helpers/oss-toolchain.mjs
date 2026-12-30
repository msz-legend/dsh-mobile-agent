// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/** 本机 OSS 工具链探测（只给测试用，不参与生产代码）。 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export const modelsPresent = (root) => existsSync(join(root, '.toolchain', 'models', 'tiny-llama'))
  && existsSync(join(root, '.toolchain', 'models', 'stories15M.gguf'))
  && existsSync(join(root, '.venv-eval', 'Scripts', 'python.exe'))
  && existsSync(join(root, '.toolchain', 'llama.cpp', 'llama-bench.exe'))
