const lines = (text: string) => text.split(/\r\n|[\r\n\u2028\u2029]/u);
const reference = /^@kun-user-line:([1-9][0-9]*)$/u;

// This lookup only receives the current, authenticated and de-quoted input.
export function directQuote(evidence: string, userText: string, minimum = 4) {
  if (/[\r\n\u2028\u2029]/u.test(evidence)) return;
  const text = evidence.trim();
  const ref = reference.exec(text);
  if (ref) {
    const line = lines(userText)[Number(ref[1]) - 1]?.trim();
    return line && line.length >= minimum ? line : undefined;
  }
  const matches = (value: string) => value.trim().length >= minimum && userText.includes(value);
  if (matches(evidence)) return evidence;
  const unlabelled = text.replace(/^用户(?:要求|请求)[：:][ \t]*/u, '');
  if (matches(unlabelled)) return unlabelled;
  const pair = unlabelled[0] + unlabelled.at(-1);
  const inner = unlabelled.slice(1, -1);
  if (['""', "''", '“”', '‘’', '「」', '『』'].includes(pair) && matches(inner)) return inner;
}

export function evidenceChoices(userText: string) {
  return lines(userText).map((line, index) => ({ ref: '@kun-user-line:' + (index + 1), text: line.trim() }))
    .filter(line => line.text).slice(0, 8).map(line => ({ ...line, text: line.text.slice(0, 180) }));
}

export function evidenceCorrection(userText: string) {
  return '请在 evidence 使用本轮连续原话或对应行标识，再用已核对的参数重试。可选片段 ' +
    JSON.stringify(evidenceChoices(userText));
}
