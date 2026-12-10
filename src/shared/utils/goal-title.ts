export function deriveGoalTitle(objective: string): string {
  const lines = objective.split(/\r\n?|\n/u).map((line) => line.trim().replace(/^#{1,6}\s+/u, '')).filter(Boolean);
  const first = lines[0] ?? '';
  const issueIntro = /^((?:Issue|PR)\s+#\d+)\s*(?:に(?:対応|対処)(?:する|します)|を(?:実現|実装)(?:する|します)|を直(?:す|します))(?:[。.]\s*|$)(.*)$/iu.exec(first);
  const englishIntro = /^(?:address|handle)\s+((?:issue|pr)\s+#\d+)[.:]\s*(.*)$/iu.exec(first);
  const intro = issueIntro ?? englishIntro;
  const detail = intro?.[2] || lines[1];
  const text = intro !== null && detail !== undefined ? `${intro[1]} · ${detail}` : first;
  const sentence = /^.*?(?:[。！？]|[.!?](?=\s|$))/u.exec(text)?.[0] ?? text;
  const limit = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(sentence) ? 44 : 72;
  const characters = [...sentence];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : sentence;
}
