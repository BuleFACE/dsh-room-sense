import type { Database } from './db.js';
export interface Retention {
  messageDays?: number;
  taskDays?: number;
  auditDays?: number;
  executionDays?: number;
}
export async function retain(db: Database, org: string, policy: Retention, apply = false) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw Error('invalid retention');
  const rules = {
    messageDays: [
      'sense.room_event e',
      'e.received_at',
      "e.content IS NOT NULL AND NOT EXISTS (SELECT FROM sense.work w WHERE w.org=e.org AND w.room=e.room AND w.state NOT IN ('sent','blocked'))",
      "SET content=NULL,attachments='[]',removed=true",
    ],
    taskDays: [
      'sense.task_card c',
      'c.updated_at',
      "c.status IN ('closed','cancelled') AND c.title<>''",
      "SET title='',cancel_reason=NULL,refs='[]'",
    ],
    executionDays: [
      'sense.agent_run r',
      'r.started_at',
      "(r.status IN ('failed','cancelled','lost','complete') AND (r.partial<>'' OR r.pending_high IS NOT NULL))",
      "SET partial='',pending_high=NULL",
    ],
    auditDays: ['sense.operation_log a', 'a.at', 'true', ''],
  } as const;
  return db.transaction(async (tx) => {
    const counts: Record<string, number> = {};
    for (const [key, days] of Object.entries(policy)) {
      if (!Object.hasOwn(rules, key) || !Number.isSafeInteger(days) || days < 1 || days > 36500)
        throw Error('invalid retention days');
      const [table, stamp, condition, assignment] = rules[key as keyof Retention];
      const filter =
        ' WHERE org=$1 AND ' + stamp + "<clock_timestamp()-interval '1 day' * $2 AND " + condition;
      const sql = apply
        ? assignment
          ? 'UPDATE ' + table + ' ' + assignment
          : 'DELETE FROM ' + table
        : 'SELECT count(*) AS total FROM ' + table;
      const { rows } = await tx.query(
        apply
          ? 'WITH affected AS (' + sql + filter + ' RETURNING 1) SELECT count(*) AS total FROM affected'
          : sql + filter,
        [org, days],
      );
      counts[key] = Number(rows[0]!.total);
      if (apply && key === 'messageDays')
        await tx.query(
          `UPDATE sense.room_attachment a SET name='',mxc=NULL,encryption=NULL,withdrawn=true FROM sense.room_event e WHERE e.org=$1 AND (e.org,e.room,e.id)=(a.org,a.room,a.event_id) AND e.removed AND NOT a.withdrawn`,
          [org],
        );
    }
    return counts;
  });
}
