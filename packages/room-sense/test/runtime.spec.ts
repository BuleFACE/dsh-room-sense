import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { schema, type Database } from '../src/db.js';
import { Runtime, type Platform, type Trigger, type Page } from '../src/runtime.js';

const engine = new PGlite();
const db: Database = { transaction: (work) => engine.transaction((tx) => work(tx)) };
const trigger = (key: string): Trigger => ({
  org: 'org',
  room: '!' + key + ':x',
  thread: null,
  agent: '@agent:x',
  sources: [['$q', 1]],
  prompt: '验证',
});
const platform: Platform = {
  async submit(requestId) {
    return { kind: 'accepted', requestId, runId: 'R' };
  },
  async lookup() {
    return { kind: 'unknown' };
  },
};
const page: Page = { runId: 'R', after: null, cursor: 'opaque/x', text: '你好\n', state: 'partial' };
const end: Page = { ...page, after: page.cursor, cursor: 'opaque/a', text: '世界', state: 'complete' };
const actions = async (id: string) =>
  (await engine.query('SELECT body,status FROM sense.outbound_delivery WHERE request_id=$1', [id])).rows;
beforeAll(() => engine.exec(schema).then(() => {}), 30000);
afterAll(() => engine.close());

it('watchdog blocks excess turns and requires a matching stop receipt', async () => {
  const rt = new Runtime(db, {
    ...platform,
    async stop() {
      return { runId: 'wrong', confirmed: true };
    },
  });
  const id = await rt.submit(trigger('turns'));
  await rt.append(id, { ...page, usage: { turns: 40, tools: 0 } });
  expect(await rt.append(id, { ...end, usage: { turns: 41, tools: 0 } })).toBe('blocked');
  const state = async () =>
    (await engine.query('SELECT remote_stop,stop_reason FROM sense.agent_run WHERE request_id=$1', [id]))
      .rows[0];
  expect(await state()).toMatchObject({ remote_stop: 'pending', stop_reason: 'turns' });
  await new Runtime(db, {
    ...platform,
    async stop(_, runId) {
      return { runId, confirmed: true };
    },
  }).confirmStop(id);
  expect(await state()).toMatchObject({ remote_stop: 'confirmed' });
  expect(await actions(id)).toEqual([]);
});
it('watchdog fences stalled executions and unexpected tool usage', async () => {
  const rt = new Runtime(db, platform);
  const id = await rt.submit(trigger('tools'));
  expect(await rt.append(id, { ...page, usage: { turns: 1, tools: 1 } })).toBe('blocked');
  const other = await rt.submit(trigger('duration'));
  await engine.query("UPDATE sense.agent_run SET started_at=now()-interval '3 hours' WHERE request_id=$1", [
    other,
  ]);
  expect(await rt.sweep('other')).toBe(0);
  expect(await rt.sweep('org')).toBe(1);
  expect(await rt.sweep('org')).toBe(0);
  expect(await rt.append(other, page)).toBe('cancelled');
});

it('D1 lost acknowledgement is reconciled without resubmitting or taking an adjacent run', async () => {
  const submit = vi.fn().mockRejectedValue(Error('timeout'));
  const rt = new Runtime(db, {
    submit,
    async lookup(requestId) {
      return { kind: 'accepted', requestId, runId: 'R' };
    },
  });
  const t = trigger('timeout');
  const id = await rt.submit(t);
  expect(await rt.submit(t)).toBe(id);
  expect(submit).toHaveBeenCalledTimes(1);
  await expect(rt.submit({ ...t, prompt: 'changed' })).rejects.toThrow('conflict');
  await expect(rt.submit({ ...t, sources: [['$2', 1]] })).rejects.toThrow('busy');
  expect(await rt.append(id, page)).toBe('ignored');
  await rt.reconcile(id);
  expect(await rt.append(id, { ...page, runId: 'wrong' })).toBe('ignored');
  expect(await rt.append(id, page)).toBe('running');
});

it('D2 cursor, aggregate and held delivery roll back together after a failed terminal write', async () => {
  const rt = new Runtime(db, platform),
    id = await rt.submit(trigger('pages'));
  await rt.append(id, page);
  const restarted = new Runtime(db, platform);
  expect(await restarted.append(id, page)).toBe('ignored');
  await engine.exec('ALTER TABLE sense.outbound_delivery ADD CONSTRAINT crash CHECK(false) NOT VALID');
  try {
    await expect(restarted.append(id, end)).rejects.toThrow('crash');
  } finally {
    await engine.exec('ALTER TABLE sense.outbound_delivery DROP CONSTRAINT crash');
  }
  expect(await restarted.append(id, end)).toBe('complete');
  expect(await restarted.append(id, end)).toBe('ignored');
  expect(await actions(id)).toEqual([{ body: '你好\n世界', status: 'held' }]);
  await restarted.cancel(id);
  expect(await actions(id)).toEqual([{ body: '', status: 'cancelled' }]);
});
it.each(['error', 'truncated', 'trimmed', 'resync'] as const)(
  'D2 never delivers %s results',
  async (state) => {
    const rt = new Runtime(db, platform),
      id = await rt.submit(trigger(state));
    await rt.append(id, page);
    await rt.append(id, { ...end, state });
    expect(await rt.append(id, end)).toBe('ignored');
    expect(await actions(id)).toEqual([]);
    if (state === 'trimmed') {
      const { rows } = await engine.query('SELECT generation FROM sense.session_map WHERE degraded');
      expect(rows).toEqual([{ generation: 1 }]);
    }
  },
);
it('A-46 cancellation blocks late terminal output', async () => {
  const rt = new Runtime(db, platform),
    id = await rt.submit(trigger('cancel'));
  await rt.append(id, page);
  await rt.cancel(id);
  expect(await rt.append(id, end)).toBe('cancelled');
  expect(await actions(id)).toEqual([]);
});
