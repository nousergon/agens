import { renameSync, writeFileSync } from 'node:fs';
import type { Toolbox } from './bash.js';
import type { Config } from './config.js';
import { failure } from './errors.js';
import type { installationToken } from './github.js';
import { activeModel } from './router.js';
import type { Catalog } from './catalog.js';
import { log } from './runtime.js';
import type { State } from './state.js';

// One JSON file, replaced atomically on a schedule, so a supervisor can tell a live,
// connected instance that can reach its router from a stale or degraded one.
// When this process started, so a stale file tells a restart from a process that stopped beating.
const started = Date.now() / 1000 - process.uptime();
const GITHUB_LIMIT_MS = 5 * 60_000;
type ReadLimit = ReturnType<typeof installationToken>['limit'];

export class Health {
  connected = false;
  private githubLimit: { asked: number; answer: Awaited<ReturnType<ReadLimit>> | null } | undefined;

  constructor(private readonly path: string, private readonly config: Config, private readonly state: State,
              private readonly catalog: Catalog, private readonly slackScopes: () => Promise<string[] | null>,
              private readonly toolbox?: Toolbox, private readonly readGithubLimit?: ReadLimit) {}

  async beat(): Promise<void> {
    const [slack_scopes_missing, inference_available, github_limit] = await Promise.all([this.slackScopes(),
      this.checkInference(), this.checkGithubLimit()]);
    const row = { updated: Date.now() / 1000, started, connected: this.connected, inference_available,
      slack_scopes_missing, jobs: this.state.outcomes(), model: this.model(),
      models_setup_failed: this.catalog.setupFailed, ...this.toolbox && { tools: this.toolbox.failures() },
      ...github_limit !== undefined && { github_limit } };
    const temp = `${this.path}.tmp`;
    writeFileSync(temp, JSON.stringify(row));
    renameSync(temp, this.path);
  }

  private async checkInference(): Promise<boolean> {
    try {
      // Listing models proves the router answers this key without spending a completion.
      await this.catalog.refresh(AbortSignal.timeout(10_000));
      return true;
    } catch {
      return false;
    }
  }

  // The last answer, asked for anew every five minutes: null when that read failed, undefined without a GitHub App.
  private async checkGithubLimit() {
    if (!this.readGithubLimit) return undefined;
    if (!this.githubLimit || Date.now() - this.githubLimit.asked >= GITHUB_LIMIT_MS) {
      const asked = Date.now();
      // A read may first mint a token, up to three requests: a slow GitHub must not make the health file stale.
      const late = new Promise<null>((resolve) => { setTimeout(resolve, 10_000, null).unref(); });
      this.githubLimit = { asked, answer: await Promise.race([this.readGithubLimit(), late]).catch(() => null) };
    }
    return this.githubLimit.answer;
  }

  private model() {
    const listed = this.catalog.pickable;
    const { active, source } = activeModel(this.config, this.state.getPick(listed)?.model ?? null, listed);
    return { active, source, names: this.catalog.namesPresent };
  }

  start(seconds: number): void {
    let failing = false;
    const tick = () => {
      this.beat()
        // A failing beat never stops the next one; it is logged once until a beat works again.
        .then(() => { failing = false; })
        .catch((error: unknown) => {
          if (!failing) log.error({ event: 'health_write_failed', ...failure(error) });
          failing = true;
        })
        .finally(() => setTimeout(tick, seconds * 1000).unref());
    };
    tick();
  }
}
