import { type Config, REPO_NAME } from './config.js';

// Keyword, repository and a nonblank title all on the first line; the body is every later line.
// Every Unicode line terminator ends the first line, not only LF.
const EOL = String.raw`\r\n|[\n\r\u0085\u2028\u2029]`;
const ASK = new RegExp(String.raw`^issue[ \t]+(${REPO_NAME})[ \t]*:[ \t]*([^\s][^\n\r\u0085\u2028\u2029]*)(?:(?:${EOL})([\s\S]*))?$`, 'iu');
// GitHub refuses new-issue URLs much past 8,000 characters.
const MAX_URL = 8000;

/** A reply for an issue ask (`issue owner/repo: title`, body on later lines), or null for any other message.
 * Agens never writes the issue: the reply is a prefilled link that a person opens and submits. */
export function issueLink(config: Config, text: string): string | null {
  const ask = ASK.exec(text.trim());
  if (!ask || !config.issue_links) return null;
  const [, repo = '', title = '', body = ''] = ask;
  const allowed = config.issue_links.find((name) => name.toLowerCase() === repo.toLowerCase());
  if (!allowed) return `I can link issues only for ${config.issue_links.join(', ')}.`;
  const query = new URLSearchParams({ title: title.trim(), body: body.trim() });
  const url = `https://github.com/${allowed}/issues/new?${query.toString()}`;
  if (url.length > MAX_URL) return 'That issue is too long for a link. Shorten the body and ask again.';
  return `Open this to file it: ${url}`;
}
