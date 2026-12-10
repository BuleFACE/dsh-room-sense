import { describe, expect, it } from 'vitest';
import { Metrics } from '../src/metrics.js';

describe('Metrics', () => {
  it('计数与标签分别累计', () => {
    const m = new Metrics();
    m.inc('gateway_turns_published_total');
    m.inc('gateway_turns_published_total');
    m.inc('gateway_runs_total', { result: 'ok' });
    m.inc('gateway_runs_total', { result: 'error' });

    expect(m.get('gateway_turns_published_total')).toBe(2);
    expect(m.get('gateway_runs_total', { result: 'ok' })).toBe(1);
    expect(m.get('gateway_runs_total', { result: 'error' })).toBe(1);
  });

  it('渲染成 Prometheus 文本', () => {
    const m = new Metrics();
    m.inc('gateway_turns_published_total', {}, 3);
    m.inc('gateway_runs_total', { result: 'ok' });

    const text = m.render();
    expect(text).toContain('gateway_turns_published_total 3');
    expect(text).toContain('gateway_runs_total{result="ok"} 1');
    expect(text).toContain('# TYPE gateway_uptime_seconds gauge');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('标签值里的引号被转义', () => {
    const m = new Metrics();
    m.inc('gateway_errors_total', { reason: 'say "hi"' });
    expect(m.render()).toContain('gateway_errors_total{reason="say \\"hi\\""} 1');
  });
});
