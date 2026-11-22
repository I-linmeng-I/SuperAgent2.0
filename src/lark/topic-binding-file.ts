import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { TopicBinding, TopicBindingPort } from '../domain/ports.js'

const HEADER = [
  '# 当前活跃任务',
  '',
  '> L1 · 项目包工头判定「新任务 vs 并入旧任务」的唯一依据。',
  '> 每条任务必须有：总结 + 进行到哪了。收口后移入 completed-tasks.md。',
  '',
  '## 条目',
  '',
].join('\n')

function parseActiveTasksMarkdown(projectId: string, content: string): TopicBinding[] {
  const results: TopicBinding[] = []
  const lines = content.split(/\r?\n/)
  for (const line of lines) {
    const taskMatch = line.match(/\*\*(?:taskId|任务ID)\*\*:\s*`([^`]+)`/i)
      ?? line.match(/\btaskId:\s*`([^`]+)`/i)
    const topicMatch = line.match(/\*\*(?:topicId|话题ID)\*\*:\s*`([^`]+)`/i)
      ?? line.match(/\btopicId:\s*`([^`]+)`/i)
    if (!taskMatch?.[1] || !topicMatch?.[1]) continue

    const chatMatch = line.match(/\*\*chatId\*\*:\s*`([^`]+)`/i)
    const rootMatch = line.match(/\*\*rootMessageId\*\*:\s*`([^`]+)`/i)
    const titleMatch = line.match(/\*\*(?:title|标题|总结)\*\*:\s*([^|]+)$/i)
      ?? line.match(/[|]\s*(?:状态|标题|总结)：(.+)$/)
    results.push({
      projectId,
      taskId: taskMatch[1].trim(),
      topicId: topicMatch[1].trim(),
      ...(chatMatch?.[1]?.trim() ? { chatId: chatMatch[1].trim() } : {}),
      ...(rootMatch?.[1]?.trim() ? { rootMessageId: rootMatch[1].trim() } : {}),
      ...(titleMatch?.[1]?.trim() ? { title: titleMatch[1].trim() } : {}),
    })
  }
  return results
}

function formatBindingLine(binding: TopicBinding): string {
  const parts = [
    `**taskId**: \`${binding.taskId}\``,
    `**topicId**: \`${binding.topicId}\``,
  ]
  if (binding.chatId) {
    parts.push(`**chatId**: \`${binding.chatId}\``)
  }
  if (binding.rootMessageId) {
    parts.push(`**rootMessageId**: \`${binding.rootMessageId}\``)
  }
  parts.push(binding.title ? `**title**: ${binding.title}` : '状态：活跃')
  return `- ${parts.join(' | ')}`
}

function taskKey(projectId: string, taskId: string): string {
  return `${projectId}::${taskId}`
}

/**
 * TopicBindingPort 的 L1 记忆实现：读写 data/projects/<projectId>/memory/active-tasks.md。
 * 启动或重建实例时自动全量扫描所有项目的 active-tasks.md，重建 topicId <-> (projectId, taskId) 双向索引。
 */
export class TopicBindingFilePort implements TopicBindingPort {
  private readonly byTopic = new Map<string, TopicBinding>()
  private readonly byTask = new Map<string, TopicBinding>()
  private loaded = false

  constructor(private readonly dataDir: string = 'data') {}

  async reload(): Promise<void> {
    this.byTopic.clear()
    this.byTask.clear()
    const projectsDir = path.join(this.dataDir, 'projects')
    let entries
    try {
      entries = await fs.readdir(projectsDir, { withFileTypes: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.loaded = true
        return
      }
      throw err
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const projectId = entry.name
      const activeTasksPath = path.join(projectsDir, projectId, 'memory', 'active-tasks.md')
      try {
        const content = await fs.readFile(activeTasksPath, 'utf8')
        for (const binding of parseActiveTasksMarkdown(projectId, content)) {
          this.byTopic.set(binding.topicId, binding)
          this.byTask.set(taskKey(binding.projectId, binding.taskId), binding)
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err
        }
      }
    }
    this.loaded = true
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      await this.reload()
    }
  }

  async getBinding(topicId: string): Promise<TopicBinding | undefined> {
    await this.ensureLoaded()
    return this.byTopic.get(topicId)
  }

  async getBindingByTask(projectId: string, taskId: string): Promise<TopicBinding | undefined> {
    await this.ensureLoaded()
    return this.byTask.get(taskKey(projectId, taskId))
  }

  async listBindings(projectId?: string): Promise<TopicBinding[]> {
    await this.ensureLoaded()
    const all = Array.from(this.byTopic.values())
    return projectId ? all.filter((b) => b.projectId === projectId) : all
  }

  async saveBinding(binding: TopicBinding): Promise<void> {
    await this.ensureLoaded()
    const activeTasksPath = path.join(
      this.dataDir,
      'projects',
      binding.projectId,
      'memory',
      'active-tasks.md',
    )

    let content = ''
    try {
      content = await fs.readFile(activeTasksPath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err
      }
      content = HEADER
    }

    const lines = content.split(/\r?\n/)
    const filtered = lines.filter((line) => {
      const trimmed = line.trim()
      if (trimmed === '- 暂无。') return false
      if (line.includes(`\`${binding.topicId}\``)) return false
      if (line.includes(`**taskId**: \`${binding.taskId}\``)) return false
      return true
    })

    while (filtered.length > 0 && filtered[filtered.length - 1] === '') {
      filtered.pop()
    }
    filtered.push(formatBindingLine(binding))

    const nextContent = filtered.join('\n') + '\n'
    await fs.mkdir(path.dirname(activeTasksPath), { recursive: true })
    const tmpPath = `${activeTasksPath}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(tmpPath, nextContent, 'utf8')
    await fs.rename(tmpPath, activeTasksPath)

    const prevByTopic = this.byTopic.get(binding.topicId)
    if (prevByTopic) {
      this.byTask.delete(taskKey(prevByTopic.projectId, prevByTopic.taskId))
    }
    const prevByTask = this.byTask.get(taskKey(binding.projectId, binding.taskId))
    if (prevByTask) {
      this.byTopic.delete(prevByTask.topicId)
    }

    const copy = { ...binding }
    this.byTopic.set(copy.topicId, copy)
    this.byTask.set(taskKey(copy.projectId, copy.taskId), copy)
  }

  async removeBinding(topicId: string): Promise<void> {
    await this.ensureLoaded()
    const existing = this.byTopic.get(topicId)
    if (!existing) return

    const activeTasksPath = path.join(
      this.dataDir,
      'projects',
      existing.projectId,
      'memory',
      'active-tasks.md',
    )

    try {
      const content = await fs.readFile(activeTasksPath, 'utf8')
      const filtered = content
        .split(/\r?\n/)
        .filter((line) => !line.includes(`\`${topicId}\``))
      const hasEntries = filtered.some((line) => line.trim().startsWith('- **taskId**'))
      while (filtered.length > 0 && filtered[filtered.length - 1] === '') {
        filtered.pop()
      }
      if (!hasEntries) {
        filtered.push('- 暂无。')
      }
      const tmpPath = `${activeTasksPath}.${process.pid}.${Date.now()}.tmp`
      await fs.writeFile(tmpPath, filtered.join('\n') + '\n', 'utf8')
      await fs.rename(tmpPath, activeTasksPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err
      }
    }

    this.byTopic.delete(topicId)
    this.byTask.delete(taskKey(existing.projectId, existing.taskId))
  }
}
