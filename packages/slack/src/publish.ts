import { renderMarkup } from '@learnn/shared'

const escape = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** Renders channel-neutral markers as Slack mrkdwn; unmarked text passes through. */
export function toMrkdwn(text: string): string {
  return renderMarkup(text, {
    text: escape,
    mention: id => `<@${escape(id)}>`,
    link: (label, url) => `<${url}|${label}>`,
    threadLink: (label, channelId, threadTs) =>
      `<https://app.slack.com/archives/${escape(channelId)}/p${escape(threadTs.replace('.', ''))}|${escape(label)}>`,
  })
}

/** Minimal Block Kit section block for a plain-text reply. */
export function toBlocks(
  text: string,
): Array<{ type: 'section'; text: { type: 'mrkdwn'; text: string } }> {
  return [{ type: 'section', text: { type: 'mrkdwn', text } }]
}
