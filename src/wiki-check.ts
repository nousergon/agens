import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The wiki's rules, checked without a model: a failure is a fixed code and a page name, never page text.
export const pageLimit = 4096;
export const pageName = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const author = '[a-z][a-z0-9-]*';
const day = '\\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])';
export const date = new RegExp(`^${day}$`);
// - [conflict] <claim> (source: <source>; author: <author>; date: <YYYY-MM-DD>; id: <author>/<note>)
// The marker and the id are optional. The last "(source: " on the line opens the provenance.
export const factLine = new RegExp(`^- (?:\\[conflict\\] )?.+ \\(source: [^;()\\n]+; author: ${author}; date: ${day}` +
  `(?:; id: (${author}/[A-Za-z0-9_-]{1,64}))?\\)$`);
const indexLine = /^- \[([a-z0-9][a-z0-9-]*)\]\(\1\.md\): \S/;
// An inline link whose opening bracket is not escaped. Note text is escaped, so it never links.
// A bracket is escaped only by an odd run of backslashes: `\\[` still opens a link.
const link = /(?<!\\)(?:\\\\)*\[[^\]\n]*\]\(([^)\s]*)\)/g;
// Anything a renderer or a reader could follow out of the wiki: a URL, an autolink or a link with a scheme.
const external = /[a-z][a-z0-9+.-]*:\/\/|\]\(\s*<?[a-z][a-z0-9+.-]*:|<[a-z][a-z0-9+.-]*:|\bwww\./i;

export type Page = { name: string; description: string; updated: string; body: string };
export type Failure = { page: string; code: 'missing_index' | 'page_too_large' | 'bad_front_matter' | 'bad_fact_line'
  | 'bad_index_line' | 'broken_link' | 'external_link' | 'not_in_index' };

// Front matter is exactly name, description and updated, one `key: value` line each.
export function parsePage(text: string): Page | null {
  const head = /^---\n([^]*?)\n---\n/.exec(text);
  if (!head) return null;
  const fields = new Map<string, string>();
  for (const line of head[1]!.split('\n')) {
    const field = /^(name|description|updated): (\S.*)$/.exec(line);
    if (!field || fields.has(field[1]!)) return null;
    fields.set(field[1]!, field[2]!);
  }
  const [name, description, updated] = ['name', 'description', 'updated'].map((key) => fields.get(key));
  if (!name || !description || !updated || !date.test(updated)) return null;
  return { name, description, updated, body: text.slice(head[0].length) };
}

export function renderPage(page: Page): string {
  return `---\nname: ${page.name}\ndescription: ${page.description}\nupdated: ${page.updated}\n---\n${page.body}`;
}

// Every top-level .md file is a page, keyed by its name without the extension.
export function readPages(dir: string): Map<string, string> {
  const files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.md'));
  return new Map(files.map((entry) => [entry.name.slice(0, -3), readFileSync(join(dir, entry.name), 'utf8')]));
}

export function check(pages: ReadonlyMap<string, string>): Failure[] {
  const failures: Failure[] = [];
  const fail = (page: string, code: Failure['code']) => failures.push({ page, code });
  const listed = new Set<string>();
  if (!pages.has('index')) fail('index', 'missing_index');
  for (const [name, text] of pages) {
    if (Buffer.byteLength(text) > pageLimit) fail(name, 'page_too_large');
    const page = parsePage(text);
    if (!pageName.test(name) || page?.name !== name) {
      fail(name, 'bad_front_matter');
      continue;
    }
    // Every teammate loads the index and reads front matter, so neither may point outside the wiki.
    if (external.test(name === 'index' ? text : text.slice(0, text.length - page.body.length))) {
      fail(name, 'external_link');
    }
    // A body line is blank, a heading, or a fact (an index entry on the index page).
    for (const line of page.body.split('\n')) {
      if (!line || /^#{1,6} /.test(line)) continue;
      if (name !== 'index') {
        if (!factLine.test(line)) fail(name, 'bad_fact_line');
        continue;
      }
      const entry = indexLine.exec(line);
      if (entry) listed.add(entry[1]!);
      else fail(name, 'bad_index_line');
    }
    for (const [, target] of page.body.matchAll(link)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target!)) continue;
      const stem = /^([^/#]+)\.md(?:#.*)?$/.exec(target!)?.[1];
      if (!stem || !pages.has(stem)) fail(name, 'broken_link');
    }
  }
  for (const name of pages.keys()) if (name !== 'index' && !listed.has(name)) fail(name, 'not_in_index');
  return failures;
}
