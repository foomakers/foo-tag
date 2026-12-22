import { renderMarkup } from '@learnn/shared'

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, ch => ESCAPES[ch] ?? ch)

const isHttp = (url: string) => /^https?:\/\//i.test(url)

/** `https://t.me/c/<internal id>/<message>` for supergroups (`-100…`); none for other chats. */
function threadUrl(channelId: string, threadTs: string): string | undefined {
  const match = /^-100(\d+)$/.exec(channelId)
  return match ? `https://t.me/c/${match[1]}/${threadTs}` : undefined
}

/** Shared markers → Telegram HTML parse mode. Everything outside a marker is escaped too. */
export function renderHtml(text: string): string {
  // Escaping first is safe: marker characters are not touched by it, and marked bodies arrive escaped.
  return renderMarkup(escapeHtml(text), {
    text: body => body,
    mention: id => `<a href="tg://user?id=${id}">${id}</a>`,
    link: (label, url) => (isHttp(url) ? `<a href="${url}">${label}</a>` : label),
    threadLink: (label, channelId, threadTs) => {
      const url = threadUrl(channelId, threadTs)
      return url ? `<a href="${url}">${label}</a>` : label
    },
  })
}

/** Telegram's per-message limit, in characters. */
export const MAX_MESSAGE = 4096

const ATOM = /<a [^>]*>[^<]*<\/a>|&[a-z]+;|[\s\S]/gu
const plain = (anchor: string) => anchor.replace(/<[^>]*>/g, '')

/** Atoms are never split: an anchor, an entity or one character; oversized anchors lose their tag. */
function atomsOf(html: string, limit: number): string[] {
  return (html.match(ATOM) ?? []).flatMap(atom =>
    atom.length > limit && atom.startsWith('<a ') ? (plain(atom).match(ATOM) ?? []) : [atom],
  )
}

/** Split rendered HTML into chunks of at most `limit` characters, preferring line then word breaks. */
export function chunkHtml(html: string, limit: number = MAX_MESSAGE): string[] {
  if (html.length <= limit) return [html]
  const chunks: string[] = []
  let current: string[] = []
  let length = 0
  const flush = (upTo: number) => {
    const head = current.slice(0, upTo)
    chunks.push(head.join(''))
    current = current.slice(upTo)
    length = current.join('').length
  }
  for (const atom of atomsOf(html, limit)) {
    if (length + atom.length > limit) flush(cutPoint(current))
    current.push(atom)
    length += atom.length
  }
  if (current.length > 0) chunks.push(current.join(''))
  return chunks
}

/** Index to cut at: after the last newline, else the last space, else the whole chunk. */
function cutPoint(atoms: string[]): number {
  const half = atoms.length / 2
  for (const mark of ['\n', ' ']) {
    const at = atoms.lastIndexOf(mark)
    if (at >= half) return at + 1
  }
  return atoms.length
}
