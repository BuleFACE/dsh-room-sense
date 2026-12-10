/**
 * 轻量 Prometheus 文本指标。
 *
 * 只做计数与累计值：网关这层的关注点是「进来多少、投出去多少、失败多少」，
 * 延迟分布交给平台自身的 trace，不在这里做 histogram。
 */
export type LabelValues = Record<string, string>;

export class Metrics {
  private readonly counters = new Map<string, { labels: LabelValues; value: number }>();
  private readonly startedAt = Date.now();

  inc(name: string, labels: LabelValues = {}, delta = 1): void {
    const key = `${name}|${serialize(labels)}`;
    const current = this.counters.get(key);
    if (current) {
      current.value += delta;
    } else {
      this.counters.set(key, { labels, value: delta });
    }
  }

  /** 只读快照，测试用。 */
  get(name: string, labels: LabelValues = {}): number {
    return this.counters.get(`${name}|${serialize(labels)}`)?.value ?? 0;
  }

  render(): string {
    const lines: string[] = [];
    lines.push('# HELP gateway_uptime_seconds 进程运行秒数');
    lines.push('# TYPE gateway_uptime_seconds gauge');
    lines.push(`gateway_uptime_seconds ${Math.round((Date.now() - this.startedAt) / 1000)}`);

    const grouped = new Map<string, Array<{ labels: LabelValues; value: number }>>();
    for (const [key, entry] of this.counters) {
      const name = key.slice(0, key.indexOf('|'));
      const list = grouped.get(name) ?? [];
      list.push(entry);
      grouped.set(name, list);
    }

    for (const [name, entries] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`# TYPE ${name} counter`);
      for (const entry of entries) {
        const suffix = Object.keys(entry.labels).length > 0 ? `{${renderLabels(entry.labels)}}` : '';
        lines.push(`${name}${suffix} ${entry.value}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

function serialize(labels: LabelValues): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join(',');
}

function renderLabels(labels: LabelValues): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}="${String(labels[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
    .join(',');
}
