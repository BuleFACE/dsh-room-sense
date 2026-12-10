import { readFileSync } from 'node:fs';
export interface Room {
  client?: {
    version: number;
    production?: boolean;
    proactive?: boolean;
    history?: boolean;
    members: string[];
    inviter?: string;
    media?: ('file' | 'analyze')[];
    interactions?: ('typing' | 'read' | 'reaction')[];
  };
  directMember?: string;
  level: 'c1' | 'c2' | 'c3';
  encrypted: boolean;
  agents: string[];
}
export interface Config {
  org: string;
  registration: string;
  rooms: Record<string, Room>;
}

export function matrixMode(value = 'as'): 'client' | 'as' {
  if (value !== 'as' && value !== 'client') throw Error('invalid RS_MATRIX_MODE');
  return value;
}
export function parseConfig(input: string, mode: 'client' | 'as' = 'as'): Config {
  const config: Config = JSON.parse(input);
  if (mode === 'client' && config && typeof config === 'object') config.registration = 'matrix-client';
  if (
    !config ||
    typeof config.org !== 'string' ||
    !/^[a-zA-Z0-9_-]+$/.test(config.org) ||
    typeof config.registration !== 'string' ||
    !config.registration.trim() ||
    !config.rooms ||
    !Object.keys(config.rooms).length
  )
    throw Error('Invalid registration');
  for (const [id, room] of Object.entries(config.rooms)) {
    const p = room?.client;
    if (
      p !== undefined &&
      (mode !== 'client' ||
        !p ||
        [p.production, p.proactive, p.history].some((v) => v !== undefined && typeof v !== 'boolean') ||
        ((p.proactive || p.history) && !p.production) ||
        (p.history && room.encrypted) ||
        !Number.isSafeInteger(p.version) ||
        p.version < 1 ||
        !Array.isArray(p.members) ||
        !p.members.length ||
        new Set(p.members).size !== p.members.length ||
        !p.members.every(
          (x) => typeof x === 'string' && /^@[^\s:]+:\S+$/.test(x) && !room.agents?.includes(x),
        ) ||
        (room.directMember !== undefined && (p.members.length !== 1 || p.members[0] !== room.directMember)) ||
        (p.inviter !== undefined &&
          (!p.members.includes(p.inviter) || room.agents.length !== 1 || room.encrypted)) ||
        (p.interactions !== undefined &&
          (!Array.isArray(p.interactions) ||
            !p.interactions.every((x) => ['typing', 'read', 'reaction'].includes(x)))) ||
        (p.media !== undefined &&
          (!Array.isArray(p.media) ||
            !p.media.every((x) => x === 'file' || x === 'analyze') ||
            new Set(p.media).size !== p.media.length)) ||
        Object.keys(p).some(
          (k) =>
            ![
              'version',
              'production',
              'proactive',
              'history',
              'members',
              'inviter',
              'interactions',
              'media',
            ].includes(k),
        ))
    )
      throw Error('invalid client approval');
    if (
      !/^!(?:[A-Za-z0-9_-]{43}|[^\s:/?#\\]+:[a-zA-Z0-9.-]+(?::\d{1,5})?|[^\s:/?#\\]+:\[[0-9a-fA-F:]+\](?::\d{1,5})?)$/.test(
        id,
      ) ||
      Buffer.byteLength(id) > 255 ||
      /[\x00-\x1f\x7f]/.test(id) ||
      !room ||
      !['c1', 'c2', 'c3'].includes(room.level) ||
      typeof room.encrypted !== 'boolean' ||
      (room.encrypted && room.level === 'c1') ||
      !Array.isArray(room.agents) ||
      (room.directMember !== undefined &&
        (typeof room.directMember !== 'string' ||
          !/^@[^\s:]+:\S+$/.test(room.directMember) ||
          room.agents.length !== 1 ||
          room.agents.includes(room.directMember))) ||
      !room.agents.length ||
      !room.agents.every((a) => typeof a === 'string' && /^@[^\s:]+:\S+$/.test(a)) ||
      new Set(room.agents).size !== room.agents.length
    )
      throw Error('Invalid room policy');
  }
  return config;
}

export function readSetting(name: string) {
  const path = process.env[name + '_FILE'];
  const value = path ? readFileSync(path, 'utf8').trim() : process.env[name];
  if (!value?.trim()) throw Error('Missing ' + name);
  return value;
}
