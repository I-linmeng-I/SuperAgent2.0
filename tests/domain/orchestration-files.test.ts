/**
 * 编排中间文件的判定 —— 离线单元测试。
 *
 * 这几个文件（`gates.json` / `artifacts.json` / `changes.json` / `status.json` /
 * `service.json` / `conflict-resolution.md`）是工人写给编排层的通信文件，不是「本轮修改」。
 * 判错一边就会漏掉真实改动，判错另一边就会让卡片上全是 `+N −0` 的噪声，所以这里把边界钉死。
 */

import { describe, expect, it } from 'vitest'

import { ARTIFACTS_FILE_NAME } from '../../src/domain/artifacts.js'
import { CHANGES_FILE_NAME } from '../../src/domain/changes.js'
import { CONFLICT_RESOLUTION_FILE_NAME } from '../../src/domain/conflict-resolution.js'
import { GATES_FILE_NAME } from '../../src/domain/gates.js'
import {
  ORCHESTRATION_FILE_NAMES,
  isOrchestrationFile,
} from '../../src/domain/orchestration-files.js'
import { SERVICE_FILE_NAME } from '../../src/domain/service.js'
import { STATUS_FILE_NAME } from '../../src/domain/status.js'

describe('ORCH-FILE ORCHESTRATION_FILE_NAMES', () => {
  it('恰好收录六个中间文件，不多不少', () => {
    expect([...ORCHESTRATION_FILE_NAMES].sort()).toEqual(
      [
        ARTIFACTS_FILE_NAME,
        CHANGES_FILE_NAME,
        CONFLICT_RESOLUTION_FILE_NAME,
        GATES_FILE_NAME,
        STATUS_FILE_NAME,
        SERVICE_FILE_NAME,
      ].sort(),
    )
  })
})

describe('ORCH-FILE isOrchestrationFile', () => {
  it.each([
    GATES_FILE_NAME,
    ARTIFACTS_FILE_NAME,
    CHANGES_FILE_NAME,
    STATUS_FILE_NAME,
    SERVICE_FILE_NAME,
    CONFLICT_RESOLUTION_FILE_NAME,
  ])(
    '根目录下的 %s 判为编排中间文件',
    (name) => {
      expect(isOrchestrationFile(name)).toBe(true)
    },
  )

  it('反斜杠路径归一后再判定（Windows 的 numstat 会这么给）', () => {
    expect(isOrchestrationFile(`src\\${CHANGES_FILE_NAME}`)).toBe(false)
    expect(isOrchestrationFile(`a\\b\\${GATES_FILE_NAME}`)).toBe(false)
  })

  it('同名但不在根目录的不算（只排除编排层自己写的那个）', () => {
    expect(isOrchestrationFile(`src/${GATES_FILE_NAME}`)).toBe(false)
    expect(isOrchestrationFile(`docs/${ARTIFACTS_FILE_NAME}`)).toBe(false)
  })

  it('普通源文件不算', () => {
    expect(isOrchestrationFile('src/flows/gate.ts')).toBe(false)
    expect(isOrchestrationFile('README.md')).toBe(false)
  })

  it('大小写敏感（文件名由代码写死，不跟着用户输入走）', () => {
    expect(isOrchestrationFile(CHANGES_FILE_NAME.toUpperCase())).toBe(false)
  })
})
