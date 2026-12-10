import { isAlias, parseDocument } from 'yaml';
import { SaxesParser } from 'saxes';

type Format = 'json' | 'yaml' | 'xml' | 'ini';
export type Check = {
  format: Format;
  valid: boolean;
  reason?: string;
  line?: number;
  column?: number;
  rules: 'not-evaluated' | 'room-sense/v1.5';
  findings?: string[];
};
const maxBytes = 1024 * 1024;

// All parser messages are untrusted: return coordinates and fixed error codes only.
export function inspectConfig(format: Format, bytes: Uint8Array, profile?: string): Check {
  let line = 1,
    column = 1;
  const fail = (reason: string): Check => ({
    format,
    valid: false,
    reason,
    line,
    column,
    rules: 'not-evaluated',
  });
  if (bytes.length > maxBytes) return fail('size-limit');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return fail('encoding');
  }
  if (text.includes('\0')) return fail('binary');
  const locate = (offset: number) => {
    const head = text.slice(0, offset);
    line = head.split('\n').length;
    column = offset - head.lastIndexOf('\n');
  };
  try {
    switch (format) {
      case 'json':
        try {
          JSON.parse(text);
        } catch (e) {
          const match = /position (\d+)/.exec(String(e));
          locate(match ? Number(match[1]) : text.length);
          return fail('syntax');
        }
        break;
      case 'yaml': {
        const doc = parseDocument(text, { schema: 'core', prettyErrors: false, uniqueKeys: true });
        const error = doc.errors[0] ?? doc.warnings[0];
        if (error) {
          locate(error.pos[0]);
          return fail('syntax');
        }
        // Reject aliases and custom tags before any object expansion.
        const pending: unknown[] = [doc.contents];
        while (pending.length) {
          const node = pending.pop();
          if (!node || typeof node !== 'object') continue;
          if (isAlias(node) || ('tag' in node && node.tag)) {
            if ('range' in node && Array.isArray(node.range)) locate(Number(node.range[0]));
            return fail('alias-or-tag');
          }
          if ('items' in node && Array.isArray(node.items)) for (const item of node.items) pending.push(item);
          if ('key' in node && 'value' in node) pending.push(node.key, node.value);
        }
        break;
      }
      case 'xml': {
        const unsafe = /<!DOCTYPE|<!ENTITY/i.exec(text);
        if (unsafe) {
          locate(unsafe.index);
          return fail('external-declarations');
        }
        const parser = new SaxesParser({ xmlns: true });
        try {
          parser.write(text).close();
        } catch {
          line = parser.line;
          column = Math.max(1, parser.column);
          return fail('syntax');
        }
        break;
      }
      case 'ini': {
        let section = '';
        const keys = new Set<string>();
        for (const [i, raw] of text.split(/\r?\n/).entries()) {
          line = i + 1;
          const s = raw.trim();
          if (!s || /^[;#]/.test(s)) continue;
          const group = /^\[([^\[\]]+)\]\s*(?:[;#].*)?$/.exec(s);
          if (group && group[1]!.trim()) {
            section = group[1]!.trim();
            continue;
          }
          const kv = /^([^=:\[\]]+?)\s*[=:]/.exec(s);
          if (!kv || !kv[1]!.trim()) return fail('syntax');
          const key = JSON.stringify([section, kv[1]!.trim()]);
          if (keys.has(key)) return fail('duplicate-key');
          keys.add(key);
        }
        break;
      }
      default:
        return fail('unsupported');
    }
  } catch {
    return fail('parser-limit');
  }
  if (profile === 'room-sense/v1.5' && (format === 'json' || format === 'yaml')) {
    const data =
      format === 'json'
        ? JSON.parse(text)
        : parseDocument(text, { schema: 'core' }).toJS({ maxAliasCount: 0 });
    if (data && typeof data === 'object' && Object.hasOwn(data, 'rooms')) {
      const findings: string[] = [];
      if (!data.org || !data.registration) findings.push('missing-identity');
      if (
        !data.rooms ||
        typeof data.rooms !== 'object' ||
        Array.isArray(data.rooms) ||
        !Object.keys(data.rooms).length
      )
        findings.push('missing-rooms');
      else
        for (const r of Object.values(data.rooms) as {
          level: string;
          encrypted: boolean;
          agents: unknown[];
        }[]) {
          if (!r || !['c1', 'c2', 'c3'].includes(r.level)) findings.push('invalid-classification');
          if (typeof r?.encrypted !== 'boolean' || (r.encrypted && r.level === 'c1'))
            findings.push('encryption-policy');
          if (!Array.isArray(r?.agents) || !r.agents.length || new Set(r.agents).size !== r.agents.length)
            findings.push('invalid-agents');
        }
      return { format, valid: true, rules: profile, findings: [...new Set(findings)] };
    }
  }
  return { format, valid: true, rules: 'not-evaluated' };
}
