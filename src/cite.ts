// A source is an inline Markdown link with an HTTP or HTTPS address.
export function cites(reply: string): boolean {
  return /\[[^[\]\r\n]+\]\(https?:\/\/[^\s<>"|\\)]+\)/i.test(reply);
}

export function uncited(reply: string, usedTool: boolean): boolean {
  return usedTool
    && /\d|https?:\/\//.test(reply)
    && !cites(reply)
    && !/\b(?:I don't know|I do not know|I couldn't|I could not|I can't|I cannot|not able to)\b/i.test(reply);
}
