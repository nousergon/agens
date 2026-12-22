import { renameSync, writeFileSync } from 'node:fs';
import type { Config } from './config.js';
import { models } from './router.js';
import type { State } from './state.js';

export type Probe = (signal: AbortSignal) => Promise<unknown>;

// One JSON file, replaced atomically on a schedule, so a supervisor can tell a live,
// connected instance that can reach its router from a stale or degraded one.
export class Health {
  connected = false;
  private inference = false;

  constructor(private readonly path: string, private readonly config: Config, private readonly state: State,
              private readonly probe: Probe) {}

  async beat(): Promise<void> {
    try {
      await this.probe(AbortSignal.timeout(10_000));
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
    const { chain: [active], source } = models(this.config, this.state.getPick()?.model ?? null);
    return { active, source };
  }

  start(seconds: number): void {
    const tick = () => { this.beat().catch(() => {}).finally(() => setTimeout(tick, seconds * 1000).unref()); };
    tick();
  }
}
