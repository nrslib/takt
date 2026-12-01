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
  if (/\bCommand failed:[ \t]+gh(?:\.exe)?[ \t]+pr[ \t]+(?:create|edit)(?=[ \t])[^\r\n]*?[ \t]--body(?=[ \t=]|\r?$)/imu.test(text)) return true;
  // Node joined argv without quoting, so a goal title of up to 200 bytes could span lines.
  return /\bCommand failed:[ \t]+gh(?:\.exe)?[ \t]+pr[ \t]+create[ \t]+--title[ \t][\s\S]{0,200}?[ \t]--body[ \t]+(?:<!-- takt:goal-pr:start -->|[\s\S]*?[ \t]--head[ \t]+\S+(?=[ \t]+--(?:base|repo|draft|label)\b|[ \t]*\r?$))/imu.test(text);
}

function slackInlineLinks(text: string): string {
  return text.replace(/\\[\\`]|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|\[([^\]\n[]+)\]\((https?:\/\/[^\s()<>"|]+)\)/gu,
    (fragment: string, _ticks: string | undefined, label: string | undefined, url: string | undefined) => {
      if (label === undefined || url === undefined) return fragment;
      return '<' + url + '|' + label.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', ' ') + '>';
    });
}

/** Incoming Webhook fallback text uses Slack's link syntax. */
export function slackLinks(text: string): string {
  const parts: string[] = [];
  let offset = 0;
  let fence: string | undefined;
  for (const marker of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gmu)) {
    const ticks = marker[1]!;
    if (fence === undefined) {
      parts.push(slackInlineLinks(text.slice(offset, marker.index)));
      offset = marker.index;
      fence = ticks;
    } else if (ticks.startsWith(fence) && marker[2]!.trim() === '') {
      const end = marker.index + marker[0].length;
      parts.push(text.slice(offset, end));
      offset = end;
      fence = undefined;
    }
  }
  parts.push(fence === undefined ? slackInlineLinks(text.slice(offset)) : text.slice(offset));
  return parts.join('');
}
