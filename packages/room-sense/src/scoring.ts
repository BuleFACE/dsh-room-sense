import type { Database } from './db.js';
import { createHash } from 'node:crypto';
import { matrixOrigin } from './device.js';

export interface Signal {
  org: string;
  room: string;
  id: string;
  revision: number;
  agent: string;
  // Caller supplies only data approved for the selected internal scoring route.
  text: string;
}
type Model = (
  items: { key: string; text: string; agent: string }[],
  signal: AbortSignal,
) => Promise<{ key: string; score: number }[]>;
export function scoringHttp(origin: string, token: string, request = fetch): Model {
  const endpoint = matrixOrigin(origin) + '/score';
  return async (items, signal) => {
    if (!token || items.length > 8) throw Error('invalid scoring request');
    const response = await request(endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal,
      body: JSON.stringify({ items }),
    });
    if (!response.ok) throw Error('scoring unavailable');
    const body = (await response.json()) as { scores: Awaited<ReturnType<Model>> };
    return body.scores;
  };
}
export function recommendThreshold(samples: { score: number; expected: boolean }[]) {
  if (!samples.some((s) => s.expected) || !samples.some((s) => !s.expected)) return null;
  const reports = Array.from({ length: 101 }, (_, i) => calibrate(samples, i / 100));
  return reports.sort(
    (a, b) =>
      a.falsePositive + a.falseNegative - (b.falsePositive + b.falseNegative) ||
      a.falsePositive - b.falsePositive ||
      Math.abs(a.threshold - 0.62) - Math.abs(b.threshold - 0.62),
  )[0]!;
}
export function signalKey(x: Signal) {
  return createHash('sha256')
    .update(JSON.stringify([x.org, x.room, x.id, x.revision, x.agent]))
    .digest('hex');
}

// No positional joins. A missing/duplicate prediction leaves the original hard score intact.
export async function scoreBatch(db: Database, inputs: Signal[], model: Model) {
  let updated = 0;
  const groups = new Map<string, Signal[]>();
  for (const input of inputs) {
    const group = JSON.stringify([input.org, input.room]);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(input);
  }
  for (const group of groups.values())
    for (let i = 0; i < group.length; i += 8) {
      const batch = group.slice(i, i + 8);
      let results: Awaited<ReturnType<Model>>;
      try {
        const signal = AbortSignal.timeout(3000);
        results = await model(
          batch.map((x) => ({ key: signalKey(x), text: x.text, agent: x.agent })),
          signal,
        );
        if (!Array.isArray(results) || results.length > 8) continue;
      } catch {
        continue;
      }
      await db.transaction(async (tx) => {
        for (const input of batch) {
          const key = signalKey(input);
          const matches = results.filter((x) => x?.key === key);
          const score = matches[0]?.score;
          if (
            matches.length !== 1 ||
            typeof score !== 'number' ||
            !Number.isFinite(score) ||
            score < 0 ||
            score > 1
          )
            continue;
          const res = await tx.query(
            `UPDATE sense.attention_log a SET soft_score=$6
          FROM sense.room_event e WHERE (a.org,a.room,a.id,a.revision,a.agent)=($1,$2,$3,$4,$5)
          AND (e.org,e.room,e.id,e.revision)=(a.org,a.room,a.id,a.revision)
          AND NOT e.removed AND e.decrypted AND a.soft_score IS NULL AND a.reason IN ('domain','ambient')
          RETURNING a.id`,
            [input.org, input.room, input.id, input.revision, input.agent, score],
          );
          updated += res.rows.length;
        }
      });
    }
  return { updated, fallback: inputs.length - updated };
}

export function calibrate(samples: { score: number; expected: boolean }[], threshold = 0.62) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw Error('invalid threshold');
  let falsePositive = 0,
    falseNegative = 0,
    selected = 0;
  for (const s of samples) {
    if (!Number.isFinite(s.score) || s.score < 0 || s.score > 1 || typeof s.expected !== 'boolean')
      throw Error('invalid sample');
    if (s.score >= threshold) {
      selected++;
      if (!s.expected) falsePositive++;
    } else if (s.expected) falseNegative++;
  }
  return {
    threshold,
    total: samples.length,
    selected,
    falsePositive,
    falseNegative,
    selectionRate: samples.length ? selected / samples.length : null,
  };
}
