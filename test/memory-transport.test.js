import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenAIService } from '../src/agents/openai-compat.js';
import { contentType, delta, frame } from './fixtures/mock-openai.mjs';

const turn = {
    cwd: '.', sessionId: 'existing-session', character: { name: '占位角色', description: '不应发送', greeting: '' }, message: '本轮原话',
    history: [{ role: 'assistant', text: '不可见的未来' }], context: [{ pluginId: 'legacy', data: '不参与已预算的装配' }],
};
const preparedPrompt = {
    messages: [{ role: 'system', content: '角色核与有效事实' }, { role: 'user', content: '本轮原话' }], outputTokens: 128,
};

test('受控适配器只发送已装配消息、限制输出并接收 stop 后的真实 usage', async () => {
    const calls = [];
    const service = createOpenAIService('provider-key', {
        baseUrl: 'http://127.0.0.1:1', model: 'test-model', async fetcher(url, init) {
            calls.push({ url: url.href, body: JSON.parse(init.body) });
            return new Response(frame(delta('好的', 'stop')) + frame({ choices: [], usage: { prompt_tokens: 73 } }) + frame('[DONE]'), { headers: contentType });
        },
    });
    assert.deepEqual(service.promptTransport, { model: 'test-model' });
    const deltas = [];
    assert.deepEqual(await service.run.stream({ ...turn, preparedPrompt, onDelta: text => deltas.push(text) }), {
        reply: '好的', sessionId: 'existing-session', promptTokens: 73,
    });
    assert.deepEqual(deltas, ['好的']);
    assert.deepEqual(calls, [{ url: 'http://127.0.0.1:1/chat/completions', body: {
        model: 'test-model', stream: true, messages: preparedPrompt.messages, max_tokens: 128, stream_options: { include_usage: true },
    } }]);
});

test('普通请求不改变协议形状，错误或缺失的用量不编造且不补发', async () => {
    const bodies = [];
    let usage = 73;
    let done = true;
    const service = createOpenAIService('provider-key', {
        baseUrl: 'http://127.0.0.1:1', model: 'test-model', async fetcher(_url, init) {
            bodies.push(JSON.parse(init.body));
            return new Response(frame(delta('好的', 'stop')) + frame({ choices: [], usage: { prompt_tokens: usage } })
                + (done ? frame('[DONE]') : ''), { headers: contentType });
        },
    });
    const ordinaryResult = { reply: '好的', sessionId: 'existing-session' };
    assert.deepEqual(await service.run(turn), ordinaryResult);
    assert.deepEqual(Object.keys(bodies[0]).sort(), ['messages', 'model', 'stream']);
    assert.equal(bodies[0].messages[1].content, '不可见的未来');
    usage = '73';
    assert.deepEqual(await service.run({ ...turn, preparedPrompt }), ordinaryResult);
    usage = 73;
    done = false;
    await assert.rejects(service.run({ ...turn, preparedPrompt }), { code: 'AGENT_INCOMPLETE' });
    await assert.rejects(service.run({ ...turn, preparedPrompt: { ...preparedPrompt, outputTokens: 0 } }), { code: 'AGENT_PROTOCOL' });
    assert.equal(bodies.length, 3);
});
