const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { renderChatHtml } = require('../chatRenderer');

// Run the webview's message handler and collect the HTML it writes per event.
function webview() {
  const writes = [];
  const cards = new Map();
  let receive;
  const element = () => ({
    style: {}, dataset: {}, classList: { add() {} }, addEventListener() {},
    appendChild(child) {
      if (child.dataset.toolId) cards.set(child.dataset.toolId, child);
    },
    querySelector(selector) {
      return ['.tool-header', '.tool-name', '.tool-body'].includes(selector) ? element() : null;
    },
    set innerHTML(html) { writes.push(html); },
    insertAdjacentHTML(_position, html) { writes.push(html); },
  });
  const html = renderChatHtml({ nonce: 'test', platform: 'linux' });
  const script = html.split('<script nonce="test">')[1].split('</script>')[0];
  vm.runInNewContext(script, {
    document: {
      getElementById: element, createElement: element, addEventListener() {},
      querySelector: selector => cards.get(selector.match(/data-tool-id="([^"]+)"/)?.[1]),
    },
    window: { addEventListener(name, fn) { if (name === 'message') receive = fn; } },
    acquireVsCodeApi: () => ({ getState: () => null, postMessage() {} }),
    requestAnimationFrame: fn => fn(),
  });
  return data => {
    writes.length = 0;
    receive({ data });
    return writes.join('');
  };
}

test('assistant Markdown escapes HTTPS links and leaves command, JavaScript and data links as text', () => {
  const render = webview();
  const text = '[docs](https://example.org/"q") [local](command:example) ' +
    '[script](javascript:example) [inline](data:text/plain,example)';
  const html = render({ type: 'stream_delta', text });
  const links = [...html.matchAll(/href="([^"]*)"/g)].map(match => match[1]);
  assert.deepEqual(links, ['https://example.org/&quot;q&quot;']);
  for (const label of ['local', 'script', 'inline']) assert.ok(html.includes(label));
});

test('file links escape paths both on creation and when tool input arrives later', () => {
  const render = webview();
  const input = { file_path: '/tmp/a" & <b>' };
  const check = html => {
    const paths = [...html.matchAll(/data-filepath="([^"]*)"/g)].map(match => match[1]);
    assert.ok(paths.length > 0);
    for (const path of paths) assert.equal(path, '/tmp/a&quot; &amp; &lt;b&gt;');
    assert.ok(!html.includes('<b>'));
  };
  check(render({ type: 'tool_use', toolUse: { id: 'first', name: 'Read', input } }));
  render({ type: 'tool_use', toolUse: { id: 'next', name: 'Read' } });
  check(render({ type: 'tool_input_ready', toolUseId: 'next', name: 'Read', input }));
});
