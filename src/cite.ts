export function uncited(reply: string, usedTool: boolean): boolean {
  return usedTool
    && /\d|https?:\/\//.test(reply)
    && !/[¹²³⁴⁵⁶⁷⁸⁹⁰]/.test(reply)
    && !/^Sources:/m.test(reply)
    && !/\b(?:I don't know|I do not know|I couldn't|I could not|I can't|I cannot|not able to)\b/i.test(reply);
}
