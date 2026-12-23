import { generateKeyPairSync } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { installationToken } from '../src/github.js';

const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const app = { app_id_env: 'EXAMPLE_APP_ID', private_key_env: 'EXAMPLE_APP_KEY', owner: 'example-org',
  permissions: { contents: 'read' as const, issues: 'read' as const }, repositories: ['one'], target: 'GH_TOKEN' };
const hour = 3600_000;

// GitHub as the App flow sees it: the owner's installation, then a token granted with the given permissions.
function github(permissions: Record<string, string> = { contents: 'read', issues: 'read' }, status = 201) {
  let minted = 0;
  const calls: { url: string; method: string; auth: string; body: unknown }[] = [];
  const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = init!.headers as Record<string, string>;
    calls.push({ url: String(url), method: init!.method!, auth: headers.Authorization!.split('.')[0]!,
      body: init!.body ? JSON.parse(init!.body as string) : undefined });
    if (String(url).endsWith('/orgs/example-org/installation')) return Response.json({ id: 42 });
    minted += 1;
    return Response.json({ token: `ghs_example${minted}`, expires_at: new Date(Date.UTC(2026, 0, 1) + hour).toISOString(),
      permissions }, { status });
  });
  return { request: request as typeof fetch, calls };
}

it('mints a read-only installation token for the configured repositories and reuses it until ten minutes before it expires', async () => {
  vi.stubEnv('EXAMPLE_APP_ID', '123');
  vi.stubEnv('EXAMPLE_APP_KEY', key);
  let now = Date.UTC(2026, 0, 1);
  const { request, calls } = github();
  const token = installationToken(app, request, () => now);
  expect(await token()).toBe('ghs_example1');
  expect(calls.map(({ url, method, body }) => [method, url, body])).toEqual([
    ['GET', 'https://api.github.com/orgs/example-org/installation', undefined],
    ['POST', 'https://api.github.com/app/installations/42/access_tokens',
      { permissions: { contents: 'read', issues: 'read' }, repositories: ['one'] }]]);
  // Both calls carry the App's JWT, never a token.
  expect(calls.every(({ auth }) => auth === 'Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9')).toBe(true);
  now += 49 * 60_000;
  expect(await token()).toBe('ghs_example1');
  now += 2 * 60_000;
  expect(await token()).toBe('ghs_example2');
});

it('refuses, and never caches, a token GitHub grants with any permission beyond read, or no token at all', async () => {
  vi.stubEnv('EXAMPLE_APP_ID', '123');
  vi.stubEnv('EXAMPLE_APP_KEY', key);
  const now = () => Date.UTC(2026, 0, 1);
  for (const permissions of [{ contents: 'write', issues: 'read' }, {}]) {
    const { request, calls } = github(permissions);
    const token = installationToken(app, request, now);
    await expect(token()).rejects.toThrow('github_token_failed');
    await expect(token()).rejects.toThrow('github_token_failed');
    expect(calls.filter(({ method }) => method === 'POST')).toHaveLength(2);
  }
  await expect(installationToken(app, github(undefined, 422).request, now)()).rejects.toThrow('github_token_failed');
  await expect(installationToken(app, (async () => { throw new TypeError('fetch failed'); }) as typeof fetch, now)())
    .rejects.toThrow('github_token_failed');
  vi.stubEnv('EXAMPLE_APP_KEY', undefined);
  await expect(installationToken(app, github().request, now)()).rejects.toThrow('missing_credential');
});
