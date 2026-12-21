// End-to-end: real proxy process, real RS256 tokens (test key), fake upstream recording requests.
// Run: node test/e2e.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const PROXY = fileURLToPath(new URL('../proxy.mjs', import.meta.url));
const STUB = fileURLToPath(new URL('./stub-jwks.mjs', import.meta.url));
const TENANT = '11111111-2222-3333-4444-555555555555';
const AUD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'e2e-key', use: 'sig', alg: 'RS256' };

let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);
};
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(over = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, aud: AUD, tid: TENANT, exp: now + 600, nbf: now - 10,
    scp: 'Autotask.Access', roles: ['Autotask.User'], upn: 'tech@example.com', oid: 'oid-e2e', azp: 'client-e2e', ver: '2.0', ...over };
  const h = b64u({ alg: 'RS256', kid: 'e2e-key', typ: 'JWT' }), p = b64u(claims);
  return `${h}.${p}.${createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey).toString('base64url')}`;
}

// fake upstream
let seen = [];
const upstream = createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');
  const rpc = body ? JSON.parse(body) : null;
  seen.push({ headers: req.headers, rpc });
  res.writeHead(200, { 'content-type': 'application/json' });
  if (rpc?.method === 'tools/list') {
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [
      { name: 'autotask_list_categories', inputSchema: { type: 'object' } },
      { name: 'autotask_execute_tool', inputSchema: { type: 'object', properties: { toolName: { type: 'string' } }, required: ['toolName'] } },
    ] } }));
  }
  res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc?.id ?? null, result: { content: [{ type: 'text', text: 'ok' }] } }));
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

async function startProxy(extraEnv = {}) {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['--import', STUB, PROXY], {
    env: { ...process.env, E2E_JWKS: JSON.stringify({ keys: [jwk] }), PORT: String(port), HOST: '127.0.0.1',
      UPSTREAM_URL: `http://127.0.0.1:${upstream.address().port}`, S2S_SECRET: 'e2e0f3a9c1d7b2e48a6f9c3d1b7e2a4c',
      TENANT_ID: TENANT, AUDIENCE: `${AUD},https://e2e.example`, REQUIRED_SCOPE: 'Autotask.Access', REQUIRED_APP_ROLE: 'Autotask.User',
      READ_ONLY: 'true', AUTOTASK_USERNAME: 'u@x', AUTOTASK_SECRET: 's', AUTOTASK_INTEGRATION_CODE: 'c',
      OVERRIDE_MAP: '{"tech@example.com":42}', LOG_FORMAT: 'json', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { child, port, logs: '' };
  child.stdout.on('data', (d) => (out.logs += d)); child.stderr.on('data', (d) => (out.logs += d));
  for (let i = 0; i < 50 && !out.logs.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
  if (!out.logs.includes('listening')) {
    console.log(`proxy did not start:\n${out.logs}`);
    child.kill(); upstream.close(); process.exit(1);
  }
  return out;
}
const ro = await startProxy();
const proxy = ro.child;
const port = ro.port;
let logs = '';
const syncLogs = () => (logs = ro.logs);

const base = `http://127.0.0.1:${port}`;
async function mcp(rpc, { tok = token(), headers = {}, at = base } = {}) {
  seen = [];
  const r = await fetch(`${at}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    authorization: `Bearer ${tok}`, 'mcp-protocol-version': '2026-07-28', ...headers }, body: JSON.stringify(rpc) });
  const out = { status: r.status, body: await r.json().catch(() => null) };
  syncLogs();
  return out;
}
const call = (name, toolName) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: { toolName, arguments: { searchTerm: 'acme' } } } });

try {
  // tools/list over HTTP
  let r = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { headers: { 'mcp-method': 'tools/list' } });
  const names = r.body.result.tools.map((t) => t.name);
  check('list: 200', r.status, 200);
  check('list: runner split, write runner hidden (READ_ONLY)', [names.includes('autotask_execute_read'), names.includes('autotask_execute_tool'), names.includes('autotask_execute_write')], [true, false, false]);
  check('list: every tool annotated read-only', r.body.result.tools.every((t) => t.annotations?.readOnlyHint === true), true);
  check('list: Mcp-Method forwarded', seen[0]?.headers['mcp-method'], 'tools/list');

  // read through the read runner
  r = await mcp(call('autotask_execute_read', 'autotask_search_tickets'), { headers: { 'mcp-method': 'tools/call', 'mcp-name': 'autotask_execute_read' } });
  check('read: 200', r.status, 200);
  check('read: upstream got the upstream runner name', seen[0]?.rpc?.params?.name, 'autotask_execute_tool');
  check('read: inner tool and args preserved', seen[0]?.rpc?.params?.arguments, { toolName: 'autotask_search_tickets', arguments: { searchTerm: 'acme' } });
  check('read: Mcp-Name rewritten to match body', seen[0]?.headers['mcp-name'], 'autotask_execute_tool');
  check('read: Mcp-Method forwarded', seen[0]?.headers['mcp-method'], 'tools/call');
  check('read: impersonation header from override', seen[0]?.headers['x-impersonation-resource-id'], '42');
  check('read: content-length matches rewritten body', Number(seen[0]?.headers['content-length']), Buffer.byteLength(JSON.stringify(seen[0]?.rpc)));

  // write smuggled through the read runner
  r = await mcp(call('autotask_execute_read', 'autotask_create_ticket'), { headers: { 'mcp-method': 'tools/call', 'mcp-name': 'autotask_execute_read' } });
  check('smuggle: refused as a tool error with the read-only message', [r.status, r.body?.result?.isError, r.body?.result?.content?.[0]?.text],
    [200, true, 'Refused by the Autotask gateway: read-only pilot: autotask_create_ticket changes data, and writes are turned off']);
  check('smuggle: upstream never called', seen.length, 0);

  // write runner while READ_ONLY
  r = await mcp(call('autotask_execute_write', 'autotask_create_ticket'));
  check('write runner under READ_ONLY: refused, upstream not called', [r.body?.result?.isError, /read-only pilot/.test(r.body?.result?.content?.[0]?.text), seen.length], [true, true, 0]);

  // direct upstream runner
  r = await mcp(call('autotask_execute_tool', 'autotask_search_tickets'));
  check('direct upstream runner: refused, upstream not called', [r.body?.result?.isError, seen.length], [true, 0]);
  const audit = logs.split('\n').filter((l) => l.includes('"outcome":"blocked"')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
  check('audit: blocked calls logged as JSON with oid, tool, outcome', audit.map((a) => [a.oid, a.tool, a.outcome]).slice(0, 2),
    [['oid-e2e', 'autotask_create_ticket', 'blocked'], ['oid-e2e', 'autotask_create_ticket', 'blocked']]);
  check('audit: alert text line kept', logs.includes('POLICY: rejected read-only pilot: autotask_create_ticket'), true);
  check('audit: azp logged on forwarded calls', /"azp":"client-e2e".*"outcome":"forwarded"/.test(logs), true);

  // token checks (validateToken path, untested by unit tests)
  check('token: scp claim accepted', (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).status, 200);
  check('token: missing scope → 401', (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { tok: token({ scp: undefined }) })).status, 401);
  check('token: https audience accepted', (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { tok: token({ aud: 'https://e2e.example' }) })).status, 200);
  check('token: v1 issuer rejected', (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { tok: token({ iss: `https://sts.windows.net/${TENANT}/` }) })).status, 401);
  check('token: wrong audience → 401', (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { tok: token({ aud: 'other' }) })).status, 401);
  check('token: missing app role → 403', (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { tok: token({ roles: [] }) })).status, 403);

  // metadata
  const ch = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
  check('401 challenge advertises qualified scope', /scope="https:\/\/e2e\.example\/Autotask\.Access"/.test(ch.headers.get('www-authenticate') || ''), true);
  const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  check('metadata advertises qualified scope', meta.scopes_supported[0], 'https://e2e.example/Autotask.Access');
  check('dead authorization-server endpoint gone', (await fetch(`${base}/.well-known/oauth-authorization-server`)).status, 404);
  check('startup log shows both audiences', ro.logs.includes(`audience: ${AUD}, https://e2e.example`), true);

  // ---- writes on, gated by WRITE_APP_ROLE
  const rw = await startProxy({ READ_ONLY: 'false', WRITE_APP_ROLE: 'Autotask.Writer' });
  try {
    const at = `http://127.0.0.1:${rw.port}`;
    const writerTok = token({ roles: ['Autotask.User', 'Autotask.Writer'] });
    const listNames = async (tok) => (await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { tok, at })).body.result.tools.map((t) => t.name);
    check('writes: reader does not see the write runner', (await listNames(token())).includes('autotask_execute_write'), false);
    check('writes: writer sees the write runner', (await listNames(writerTok)).includes('autotask_execute_write'), true);

    let r = await mcp(call('autotask_execute_write', 'autotask_create_ticket_note'),
      { tok: writerTok, at, headers: { 'mcp-method': 'tools/call', 'mcp-name': 'autotask_execute_write' } });
    check('writes: writer write forwarded as the upstream runner', [r.status, seen[0]?.rpc?.params?.name, seen[0]?.rpc?.params?.arguments?.toolName], [200, 'autotask_execute_tool', 'autotask_create_ticket_note']);
    check('writes: Mcp-Name follows the rename', seen[0]?.headers['mcp-name'], 'autotask_execute_tool');
    check('writes: impersonation header set on the write', seen[0]?.headers['x-impersonation-resource-id'], '42');

    r = await mcp(call('autotask_execute_write', 'autotask_create_ticket_note'), { at });
    check('writes: reader write refused, upstream not called', [r.body?.result?.isError, /needs the Autotask.Writer role/.test(r.body?.result?.content?.[0]?.text), seen.length], [true, true, 0]);
    r = await mcp(call('autotask_execute_read', 'autotask_create_ticket_note'), { tok: writerTok, at });
    check('writes: writer write via the read runner refused, upstream not called', [r.body?.result?.isError, seen.length], [true, 0]);
    r = await mcp(call('autotask_execute_write', 'autotask_raw_request'), { tok: writerTok, at });
    check('writes: raw_request still blocked for a writer', [r.body?.result?.isError, seen.length], [true, 0]);
    check('writes: startup log names the write role', rw.logs.includes('write role: Autotask.Writer'), true);
  } finally {
    rw.child.kill();
  }

  // ---- REQUIRED_APP_ROLE as a list, as deployed: Writer alone is enough to get in
  const any = await startProxy({ READ_ONLY: 'false', WRITE_APP_ROLE: 'Autotask.Writer', REQUIRED_APP_ROLE: 'Autotask.User,Autotask.Writer' });
  try {
    const at = `http://127.0.0.1:${any.port}`;
    const writerOnly = token({ roles: ['Autotask.Writer'] });
    let r = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { tok: writerOnly, at });
    check('roles list: writer-only token gets in and sees the write runner', [r.status, r.body?.result?.tools?.some((t) => t.name === 'autotask_execute_write')], [200, true]);
    r = await mcp(call('autotask_execute_write', 'autotask_create_ticket_note'),
      { tok: writerOnly, at, headers: { 'mcp-method': 'tools/call', 'mcp-name': 'autotask_execute_write' } });
    check('roles list: writer-only token can write', [r.status, seen[0]?.rpc?.params?.arguments?.toolName], [200, 'autotask_create_ticket_note']);
    r = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { tok: token({ roles: [] }), at });
    check('roles list: token with neither role refused, upstream not called', [r.status, seen.length], [403, 0]);
    check('roles list: startup log names both roles', any.logs.includes('required role: Autotask.User or Autotask.Writer'), true);
  } finally {
    any.child.kill();
  }
} finally {
  proxy.kill(); upstream.close();
}
if (failures) console.log(logs);
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
process.exit(failures ? 1 : 0);
