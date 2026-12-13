import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadInstances } from '../build/config/instances.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mautic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'instances.json');
  const env = { MAUTIC_INSTANCES_FILE: path };
  const instances = {};
  function add(id, accessMode, url = 'https://example.org') {
    const prefix = id.toUpperCase();
    instances[id] = { name: id, accessMode, credentialPrefix: prefix,
      baseUrl: url + '/api/', tokenEndpoint: url + '/token' };
    env['MAUTIC_' + prefix + '_CLIENT_ID'] = id;
    env['MAUTIC_' + prefix + '_CLIENT_SECRET'] = id + '-secret';
  }
  function save() {
    writeFileSync(path, JSON.stringify({ instances }));
    return env;
  }
  return { add, save, env, instances };
}

async function connect(t, env) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['build/index.js'], env, stderr: 'pipe',
  });
  let logs = '';
  transport.stderr.on('data', data => logs += data);
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  return { tools, logs: () => logs, call: (name, args) => client.callTool({ name, arguments: args }) };
}

async function mock(t, id, fail = false) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, auth: req.headers.authorization, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/token') {
      if (fail) res.writeHead(401);
      res.end(JSON.stringify({ access_token: id + '-token', expires_in: 3600 }));
    } else {
      res.end(JSON.stringify({ email: { id: 42, name: id + '-email' } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { requests, url: 'http://127.0.0.1:' + server.address().port };
}

test('reject unsafe configuration before serving tools', t => {
  const { add, save, instances, env } = fixture(t);
  const invalid = () => assert.throws(() => loadInstances(save()));
  invalid();
  add('a', 'typo');
  invalid();
  add('a', 'full', 'http://example.org');
  invalid();
  add('a', 'full');
  add('b', 'readonly');
  instances.b.credentialPrefix = 'A';
  invalid();
  instances.b.enabled = false;
  delete env.MAUTIC_A_CLIENT_SECRET;
  invalid();
  assert.throws(() => loadInstances({ ...env, MCP_ACCESS_MODE: 'typo' }));
});

test('preserve legacy discovery and result format', async t => {
  const a = await mock(t, 'a');
  const { tools, call } = await connect(t, {
    MAUTIC_BASE_URL: a.url + '/api/', MAUTIC_TOKEN_ENDPOINT: a.url + '/token',
    MAUTIC_CLIENT_ID: 'a', MAUTIC_CLIENT_SECRET: 'a-secret',
  });
  assert.equal(tools.length, 31);
  assert.ok(tools.every(tool => !tool.inputSchema.properties.instance));
  const result = await call('get_email', { id: 42 });
  assert.match(result.content[0].text, /a-email/);
});

test('global reporting ceiling and single enabled instance', async t => {
  const a = await mock(t, 'a');
  const f = fixture(t);
  f.add('a', 'full', a.url);
  f.add('disabled', 'full');
  f.instances.disabled.enabled = false;
  const { tools, call } = await connect(t, { ...f.save(), MCP_ACCESS_MODE: 'reporting' });
  assert.equal(tools.length, 10);
  const invalid = await call('get_email_monthly_report', { month: '2026-13' });
  assert.match(invalid.content[0].text, /a: Month must be YYYY-MM/);
  assert.deepEqual(JSON.parse((await call('list_mautic_instances', {})).content[0].text),
    [{ id: 'a', name: 'a', accessMode: 'reporting' }]);
  await assert.rejects(call('get_contact', { instance: 'a', id: 42 }));
  await assert.rejects(call('get_email', { instance: 'disabled', id: 42 }));
  assert.equal(a.requests.length, 0);
  assert.match((await call('get_email', { id: 42 })).content[1].text, /a-email/);
});

test('isolate concurrent requests, authentication and write permissions', async t => {
  const a = await mock(t, 'a');
  const b = await mock(t, 'b');
  const bad = await mock(t, 'bad', true);
  const f = fixture(t);
  f.add('a', 'reporting', a.url);
  f.add('b', 'full', b.url);
  f.add('bad', 'readonly', bad.url);
  const { tools, call, logs } = await connect(t, { ...f.save(), MCP_ACCESS_MODE: 'full' });
  const schema = name => tools.find(tool => tool.name === name).inputSchema;
  assert.ok(schema('get_email').required.includes('instance'));
  assert.deepEqual(schema('create_email_template').properties.instance.enum, ['b']);
  assert.deepEqual(schema('get_contact').properties.instance.enum, ['b', 'bad']);
  for (const instance of [undefined, null, 'unknown', 'constructor']) {
    await assert.rejects(call('get_email', { id: 42, instance }));
  }
  await assert.rejects(call('create_email_template', { instance: 'a' }));
  assert.equal(a.requests.length + b.requests.length + bad.requests.length, 0);
  const results = await Promise.all(['a', 'b', 'bad'].map(instance => call('get_email', { instance, id: 42 })));
  assert.equal(results[2].isError, true);
  assert.doesNotMatch(logs() + JSON.stringify(results), /-secret|-token/);
  for (const [index, backend] of [a, b].entries()) {
    const id = ['a', 'b'][index];
    assert.equal(results[index].content[0].text, 'Mautic instance: ' + id);
    assert.ok(results[index].content[1].text.includes(id + '-email'));
    assert.equal(new URLSearchParams(backend.requests[0].body).get('client_secret'), id + '-secret');
    assert.equal(backend.requests[1].auth, 'Bearer ' + id + '-token');
    assert.equal(backend.requests[1].url, '/api/emails/42');
  }
  await call('create_email_template', { instance: 'b', name: 'test' });
  assert.deepEqual(JSON.parse(b.requests[2].body), { name: 'test' });
  assert.equal(b.requests[2].auth, 'Bearer b-token');
});
