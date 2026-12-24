import githubAppJwt from 'universal-github-app-jwt';
import { secret } from './config.js';
import type { Config } from './config.js';
import { FixedError } from './errors.js';

export type GithubApp = NonNullable<NonNullable<Config['bash']>['github_app']>;
type Fetch = typeof fetch;

// GitHub's REST API. A token is reused until this many seconds before it expires; GitHub issues them for an hour.
export const API = 'https://api.github.com';
const MARGIN_S = 10 * 60;
const headers = (token: string) => ({ Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
  'X-GitHub-Api-Version': '2022-11-28' });

// A short-lived installation token for the sandbox (GitHub's documented App flow): this process signs a 10-minute
// JWT with the App's private key, finds the App's installation on the owner, and exchanges the JWT for a token
// limited to the configured read permissions and repositories. The key and the JWT never enter the sandbox. A token
// that GitHub grants with any permission other than read is refused and never cached.
export function installationToken(app: GithubApp, request: Fetch = fetch, now = () => Date.now()) {
  let cached: { token: string; expires: number } | undefined;
  const call = async (path: string, token: string, body?: object) => {
    // A network failure, a timeout or a body that is not JSON is the same fixed failure as a refused request.
    try {
      const response = await request(`${API}${path}`, { method: body ? 'POST' : 'GET', headers: headers(token),
        body: body ? JSON.stringify(body) : null, redirect: 'error', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new FixedError('github_token_failed', response);
      return await response.json() as Record<string, unknown>;
    } catch (error) {
      throw error instanceof FixedError ? error : new FixedError('github_token_failed', error);
    }
  };
  return async (): Promise<string> => {
    if (cached && cached.expires - now() > MARGIN_S * 1000) return cached.token;
    const { token: jwt } = await githubAppJwt({ id: secret(app.app_id_env), privateKey: secret(app.private_key_env),
      now: Math.floor(now() / 1000) });
    const installation = await call(`/orgs/${app.owner}/installation`, jwt);
    const granted = await call(`/app/installations/${String(installation.id)}/access_tokens`, jwt,
      { permissions: app.permissions, ...app.repositories && { repositories: app.repositories } });
    const permissions = Object.values(granted.permissions as Record<string, unknown> ?? {});
    const expires = Date.parse(String(granted.expires_at));
    if (typeof granted.token !== 'string' || permissions.length === 0 || permissions.some((level) => level !== 'read')
      || Number.isNaN(expires)) throw new FixedError('github_token_failed');
    cached = { token: granted.token, expires };
    return granted.token;
  };
}
