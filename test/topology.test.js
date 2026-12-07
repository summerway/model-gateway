import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../src/dashboard/topology.js', import.meta.url), 'utf8');
function build(data, opts) {
  const context = {};
  runInNewContext(code, context);
  // Convert VM objects to this realm so strict equality compares values.
  return JSON.parse(JSON.stringify(context.MGTopology.build(data, undefined, opts)));
}
const render = (data, helpers = {}) => {
  const context = {};
  runInNewContext(code, context);
  return context.MGTopology.html(data, helpers);
};
const channel = (id, models = ['shared-model'], monitor = false) => ({ id, name: id, models, monitor });
const edgeOf = (graph, a, b, type = 'call') => graph.edges.find((e) => e.a === a && e.b === b && e.type === type);

test('third device win-pc renders its own region with its device name', () => {
  const data = {
    providers: [channel('claude', ['claude-model'], true)],
    topology: { directConnections: ['mac', 'nas', 'win-pc'].map((device) => ({ app: 'claude-code', device, providerId: 'claude' })) },
  };
  const graph = build(data);
  assert.deepEqual(graph.nodes.filter((n) => n.type === 'source').map((n) => n.device).sort(), ['mac', 'nas', 'win-pc']);
  const html = render(data);
  assert.match(html, /class="tp-region tp-region-win-pc"/);
  assert.match(html, />win-pc<\/text>/);
});

test('topology keeps Mac and NAS instances separate and connects only the keyed instance to the gateway', () => {
  const graph = build({
    agents: [{ app: 'pi-agent', iconKind: 'pi', devices: ['nas'] }],
    keys: [{ app: 'pi-agent', device: 'nas' }],
    providers: [channel('glm'), channel('claude', ['claude-model'], true)],
    topology: { directConnections: [{ app: 'pi-agent', device: 'mac', providerId: 'claude' }] },
  });
  const sources = graph.nodes.filter((n) => n.type === 'source');
  assert.equal(sources.length, 2);
  const nas = sources.find((n) => n.device === 'nas');
  const mac = sources.find((n) => n.device === 'mac');
  assert.notEqual(nas.id, mac.id);
  assert.ok(edgeOf(graph, nas.id, 'gateway'));
  assert.ok(edgeOf(graph, mac.id, 'provider:claude'));
  assert.equal(edgeOf(graph, mac.id, 'gateway'), undefined);
  assert.equal(edgeOf(graph, nas.id, 'provider:claude'), undefined);
});

test('direct-only source needs no key and collection edges remain distinct from invocation edges', () => {
  const graph = build({
    keys: [], agents: [], providers: [channel('claude', ['claude-model'], true)],
    topology: {
      collectors: [{ id: 'mac-sync', label: 'Mac 用量采集' }],
      directConnections: [{ app: 'claude-code', device: 'mac', providerId: 'claude', collectorId: 'mac-sync' }],
    },
  });
  const source = graph.nodes.find((n) => n.type === 'source');
  const collector = graph.nodes.find((n) => n.type === 'collector');
  assert.equal(source.app, 'claude-code');
  assert.ok(edgeOf(graph, source.id, 'provider:claude'));
  assert.ok(edgeOf(graph, source.id, collector.id, 'collect'));
  assert.ok(graph.edges.some((e) => e.a === collector.id && e.type === 'collect'));
  assert.equal(edgeOf(graph, source.id, 'gateway'), undefined);
  assert.equal(edgeOf(graph, source.id, collector.id), undefined);
  assert.equal(graph.edges.some((e) => e.a === collector.id && e.type === 'call'), false);
});

test('direct simulation forks invocation and collection from the same source', () => {
  const graph = build({
    providers: [channel('claude', ['claude-model'], true)],
    topology: {
      collectors: [{ id: 'sync', label: '采集器' }],
      directConnections: [{ app: 'claude-code', device: 'nas', providerId: 'claude', collectorId: 'sync' }],
    },
  });
  const source = graph.nodes.find(n => n.type === 'source');
  const scene = graph.routes.find(r => r.nodes.includes(source.id));
  assert.equal(scene.branches.length, 2);
  const [invocation, collection] = scene.branches;
  assert.equal(invocation.nodes[0], source.id);
  assert.equal(collection.nodes[0], source.id);
  assert.equal(invocation.nodes.includes('gateway'), false);
  assert.equal(collection.nodes.at(-1), 'gateway');
  assert.ok(invocation.edges.every(id => graph.edges.find(e => e.id === id).type === 'call'));
  assert.ok(collection.edges.every(id => graph.edges.find(e => e.id === id).type === 'collect'));
});

test('abstract app group connects once and retains its individual app members', () => {
  const graph = build({
    keys: [{ app: 'kb-service' }, { app: 'karakeep' }, { app: 'unassigned' }],
    providers: [channel('glm')],
    topology: { appGroups: [{ id: 'knowledge', label: '知识应用', icon: 'knowledge', apps: ['kb-service', 'karakeep'] }] },
  });
  const group = graph.nodes.find((n) => n.type === 'group' && n.label === '知识应用');
  assert.deepEqual(group.members, ['kb-service', 'karakeep']);
  assert.equal(graph.edges.filter((e) => e.a === group.id && e.b === 'gateway').length, 1);
  // 未归类的 key 不再落「其他应用」：没有分组就不上拓扑。
  assert.equal(graph.nodes.filter((n) => n.type === 'group').length, 1);
  assert.equal(graph.nodes.some((n) => n.app === 'unassigned'), false);
  assert.equal(graph.nodes.some((n) => n.type === 'source' && ['kb-service', 'karakeep'].includes(n.app)), false);
});

test('identical model names in different channels remain distinct and each route ends at its own model', () => {
  const graph = build({ keys: [{ app: 'service' }], providers: [channel('primary'), channel('backup')], topology: { appGroups: [{ id: 'apps', label: '应用', icon: 'business', apps: ['service'] }] } });
  const models = graph.nodes.filter((n) => n.type === 'model');
  assert.equal(models.length, 2);
  assert.notEqual(models[0].id, models[1].id);
  for (const model of models) {
    const ownProvider = `provider:${model.providerId}`;
    assert.ok(edgeOf(graph, ownProvider, model.id));
    const incoming = graph.edges.filter((e) => e.b === model.id);
    assert.equal(incoming.length, 1);
    assert.equal(incoming[0].a, ownProvider);
    assert.ok(graph.routes.some((r) => r.nodes.at(-1) === model.id && r.nodes.at(-2) === ownProvider));
  }
});

test('direct Codex observed provider alias points to the existing Codex channel', () => {
  const graph = build({
    providers: [channel('codex', ['gpt-model'])],
    topology: { directConnections: [{ app: 'codex', device: 'mac', providerId: 'codex-local' }] },
  });
  const source = graph.nodes.find((n) => n.type === 'source');
  assert.ok(edgeOf(graph, source.id, 'provider:codex'));
  assert.equal(graph.nodes.some((n) => n.id === 'provider:codex-local'), false);
});

test('pseudo direct-connection provider nodes expose top-level icon like real provider nodes', () => {
  // 未配置 gemini 监控位时，直连声明会补一个伪 provider 节点：它必须与真实渠道节点
  // 同构地带顶层 icon 键（渲染层 logo 消费 node.icon / provider 元数据的口径一致）
  const graph = build({
    providers: [{ ...channel('glm'), driver: 'glm' }],
    topology: { directConnections: [{ app: 'antigravity', device: 'mac', providerId: 'gemini' }] },
  });
  const pseudo = graph.nodes.find((n) => n.id === 'provider:gemini');
  assert.ok(pseudo, 'pseudo gemini provider node exists');
  assert.equal(pseudo.icon, 'gemini');
  assert.equal(pseudo.provider.icon, 'gemini');
  const real = graph.nodes.find((n) => n.id === 'provider:glm');
  assert.ok(real, 'real provider node exists');
  assert.equal(real.icon, 'glm', 'real provider nodes carry the top-level icon key');
});

test('declared direct-only subscription remains visible without a separately configured monitoring channel', () => {
  const graph = build({
    providers: [],
    topology: {
      collectors: [{ id: 'sync', label: 'Mac 用量采集' }],
      directConnections: [{ app: 'claude-code', device: 'mac', providerId: 'claude', collectorId: 'sync' }],
    },
  });
  const source = graph.nodes.find((n) => n.type === 'source');
  const provider = graph.nodes.find((n) => n.type === 'provider');
  assert.ok(provider, 'a declared direct destination must not silently disappear');
  assert.ok(edgeOf(graph, source.id, provider.id));
  assert.equal(edgeOf(graph, 'gateway', provider.id), undefined, 'direct-only destination is not routable');
  assert.ok(graph.nodes.some((n) => n.type === 'collector'));
});

function motionApi() {
  const context = {};
  runInNewContext(code, context);
  return context.MGTopology;
}
const motionEdge = (id, a, b, length, start, end) => ({ id, a, b, length, start: { x: start, y: 0 }, end: { x: end, y: 0 } });

test('particle speed stays constant across long edges, node interiors and very short edges', () => {
  const { measureJourney, sampleJourney } = motionApi();
  const journey = measureJourney([
    motionEdge('one', 'source', 'gateway', 100, 0, 100),
    motionEdge('two', 'gateway', 'provider', 300, 140, 440),
    motionEdge('three', 'provider', 'model', 10, 440, 450),
  ]);
  // Includes a 40px transit through the gateway rather than teleporting ports.
  for (const elapsed of [900, 1001, 1100, 1399, 1401, 1450, 4399, 4401, 4467]) {
    const sample = sampleJourney(journey, 100, elapsed);
    assert.ok(Math.abs(sample.traveled - elapsed / 10) < 1e-8, `constant distance/time at ${elapsed}ms`);
  }
  assert.equal(sampleJourney(journey, 100, 1100).segment.kind, 'inside');
  assert.equal(sampleJourney(journey, 100, 1450).segment.id, 'two');
  assert.equal(sampleJourney(journey, 100, 4467).segment.id, 'three');
  const end = sampleJourney(journey, 100, 4500);
  assert.equal(end.done, true);
  assert.equal(end.traveled, 450);
  assert.deepEqual(Array.from(end.arrivals), ['gateway', 'provider', 'model']);
});

test('sampling a delayed frame preserves overshoot and records every crossed node', () => {
  const { measureJourney, sampleJourney } = motionApi();
  const journey = measureJourney([
    motionEdge('a', 'source', 'gateway', 200, 0, 200),
    motionEdge('b', 'gateway', 'provider', 5, 200, 205),
    motionEdge('c', 'provider', 'model', 100, 205, 305),
  ]);
  const before = sampleJourney(journey, 200, 990);
  const after = sampleJourney(journey, 200, 1040);
  assert.equal(before.segment.id, 'a');
  assert.equal(after.segment.id, 'c');
  assert.equal(after.distance, 3);
  assert.equal(after.traveled - before.traveled, 10);
  assert.deepEqual(Array.from(after.arrivals), ['gateway', 'provider']);
});

test('parallel direct and collection branches both advance at the same emission time', () => {
  const { measureScene, sampleJourney, measureJourney } = motionApi();
  const edges = new Map([
    ['direct', motionEdge('direct', 'source', 'official', 200, 0, 200)],
    ['collect', motionEdge('collect', 'source', 'collector', 50, 0, 50)],
    ['report', motionEdge('report', 'collector', 'gateway', 100, 50, 150)],
  ]);
  const route = { branches: [{ edges: ['direct'] }, { edges: ['collect', 'report'] }] };
  const [call, observed] = measureScene(route, edges);
  const firstCall = sampleJourney(call, 100, 200);
  const firstObserved = sampleJourney(observed, 100, 200);
  assert.equal(firstCall.distance, 20);
  assert.equal(firstObserved.distance, 20);
  assert.equal(firstCall.segment.id, 'direct');
  assert.equal(firstObserved.segment.id, 'collect');
  assert.equal(sampleJourney(observed, 100, 600).segment.id, 'report');
  assert.equal(sampleJourney(call, 100, 600).segment.id, 'direct');
  assert.throws(() => measureJourney([edges.get('direct'), edges.get('collect')]), /Parallel/,
    'flattening branches into a misleading sequential journey must fail');
});

test('three-ball application streams preserve send order with random spacing and scene speed', () => {
  const { makeParticles, measureJourney, sampleJourney } = motionApi();
  const journey = measureJourney([
    motionEdge('a', 'source', 'gateway', 250, 0, 250),
    motionEdge('b', 'gateway', 'model', 350, 280, 630),
  ]);
  for (const random of [() => 0, () => .5, () => 1]) {
    const particles = makeParticles(random);
    assert.equal(particles.length, 3);
    assert.equal(particles[0].delayMs, 0);
    assert.ok(particles[0].delayMs < particles[1].delayMs);
    assert.ok(particles[1].delayMs < particles[2].delayMs);
    assert.equal(new Set(Array.from(particles, p => p.speed)).size, 1);
    for (let elapsed = 0; elapsed < 5500; elapsed += 37) {
      const distances = Array.from(particles, p => elapsed < p.delayMs ? 0 : sampleJourney(journey, p.speed, elapsed - p.delayMs).traveled);
      assert.ok(distances[0] >= distances[1] && distances[1] >= distances[2], 'later emissions never overtake earlier ones');
    }
  }
  assert.notEqual(makeParticles(() => 0)[0].speed, makeParticles(() => 1)[0].speed);
});

test('Claude and Codex direct connections share one collector while preserving their own destinations', () => {
  const graph = build({
    providers: [channel('claude', ['claude-model'], true), channel('codex', ['gpt-model'], true)],
    topology: {
      collectors: [{ id: 'mac-sync', label: 'Mac 用量采集' }],
      directConnections: [
        { app: 'claude-code', device: 'mac', providerId: 'claude', collectorId: 'mac-sync' },
        { app: 'codex', device: 'mac', providerId: 'codex-local', collectorId: 'mac-sync' },
      ],
    },
  });
  assert.equal(graph.nodes.filter(n => n.type === 'collector').length, 1);
  for (const [app, provider] of [['claude-code', 'claude'], ['codex', 'codex']]) {
    const source = graph.nodes.find(n => n.app === app);
    const scene = graph.routes.find(r => r.nodes[0] === source.id);
    assert.equal(scene.branches[0].nodes[1], `provider:${provider}`);
    assert.equal(scene.branches[1].nodes[0], source.id);
    assert.equal(scene.branches[1].nodes[1], 'collector:mac-sync');
    assert.equal(scene.branches[1].nodes.at(-1), 'gateway');
  }
});

test('multi-provider fallback chains render as dashed arcs between model pills, never as routes', () => {
  const chain = [
    { providerId: 'glm-primary', provider: '智谱 1', model: 'glm-5.3-flash' },
    { providerId: 'glm-backup', provider: '智谱 2', model: 'glm-5.3-flash' },
    { providerId: 'deepseek', provider: 'DeepSeek', model: 'deepseek-flash' },
  ];
  const graph = build({
    keys: [{ app: 'pi-agent' }],
    providers: [
      { id: 'glm-primary', name: '智谱 1', models: [{ id: 'glm-5.3-flash', chain }] },
      { id: 'glm-backup', name: '智谱 2', models: [{ id: 'glm-5.3-flash', chain }] },
      { id: 'deepseek', name: 'DeepSeek', models: ['deepseek-flash'] },
    ],
  });
  const pill = (p, m) => JSON.stringify(['model', p, m]);
  const first = edgeOf(graph, pill('glm-primary', 'glm-5.3-flash'), pill('glm-backup', 'glm-5.3-flash'), 'fallback');
  const rewrite = edgeOf(graph, pill('glm-backup', 'glm-5.3-flash'), pill('deepseek', 'deepseek-flash'), 'fallback');
  assert.ok(first, 'primary → backup arc exists');
  assert.ok(rewrite, 'cross-model rewrite arc lands on the mapped pill');
  assert.equal(first.group, 'glm-5.3-flash');
  assert.match(rewrite.label, /改写为 deepseek-flash/);
  // Both endpoints know their fallback group so selection can light the chain.
  const node = graph.nodes.find((n) => n.id === pill('deepseek', 'deepseek-flash'));
  assert.deepEqual(node.fallbackOf, ['glm-5.3-flash']);
  // Fallback arcs are config illustration only — no simulated traffic rides them.
  assert.ok(graph.routes.every((r) => r.edges.every((id) => !id.includes('"fallback"'))));
});

test('routable monitor seat (dashscope embeddings) connects through the gateway; plain monitor does not', () => {
  const graph = build({
    keys: [{ app: 'kb-service' }],
    providers: [
      channel('glm'),
      { id: 'dashscope', name: '阿里云百炼', monitor: true, routable: true, models: ['text-embedding-v4'] },
      channel('claude', ['claude-opus-5-5'], true),
    ],
    topology: { appGroups: [{ id: 'knowledge', label: '知识', icon: 'knowledge', apps: ['kb-service'] }] },
  });
  assert.ok(edgeOf(graph, 'gateway', 'provider:dashscope'), 'embeddings seat gets a gateway edge');
  assert.ok(graph.routes.some(r => r.nodes.at(-1) === JSON.stringify(['model', 'dashscope', 'text-embedding-v4'])));
  assert.equal(edgeOf(graph, 'gateway', 'provider:claude'), undefined, 'claude monitor seat stays direct-only');
  assert.ok(graph.routes.every(r => !r.nodes.includes('provider:claude')));
});

test('default card copy stays Chinese', () => {
  const html = render({
    agents: [{ app: 'claude-code', iconKind: 'claudecode', devices: ['mac'] }],
    keys: [{ app: 'claude-code', device: 'mac' }],
    providers: [channel('glm')],
  });
  assert.ok(html.includes('链路拓扑'));
  assert.ok(html.includes('多源并发'));
  assert.ok(html.includes('模拟演示'));
});

test('helpers.labels overrides copy per key while untouched keys keep their defaults', () => {
  const html = render({
    agents: [{ app: 'claude-code', iconKind: 'claudecode', devices: ['mac'] }],
    keys: [{ app: 'claude-code', device: 'mac' }],
    providers: [channel('glm')],
  }, { labels: { title: 'Routing', modes: { multi: ['Concurrent', 'tip'] }, device: { mac: 'Laptop' } } });
  assert.ok(html.includes('Routing'));
  assert.ok(html.includes('Concurrent'));
  assert.ok(html.includes('Laptop'));
  assert.ok(!html.includes('链路拓扑'), 'overridden title replaces the default');
  assert.ok(html.includes('单源串行'), 'the untouched serial mode keeps its default copy');
});

test('chain members get per-chain coloring: pill, dots, arc marker and legend chips', () => {
  const html = render({
    keys: [{ app: 'kb-service' }],
    providers: [
      { id: 'glm-primary', name: '智谱 1', models: [{ id: 'glm-5.3', chain: [{ providerId: 'glm-primary', model: 'glm-5.3' }, { providerId: 'glm-backup', model: 'glm-5.3' }, { providerId: 'deepseek', model: 'deepseek-flash' }] }, { id: 'glm-5.3-flash', chain: [{ providerId: 'glm-primary', model: 'glm-5.3-flash' }, { providerId: 'glm-backup', model: 'glm-5.3-flash' }, { providerId: 'deepseek', model: 'deepseek-flash' }] }] },
      { id: 'glm-backup', name: '智谱 2', models: [{ id: 'glm-5.3', chain: [] }, { id: 'glm-5.3-flash', chain: [] }] },
      { id: 'deepseek', name: 'DeepSeek', models: ['deepseek-flash'] },
    ],
    topology: { appGroups: [{ id: 'knowledge', label: '知识', icon: 'knowledge', apps: ['kb-service'] }] },
  }, { model: m => m });
  // 两条链 → 两个图例芯片 + 两个专属色箭头 marker
  assert.equal((html.match(/class="tp-chain-chip"/g) ?? []).length, 2);
  assert.ok(html.includes('id="tp-fb-arrow-0"') && html.includes('id="tp-fb-arrow-1"'));
  // 两条链在 deepseek-flash 胶囊汇聚 → 双圆点；其余单链胶囊一个圆点
  const twoDots = html.match(/tp-chain-dots[^>]*><circle[^>]*><circle/);
  assert.ok(twoDots, 'a multi-chain pill carries two dots');
  // 弧线带链色变量
  assert.ok((html.match(/tp-fallback" style="--tp-chain:#/g) ?? []).length >= 3);
  // hover 说明标注链成员身份
  assert.ok(html.includes('fallback 链 '));
});

test('mount restores the scroll position saved by stop() across rerender (cleanup self-zeroing)', () => {
  // M1（PR #15 评审发现，移植）：render() 顺序 = stop()（旧 DOM 还在树上，此时
  // 保存滚动位置才有效）→ innerHTML 替换 → mount 首行旧 cleanup 二次执行 ——
  // 不自清零时旧闭包在脱离文档节点上重读 scrollLeft（恒 0）覆盖已保存值，
  // 移动端选节点/自动刷新后横滚跳回最左。detached 元素 scrollLeft 读数恒 0
  // 是浏览器语义，stub 忠实建模。突变验证：还原旧裸 cleanup() 形态 → 本测试红。
  const makeEl = () => ({
    _scrollLeft: 0, attached: true, dataset: {},
    get scrollLeft() { return this.attached ? this._scrollLeft : 0; },
    set scrollLeft(v) { this._scrollLeft = v; },
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
  });
  const generation = () => {
    const card = makeEl(), scroll = makeEl(), svg = makeEl();
    card.querySelector = sel => ({ '.tp-scroll': scroll, '.tp-svg': svg }[sel] ?? null);
    const document = {
      querySelector: sel => (sel === '.tp-card' && card.attached ? card : null),
      querySelectorAll: () => [], addEventListener() {}, removeEventListener() {},
    };
    return { document, scroll, detach: () => { card.attached = scroll.attached = svg.attached = false; } };
  };
  const context = {
    document: null, // 每个 DOM 世代注入后由 mount 现场读取
    IntersectionObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout: () => {},
  };
  runInNewContext(code, context);
  const api = context.MGTopology;
  const data = {
    keys: [{ app: 'kb-service' }],
    providers: [channel('glm')],
    topology: { appGroups: [{ id: 'knowledge', label: '知识', icon: 'knowledge', apps: ['kb-service'] }] },
  };
  // 世代 1：首次 mount；rAF stub 不推进动画循环
  const gen1 = generation();
  context.document = gen1.document;
  api.mount(data, () => {});
  gen1.scroll.scrollLeft = 400; // 移动端用户横滚
  api.stop();
  gen1.detach();
  const gen2 = generation();
  context.document = gen2.document;
  api.mount(data, () => {});
  assert.equal(gen2.scroll.scrollLeft, 400, 'mount restores the scroll position saved by stop()');
  // 连续两次 rerender（选节点后再取消）位置同样保持
  gen2.scroll.scrollLeft = 400;
  api.stop();
  gen2.detach();
  const gen3 = generation();
  context.document = gen3.document;
  api.mount(data, () => {});
  assert.equal(gen3.scroll.scrollLeft, 400, 'second rerender keeps the scroll position too');
});

// MG73：渠道/伪渠道节点携带驱动元数据（icon 优先，回退 driver / type）
test('provider nodes carry the driver icon key (icon > driver > type); pseudo direct-connection providers too', () => {
  const graph = build({
    providers: [
      { ...channel('glm'), driver: 'glm' },
      { ...channel('openai-x'), driver: 'openai', type: 'openai' },
      { ...channel('override'), driver: 'openai', type: 'openai', icon: 'deepseek' },
      { ...channel('legacy'), type: 'dashscope' }, // 旧形状（无 driver）：回退 type
    ],
    topology: { directConnections: [{ app: 'claude-code', device: 'mac', providerId: 'gemini' }] },
  });
  const byLabel = Object.fromEntries(graph.nodes.filter((n) => n.type === 'provider').map((n) => [n.label, n]));
  assert.equal(byLabel['glm'].icon, 'glm');
  assert.equal(byLabel['openai-x'].icon, 'openai');
  assert.equal(byLabel['override'].icon, 'deepseek', '显式 icon 覆盖 driver');
  assert.equal(byLabel['legacy'].icon, 'dashscope');
  // 直连伪 provider（订阅监控位，不在 providers 列表）：合成时补 icon/driver，渲染层无需特判 id
  const pseudo = graph.nodes.find((n) => n.id === 'provider:gemini');
  assert.equal(pseudo.provider.icon, 'gemini');
  assert.equal(pseudo.provider.driver, 'gemini');
});

// ── MG87：双视图活跃拓扑（近期活跃默认 / 全部配置），frozen 端点与闲置模型按窗口真实流量过滤 ──
const dualViewData = () => ({
  agents: [
    { app: 'pi-agent', iconKind: 'pi', devices: ['mac'] },
    { app: 'claude-code', iconKind: 'claudecode', devices: ['mac'], frozen: true },
  ],
  keys: [{ app: 'pi-agent', device: 'mac' }, { app: 'claude-code', device: 'mac' }],
  providers: [
    { id: 'glm', name: '智谱', models: ['glm-5.3', 'glm-5.4'] },
    { id: 'claude', name: 'Claude', monitor: true, models: [] },
  ],
  topology: {
    collectors: [{ id: 'mac-sync', label: 'Mac 用量采集' }],
    directConnections: [{ app: 'claude-code', device: 'mac', providerId: 'claude', collectorId: 'mac-sync' }],
  },
  topologyActivity: {
    windowDays: 3,
    edges: [
      { client: 'pi-agent', device: 'mac', kind: 'served', providerId: 'glm', requests: 6, tokens: 1200, lastActiveDay: '2026-12-06' },
      { client: 'misc-cli', device: 'nas', kind: 'served', providerId: 'glm', requests: 2, tokens: 300, lastActiveDay: '2026-12-05' },
    ],
    modelsByProvider: { glm: [{ model: 'glm-5.3', requests: 8, tokens: 1500, lastActiveDay: '2026-12-06' }] },
  },
});

test('MG87: topologyActivity 在场时默认 active 视图 — 隐藏闲置模型与零流量 frozen 端点', () => {
  const graph = build(dualViewData());
  assert.equal(graph.meta.view, 'active');
  assert.equal(graph.meta.windowDays, 3);
  assert.equal(graph.meta.empty, false);
  // glm-5.4 窗口内无用量 → 隐藏；glm-5.3 在用 → 保留
  assert.ok(graph.nodes.some((n) => n.type === 'model' && n.label === 'glm-5.3'));
  assert.equal(graph.nodes.some((n) => n.type === 'model' && n.label === 'glm-5.4'), false);
  // frozen 且 3 天零流量：claude-code 端点、Claude 监控位与采集器全部隐藏
  assert.equal(graph.nodes.some((n) => n.app === 'claude-code'), false);
  assert.equal(graph.nodes.some((n) => n.id === 'provider:claude'), false);
  assert.equal(graph.nodes.some((n) => n.type === 'collector'), false);
  // 有真实流量的来源照常：pi-agent（有 key）→ 网关 → glm；misc-cli（无 key）按活跃流量补位
  const pi = graph.nodes.find((n) => n.type === 'source' && n.app === 'pi-agent');
  const misc = graph.nodes.find((n) => n.type === 'source' && n.app === 'misc-cli');
  assert.ok(pi && misc);
  assert.ok(edgeOf(graph, pi.id, 'gateway'));
  assert.ok(edgeOf(graph, misc.id, 'gateway'));
  assert.ok(edgeOf(graph, 'gateway', 'provider:glm'));
  // 闲置直连声明（claude-code → claude）不产生任何直连边
  assert.equal(graph.edges.some((e) => e.b === 'provider:claude'), false);
});

test('F-21: 动态监控位（availableModels 在场）active 视图直接按观测模型渲染，不与今日目录求交', () => {
  const data = {
    providers: [
      // p.models 是今日动态 CLI 目录（gemini 监控位），非静态白名单
      { id: 'gemini', name: 'Gemini', monitor: true, availableModels: { status: 'fresh', models: ['model-b'] }, models: ['model-b'] },
    ],
    topologyActivity: {
      windowDays: 3,
      edges: [],
      modelsByProvider: { gemini: [{ model: 'model-a', requests: 3, tokens: 100, lastActiveDay: '2026-12-06' }] },
    },
  };
  const graph = build(data);
  assert.equal(graph.meta.view, 'active');
  assert.ok(graph.nodes.some((n) => n.type === 'model' && n.label === 'model-a' && n.providerId === 'gemini'),
    '昨日真实观测过的 model-a 不被今日目录藏掉');
  assert.equal(graph.nodes.some((n) => n.type === 'model' && n.label === 'model-b'), false,
    '窗口内未观测的 model-b 不渲染');
});

test('MG87: 未归类的活跃 key（hindsight）按绑定设备落 mac-mini 泳道', () => {
  const data = {
    keys: [{ app: 'hindsight', device: 'mac-mini' }],
    providers: [channel('glm')],
    topology: { appGroups: [{ id: 'knowledge', label: '知识应用', icon: 'knowledge', apps: ['kb-service'] }] },
    topologyActivity: {
      windowDays: 3,
      edges: [{ client: 'hindsight', device: 'mac-mini', kind: 'served', providerId: 'glm', requests: 3, tokens: 800, lastActiveDay: '2026-12-06' }],
      modelsByProvider: { glm: [{ model: 'shared-model', requests: 3, tokens: 800, lastActiveDay: '2026-12-06' }] },
    },
  };
  const graph = build(data);
  const src = graph.nodes.find((n) => n.type === 'source' && n.app === 'hindsight');
  assert.ok(src, '未归类的活跃 key 获得 source 节点');
  assert.equal(src.device, 'mac-mini');
  assert.ok(edgeOf(graph, src.id, 'gateway'));
  // 渲染层：mac-mini 泳道在场（无注册表时泳道按设备 id 命名）
  assert.match(render(data), /tp-region-mac-mini/);
  // key 未声明设备时回退用量行设备泳道
  const fallback = build({ ...data, keys: [{ app: 'hindsight' }] });
  assert.equal(fallback.nodes.find((n) => n.type === 'source').device, 'mac-mini');
});

test('MG87: view all 恢复全部配置拓扑 — 与无 topologyActivity 的旧调用逐字节一致', () => {
  const data = dualViewData();
  const all = build(data, { view: 'all' });
  assert.equal(all.meta.view, 'all');
  assert.ok(all.nodes.some((n) => n.type === 'model' && n.label === 'glm-5.4'), '闲置模型恢复可见');
  assert.ok(all.nodes.some((n) => n.id === 'provider:claude'), 'Claude 监控位恢复可见');
  const claudeCode = all.nodes.find((n) => n.app === 'claude-code');
  assert.ok(claudeCode, 'frozen 端点在 all 视图完整保留');
  assert.ok(edgeOf(all, claudeCode.id, 'provider:claude'));
  // all 视图 = 既有配置拓扑：节点/边/路由与不带活跃数据的旧调用完全一致（仅 meta 附加）
  const legacy = build({ ...data, topologyActivity: undefined });
  assert.deepEqual(all.nodes, legacy.nodes);
  assert.deepEqual(all.edges, legacy.edges);
  assert.deepEqual(all.routes, legacy.routes);
});

test('MG87: 空活跃窗口渲染空态提示与「查看全部配置」切换（含 mount 无 SVG 容错）', () => {
  const data = {
    agents: [{ app: 'claude-code', iconKind: 'claudecode', devices: ['mac'] }],
    keys: [{ app: 'claude-code', device: 'mac' }],
    providers: [channel('glm')],
    topology: { directConnections: [{ app: 'claude-code', device: 'mac', providerId: 'claude' }] },
    topologyActivity: { windowDays: 3, edges: [], modelsByProvider: {} },
  };
  const graph = build(data);
  assert.equal(graph.meta.empty, true);
  assert.deepEqual(graph.nodes.map((n) => n.type), ['gateway']);
  const html = render(data);
  assert.ok(html.includes('近 3 天暂无活跃流量'));
  assert.ok(html.includes('查看全部配置'));
  assert.ok(html.includes('data-tp-view="all"'));
  // 双视图切换组在场（topologyActivity 存在才渲染）
  assert.ok(html.includes('data-tp-view="active"') && html.includes('近期活跃') && html.includes('全部配置'));
  // 空窗口不画空 SVG；旧调用（无 topologyActivity）不渲染切换组
  assert.ok(!html.includes('class="tp-svg"'));
  assert.ok(!render({ ...data, topologyActivity: undefined }).includes('data-tp-view'));
  // mount 在空态面板（无 .tp-svg）下不得抛错
  const makeEl = () => ({
    _scrollLeft: 0, attached: true, dataset: {},
    get scrollLeft() { return this.attached ? this._scrollLeft : 0; },
    set scrollLeft(v) { this._scrollLeft = v; },
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
  });
  const card = makeEl(), scroll = makeEl();
  card.querySelector = (sel) => ({ '.tp-scroll': scroll, '.tp-svg': null }[sel] ?? null);
  const context = {
    document: { querySelector: () => card, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout: () => {},
  };
  runInNewContext(code, context);
  assert.doesNotThrow(() => context.MGTopology.mount(data, () => {}));
  context.MGTopology.stop();
});

test('MG87: mount 挂接视图切换 — 持久化 localStorage、清选中并 rerender', () => {
  const saved = [], rerenders = [];
  const makeEl = () => ({
    _scrollLeft: 0, dataset: {}, handlers: {},
    get scrollLeft() { return this._scrollLeft; },
    set scrollLeft(v) { this._scrollLeft = v; },
    addEventListener(type, handler) { this.handlers[type] = handler; },
    removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
  });
  const card = makeEl(), scroll = makeEl(), svg = makeEl();
  card.querySelector = (sel) => ({ '.tp-scroll': scroll, '.tp-svg': svg }[sel] ?? null);
  const context = {
    document: { querySelector: () => card, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout: () => {},
    localStorage: { getItem: () => null, setItem: (...args) => saved.push(args) },
  };
  runInNewContext(code, context);
  const data = {
    agents: [{ app: 'pi-agent', iconKind: 'pi', devices: ['mac'] }],
    keys: [{ app: 'pi-agent', device: 'mac' }],
    providers: [channel('glm')],
    topologyActivity: {
      windowDays: 3,
      edges: [{ client: 'pi-agent', device: 'mac', kind: 'served', providerId: 'glm', requests: 6, tokens: 1200, lastActiveDay: '2026-12-06' }],
      modelsByProvider: { glm: [{ model: 'shared-model', requests: 6, tokens: 1200, lastActiveDay: '2026-12-06' }] },
    },
  };
  context.MGTopology.mount(data, () => rerenders.push('rerender'));
  const viewBtn = { dataset: { tpView: 'all' }, closest: (sel) => (sel === '[data-tp-view]' ? viewBtn : null) };
  card.handlers.click({ target: viewBtn });
  assert.deepEqual(saved, [['tp-view', 'all']], '选择持久化到 localStorage');
  assert.deepEqual(rerenders, ['rerender'], '切换视图触发整卡 rerender');
  // 重复点击同一视图是 no-op（不重复持久化/重渲染）
  card.handlers.click({ target: viewBtn });
  assert.deepEqual(saved, [['tp-view', 'all']]);
  assert.deepEqual(rerenders, ['rerender']);
  context.MGTopology.stop();
});

// ── MG87C：Astra 交叉评审回归 F-12/F-13/F-14 ──
test('F-12: active 视图网关路由只含实际发生过的（来源 → 渠道）对，不做笛卡尔积', () => {
  const graph = build({
    keys: [{ app: 'pi-agent', device: 'mac' }, { app: 'kb-service', device: 'nas' }],
    providers: [
      { id: 'glm', name: '智谱', models: ['modelP'] },
      { id: 'deepseek', name: 'DeepSeek', models: ['modelQ'] },
    ],
    topologyActivity: {
      windowDays: 3,
      edges: [
        { client: 'pi-agent', device: 'mac', kind: 'served', providerId: 'glm', requests: 4, tokens: 900, lastActiveDay: '2026-12-06' },
        { client: 'kb-service', device: 'nas', kind: 'served', providerId: 'deepseek', requests: 2, tokens: 300, lastActiveDay: '2026-12-06' },
      ],
      modelsByProvider: {
        glm: [{ model: 'modelP', requests: 4, tokens: 900, lastActiveDay: '2026-12-06' }],
        deepseek: [{ model: 'modelQ', requests: 2, tokens: 300, lastActiveDay: '2026-12-06' }],
      },
    },
  });
  assert.equal(graph.meta.view, 'active');
  const A = JSON.stringify(['source', 'pi-agent', 'mac']);
  const B = JSON.stringify(['source', 'kb-service', 'nas']);
  const modelP = JSON.stringify(['model', 'glm', 'modelP']);
  const modelQ = JSON.stringify(['model', 'deepseek', 'modelQ']);
  const routeOf = (s, m) => graph.routes.find((r) => r.nodes[0] === s && r.nodes.at(-1) === m);
  assert.ok(routeOf(A, modelP), '实际发生过的 A → gateway → P → modelP 在场');
  assert.ok(routeOf(B, modelQ), '实际发生过的 B → gateway → Q → modelQ 在场');
  assert.equal(routeOf(A, modelQ), undefined, '从未发生过的 A → Q 不出现（无笛卡尔积）');
  assert.equal(routeOf(B, modelP), undefined, '从未发生过的 B → P 不出现（无笛卡尔积）');
  assert.equal(graph.routes.filter((r) => r.nodes.at(-1) === modelP).length, 1, 'modelP 只有唯一来源的路由');
  assert.equal(graph.routes.filter((r) => r.nodes.at(-1) === modelQ).length, 1, 'modelQ 只有唯一来源的路由');
  assert.equal(edgeOf(graph, A, 'gateway') && edgeOf(graph, B, 'gateway') ? 1 : 0, 1, '两来源都连网关');
});

test('F-13: 多设备未归类 key 只上活跃设备泳道（macbook 未活跃即隐藏）', () => {
  const graph = build({
    keys: [{ app: 'hindsight', device: 'mac-mini' }, { app: 'hindsight', device: 'macbook' }],
    providers: [channel('glm')],
    topologyActivity: {
      windowDays: 3,
      edges: [{ client: 'hindsight', device: 'mac-mini', kind: 'served', providerId: 'glm', requests: 3, tokens: 800, lastActiveDay: '2026-12-06' }],
      modelsByProvider: { glm: [{ model: 'shared-model', requests: 3, tokens: 800, lastActiveDay: '2026-12-06' }] },
    },
  });
  const devices = graph.nodes.filter((n) => n.type === 'source' && n.app === 'hindsight').map((n) => n.device);
  assert.deepEqual(devices, ['mac-mini'], '只有 mac-mini 泳道出现，未活跃的 macbook 隐藏');
  const macbook = graph.nodes.find((n) => n.type === 'source' && n.device === 'macbook');
  assert.equal(macbook, undefined, 'macbook source 节点不存在');
});

test('F-13: 无 device 声明的 key 多设备流量各自成节点（mac-mini 与 nas 同时在场）', () => {
  const graph = build({
    keys: [{ app: 'tool' }],
    providers: [channel('glm')],
    topologyActivity: {
      windowDays: 3,
      edges: [
        { client: 'tool', device: 'mac-mini', kind: 'served', providerId: 'glm', requests: 1, tokens: 100, lastActiveDay: '2026-12-06' },
        { client: 'tool', device: 'nas', kind: 'served', providerId: 'glm', requests: 2, tokens: 200, lastActiveDay: '2026-12-06' },
      ],
      modelsByProvider: { glm: [{ model: 'shared-model', requests: 3, tokens: 300, lastActiveDay: '2026-12-06' }] },
    },
  });
  const srcs = graph.nodes.filter((n) => n.type === 'source' && n.app === 'tool');
  assert.deepEqual(srcs.map((n) => n.device).sort(), ['mac-mini', 'nas'], '(tool, mac-mini) 与 (tool, nas) 同时在场');
  for (const s of srcs) {
    assert.ok(edgeOf(graph, s.id, 'gateway'), '每个设备实例都连网关');
    assert.ok(graph.routes.some((r) => r.nodes[0] === s.id && r.nodes.at(-1) === JSON.stringify(['model', 'glm', 'shared-model'])), '每个设备实例都有自己的 served 路由');
  }
  // 行无设备时回退：该 app 唯一声明设备的 key → 用 key 的设备
  const fallback = build({
    keys: [{ app: 'tool', device: 'mac-mini' }],
    providers: [channel('glm')],
    topologyActivity: {
      windowDays: 3,
      edges: [{ client: 'tool', kind: 'served', providerId: 'glm', requests: 1, tokens: 100, lastActiveDay: '2026-12-06' }],
      modelsByProvider: { glm: [{ model: 'shared-model', requests: 1, tokens: 100, lastActiveDay: '2026-12-06' }] },
    },
  });
  assert.equal(fallback.nodes.find((n) => n.type === 'source' && n.app === 'tool').device, 'mac-mini', '行无设备 → 唯一声明设备的 key 兼容');
  // 行无设备且多 key 歧义 → unknown 泳道
  const ambiguous = build({
    keys: [{ app: 'tool', device: 'mac-mini' }, { app: 'tool', device: 'nas' }],
    providers: [channel('glm')],
    topologyActivity: {
      windowDays: 3,
      edges: [{ client: 'tool', kind: 'served', providerId: 'glm', requests: 1, tokens: 100, lastActiveDay: '2026-12-06' }],
      modelsByProvider: { glm: [{ model: 'shared-model', requests: 1, tokens: 100, lastActiveDay: '2026-12-06' }] },
    },
  });
  assert.equal(ambiguous.nodes.find((n) => n.type === 'source' && n.app === 'tool').device, 'unknown', '行无设备且多 key 歧义 → unknown');
});

test('F-14: topologyActivity 在场时未归类闲置 key 进 all 视图；旧调用保持原样丢弃', () => {
  const data = {
    keys: [{ app: 'hindsight', device: 'mac-mini' }],
    providers: [channel('glm')],
    topologyActivity: {
      windowDays: 3,
      edges: [{ client: 'other-cli', device: 'nas', kind: 'served', providerId: 'glm', requests: 2, tokens: 400, lastActiveDay: '2026-12-06' }],
      modelsByProvider: { glm: [{ model: 'shared-model', requests: 2, tokens: 400, lastActiveDay: '2026-12-06' }] },
    },
  };
  // all 视图 + topologyActivity 在场：零流量的未归类 key 也可巡检
  const all = build(data, { view: 'all' });
  const idle = all.nodes.find((n) => n.type === 'source' && n.app === 'hindsight');
  assert.ok(idle, '未归类闲置 key 在 all 视图可见');
  assert.equal(idle.device, 'mac-mini');
  assert.ok(edgeOf(all, idle.id, 'gateway'));
  assert.ok(all.routes.some((r) => r.nodes[0] === idle.id && r.nodes.at(-1) === JSON.stringify(['model', 'glm', 'shared-model'])), '闲置 key 有配置模拟路由');
  // active 视图照旧：零流量不上图
  const active = build(data);
  assert.equal(active.nodes.some((n) => n.app === 'hindsight'), false);
  // 旧调用（无 topologyActivity）逐字节保持原 `!g -> continue` 过滤
  const legacy = build({ ...data, topologyActivity: undefined });
  assert.equal(legacy.nodes.some((n) => n.app === 'hindsight'), false, '旧调用未归类 key 静默丢弃');
});
