/**
 * Channel-neutral markers in outgoing text; only the channel adapter renders
 * them. Invisible format characters, so text stored or printed raw stays
 * readable. Every marked value is stripped of marker characters, so input can
 * never close a marker or forge one inside it.
 */
const TEXT = '\u2062'
const MENTION = '\u2064'
const LINK = '\u2061'
const SEP = '\u2060'
const END = '\u2063'
const clean = (value: string): string => value.replace(/[\u2060-\u2064]/g, '')

/** Untrusted text: the adapter neutralizes client markup in it. */
export const untrusted = (text: string): string => TEXT + clean(text) + END

export const mention = (userId: string): string => MENTION + clean(userId) + END

/** A link to an external address, shown as `label`. */
export const link = (label: string, url: string): string =>
  LINK + [label, url].map(clean).join(SEP) + END

/** A link to a conversation thread; the adapter builds the client address. */
export const threadLink = (label: string, channelId: string, threadTs: string): string =>
  LINK + [label, channelId, threadTs].map(clean).join(SEP) + END

export interface MarkupRenderer {
  text(text: string): string
  mention(userId: string): string
  link(label: string, url: string): string
  threadLink(label: string, channelId: string, threadTs: string): string
}

const SEGMENT = /([\u2061\u2062\u2064])([^\u2061-\u2064]*)\u2063/g

/** Text outside markers passes through unchanged (rows stored before markers existed). */
export function renderMarkup(text: string, renderer: MarkupRenderer): string {
  return text.replace(SEGMENT, (_, kind: string, body: string) => {
    const [a = '', b = '', c] = body.split(SEP)
    if (kind === TEXT) return renderer.text(body)
    if (kind === MENTION) return renderer.mention(a)
    return c === undefined ? renderer.link(a, b) : renderer.threadLink(a, b, c)
  })
}

/** Readable plain text, for any surface outside the chat client. */
export const plainText = (text: string): string =>
  renderMarkup(text, {
    text: t => t,
    mention: id => `@${id}`,
    link: (label, url) => `${label} (${url})`,
    threadLink: label => label,
  })
