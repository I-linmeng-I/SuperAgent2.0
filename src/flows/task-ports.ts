import type { MemoryEntry } from '../memory/index.js'
import type { MemoryPort } from './ports.js'
import { allocateWebPort, probePort } from './port-alloc.js'

interface Reservation {
  projectId: string
  entry: MemoryEntry
}

/** 一个编排进程共用一份。唯一持久记录仍是各任务章程，删除任务自然释放端口。 */
export class TaskPortPool {
  private tail = Promise.resolve()

  constructor(
    private readonly memory: Pick<MemoryPort, 'listActive' | 'commitBatch'>,
    private readonly projectIds: readonly string[],
    private readonly isListening: (port: number) => Promise<boolean> = probePort,
  ) {}

  private async reservations(): Promise<Map<number, Reservation[]>> {
    const ports = new Map<number, Reservation[]>()
    for (const projectId of this.projectIds) {
      const entries = await this.memory.listActive('L1', projectId, 'active-tasks')
      for (const entry of entries) {
        const port = entry.extra['web_port']
        if (typeof port !== 'number') continue
        const group = ports.get(port) ?? []
        group.push({ projectId, entry })
        ports.set(port, group)
      }
    }
    return ports
  }

  /** 读占用、探测、写入章程必须连续执行。写入失败也要放行下次建单。 */
  assign(commit: (port: number | undefined) => Promise<void>): Promise<void> {
    const next = this.tail.then(async () => {
      const ports = await this.reservations()
      const port = await allocateWebPort({ taken: [...ports.keys()], isListening: this.isListening })
      await commit(port)
    })
    this.tail = next.catch(() => undefined)
    return next
  }

  /** 接收入站事件前修复旧版重号。只改章程，不碰旧进程。 */
  async repairDuplicates(
    owns: (port: number, projectId: string, taskId: string) => Promise<boolean>,
  ): Promise<void> {
    const ports = await this.reservations()
    const taken = [...ports.keys()]
    for (const [port, group] of ports) {
      if (group.length < 2) continue
      // 空闲时保留第一份登记；监听者归属不明时所有重号任务都避开它。
      let keep = group[0]
      if (await this.isListening(port)) {
        const matches = []
        for (const task of group) {
          if (await owns(port, task.projectId, task.entry.entryKey)) matches.push(task)
        }
        keep = matches.length === 1 ? matches[0] : undefined
      }
      for (const task of group) {
        if (task === keep) continue
        const { projectId, entry } = task
        const ref = entry.sourceRefs[0]
        if (!ref) throw new Error(`重号任务缺少来源：${projectId}/${entry.entryKey}`)
        const replacement = await allocateWebPort({ taken, isListening: this.isListening })
        // merge 覆盖旧值；池满时 undefined 经 JSON 序列化移除 web_port。
        const result = await this.memory.commitBatch({
          scope: 'L1',
          project_id: projectId,
          caller: 'flow',
          trigger_source: 'task_lifecycle',
          ops: [{
            op: 'merge', bucket: 'active-tasks', entry_key: entry.entryKey,
            body: entry.body, extra: { web_port: replacement }, source_ref: ref,
          }],
        })
        if (!result.accepted) {
          throw new Error(`修复端口重号失败 ${projectId}/${entry.entryKey}：${result.reason}`)
        }
        if (replacement !== undefined) taken.push(replacement)
      }
    }
  }
}
