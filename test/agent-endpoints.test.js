// agent-endpoints.test.js — distribution.json v2 → 设备 / Agent 注册表（过期保留、v1 拒读、/internal/keys 下发）。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentEndpoints, parseRegistry, keyDeviceMismatches } from '../src/monitor/agent-endpoints.js';
import { createRequestHandler } from '../src/gateway/router.js';
import { EventLog } from '../src/events.js';
import { validateConfig } from '../src/config.js';

// ── MG26：distribution.json v2（agents / devices / endpoints.devices） ──
const DIST_V2 = {
  version: 2,
  agents: {
    'claude-code': { label: 'Claude Code', icon: 'claudecode', detect: ['~/.claude'] },
    pi: { label: 'Pi', icon: 'pi' },
    hermes: { label: 'Hermes' },
  },
  devices: {
    'mac-mini': { label: 'Mac mini', platform: 'mac', match: { uuid: 'U-1' } },
    macbook: { label: 'MacBook', platform: 'mac' },
    nas: { label: 'NAS', platform: 'nas' },
  },
  endpoints: {
    'pi-agent': { agent: 'pi', devices: ['nas'], dir: '/y' },
    'claude-code': { agent: 'claude-code', devices: ['mac-mini', 'macbook'], dir: '~/.claude/skills' },
    'mac-pi': { agent: 'pi', devices: ['macbook'], dir: '~/.agents/skills' },
    spare: { agent: 'hermes', devices: [], dir: '/z' },
  },
  skills: {},
};

// v1（MG30 起不再支持）：只用于断言读到旧文件会明确报错
const DIST_V1 = { endpoints: { 'pi-agent': { dist_dir: '/y', type: 'nas-dist-dir' } } };

test('parseRegistry：v1 / 缺 version 文件明确报错「需 v2」', () => {
  assert.throws(() => parseRegistry(JSON.stringify(DIST_V1)), /需 v2/);
  assert.throws(() => parseRegistry(JSON.stringify({ ...DIST_V1, version: 1 })), /需 v2/);
  assert.throws(() => parseRegistry('{"endpoints":[]}'));
});

test('AgentEndpoints：读取失败保留上次结果并标 stale；首读失败为空', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ep-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'distribution.json');
  const missing = new AgentEndpoints({ file }).load().snapshot();
  assert.deepEqual(missing.agents, []);
  assert.equal(missing.source.stale, true);
  assert.equal(missing.source.error, '文件不存在');
  writeFileSync(file, JSON.stringify(DIST_V2));
  const ep = new AgentEndpoints({ file }).load();
  assert.equal(ep.snapshot().agents.length, 4);
  writeFileSync(file, '{broken');
  const snap = ep.load().snapshot();
  assert.equal(snap.agents.length, 4);
  assert.equal(snap.source.stale, true);
  assert.equal(snap.source.error, 'JSON 解析失败');
  assert.equal(new AgentEndpoints().load().snapshot().source.configured, false);
});

test('validateConfig：agentEndpoints 进白名单', () => {
  const base = { gateway: { keys: ['k'] }, providers: [{ id: 'p', driver: 'openai', baseUrl: 'https://x/v1/chat/completions', apiKeyRef: 'env:K', models: ['m'] }], jobs: { activate: { enabled: false } } };
  assert.deepEqual(validateConfig(base).agentEndpoints, { file: null, intervalSec: 60 });
  assert.equal(validateConfig({ ...base, agentEndpoints: { file: '/app/skills/distribution.json' } }).agentEndpoints.file, '/app/skills/distribution.json');
  assert.throws(() => validateConfig({ ...base, agentEndpoints: { intervalSec: 5 } }));
});

test('GET /internal/keys：下发 agents、agentSource，并为每个 key 附 agent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ep-'));
  const file = join(dir, 'distribution.json');
  writeFileSync(file, JSON.stringify(DIST_V2));
  process.env.AGENT_EP_KEY = 'k-test-1234';
  const handler = createRequestHandler({
    config: { gateway: { keys: [{ key: 'env:AGENT_EP_KEY', app: 'pi-agent', device: 'nas' }] } }, catalog: { providers: [] },
    events: new EventLog({ file: null }), agentEndpoints: new AgentEndpoints({ file }).load(),
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); delete process.env.AGENT_EP_KEY; });
  const body = await (await fetch(`http://127.0.0.1:${server.address().port}/internal/keys`)).json();
  assert.equal(body.agents.length, 4);
  assert.equal(body.agentSource.stale, false);
  assert.equal(body.agentSource.version, 2);
  assert.deepEqual(body.keys[0].agent, { app: 'pi-agent', agent: 'pi', label: 'Pi', iconKind: 'pi', platform: 'nas', devices: ['nas'], frozen: false });
});

test('parseRegistry v2：名称/图标取 agents，设备 Tag 取 devices，按设备顺序排序', () => {
  const reg = parseRegistry(JSON.stringify(DIST_V2));
  assert.equal(reg.version, 2);
  assert.deepEqual(reg.agents.map((a) => `${a.app}:${a.label}:${a.iconKind}:${a.devices.join('+')}:${a.platform}`), [
    'claude-code:Claude Code:claudecode:mac-mini+macbook:mac',
    'mac-pi:Pi:pi:macbook:mac',
    'pi-agent:Pi:pi:nas:nas',
    'spare:Hermes:null::null',
  ]);
  assert.deepEqual(reg.devices.map((d) => `${d.id}:${d.label}:${d.platform}:${d.uuid}`), ['mac-mini:Mac mini:mac:U-1', 'macbook:MacBook:mac:null', 'nas:NAS:nas:null']);
});

test('parseRegistry v2：约束违例整体失败（未知 agent / 未知设备 / platform 混绑 / 未知 version）', () => {
  const bad = (patch) => JSON.stringify({ ...DIST_V2, endpoints: { x: patch } });
  assert.throws(() => parseRegistry(bad({ agent: 'nope', devices: [] })), /agent/);
  assert.throws(() => parseRegistry(bad({ agent: 'pi', devices: ['ghost'] })), /未知设备/);
  assert.throws(() => parseRegistry(bad({ agent: 'pi', devices: ['nas', 'macbook'] })), /platform/);
  assert.throws(() => parseRegistry(JSON.stringify({ ...DIST_V2, version: 3 })), /version/);
});

// MG84：frozen 透传（frozen 端点如 claude-code 供 MG87 活跃视图区分）；缺省/非布尔归一为 false
test('frozen：parseRegistry 透传 ep.frozen === true，缺省/非布尔归一 false；默认轮询 60s', async (t) => {
  assert.equal(new AgentEndpoints().intervalMs, 60_000, '默认重读间隔 60s（1–5 分钟新鲜度预算）');
  const dist = {
    ...DIST_V2,
    endpoints: {
      'pi-agent': { agent: 'pi', devices: ['nas'], frozen: true },
      'claude-code': { agent: 'claude-code', devices: ['mac-mini', 'macbook'] },
      'mac-pi': { agent: 'pi', devices: ['macbook'], frozen: 'yes' },
      spare: { agent: 'hermes', devices: [], frozen: 1 },
    },
  };
  const reg = parseRegistry(JSON.stringify(dist));
  const frozenOf = new Map(reg.agents.map((a) => [a.app, a.frozen]));
  assert.equal(frozenOf.get('pi-agent'), true, 'ep.frozen: true 透传');
  assert.equal(frozenOf.get('claude-code'), false, '缺省 ep.frozen → false');
  assert.equal(frozenOf.get('mac-pi'), false, '非布尔（字符串）ep.frozen → false');
  assert.equal(frozenOf.get('spare'), false, '非布尔（数字）ep.frozen → false');

  // GET /internal/keys：agents[] 与 key.agent 同样带 frozen 字段
  const dir = mkdtempSync(join(tmpdir(), 'agent-ep-frozen-'));
  const file = join(dir, 'distribution.json');
  writeFileSync(file, JSON.stringify(dist));
  process.env.AGENT_EP_KEY = 'k-frozen-1234';
  const handler = createRequestHandler({
    config: { gateway: { keys: [{ key: 'env:AGENT_EP_KEY', app: 'pi-agent', device: 'nas' }] } }, catalog: { providers: [] },
    events: new EventLog({ file: null }), agentEndpoints: new AgentEndpoints({ file }).load(),
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); delete process.env.AGENT_EP_KEY; });
  const body = await (await fetch(`http://127.0.0.1:${server.address().port}/internal/keys`)).json();
  const agentFrozen = new Map(body.agents.map((a) => [a.app, a.frozen]));
  assert.equal(agentFrozen.get('pi-agent'), true);
  assert.equal(agentFrozen.get('claude-code'), false);
  assert.equal(agentFrozen.get('mac-pi'), false);
  assert.equal(agentFrozen.get('spare'), false);
  assert.equal(body.keys[0].agent.frozen, true);
});

test('AgentEndpoints：snapshot 不下发硬件 UUID；v1 文件 stale 且保留上次 v2 结果', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ep-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'distribution.json');
  writeFileSync(file, JSON.stringify(DIST_V2));
  const loads = [];
  const ep = new AgentEndpoints({ file, onLoad: (r) => loads.push(r.version) }).load();
  const snap = ep.snapshot();
  assert.equal(snap.source.version, 2);
  assert.equal(snap.source.stale, false);
  assert.ok(snap.devices.every((d) => !('uuid' in d)));
  assert.ok(snap.agents.every((a) => !('location' in a)), 'MG30：不再推导 location');
  writeFileSync(file, JSON.stringify(DIST_V1));
  const old = ep.load().snapshot();
  assert.equal(old.source.stale, true);
  assert.match(old.source.error, /需 v2/);
  assert.equal(old.agents.length, 4, '保留上次 v2 结果');
  assert.deepEqual(loads, [2]);
});

test('keyDeviceMismatches：agent key 缺 device / 设备未注册 / 端点未绑定；业务 key 可不带 device', () => {
  const reg = parseRegistry(JSON.stringify(DIST_V2));
  const keys = [
    { app: 'claude-code', device: 'mac-mini' },
    { app: 'claude-code' },
    { app: 'claude-code', device: 'nas' },
    { app: 'mac-pi', device: 'imac' },
    { app: 'karakeep' },
    { app: 'karakeep', device: 'ghost' },
    { app: 'shared' },
  ];
  assert.deepEqual(keyDeviceMismatches(keys, reg), [
    { app: 'claude-code', device: null, reason: 'device_missing' },
    { app: 'claude-code', device: 'nas', reason: 'endpoint_not_bound' },
    { app: 'mac-pi', device: 'imac', reason: 'device_unregistered' },
    { app: 'karakeep', device: 'ghost', reason: 'device_unregistered' },
  ]);
  assert.deepEqual(keyDeviceMismatches(keys, { version: null, agents: [], devices: [] }), [], '注册表未装载不校验');
});

test('validateConfig：keys[].device 校验，(app, device) 组合唯一', () => {
  const base = (keys) => ({ gateway: { keys }, providers: [{ id: 'p', driver: 'openai', baseUrl: 'https://x/v1/chat/completions', apiKeyRef: 'env:K', models: ['m'] }], jobs: { activate: { enabled: false } } });
  const cfg = validateConfig(base([{ key: 'a', app: 'claude-code', device: 'mac-mini' }, { key: 'b', app: 'claude-code', device: 'macbook' }]));
  assert.deepEqual(cfg.gateway.keys.map((k) => `${k.app}@${k.device}`), ['claude-code@mac-mini', 'claude-code@macbook']);
  assert.throws(() => validateConfig(base([{ key: 'a', app: 'claude-code', device: 'mac-mini' }, { key: 'b', app: 'claude-code', device: 'mac-mini' }])), /duplicate app/);
  assert.throws(() => validateConfig(base([{ key: 'a', app: 'claude-code', device: 'Mac Mini' }])), /device/);
});
