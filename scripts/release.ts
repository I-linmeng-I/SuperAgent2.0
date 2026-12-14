/**
 * 发版：把程序文件打成一个 zip，并生成服务器要放的 `latest.json`（含 sha256）。
 *
 * 用法：`npm run release -- --notes "这版改了什么"`
 * 产出在 `release/`：`superagent-<版本>.zip` + `latest.json`，两个文件一起传到你自己的服务器。
 *
 * 版本号来自 `package.json` —— 发版前先 bump 它，否则用户端检测不到更新。
 * 覆盖范围与运行时解压白名单共用 `src/update/paths.ts`，不会各写一份。
 */

import AdmZip from 'adm-zip'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { UPDATE_IGNORED_SUBPATHS, UPDATE_MANAGED_PATHS } from '../src/update/paths.js'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const outDir = path.join(root, 'release')

/**
 * 更新说明：`npm run release -- "这版改了什么"`。
 *
 * 不依赖 `--notes`：npm 会把不认识的 `--xxx` 当成自己的 config 吞掉并告警，
 * 位置参数最稳；`--notes=...` 也兼容。
 */
function readNotes() {
  const args = process.argv.slice(2)
  const inline = args.find((arg) => arg.startsWith('--notes='))
  if (inline) return inline.slice('--notes='.length).trim()
  const index = args.indexOf('--notes')
  const afterFlag = index >= 0 ? args[index + 1] : undefined
  const positional = args.find(
    (arg, position) => !arg.startsWith('-') && !(index >= 0 && position === index + 1),
  )
  return (afterFlag ?? positional ?? '').trim()
}

async function collect(relative, files) {
  const absolute = path.join(root, relative)
  let stat
  try {
    stat = await fs.stat(absolute)
  } catch {
    return
  }
  if (stat.isDirectory()) {
    for (const entry of await fs.readdir(absolute)) {
      const child = `${relative}/${entry}`
      if (UPDATE_IGNORED_SUBPATHS.some((prefix) => child === prefix || child.startsWith(`${prefix}/`))) {
        continue
      }
      await collect(child, files)
    }
    return
  }
  if (stat.isFile()) files.push(relative)
}

async function main() {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
  const version = String(pkg.version ?? '').trim()
  if (!version) throw new Error('package.json 没有 version')
  const notes = readNotes()
  const publishedAt = new Date().toISOString()

  const files = []
  for (const managed of UPDATE_MANAGED_PATHS) await collect(managed, files)
  if (files.length === 0) throw new Error('没有收集到任何文件')

  const zip = new AdmZip()
  for (const relative of files.sort()) {
    const content = await fs.readFile(path.join(root, relative))
    const executable = relative.endsWith('.sh') || relative.endsWith('.command')
    zip.addFile(relative, content, '', (executable ? 0o755 : 0o644) << 16)
  }
  const buffer = zip.toBuffer()
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  const fileName = `superagent-${version}.zip`

  await fs.mkdir(outDir, { recursive: true })
  await fs.writeFile(path.join(outDir, fileName), buffer)
  const manifest = {
    version,
    publishedAt,
    ...(notes ? { notes } : {}),
    package: { url: fileName, sha256, size: buffer.byteLength },
  }
  await fs.writeFile(
    path.join(outDir, 'latest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  )

  console.log(`版本：${version}（${files.length} 个文件，${(buffer.byteLength / 1024).toFixed(1)} KB）`)
  console.log(`输出：${path.relative(root, outDir)}${path.sep}${fileName}`)
  console.log(`输出：${path.relative(root, outDir)}${path.sep}latest.json`)
  console.log('')
  console.log('下一步：把这两个文件传到你的服务器（放同一目录即可，清单里用的是相对地址），')
  console.log('然后在 data/config.json 里配置 "update": { "manifestUrl": "https://你的域名/目录/latest.json" }。')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
