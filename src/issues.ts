import { type Config, isRepoName } from './config.js';

// Every Unicode line terminator, once: the first line is the command, the rest is the body.
const EOL = /\r\n|[\n\r\u0085\u2028\u2029]/;
// GitHub refuses new-issue URLs much past 8,000 characters.
const MAX_URL = 8000;

/** A reply for an issue ask (`issue owner/repo: title`, body on later lines), or null for any other message.
 * Agens never writes the issue: the reply is a prefilled link that a person opens and submits. */
export function issueLink(config: Config, text: string): string | null {
  if (!config.issue_links) return null;
  const [first = '', ...rest] = text.trim().split(EOL);
  const command = /^issue[ \t]+([^ \t:]+)[ \t]*:(.*)$/i.exec(first);
  const repo = command?.[1] ?? '';
  const title = (command?.[2] ?? '').trim();
  if (!command || !isRepoName(repo) || !title) return null;
  // Both names passed the same ASCII check, so an ASCII case fold compares them.
  const allowed = config.issue_links.find((name) => name.toLowerCase() === repo.toLowerCase());
  if (!allowed) return `I can link issues only for ${config.issue_links.join(', ')}.`;
  const query = new URLSearchParams({ title, body: rest.join('\n').trim() });
  const url = `https://github.com/${allowed}/issues/new?${query.toString()}`;
  if (url.length > MAX_URL) return 'That issue is too long for a link. Shorten the body and ask again.';
  return `Open this to file it: ${url}`;
}
