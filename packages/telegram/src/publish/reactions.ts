/** Core reaction names → the emoji Telegram allows as reactions; others are skipped. */
const REACTIONS: Record<string, string> = {
  eyes: '👀',
  thumbsup: '👍',
  '+1': '👍',
  thumbsdown: '👎',
  '-1': '👎',
  tada: '🎉',
  fire: '🔥',
  heart: '❤',
  thinking_face: '🤔',
  ok_hand: '👌',
  pray: '🙏',
  '100': '💯',
  zap: '⚡',
}

export function reactionEmoji(name: string): string | undefined {
  return REACTIONS[name]
}
