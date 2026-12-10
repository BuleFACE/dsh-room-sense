import { AckPolicy, StorageType, nanos, type NatsConnection } from 'nats';
import { subjects } from './consumer.js';
import type { Config } from './config.js';
const stream = 'ORG_EVENTS';
export function planBus(cfg: Config, durable: string) {
  if (!/^[\w-]+$/.test(durable)) throw Error('bad consumer');
  const filters = [...subjects(cfg).keys()].sort();
  if (!filters.length) throw Error('no permitted subjects');
  const publish = [
    ...filters,
    '$JS.API.INFO',
    '$JS.API.CONSUMER.INFO.' + stream + '.' + durable,
    '$JS.API.CONSUMER.MSG.NEXT.' + stream + '.' + durable,
    '$JS.ACK.' + stream + '.' + durable + '.>',
  ];
  return { filters, publish, subscribe: ['_INBOX.>'] };
}
export function serverConfig(cfg: Config, durable: string, bootstrap: string, runtime: string) {
  if (bootstrap === runtime || [bootstrap, runtime].some((x) => !/^[\w-]{32,128}$/.test(x)))
    throw Error('independent bus credentials required');
  const { publish, subscribe } = planBus(cfg, durable);
  return {
    port: 4222,
    jetstream: { store_dir: '/data' },
    authorization: {
      users: [
        { user: 'bootstrap', password: bootstrap },
        {
          user: 'roomsense',
          password: runtime,
          permissions: { publish: { allow: publish }, subscribe: { allow: subscribe } },
        },
      ],
    },
  };
}
export async function provision(nc: NatsConnection, cfg: Config, durable: string) {
  const { filters } = planBus(cfg, durable);
  const manager = await nc.jetstreamManager();
  const expected = {
    name: stream,
    subjects: filters,
    storage: StorageType.File,
    allow_msg_ttl: true,
    max_age: nanos(7 * 86400000),
  };
  let current;
  try {
    current = await manager.streams.info(stream);
  } catch (e) {
    if ((e as { api_error?: { err_code: number } }).api_error?.err_code !== 10059) throw e;
    current = await manager.streams.add(expected);
  }
  const c = current.config;
  if (
    !(c as typeof c & { allow_msg_ttl?: boolean }).allow_msg_ttl ||
    c.storage !== expected.storage ||
    c.max_age !== expected.max_age ||
    JSON.stringify([...(c.subjects ?? [])].sort()) !== JSON.stringify(filters)
  )
    throw Error('stream mismatch');
  let info;
  try {
    info = await manager.consumers.info(stream, durable);
  } catch (e) {
    if ((e as { api_error?: { err_code: number } }).api_error?.err_code !== 10014) throw e;
    info = await manager.consumers.add(stream, {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      ack_wait: nanos(30000),
      max_deliver: 5,
      ...(filters.length === 1 ? { filter_subject: filters[0]! } : { filter_subjects: filters }),
    });
  }
  const d = info.config;
  if (
    d.durable_name !== durable ||
    d.deliver_subject ||
    d.ack_policy !== AckPolicy.Explicit ||
    d.max_deliver !== 5 ||
    d.ack_wait !== nanos(30000) ||
    JSON.stringify([...(d.filter_subjects ?? [d.filter_subject])].sort()) !== JSON.stringify(filters)
  )
    throw Error('consumer mismatch');
  return filters.length;
}
