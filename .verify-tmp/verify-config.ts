/**
 * 临时复现脚本（不入库，用完即删）。
 * 验证：BOM 处理不对称 + web.port 无范围校验。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadGlobalConfig } from '../src/config/global.js'
import { loadModuleConfig } from '../src/config/modules.js'
import { loadProjectConfig } from '../src/config/project.js'

const BOM = '\uFEFF'
const out: string[] = []

async function main(): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-verify-'))

  // [1] 全局配置带 BOM
  const g1 = path.join(root, 'g1')
  await fs.mkdir(path.join(g1, 'projects', 'p1'), { recursive: true })
  await fs.writeFile(path.join(g1, 'projects', 'p1', 'project.json'), JSON.stringify({ id: 'p1' }))
  await fs.writeFile(
    path.join(g1, 'config.json'),
    BOM + JSON.stringify({ defaultProjectId: 'p1', web: { port: 4400 } }),
    'utf8',
  )
  try {
    const g = await loadGlobalConfig(path.join(g1, 'config.json'))
    out.push(`[1] global 带 BOM          → 通过 (port=${g.web.port})`)
  } catch (e) {
    out.push(`[1] global 带 BOM          → 抛错: ${(e as Error).message}`)
  }

  // [2] 模块配置带 BOM
  const m1 = path.join(root, 'm1')
  await fs.mkdir(m1, { recursive: true })
  await fs.writeFile(path.join(m1, 'memory.json'), BOM + JSON.stringify({}), 'utf8')
  try {
    await loadModuleConfig(m1, 'memory')
    out.push('[2] module 带 BOM          → 通过')
  } catch (e) {
    out.push(`[2] module 带 BOM          → 抛错: ${(e as Error).message}`)
  }

  // [3] 项目配置带 BOM
  const p1 = path.join(root, 'p1')
  await fs.mkdir(path.join(p1, 'proj'), { recursive: true })
  await fs.writeFile(
    path.join(p1, 'proj', 'project.json'),
    BOM +
      JSON.stringify({
        id: 'proj',
        name: 'proj',
        repoPath: 'D:/tmp/x',
        appId: 'cli_x',
        appSecret: 'sec',
        baseBranch: 'main',
        models: { router: 'r', planner: 'p', worker: 'w', memory: 'm' },
      }),
    'utf8',
  )
  try {
    await loadProjectConfig('proj', p1)
    out.push('[3] project 带 BOM         → 通过')
  } catch (e) {
    out.push(`[3] project 带 BOM         → 抛错: ${(e as Error).message}`)
  }

  // [4] web.port 超范围
  const g2 = path.join(root, 'g2')
  await fs.mkdir(path.join(g2, 'projects', 'p1'), { recursive: true })
  await fs.writeFile(path.join(g2, 'projects', 'p1', 'project.json'), JSON.stringify({ id: 'p1' }))
  await fs.writeFile(
    path.join(g2, 'config.json'),
    JSON.stringify({ defaultProjectId: 'p1', web: { port: 99999 } }),
    'utf8',
  )
  try {
    const g = await loadGlobalConfig(path.join(g2, 'config.json'))
    out.push(`[4] web.port=99999         → 接受 (port=${g.web.port})`)
  } catch (e) {
    out.push(`[4] web.port=99999         → 拒绝: ${(e as Error).message}`)
  }

  // [5] web.port 负数 / 小数
  for (const bad of [-1, 0, 1.5]) {
    const gx = path.join(root, `g-${bad}`)
    await fs.mkdir(path.join(gx, 'projects', 'p1'), { recursive: true })
    await fs.writeFile(path.join(gx, 'projects', 'p1', 'project.json'), JSON.stringify({ id: 'p1' }))
    await fs.writeFile(
      path.join(gx, 'config.json'),
      JSON.stringify({ defaultProjectId: 'p1', web: { port: bad } }),
      'utf8',
    )
    try {
      const g = await loadGlobalConfig(path.join(gx, 'config.json'))
      out.push(`[5] web.port=${bad}             → 接受 (port=${g.web.port})`)
    } catch (e) {
      out.push(`[5] web.port=${bad}             → 拒绝: ${(e as Error).message}`)
    }
  }

  await fs.rm(root, { recursive: true, force: true })
  console.log(out.join('\n'))
}

main().catch((e) => {
  console.error('FATAL', e)
  process.exitCode = 1
})
