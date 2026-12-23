import { renameSync, writeFileSync } from 'node:fs';
import type { Config } from './config.js';
import { models } from './router.js';
import type { Catalog } from './router.js';
import type { State } from './state.js';

// One JSON file, replaced atomically on a schedule, so a supervisor can tell a live,
// connected instance that can reach its router from a stale or degraded one.
export class Health {
  connected = false;
  private inference = false;

  constructor(private readonly path: string, private readonly config: Config, private readonly state: State,
              private readonly catalog: Catalog) {}

  async beat(): Promise<void> {
    try {
      // Listing models proves the router answers this key without spending a completion.
      await this.catalog.refresh(AbortSignal.timeout(10_000));
      this.inference = true;
    } catch {
      this.inference = false;
    }
    const row = { updated: Date.now() / 1000, connected: this.connected, inference_available: this.inference,
      jobs: this.state.outcomes(), model: this.model() };
    const temp = `${this.path}.tmp`;
    writeFileSync(temp, JSON.stringify(row));
    renameSync(temp, this.path);
  }

  private model() {
    const { chain: [active], source } = models(this.config, this.state.getPick()?.model ?? null,
      this.catalog.pickable);
    return { active, source };
  }

  start(seconds: number): void {
    const tick = () => { this.beat().catch(() => {}).finally(() => setTimeout(tick, seconds * 1000).unref()); };
    tick();
  }
}
