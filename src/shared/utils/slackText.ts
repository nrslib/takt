export function escapeSlackMentions(text: string): string {
  // Escape mention introducers while preserving Slack link syntax and visible text.
  return text.replace(/<(?=[@!])/gu, '&lt;');
}

export const SLACK_MARKDOWN_LIMIT = 12_000;

export function fitSlackMarkdown(text: string, limit: number, overflow = '…'): { text: string; truncated: boolean } {
  const escaped = escapeSlackMentions(text);
  if (escaped.length <= limit) return { text: escaped, truncated: false };
  let visible = '';
  for (const [part] of text.matchAll(/<[@!]|[\s\S]/gu)) {
    const safe = escapeSlackMentions(part);
    if (visible.length + safe.length + overflow.length > limit) break;
    visible += safe;
  }
  return { text: visible.trimEnd() + overflow, truncated: true };
}

export function containsSlackPrBodyCommand(text: string): boolean {
  return /\bgh(?:\.exe)?[\s'"]+pr[\s'"]+(?:create|edit)\b[\s\S]*?--body(?:[\s=]|$)/iu.test(text);
}

/** Incoming Webhook fallback text uses Slack's link syntax. */
export function slackLinks(text: string): string {
  return text.replace(/\[([^\]\n[]+)\]\((https?:\/\/[^\s()<>"|]+)\)/gu, (_match: string, label: string, url: string) =>
    `<${url}|${label.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', ' ')}>`);
}
