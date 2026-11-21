#!/usr/bin/env node
/**
 * 重新采样 copilot CLI 的 JSONL 输出，刷新 tests/fixtures。
 *
 * 用途：CLI 升级后字段可能变化，跑一次即可确认 parse.ts 是否还成立。
 *
 *   node scripts/sample-copilot.mjs
 *
 * 依赖：本机已安装 @github/copilot，且 data/config.json 里有可用 provider。
 * 输出：tests/fixtures/real-basic.jsonl / real-tool.jsonl
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const REPO = path.resolve(import.meta.dirname, '..')
const OUT = path.join(REPO, 'tests/fixtures')

const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'data/config.json'), 'utf8'))
const provider = Object.values(cfg.providers)[0]
const model = process.env.SUPERAGENT_MODEL ?? 'deepseek-flash'

const loader = path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@github', 'copilot', 'npm-loader.js')
if (!fs.existsSync(loader)) {
  console.error(`找不到 copilot loader: ${loader}`)
  process.exit(1)
}

function mcpDisableArgs() {
  const file = path.join(process.env.USERPROFILE ?? '', '.copilot', 'mcp-config.json')
  if (!fs.existsSync(file)) return []
  const names = Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers ?? {})
  return names.flatMap((n) => ['--disable-mcp-server', n])
}

const env = { ...process.env }
for (const key of Object.keys(env)) if (key.startsWith('COPILOT_')) delete env[key]
Object.assign(env, {
  COPILOT_PROVIDER_BASE_URL: provider.baseUrl,
  COPILOT_PROVIDER_TYPE: provider.type,
  COPILOT_PROVIDER_API_KEY: provider.apiKey,
  COPILOT_MODEL: model,
})

function run(prompt, extraArgs) {
  return new Promise((resolve) => {
    const args = [
      loader,
      '--output-format',
      'json',
      '--no-color',
      '--no-auto-update',
      '--no-ask-user',
      '--disable-builtin-mcps',
      ...mcpDisableArgs(),
      '--model',
      model,
      ...extraArgs,
    ]
    const child = spawn(process.execPath, args, {
      cwd: path.join(REPO, 'sandbox', 'html-tools'),
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => process.stderr.write(c))
    child.stdin.on('error', () => {})
    child.stdin.end(prompt, 'utf8')
    child.on('close', (code) => resolve({ code, out }))
  })
}

const DROP = new Set([
  'session.mcp_server_status_changed',
  'session.mcp_server_tools_loaded',
  'session.mcp_server_removed',
  'session.mcp_servers_loaded',
  'session.background_tasks_changed',
  'session.skills_loaded',
  'session.custom_agents_updated',
  'session.tools_updated',
  'instruction.update',
])

function trim(raw) {
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .filter((l) => {
      try {
        return !DROP.has(JSON.parse(l).type)
      } catch {
        return true
      }
    })
    .join('\n')
}

fs.mkdirSync(OUT, { recursive: true })

const basic = await run('Reply with exactly: ok', [])
fs.writeFileSync(path.join(OUT, 'real-basic.jsonl'), trim(basic.out) + '\n', 'utf8')
console.log(`real-basic.jsonl exit=${basic.code}`)

const tool = await run('Use the shell tool to run exactly this command: echo hello. Then reply with only the word DONE.', [
  '--allow-tool',
  'shell(echo:*)',
])
fs.writeFileSync(path.join(OUT, 'real-tool.jsonl'), trim(tool.out) + '\n', 'utf8')
console.log(`real-tool.jsonl exit=${tool.code}`)
