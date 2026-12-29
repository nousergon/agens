// Whether a reply carries a source: a footnote marker or a line that starts with "Sources:".
export function cites(reply: string): boolean {
  return /[¹²³⁴⁵⁶⁷⁸⁹⁰]/.test(reply) || /^Sources:/m.test(reply);
}

export function uncited(reply: string, usedTool: boolean): boolean {
  return usedTool
    && /\d|https?:\/\//.test(reply)
    && !cites(reply)
    && !/\b(?:I don't know|I do not know|I couldn't|I could not|I can't|I cannot|not able to)\b/i.test(reply);
}
