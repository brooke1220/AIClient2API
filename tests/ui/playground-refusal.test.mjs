import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = (await readFile(new URL('../../static/app/playground-manager.js', import.meta.url), 'utf8'))
    .replace(/^import[^\n]*\n/gm, '').replace(/^export /gm, '');

function element() {
    return {
        children: [], textContent: '',
        closest: () => null, setAttribute() {}, remove() {},
        appendChild(child) {
            child.parent?.children.shift();
            this.children.push(child);
        },
        get firstChild() { return this.children[0]; },
        set innerHTML(html) { this.children = html ? [{ textContent: html, parent: this }] : []; }
    };
}

async function render(stream, content, reason) {
    const choice = { finish_reason: reason, message: { content, refusal: 'private detail' } };
    const chunks = [
        { choices: [{ delta: { content } }] },
        { choices: [{ delta: {}, finish_reason: reason }] },
        { choices: [], usage: { completion_tokens: 0 } }
    ];
    const sse = chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n';
    const context = vm.createContext({
        AbortController, TextDecoder, console, t: key => key,
        document: { getElementById: () => null, createElement: element },
        fetch: async () => stream ? new Response(sse) : Response.json({ choices: [choice] })
    });
    vm.runInContext(source, context);
    const bubble = element();
    const run = stream ? context.streamResponse : context.unaryResponse;
    await run('provider', 'model', bubble, { messages: [] });
    return {
        displayed: bubble.children.map(child => child.textContent),
        history: Array.from(vm.runInContext('messages', context), message => message.content)
    };
}

for (const stream of [true, false]) {
    const mode = stream ? 'stream' : 'unary';
    test(`${mode} shows a single localized notice for an empty refusal without adding it to history`, async () => {
        assert.deepEqual(await render(stream, '', 'content_filter'), {
            displayed: ['playground.contentFiltered'], history: []
        });
    });
    test(`${mode} keeps partial text separate from the filter notice and leaves normal answers alone`, async () => {
        assert.deepEqual(await render(stream, 'partial', 'content_filter'), {
            displayed: ['partial', 'playground.contentFiltered'], history: ['partial']
        });
        assert.deepEqual(await render(stream, 'answer', 'stop'), { displayed: ['answer'], history: ['answer'] });
    });
}

test('retry after an empty refusal keeps the earlier turn and resends the correct text', () => {
    const container = element();
    container.querySelectorAll = () => container.children;
    const input = { style: {}, focus() {} };
    const context = vm.createContext({
        t: key => key,
        document: {
            getElementById: id => ({ 'pg-messages': container, 'pg-input': input })[id],
            createElement: () => Object.assign(element(), {
                dataset: {}, querySelector: () => ({ addEventListener() {} })
            })
        }
    });
    vm.runInContext(source, context);
    const history = vm.runInContext('messages', context);
    context.appendMessage('user', 'first');
    history.push({ role: 'user', content: 'first' });
    context.appendFilterNotice(context.appendMessage('assistant', ''));
    context.appendMessage('user', 'second [attachment]');
    history.push({ role: 'user', content: [{ type: 'text', text: 'second' }] });
    context.appendMessage('assistant', 'answer');
    history.push({ role: 'assistant', content: 'answer' });
    let sent;
    context.handleSend = () => { sent = input.value; };
    context.retryMessage(container.children[2], 'second [attachment]');
    assert.equal(sent, 'second');
    assert.deepEqual(Array.from(history, message => message.content), ['first']);
});
