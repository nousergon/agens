import { expect, it, vi } from 'vitest';
import { Catalog } from '../src/catalog.js';
import { log } from '../src/runtime.js';

it('names_missing_logged_every_refresh: missing is logged once per change and present once when names return', async () => {
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  let rows: Array<{ id: string; display_name?: string; description?: string }> = [{ id: 'example-a' }];
  const catalog = new Catalog(async () => rows, async () => rows);
  const signal = new AbortController().signal;
  for (let i = 0; i < 3; i += 1) await catalog.refresh(signal);
  expect(catalog.namesPresent).toBe(false);
  expect(warn.mock.calls).toEqual([[{ event: 'model_names_missing' }]]);
  expect(info).not.toHaveBeenCalled();
  rows = [{ id: 'example-a', display_name: 'Example (API)', description: 'example-1' }];
  await catalog.refresh(signal);
  expect(catalog.namesPresent).toBe(true);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledExactlyOnceWith({ event: 'model_names_present' });
  await catalog.refresh(signal);
  expect(info).toHaveBeenCalledTimes(1);
  vi.restoreAllMocks();
});
