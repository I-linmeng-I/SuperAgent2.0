/**
 * 卡片被飞书拒收后的纯文本降级：把卡面上会显示的文字按顺序取出来，去掉全部 markdown 标记。
 *
 * 纯文本消息（`msg_type: text`）不认 markdown 与 `<font>`，原样发只会让用户看到一堆标记。
 * 只走 CardKit 2.0 的上屏部分（`header.title` → `body.elements`），不遍历 `config`
 * （`summary` 是标题的副本）与按钮 payload 这些不上屏的字段。
 */

const TEXT_TAGS = new Set(['markdown', 'lark_md', 'plain_text'])

/** 容器元素里按上屏顺序要走的子字段（按钮取 `text`，折叠面板取 `header` + `elements`） */
const VISIBLE_KEYS = ['header', 'title', 'text', 'body', 'columns', 'elements', 'fields'] as const

export function cardToPlainText(card: unknown): string {
  const out: string[] = []
  collect(card, out)
  return stripMarkdown(out.join('\n'))
}

function collect(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collect(item, out)
    return
  }
  if (node === null || typeof node !== 'object') return
  const obj = node as Record<string, unknown>
  const tag = typeof obj.tag === 'string' ? obj.tag : undefined
  if (tag === 'hr' || tag === 'standard_icon') return
  if (tag !== undefined && TEXT_TAGS.has(tag)) {
    const content = typeof obj.content === 'string' ? obj.content.trim() : ''
    if (content !== '') out.push(content)
    return
  }
  for (const key of VISIBLE_KEYS) collect(obj[key], out)
}

/** 去掉 markdown 标记、保留文字本身（`<at>` @人 是纯文本消息原生支持的，不动） */
function stripMarkdown(text: string): string {
  const lines = text
    .replace(/\r\n/g, '\n')
    .replace(/<\/?font[^>]*>/g, '')
    .split('\n')
    // 代码围栏行整行去掉，里面的内容原样保留
    .filter((line) => !/^\s*```/.test(line))
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>+\s?/, '')
        .replace(/^\s*(?:---+|\*\*\*+|___+)\s*$/, '')
        .replace(/^\s*[-*+]\s+/, ''),
    )
    .join('\n')
  return lines
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^\n]+?)\*\*/g, '$1')
    .replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, '$1（$2）')
    .replace(/`/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
