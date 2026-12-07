/** responses ↔ chat/completions 转换测试 — fixture 驱动（含 SSE 流式与 tool_calls）。 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chatToResponses, responsesToChat, createSseConverter, parseSseStream,
} from '../src/gateway/providers/codex/responses-convert.js';
import { fromPiAuth, fromCodexCliAuth, toCodexCliAuth } from '../src/gateway/providers/codex/convert.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const readFixture = (f) => JSON.parse(readFileSync(path.join(FIXTURES, f), 'utf8'));
const readFixtureText = (f) => readFileSync(path.join(FIXTURES, f), 'utf8');

describe('chatToResponses（请求方向）', () => {
  test('passes through only non-empty string prompt cache keys', () => {
    const body = { model: 'gpt-6-sol', messages: [{ role: 'user', content: 'Hi' }] };
    assert.equal(chatToResponses({ ...body, prompt_cache_key: 'session-key' }).prompt_cache_key, 'session-key');
    assert.equal(Object.hasOwn(chatToResponses(body), 'prompt_cache_key'), false);
    for (const value of ['', null, 42, {}]) {
      assert.equal(Object.hasOwn(chatToResponses({ ...body, prompt_cache_key: value }), 'prompt_cache_key'), false);
    }
  });

  test('system 聚合为 instructions；user/assistant 进 input', () => {
    const out = chatToResponses({
      model: 'gpt-6-sol',
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: 'Bye' },
      ],
    });
    assert.equal(out.model, 'gpt-6-sol');
    assert.equal(out.instructions, 'Be terse.');
    assert.equal(out.input.length, 3);
    assert.deepEqual(
      out.input.map((i) => i.role),
      ['user', 'assistant', 'user'],
    );
    assert.deepEqual(out.input[0].content, [{ type: 'input_text', text: 'Hi' }]);
    assert.equal(out.stream, false);
    assert.equal(out.store, false); // codex backend 强制无状态
    assert.deepStrictEqual(out, {
      model: 'gpt-6-sol',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Hello' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Bye' }] },
      ],
      stream: false, store: false, instructions: 'Be terse.',
    });
    assert.equal(Object.hasOwn(out, 'text'), false);
  });

  test('json_schema 映射 name/schema/strict/description', () => {
    const schema = { type: 'object', properties: { answer: { type: 'string' } } };
    const out = chatToResponses({
      model: 'gpt-6-luna', messages: [],
      response_format: {
        type: 'json_schema', json_schema: { name: 'answer', schema, strict: true, description: 'An answer' },
      },
    });
    assert.deepStrictEqual(out.text, {
      format: { type: 'json_schema', name: 'answer', schema, strict: true, description: 'An answer' },
    });
  });

  test('json_schema name/strict 缺省或 null 时用默认值；空 description 省略', () => {
    const schema = { type: 'object', properties: {} };
    for (const json_schema of [
      { schema },
      { schema, name: null, strict: null, description: '' },
    ]) {
      const out = chatToResponses({ response_format: { type: 'json_schema', json_schema } });
      assert.deepStrictEqual(out.text, {
        format: { type: 'json_schema', name: 'response', schema, strict: false },
      });
    }
  });

  test('json_object 仅在非 instructions 文本含 json 时映射（大小写不敏感）', () => {
    for (const role of ['user', 'assistant', 'tool']) {
      for (const content of ['Return JSON', [{ type: 'text', text: 'Return JsOn' }]]) {
        const out = chatToResponses({ messages: [{ role, content }], response_format: { type: 'json_object' } });
        assert.deepStrictEqual(out.text, { format: { type: 'json_object' } });
      }
    }
  });

  test('json_object 缺少 input json 时忽略，instructions 和图片 URL 不算文本', () => {
    for (const messages of [
      [], [{ role: 'user', content: 'hello' }],
      [{ role: 'system', content: 'Return JSON' }, { role: 'user', content: 'hello' }],
      [{ role: 'developer', content: 'Return json' }, { role: 'user', content: 'hello' }],
      [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/json.png' } }] }],
    ]) {
      const out = chatToResponses({ messages, response_format: { type: 'json_object' } });
      assert.equal(Object.hasOwn(out, 'text'), false);
    }
  });

  test('text、未知类型与畸形 response_format 忽略，不抛错', () => {
    const schema = { type: 'object' };
    for (const response_format of [
      undefined, null, false, 42, 'json_object', [], {},
      { type: 'text' }, { type: 'unknown' }, { type: 'json_schema' },
      { type: 'json_schema', json_schema: null },
      { type: 'json_schema', json_schema: [] },
      { type: 'json_schema', json_schema: 'invalid' },
      { type: 'json_schema', json_schema: {} },
      { type: 'json_schema', json_schema: { schema: null } },
      { type: 'json_schema', json_schema: { schema: [] } },
      { type: 'json_schema', json_schema: { schema: 'invalid' } },
      { type: 'json_schema', json_schema: { schema, name: 42 } },
      { type: 'json_schema', json_schema: { schema, strict: 'true' } },
      { type: 'json_schema', json_schema: { schema, description: 42 } },
    ]) {
      const out = chatToResponses({ response_format });
      assert.equal(Object.hasOwn(out, 'text'), false, JSON.stringify(response_format));
      assert.deepStrictEqual(out, chatToResponses({}));
    }
  });

  test('多模态 image_url → input_image；max_tokens/temperature/reasoning 映射', () => {
    const out = chatToResponses({
      model: 'gpt-6-luna',
      messages: [{ role: 'user', content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
      ] }],
      max_tokens: 512,
      temperature: 0.2,
      reasoning_effort: 'high',
    });
    assert.deepEqual(out.input[0].content, [
      { type: 'input_text', text: '看图' },
      { type: 'input_image', image_url: 'data:image/png;base64,QUJD' },
    ]);
    assert.equal(out.max_output_tokens, undefined); // codex backend 不支持，不透传
    assert.equal(out.temperature, 0.2);
    assert.deepEqual(out.reasoning, { effort: 'high' });
  });

  test('tools function 定义转换 + tool_choice 透传', () => {
    const out = chatToResponses({
      model: 'gpt-6-sol',
      messages: [{ role: 'user', content: 'weather?' }],
      tools: [{
        type: 'function',
        function: { name: 'get_weather', description: 'w', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
      }],
      tool_choice: 'auto',
    });
    assert.deepEqual(out.tools, [{
      type: 'function', name: 'get_weather', description: 'w',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    }]);
    assert.equal(out.tool_choice, 'auto');
  });

  test('thinkingLevelMap 覆盖默认映射（off→none）', () => {
    const out = chatToResponses(
      { model: 'm', messages: [{ role: 'user', content: 'x' }], reasoning_effort: 'off' },
      { thinkingLevelMap: { off: 'none', low: 'low' } },
    );
    assert.deepEqual(out.reasoning, { effort: 'none' });
  });

  test('工具回合: assistant.tool_calls → function_call；role:tool → function_call_output（无 role:tool 泄漏）', () => {
    const out = chatToResponses({
      model: 'gpt-6-luna',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '读文件' },
        { role: 'assistant', content: null, tool_calls: [{
          id: 'call_k6LZ', type: 'function',
          function: { name: 'read', arguments: '{"path":"SKILL.md"}' },
        }] },
        { role: 'tool', tool_call_id: 'call_k6LZ', content: '---\nname: nas-project-lifecycle' },
      ],
    });
    // 无任何 role:'tool' / content为空的 assistant 条目（responses 上游会 400）
    assert.equal(out.input.filter((i) => i.role === 'tool').length, 0);
    assert.deepEqual(
      out.input.map((i) => i.type ?? `msg:${i.role}`),
      ['msg:user', 'function_call', 'function_call_output'],
    );
    assert.deepEqual(out.input[1], {
      type: 'function_call', call_id: 'call_k6LZ', name: 'read',
      arguments: '{"path":"SKILL.md"}',
    });
    assert.deepEqual(out.input[2], {
      type: 'function_call_output', call_id: 'call_k6LZ',
      output: '---\nname: nas-project-lifecycle',
    });
  });

  test('assistant 文本+tool_calls 并存：output_text 消息在前，function_call 在后；tool 多段 content 拼接', () => {
    const out = chatToResponses({
      model: 'gpt-6-luna',
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: '先查一下',
          tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'f', arguments: {} } }],
        },
        { role: 'tool', tool_call_id: 'call_a', content: [{ type: 'text', text: 'part1' }, { type: 'text', text: 'part2' }] },
      ],
    });
    assert.deepEqual(
      out.input.map((i) => i.type ?? `msg:${i.role}`),
      ['msg:user', 'msg:assistant', 'function_call', 'function_call_output'],
    );
    assert.deepEqual(out.input[1].content, [{ type: 'output_text', text: '先查一下' }]);
    assert.equal(out.input[2].arguments, '{}'); // 非 string arguments 序列化
    assert.equal(out.input[3].output, 'part1part2');
  });

  test('纯文本 assistant 历史回合用 output_text（非 input_text）', () => {
    const out = chatToResponses({
      model: 'gpt-6-sol',
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: 'Bye' },
      ],
    });
    assert.deepEqual(out.input[1], { role: 'assistant', content: [{ type: 'output_text', text: 'Hello' }] });
  });
});

describe('responsesToChat（非流式，fixture）', () => {
  test('纯文本响应: content/usage/finish_reason', () => {
    const fixture = readFixture('codex-responses-completed.json');
    const chat = responsesToChat(fixture, { model: 'gpt-6-sol' });
    assert.equal(chat.object, 'chat.completion');
    assert.equal(chat.model, 'gpt-6-sol');
    assert.equal(chat.choices[0].message.content, 'Hello! How can I help you today?');
    assert.equal(chat.choices[0].message.tool_calls, undefined);
    assert.equal(chat.choices[0].finish_reason, 'stop');
    assert.deepEqual(chat.usage, { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 });
  });

  test('tool_calls 响应: function_call item → tool_calls 数组', () => {
    const fixture = readFixture('codex-responses-toolcall.json');
    const chat = responsesToChat(fixture, { model: 'gpt-6-sol' });
    assert.equal(chat.choices[0].message.content, "I'll check the weather for you.");
    assert.deepEqual(chat.choices[0].message.tool_calls, [{
      id: 'call_wx_001',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city": "Tokyo"}' },
    }]);
    assert.equal(chat.choices[0].finish_reason, 'stop');
  });

  test('incomplete(max_output_tokens) → finish_reason length', () => {
    const chat = responsesToChat({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'trunc' }] }],
    }, { model: 'm' });
    assert.equal(chat.choices[0].finish_reason, 'length');
  });
});

describe('SSE 转换（fixture）', () => {
  test('文本流: delta 事件 → chat chunks + [DONE]', () => {
    const sse = readFixtureText('codex-responses-sse-text.txt');
    const events = parseSseStream(sse);
    assert.equal(events.length, 6);
    const converter = createSseConverter({ model: 'gpt-6-luna' });
    const chunks = converter.feed(sse);
    // 2 个 delta + completed + [DONE]
    assert.equal(chunks.length, 4);
    const deltas = chunks.slice(0, 2).map((c) => JSON.parse(c.replace(/^data: /, '').trim()));
    assert.deepEqual(
      deltas.map((d) => d.choices[0].delta.content),
      ['Hel', 'lo!'],
    );
    assert.equal(deltas[0].model, 'gpt-6-luna');
    assert.equal(deltas[0].object, 'chat.completion.chunk');
    const finalChunk = JSON.parse(chunks[2].replace(/^data: /, '').trim());
    assert.equal(finalChunk.choices[0].finish_reason, 'stop');
    assert.deepEqual(finalChunk.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
    assert.equal(chunks[3], 'data: [DONE]\n\n');
  });

  test('工具流: function_call item → tool_calls chunk，finish_reason tool_calls', () => {
    const sse = readFixtureText('codex-responses-sse-toolcall.txt');
    const converter = createSseConverter({ model: 'gpt-6-luna' });
    const chunks = converter.feed(sse);
    const toolChunk = JSON.parse(chunks[0].replace(/^data: /, '').trim());
    assert.deepEqual(toolChunk.choices[0].delta.tool_calls, [{
      index: 0,
      id: 'call_db_001',
      type: 'function',
      function: { name: 'query_db', arguments: '{"sql": "SELECT 1"}' },
    }]);
    const finalChunk = JSON.parse(chunks[1].replace(/^data: /, '').trim());
    assert.equal(finalChunk.choices[0].finish_reason, 'tool_calls');
  });

  test('分块喂入（跨事件边界）与不完整事件缓冲', () => {
    const sse = readFixtureText('codex-responses-sse-text.txt');
    const converter = createSseConverter({ model: 'gpt-6-luna' });
    // 按 17 字节切块喂入，跨 '\n\n' 边界
    const all = [];
    for (let i = 0; i < sse.length; i += 17) {
      all.push(...converter.feed(sse.slice(i, i + 17)));
    }
    assert.equal(all.length, 4);
    const deltas = all.slice(0, 2).map((c) => JSON.parse(c.replace(/^data: /, '').trim()));
    assert.deepEqual(deltas.map((d) => d.choices[0].delta.content), ['Hel', 'lo!']);
  });
});

describe('凭据格式转换', () => {
  test('pi auth.json → 网关凭据', () => {
    const creds = fromPiAuth({
      'openai-codex': { type: 'oauth', access: 'a', refresh: 'r', expires: 123, accountId: 'acct' },
    });
    assert.deepEqual(creds, { type: 'oauth', access: 'a', refresh: 'r', idToken: null, expires: 123, accountId: 'acct' });
    assert.equal(fromPiAuth({ 'openai-codex': { type: 'api_key' } }), null);
    assert.equal(fromPiAuth({}), null);
  });

  test('codex CLI auth.json ↔ 网关凭据', () => {
    const cli = { OPENAI_API_KEY: null, tokens: { id_token: 'i', access_token: 'a', refresh_token: 'r', account_id: 'acct' } };
    const creds = fromCodexCliAuth(cli);
    assert.equal(creds.access, 'a');
    assert.equal(creds.expires, 0);
    assert.deepEqual(toCodexCliAuth(creds), cli);
    assert.equal(fromCodexCliAuth({ OPENAI_API_KEY: 'sk-x' }), null);
  });
});
