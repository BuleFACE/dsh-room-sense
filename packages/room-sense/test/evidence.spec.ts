import { it, expect } from 'vitest';
import { selectFile, evidenceScope, generateFile, logEvidence } from '../src/evidence.js';
const file = {
  org: 'org',
  room: 'r',
  thread: null,
  id: 'f',
  event: 'e',
  revision: 1,
  name: 'a.log',
  level: 'c2',
  expires: Date.now() + 60000,
  withdrawn: false,
};
const p = {
  org: 'org',
  room: 'r',
  thread: null,
  agent: 'a',
  requester: 'u',
  version: 1,
  levels: ['c2'],
  visible: new Set(['e']),
  agentVisible: new Set(['e']),
  modelAllowed: true,
  audienceAllowed: true,
};

it('A-38 never chooses an ambiguous or conflicting reference', () => {
  const files = [file, { ...file, id: 'b' }];
  expect(() => selectFile(files, p, { name: 'a.log' })).toThrow();
  expect(() => selectFile(files, p, { id: 'f', event: 'wrong' })).toThrow();
  expect(selectFile(files, p, { id: 'b' }).id).toBe('b');
});
it('A-41 binds scope to requester and permission version, rechecks audience and withdrawal', () => {
  const scope = evidenceScope([file], p, 'model');
  expect(evidenceScope([file], { ...p, requester: 'v' }, 'model')).not.toBe(scope);
  expect(evidenceScope([file], { ...p, version: 2 }, 'model')).not.toBe(scope);
  for (const change of [
    { room: 'other' },
    { thread: 'other' },
    { visible: new Set<string>() },
    { audienceAllowed: false },
  ]) {
    expect(() => evidenceScope([file], { ...p, ...change }, 'send')).toThrow();
  }
  expect(() => evidenceScope([{ ...file, withdrawn: true }], p, 'send')).toThrow();
});
it('A-39 keeps source lines, masks credentials and rejects unsupported bytes', () => {
  const r = logEvidence(Buffer.from('noise\npassword=p4ss\nERROR: bad request'));
  expect(r.evidence[2]?.line).toBe(3);
  expect(JSON.stringify(r)).not.toContain('p4ss');
  expect(() => logEvidence(Buffer.from([255]))).toThrow();
});
it('A-43/44 validates intent, terminal state, structure, extension and exact byte limit', () => {
  const intent = { runId: 'R', extension: 'md' as const };
  const action = { type: 'file', filename: '分析.md', content: '你好' };
  const result = { action, complete: true, runId: 'R' };
  expect(generateFile(result, intent).bytes.toString()).toBe('你好');
  expect(() => generateFile(result, null)).toThrow();
  expect(() => generateFile({ ...result, complete: false }, intent)).toThrow();
  for (const change of [
    { filename: '../a.md' },
    { filename: 'a.py' },
    { url: 'http://invalid' },
    { content: 'a'.repeat(10 * 1024 * 1024) },
  ]) {
    expect(() => generateFile({ ...result, action: { ...action, ...change } }, intent)).toThrow();
  }
});
