import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const root = process.argv.find((x) => x.startsWith('--docs='))?.slice(7) ?? 'docs/RoomSense-V1.5';
const input = root + '/01-设计基线-V1.5.md';
const out = 'packages/room-sense/TRACEABILITY.md';
const lines = readFileSync(input, 'utf8').split(/\r?\n/);
const cells = (line: string) =>
  line
    .split('|')
    .slice(1, -1)
    .map((x) => x.trim());
const tasks = lines
  .filter((x) => /^\| \d+ \| [IF]-/.test(x))
  .map((x) => {
    const r = cells(x);
    return { id: r[1]!, name: r[2]!, condition: r[4]!, cases: r[5]!.split('、').map((i) => 'A-' + i) };
  });
const cases = lines
  .filter((x) => /^\| A-/.test(x))
  .map((x) => {
    const r = cells(x);
    return { id: r[0]!, name: r[1]!, owner: r[3]! };
  });
assert.equal(tasks.length, 64);
assert.equal(new Set(tasks.map((x) => x.id)).size, 64);
assert.equal(cases.length, 51);
assert.equal(new Set(cases.map((x) => x.id)).size, 51);
const clientPlan = '05-令通独立客户端适配方案.md';
const clientRows = readFileSync(root + '/' + clientPlan, 'utf8')
  .split(/\r?\n/)
  .filter((line) => line.startsWith('| MC-'))
  .map(cells);
assert.equal(clientRows.length, 32);
for (const [i, row] of clientRows.entries()) {
  assert.equal(row.length, 6);
  assert.equal(row[0], 'MC-' + String(i + 1).padStart(2, '0'));
  assert.ok(row[1] === 'P0' || row[1] === 'P1');
  for (const id of row[3]!.split('、'))
    assert.ok(
      tasks.some((t) => t.id === id),
      id,
    );
  for (const id of row[4]!.split('、'))
    assert.ok(
      cases.some((c) => c.id === id),
      id,
    );
}
const audit: Record<string, [string, '本地实现' | '部分实现' | '待联试验收', string]> = {
  'I-01': ['inbox', '本地实现', '逐账号合并、补路由及延迟竞争已有三账号模拟证据'],
  'I-02': ['material', '本地实现', '分页、撤回及可见范围有回归'],
  'I-03': ['matrix-client/runner', '本地实现', '普通账号常驻同步与基线静默已模拟，待真实长稳验证'],
  'I-03b-1': [
    'matrix-client/crypto',
    '本地实现',
    'Rust SDK 加密 SQLite 恢复、指纹校验和禁止重建已验证，待现场介质验收',
  ],
  'I-03b-2': ['matrix-client/api', '部分实现', '固定设备、首次绑定、刷新及同账号换机已接入，待令通联验'],
  'I-03b-3': ['device', '本地实现', '固定分片函数已实现，设备容量另验'],
  'I-03b-4': ['matrix-client/sync', '部分实现', '加密业务经单一同步流接入，迟到密钥可重试，待真实补钥验收'],
  'I-04': ['attention', '本地实现', '提及、任务、领域词及闲聊均有规则'],
  'I-05': ['scoring', '部分实现', '批量回填已实现，待线上评分服务接入'],
  'I-06': ['topics', '部分实现', '支持规则句式，自由对话提取仍有限'],
  'I-07': ['context', '本地实现', '有效版本与旧来源可查询'],
  'I-08': ['topics', '本地实现', '滚动切点保留决议与待办'],
  'I-09': ['material', '本地实现', '触发原话、决议和证据分区裁剪'],
  'I-10': ['material', '部分实现', '明文房间可按基线摘要回查本人引用，待真实权限联验'],
  'I-11': ['governor', '本地实现', '有授权、静默、预算、冷却与配额检查'],
  'I-12': ['governor', '本地实现', '已验证三代理互斥与过期抢占'],
  'I-13': ['matrix-client/session', '部分实现', '普通账号输入状态、已读、表态已模拟，待加密路径与展示联验'],
  'I-14': ['operations', '本地实现', '可按回执认领、更新及取消'],
  'I-15': ['matrix-client/policy', '本地实现', '明文试点按成员、策略和逐账号可见证据授权，状态不符冻结'],
  'I-16': ['runtime', '本地实现', '本地限制与跨执行计量已实现，真实计数另验'],
  'I-17': ['service', '部分实现', '平台适配已接线，错误及动作契约待确认'],
  'I-18': ['admin', '本地实现', '已有本地看板、控制和审计接口'],
  'I-19': ['worker', '待联试验收', '已有单房模拟，待实际平台恢复验证'],
  'I-20': ['scoring', '部分实现', '已有校准逻辑，缺真实样本和阈值报告'],
  'I-21': ['planner', '待联试验收', '本地并发通过，待多房真实身份联试'],
  'I-22': ['matrix-client/crypto', '部分实现', '已接入单房加密收发和本地 SDK 容量演练，待令通设备信任及补钥'],
  'I-23': ['config', '部分实现', '支持传统与 v12 ID，转密冻结已模拟，待动态授权联验'],
  'I-47': ['main', '本地实现', '工作区构建与旧套件可执行'],
  'I-48': ['main', '本地实现', '接入模式独立校验，Client 支持观察和显式单房试点'],
  'I-49': [
    'infra',
    '本地实现',
    '临时 PostgreSQL 17 空库重放、JetStream 去重、确认与越权拒绝通过，待目标机复验',
  ],
  'I-50': ['gateway-tests', '本地实现', '归档 28 个旧测试文件摘要并校验'],
  'I-51': ['matrix-client/session', '本地实现', '游标同事务提交、回滚重放与缺口补偿已模拟，待现场断电验证'],
  'I-52': ['outbox', '本地实现', '发件箱退避和死信回放已实现'],
  'I-53': ['matrix-client/sync', '本地实现', '私聊增员冻结、版本复核、根消息校验及引用回退清理已模拟'],
  'I-54': ['planner', '本地实现', '合并窗口有上限，保留同桶消息顺序'],
  'I-55': ['inbox', '本地实现', '排队可重建，执行中校验撤回与修订'],
  'I-56': ['consumer', '本地实现', '逐账号可见评分、精确提及和机器人回声过滤已模拟'],
  'I-57': ['main', '部分实现', '已有业务消费互斥，待同步设备所有者代次验证'],
  'I-58': ['runtime', '本地实现', '作用域、代次与失效更新有回归'],
  'I-59': ['runtime', '本地实现', '并发去重和未知回执核对有回归'],
  'I-60': ['adapters', '部分实现', '快照与增量已适配，待跨 Pod 实测'],
  'I-61': ['runtime', '部分实现', '本地拦截已实现，待真实停止回执'],
  'I-62': ['adapters', '部分实现', '已区分控制字段和正文，待平台契约签收'],
  'I-63': ['worker', '本地实现', '分段、延时与稳定事务号有回归'],
  'I-64': ['runtime', '本地实现', '等待、到期和用户补充取消有回归'],
  'I-65': ['matrix-client/session', '部分实现', '多账号明文路由及专用加密设备出站已接入，待现场联验'],
  'I-66': ['worker', '部分实现', '同设备同步回声可核账，未决回执阻断换机，待现场故障演练'],
  'I-67': ['deploy', '部分实现', '独立 Compose、离线导入及回退脚本已提供，待 ARM64 实机验证'],
  'I-68': ['admin', '部分实现', '已接入脱敏状态变更通知，待运维接收端验证'],
  'I-69': ['drill', '待联试验收', '本地重启核账通过，待真实切换与回退'],
  'I-70': ['trace', '待联试验收', '证据已关联，待正式签收'],
  'F-01': ['inbox', '本地实现', '已登记有序附件引用'],
  'F-02': ['inbox', '本地实现', '哈希、期限及撤回引用已实现'],
  'F-03': ['material', '本地实现', '支持引用、文件名、完整文件 ID 及唯一短 ID，歧义拒绝'],
  'F-04': ['media', '部分实现', '下载和校验已实现，待真实设备解密'],
  'F-05': ['evidence', '部分实现', '已校验可见范围和常见敏感模式，待真实授权及样本复核'],
  'F-06': ['material', '本地实现', '分块解码、行号与证据脱敏有回归'],
  'F-07': ['evidence', '本地实现', '大日志错误窗口和原始行号有回归'],
  'F-08': ['inspect', '本地实现', '受限解析和版本规则已实现'],
  'F-10': ['material', '本地实现', '来源、版本、裁剪及证据预算有回归'],
  'F-11': ['evidence', '部分实现', '本地文件动作已校验，待平台终态契约验证'],
  'F-12': ['evidence', '本地实现', '文件名、编码、大小与摘要有回归'],
  'F-13': ['media', '部分实现', '已接入加密上传和交付，待真实媒体恢复验证'],
  'F-15': ['simulation', '待联试验收', '三类合成样例已具备，待真实文件端到端验收'],
};
assert.deepEqual(Object.keys(audit).sort(), tasks.map((t) => t.id).sort());
const summary = ['本地实现', '部分实现', '待联试验收']
  .map((k) => k + ' ' + Object.values(audit).filter((x) => x[1] === k).length + ' 项')
  .join('，');
const evidence: Record<string, string> = {
  '01': 'stage9|A-01 replays|十名成员百条闲聊，无执行和发言',
  '02': 'scenario|谁来验证|补麒麟镜像原句回放',
  '03': 'stage9|A-03 holds|三代理并发争用，两条拒绝审计',
  '04': 'service|cooldown|冷却窗口',
  '05': 'stage8|quiet_window|输入和静默保护',
  '06': 'stage9|A-06 A-07|三条当前决策，组包耗时低于两秒',
  '07': 'stage9|A-06 A-07|PGlite 快照重载后验证任务卡与组包耗时，计时从数据库就绪开始',
  '08': 'stage8|recognizes resolved|断档提示',
  '09': 'stage8|A-09|缺任务卡拦截',
  '10': 'release|meters %s|补真实远端确认和用户说明',
  '11': 'stage8|charges cumulative|显式请求和预算降级',
  '12': 'stage11|MC-16 grants|补真实房间可见性及权限变化记录',
  '13': 'service|A-06/13|决策版本来源',
  '14': 'release|governor unavailable|治理不可用时无发送',
  '15': 'stage11|MC-22 deduplicates|补真实三账号同步及可见性联验',
  '16': 'consumer|A-27|补真实 JetStream ACL',
  '17': 'crypto-drill|A-17|补目标机独立设备容量、会话数和 CPU 实测',
  '18': 'stage8|stores only device|补真实同步及补钥',
  '19': 'crypto-drill|A-19|补真实十设备错峰上线及握手耗时',
  '20': 'stage8|recognizes resolved|补加密入室前历史验证',
  '21': 'consumer|binds a named|补五类主体与 TTL',
  '22': 'stage8|routes Matrix interactions|补加密 reaction 和客户端展示',
  '22b': 'stage12|MC-24 MC-31|补现场转密和上传拦截，模型与分段停发见 MC-17',
  '23': 'stage10|MC-03 MC-04|补真实账号和内网证书验证',
  '24': 'stage10|MC-05 restores|补真实设备恢复及双进程争抢，另见 MC-12',
  '25': 'stage11|MC-14 accepts|补真实邀请、移除及成员变更记录，另见 MC-15',
  '26': 'stage11|MC-21 emits|补普通账号展示及可信设备解密',
  '27': 'consumer|A-27|补服务端密级权限和告警',
  '28': 'stage9|A-28 reuses|补真实桥接进程空闲恢复，当前模拟时钟验证会话复用',
  '29': 'stage8|restarts a trimmed|补真实引擎裁剪',
  '30': 'stage10|MC-07 rolls|补真实断电与服务重启，另见 MC-08、MC-10',
  '31': 'consumer|A-31 redelivery|补实际总线重连',
  '32': 'stage9|A-32 coalesces|500 毫秒间隔、附件顺序、排队撤回及跨发送者隔离，编辑见阶段八',
  '33': 'service|A-33|双通道乱序和墓碑',
  '34': 'stage11|MC-20 adds|补令通实际线程展示及私聊验证，另见 MC-18、MC-19',
  '35': 'stage12|MC-27 binds|补真实平台请求归属及取消确认',
  '36': 'drill|dumpDataDir|补跨 Pod 断点续读',
  '37': 'service|A-06/13|补模型窗口及工具计数证明',
  '38': 'stage8|asks for a unique|同名澄清和精确引用',
  '39': 'stage9|A-39 preserves|十万行日志脱敏、证据行号和注入隔离',
  '40': 'features|checks %s|配置语法与定位',
  '41': 'phases|A-41 revoking|补真实撤权及历史封存',
  '42': 'stage12-crypto|MC-25 MC-26|补真实令通加密附件双向读写',
  '43': 'evidence|A-43/44|补平台终态和动作契约',
  '44': 'stage12|MC-24 MC-31|补真实媒体服务故障恢复',
  '45': 'release|BUG-04|另见阶段七与八的分段和追问取消测试',
  '46': 'runtime|A-46|补真实远端停止凭据',
  '47': 'stage9|A-47 fences|过期抢占与落卡事务回滚，另见 phases.spec.ts 丢回执重试',
  '48': 'stage8|admin control|补混合回放及真实 L2 比率',
  '49': 'drill|dumpDataDir|补空库首次同步、停发与真实设备恢复',
  '50': 'stage12-release|MC-30 verifies|补实际 ARM64 容器镜像与部署回退，归档和 Compose 结构已验证',
};
function code(s: string) {
  const path =
    s === 'gateway-tests'
      ? 'gateway-tests.sha256'
      : s === 'deploy'
        ? '../../deploy/client.compose.yaml'
        : s === 'schema'
          ? 'src/schema.sql'
          : ['drill', 'trace', 'simulation'].includes(s)
            ? s + '.ts'
            : 'src/' + s + '.ts';
  readFileSync('packages/room-sense/' + path);
  return '[' + s + '](' + path + ')';
}
const a = (id: string) => '[' + id + '](#' + id.toLowerCase() + ')';
const entries = cases.map((c) => {
  const key = c.id.slice(2);
  const [name, needle, note] = evidence[key]!.split('|');
  const mapped = tasks.filter((t) => t.cases.includes(c.id)).map((t) => t.id);
  const links = mapped.length ? mapped.map(a).join('、') : c.owner;
  let ref = '无专项证据';
  if (name !== '-') {
    const path = ['bench', 'drill', 'scenario', 'crypto-drill'].includes(name!) ? name + '.ts' : 'test/' + name + '.spec.ts';
    const n = readFileSync('packages/room-sense/' + path, 'utf8')
      .split(/\r?\n/)
      .findIndex((l) => l.includes(needle!));
    assert.ok(n >= 0, c.id + ' missing evidence ' + needle);
    ref = '[' + name + ' L' + (n + 1) + '](' + path + '#L' + (n + 1) + ')';
  }
  const state = name === '-' ? '待实测' : note!.startsWith('补') ? '部分覆盖' : '本地证据';
  return (
    '| <a id="' +
    c.id.toLowerCase() +
    '"></a>' +
    c.id +
    ' | ' +
    c.name +
    ' | ' +
    links +
    ' | ' +
    state +
    ' | ' +
    ref +
    ' | ' +
    note +
    ' |'
  );
});
const tasksRows = tasks.map((t) => {
  const [source, status, note] = audit[t.id]!;
  for (const id of t.cases)
    assert.ok(
      cases.some((c) => c.id === id),
      id,
    );
  return (
    '| <a id="' +
    t.id.toLowerCase() +
    '"></a>' +
    t.id +
    ' | ' +
    t.name +
    ' | ' +
    t.condition +
    ' | ' +
    code(source) +
    ' | ' +
    status +
    ' | ' +
    note +
    ' | ' +
    t.cases.map(a).join('、') +
    ' |'
  );
});
const result = [
  '# RoomSense V1.5 功能与验收追踪矩阵',
  '',
  '来源为[设计基线](../../docs/RoomSense-V1.5/01-设计基线-V1.5.md)第十一、十四章，按[首次部署方案](../../docs/RoomSense-V1.5/04-首次上线阻断闭合方案.md)核对 A-49。使用 npm run trace 重新生成，npm run trace -- --check 校验。',
  '',
  '按[令通独立客户端适配方案](../../docs/RoomSense-V1.5/05-令通独立客户端适配方案.md)核对普通账号路径。原 AS 测试只证明可复用组件。本地证据不等于真实令通签收。当前保留 64 项功能和 51 条用例，32 个 MC 子任务按原编号关联。',
  '',
  '## 功能清单',
  '',
  summary +
    '。按编号人工核查主实现和剩余工作。已具备本地核心路径的列为本地实现，缺少接口、实现或环境验证的列为部分实现，交付目标本身是联试或签收的单列。此分级与下方用例证据分别统计。',
  '',
  '| 编号 | 功能 | 完成条件 | 代码或交付物 | 开发状态 | 审计说明 | 重点用例 |',
  '|---|---|---|---|---|---|---|',
  ...tasksRows,
  '',
  '## 验收清单',
  '',
  '| 编号 | 场景 | 关联任务或归属 | 覆盖情况 | 证据入口 | 核对事项 |',
  '|---|---|---|---|---|---|',
  ...entries,
  '',
  '## 令通接入子任务',
  '',
  'MC-01 至 MC-12 见[第十阶段测试](test/stage10.spec.ts)，MC-13 至 MC-22 见[第十一阶段测试](test/stage11.spec.ts)。MC-23 至 MC-32 见[客户端测试](test/stage12.spec.ts)、[SDK 测试](test/stage12-crypto.spec.ts)、[基础设施演练](infra-drill.ts)和[交付测试](test/stage12-release.spec.ts)。第十三阶段见[生产路径专项测试](test/stage13.spec.ts)和[容量演练](crypto-drill.ts)。真实令通、平台和 ARM64 现场验收尚未签收。',
  '',
  '| 子任务 | 优先级 | 名称 | 功能包 | 验收用例 |',
  '|---|---|---|---|---|',
  ...clientRows.map(([id, priority, title, ids, checks]) =>
    ['', id, priority, title, ids!.split('、').map(a).join('、'), checks!.split('、').map(a).join('、'), '']
      .join(' | ')
      .trim(),
  ),
  '',
].join('\n');
if (process.argv.includes('--check'))
  assert.equal(readFileSync(out, 'utf8').replaceAll('\r\n', '\n'), result);
else writeFileSync(out, result);
console.log(
  '64 项功能，51 个验收编号，32 个客户端子任务，' +
    entries.filter((x) => x.includes('无专项证据')).length +
    ' 项待补专项证据。',
);
