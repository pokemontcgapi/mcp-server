import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

test('stdio espone gli stessi tredici strumenti della versione pubblicata', { timeout: 10_000 }, async (t) => {
  const golden = JSON.parse(await readFile(new URL('./golden/tools-list-local.json', import.meta.url), 'utf8'));
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: new URL('../', import.meta.url),
    env: { PATH: process.env.PATH },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit', { signal: t.signal });
  void exited.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    lines.close();
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'close', { signal: AbortSignal.timeout(3000) });
    child.kill('SIGKILL');
    await closed;
  });

  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function request(id, method, params) {
    const line = once(lines, 'line', { signal: t.signal });
    send({ id, method, params });
    const [raw] = await line;
    const response = JSON.parse(raw);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }

  const initialized = await request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stdio-contract-test', version: '1.0.0' },
  });
  assert.equal(initialized.protocolVersion, '2025-06-18');
  send({ method: 'notifications/initialized' });
  assert.deepEqual((await request(2, 'tools/list')).tools, golden);
  child.stdin.end();
  assert.deepEqual(await exited, [0, null], stderr);
});
