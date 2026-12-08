/**
 * 「一键启动本地服务」卡片构造器。
 *
 * 动机（2026-12-08 用户提出）：工人起的端口服务在验收时会被杀掉，用户想看效果
 * 只能自己进 worktree、开终端、猜启动命令。播报卡之后附这张卡，点一下就能重开。
 *
 * 边界：`lark/` 不认识「这次回复产出」这类业务概念，只把 `flows/` 给的原料
 * （服务名、命令、端口、地址）套成 CardKit 2.0 卡片；按钮载荷里的字段由
 * `flows/service-action.ts` 再机械校验一遍。
 */

const TITLE_MAX_LENGTH = 20

export interface ServiceCardInput {
  projectId: string
  taskId: string
  /** 服务名（cards 标题与正文共用） */
  label: string
  /** 可执行程序（不含参数、不含 shell 元字符） */
  command: string
  args: readonly string[]
  /** 本任务端口（来自章程 `web_port`）；没有端口时不起卡片，这里仍允许缺省 */
  port?: number
  /** 展示 / 回执地址；缺省由端口拼 `http://127.0.0.1:<port>` */
  url?: string
  /** 出站来源键（`service-card:<handoffSeq>`）；撤回时据此识别服务卡并停进程 */
  sourceId?: string
}

function truncate(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

export function serviceUrlOf(input: Pick<ServiceCardInput, 'port' | 'url'>): string | undefined {
  if (input.url) return input.url
  return input.port === undefined ? undefined : `http://127.0.0.1:${input.port}`
}

/** 按钮回调载荷：`flows/service-action.ts` 的 `parseServicePayload` 按这个形态校验 */
export function buildServiceCardPayload(input: ServiceCardInput): Record<string, unknown> {
  return {
    action: 'start-service',
    projectId: input.projectId,
    taskId: input.taskId,
    command: input.command,
    args: [...input.args],
    ...(input.port === undefined ? {} : { port: input.port }),
    ...(input.url === undefined ? {} : { url: input.url }),
    label: input.label,
  }
}

export function buildUndoRoundButtonColumn(input: {
  projectId: string
  taskId: string
}): Record<string, unknown> {
  return {
    tag: 'column',
    width: 'auto',
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '撤回本轮回复' },
        type: 'danger',
        behaviors: [
          {
            type: 'callback',
            value: {
              action: 'undo-round',
              projectId: input.projectId,
              taskId: input.taskId,
            },
          },
        ],
      },
    ],
  }
}

/**
 * 构造服务启动区元素（独立服务卡与播报卡内嵌服务区共用）：
 * - 服务名 / 地址
 * - 本机限制：服务只监听 `127.0.0.1`，手机上 / 别的电脑打不开
 * - 按钮：「启动服务」（primary），内嵌模式末尾可并排追加额外按钮列（如「撤回本轮回复」）
 *
 * **不展示启动命令**，也不再额外印「打开后这样做」——验收说明直接写在播报正文里即可。
 */
export function buildServiceElements(
  input: ServiceCardInput,
  options?: { embedded?: boolean; extraButtonColumns?: readonly Record<string, unknown>[] },
): Record<string, unknown>[] {
  const url = serviceUrlOf(input)
  const embedded = options?.embedded === true

  const lines: string[] = [`**服务**：${input.label}`]
  if (url) lines.push(`**地址**：${url}`)

  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: lines.join('\n') },
    {
      tag: 'markdown',
      content: '⚠️ **只能在这台电脑上打开**：服务只监听本机地址（127.0.0.1），手机或别的电脑访问不到。',
    },
    ...(embedded ? [] : [{ tag: 'hr' }]),
    {
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'small',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '启动服务' },
              type: 'primary',
              behaviors: [
                {
                  type: 'callback',
                  value: buildServiceCardPayload(input),
                },
              ],
            },
          ],
        },
        ...(options?.extraButtonColumns ?? []),
      ],
    },
  ]
  return elements
}

/**
 * 构造独立启动卡片：
 * - header：绿色，`任务结果准备就绪 · <服务名>`
 * - 正文与按钮复用 `buildServiceElements`
 */
export function buildServiceCard(input: ServiceCardInput): Record<string, unknown> {
  const title = `任务结果准备就绪 · ${truncate(input.label, TITLE_MAX_LENGTH)}`
  return {
    schema: '2.0',
    config: {
      summary: { content: title },
    },
    header: {
      title: { tag: 'plain_text', content: title },
      template: 'green',
    },
    body: { elements: buildServiceElements(input) },
  }
}
