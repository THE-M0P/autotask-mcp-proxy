// Unit tests for the read-only tool gating. Run: node test.mjs
process.env.READ_ONLY = 'true'; // must be set before proxy.mjs is evaluated
const { isWriteTool, writeToolInCall, searchDocs, transformToolsList, DOCS_TOOL, DOCS_GET_TOOL, getDoc, isPlaceholder, readOnlyHints, sanitizeHeaderValue, isLoopbackBindHost, resolveBindHost, resolveResourceId, resourceCache, cacheSet, MAX_CACHE_ENTRIES, CFG, targetTool, policyDecision, TOOL_ALLOWLIST, mcpForwardHeaders, rewriteSplitExecute, EXEC_TOOL, EXEC_READ, EXEC_WRITE, advertisedScope, readOnlyRefusal, refusalBody, canWrite, hasRequiredRole } = await import('./proxy.mjs');

let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);
}

// --- config: OVERRIDE_MAP keys normalised to lowercase, null-safe ---
{
  const safeJson = (raw, fb) => { try { return raw ? JSON.parse(raw) : fb; } catch { return fb; } };
  const norm = (raw) => Object.fromEntries(Object.entries(safeJson(raw, {}) || {}).map(([k, v]) => [String(k).toLowerCase(), v]));
  check('override: mixed-case key normalised to lowercase', norm('{"Someone@Company.com": 12345}')['someone@company.com'], 12345);
  check('override: already-lowercase key unchanged', norm('{"other@company.com": 67890}')['other@company.com'], 67890);
  check('override: JSON "null" does not crash (returns {})', norm('null'), {});
  check('override: empty/undefined does not crash (returns {})', norm(undefined), {});
  check('override: non-object JSON ("123") does not crash (returns {})', norm('123'), {});
}

// --- config: placeholder-secret detection (fail-fast startup) ---
check('placeholder: changeme detected', isPlaceholder('changeme'), true);
check('placeholder: replace-me detected', isPlaceholder('replace-me'), true);
check('placeholder: case-insensitive', isPlaceholder('CHANGE_ME'), true);
check('placeholder: trimmed', isPlaceholder('  secret  '), true);
check('placeholder: real secret not flagged', isPlaceholder('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4'), false);
check('placeholder: non-string not flagged', isPlaceholder(12345), false);

// --- loopback bind host detection ---
check('loopback: 127.0.0.1', isLoopbackBindHost('127.0.0.1'), true);
check('loopback: 127.0.0.5 (127/8)', isLoopbackBindHost('127.0.0.5'), true);
check('loopback: localhost', isLoopbackBindHost('localhost'), true);
check('loopback: ::1', isLoopbackBindHost('::1'), true);
check('loopback: [::1] bracketed', isLoopbackBindHost('[::1]'), true);
check('loopback: ::ffff:127.0.0.1 mapped', isLoopbackBindHost('::ffff:127.0.0.1'), true);
check('loopback: 0.0.0.0 is NOT loopback', isLoopbackBindHost('0.0.0.0'), false);
check('loopback: 192.168.1.1 not loopback', isLoopbackBindHost('192.168.1.1'), false);
check('loopback: 256.0.0.1 invalid octet', isLoopbackBindHost('256.0.0.1'), false);
check('loopback: empty not loopback', isLoopbackBindHost(''), false);

// --- resolveBindHost: dev forces loopback, prod honors HOST ---
check('bind: dev (empty s2s) forces 127.0.0.1', resolveBindHost({ S2S_SECRET: '' }).host, '127.0.0.1');
check('bind: dev + loopback HOST ok', resolveBindHost({ S2S_SECRET: '', HOST: '127.0.0.1' }).errors.length, 0);
check('bind: dev + non-loopback HOST refused', resolveBindHost({ S2S_SECRET: '', HOST: '0.0.0.0' }).errors.length, 1);
check('bind: real s2s, no HOST → 0.0.0.0', resolveBindHost({ S2S_SECRET: 'a1b2c3d4' }).host, '0.0.0.0');
check('bind: real s2s + HOST honored', resolveBindHost({ S2S_SECRET: 'a1b2c3d4', HOST: '10.0.0.5' }).host, '10.0.0.5');
check('bind: placeholder s2s counts as no-real (dev)', resolveBindHost({ S2S_SECRET: 'changeme' }).host, '127.0.0.1');

// --- isWriteTool: prefix classification of the real 110-tool surface ---
check('search tool is read', isWriteTool('autotask_search_tickets'), false);
check('get tool is read', isWriteTool('autotask_get_ticket_details'), false);
check('list tool is read', isWriteTool('autotask_list_categories'), false);
check('test tool is read', isWriteTool('autotask_test_connection'), false);
check('router is read', isWriteTool('autotask_router'), false);
check('create tool is write', isWriteTool('autotask_create_ticket'), true);
check('update tool is write', isWriteTool('autotask_update_ticket'), true);
check('delete tool is write', isWriteTool('autotask_delete_ticket'), true);
check('raw_request is write', isWriteTool('autotask_raw_request'), true);
check('unknown tool defaults to write (fail-safe)', isWriteTool('autotask_something_new'), true);
check('null/empty is not a write', isWriteTool(null), false);

// --- readOnlyHint: vendor's own classification takes precedence ---
{
  const tool = 'autotask_experimental_thing'; // not a read prefix, not in READ_EXACT
  check('hint: unknown tool is write before tools/list (fail-safe)', isWriteTool(tool), true);
  readOnlyHints.add(tool); // as if harvested from a tools/list readOnlyHint:true
  check('hint: vendor readOnlyHint:true makes it a read', isWriteTool(tool), false);
  readOnlyHints.delete(tool);
  check('hint: removed again → write (fail-safe restored)', isWriteTool(tool), true);
}

// --- writeToolInCall: JSON-RPC inspection (takes a parsed message or batch) ---
const rpc = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

check('direct read call passes', writeToolInCall(rpc('autotask_search_tickets', {})), null);
check('direct write call caught', writeToolInCall(rpc('autotask_create_ticket', {})), 'autotask_create_ticket');
check('raw_request caught', writeToolInCall(rpc('autotask_raw_request', {})), 'autotask_raw_request');
check('batch with a write is caught', writeToolInCall([rpc('autotask_search_tickets', {}), rpc('autotask_create_ticket', {})]), 'autotask_create_ticket');
check('batch of reads passes', writeToolInCall([rpc('autotask_search_tickets', {}), rpc('autotask_get_ticket_details', {})]), null);
check('batch with write via execute_tool caught', writeToolInCall([rpc('autotask_execute_tool', { tool: 'autotask_delete_ticket' })]), 'autotask_delete_ticket');
check('non-tools/call in batch passes', writeToolInCall([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]), null);
check(
  'write smuggled via execute_tool caught',
  writeToolInCall(rpc('autotask_execute_tool', { tool: 'autotask_update_ticket' })),
  'autotask_update_ticket'
);
check(
  'read via execute_tool passes',
  writeToolInCall(rpc('autotask_execute_tool', { tool: 'autotask_search_tickets' })),
  null
);
check('non tools/call method passes', writeToolInCall(Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')), null);
check('non-JSON body passes', writeToolInCall(Buffer.from('not json')), null);
check('empty body passes', writeToolInCall(Buffer.alloc(0)), null);

// --- docs-as-tools ---
const coreHits = searchDocs('checklist checkboxes ticket', 3);
check('docs: checklist query surfaces core-objects doc', coreHits.some((h) => h.name === 'autotask-core-objects.md'), true);
const schedHits = searchDocs('recurring monthly schedule', 3);
check('docs: schedule query hits schedules doc', schedHits[0]?.name, 'schedules-and-recurring-work.md');
const timeHits = searchDocs('log time entry billable', 3);
check('docs: time query surfaces time-entries doc', timeHits.some((h) => h.name === 'time-entries-and-billing.md'), true);
check('docs: nonsense query returns nothing', searchDocs('zzzqqq xyy', 3).length, 0);

// --- entity reference layer (scraped docs/entities/*.md) ---
const taskHits = searchDocs('task parent field subtask', 3);
check('docs: field query ranks Tasks entity doc first', taskHits[0]?.name, 'entities/Tasks.md');
const timeHits2 = searchDocs('time entry billable hours field', 3);
check('docs: field query ranks TimeEntries entity doc first', timeHits2[0]?.name, 'entities/TimeEntries.md');

// --- getDoc: resolve a doc by several name forms ---
const docBare = getDoc('Tasks');
check('getDoc: bare entity name resolves', docBare ? docBare.includes('parentTaskID') || docBare.includes('## Fields') : false, true);
const docRel = getDoc('entities/Tasks.md');
check('getDoc: relative path resolves to same doc', docRel === docBare, true);
const docMd = getDoc('Tasks.md');
check('getDoc: filename-with-md resolves to same doc', docMd === docBare, true);
check('getDoc: unknown name returns null', getDoc('NotARealEntity'), null);
check('getDoc: curated doc still resolvable', getDoc('autotask-core-objects.md') ? true : false, true);

// --- get tool is defined ---
check('DOCS_GET_TOOL has a name', DOCS_GET_TOOL.name, 'autotask_docs_get');

function fakeUpstream(ct, bodyStr) {
  let sent = false;
  return {
    status: 200,
    headers: { get: (k) => (k === 'content-type' ? ct : '123') },
    body: {
      getReader: () => ({
        read: async () =>
          sent ? { done: true } : (sent = true, { done: false, value: Buffer.from(bodyStr) }),
      }),
    },
  };
}

const jsonList = JSON.stringify({
  jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'autotask_search_tickets' }] },
});
const mergedJson = JSON.parse(await transformToolsList(fakeUpstream('application/json', jsonList)));
check('merge: JSON tools/list gains search tool', mergedJson.result.tools.some((t) => t.name === 'autotask_docs_search'), true);
check('merge: JSON tools/list gains get tool', mergedJson.result.tools.some((t) => t.name === 'autotask_docs_get'), true);
check('merge: original tools preserved', mergedJson.result.tools.some((t) => t.name === 'autotask_search_tickets'), true);

const sseList = 'event: message\ndata: ' + jsonList + '\n\n';
const mergedSse = await transformToolsList(fakeUpstream('text/event-stream', sseList));
check('merge: SSE tools/list gains search tool', mergedSse.includes('autotask_docs_search'), true);
check('merge: SSE tools/list gains get tool', mergedSse.includes('autotask_docs_get'), true);

const other = await transformToolsList(fakeUpstream('application/json', '{"jsonrpc":"2.0","id":1,"result":{}}'));
check('merge: non-tools/list passes through (null)', other, null);

// --- merge harvests the upstream's readOnlyHint annotations ---
{
  const hinted = 'autotask_hinted_read';
  const hintedList = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: hinted, annotations: { readOnlyHint: true } }] } });
  await transformToolsList(fakeUpstream('application/json', hintedList));
  check('merge: readOnlyHint harvested into the gate', readOnlyHints.has(hinted), true);
  check('gate: harvested hint tool is a read', isWriteTool(hinted), false);
  readOnlyHints.delete(hinted);
}

// --- sanitizeHeaderValue: control chars stripped, length capped ---
check('sanitize: strips control chars', sanitizeHeaderValue('abc\x00def\x1fghi'), 'abcdefghi');
check('sanitize: trims whitespace', sanitizeHeaderValue('  padded  '), 'padded');
check('sanitize: caps length', sanitizeHeaderValue('x'.repeat(300), 10).length, 10);
check('sanitize: null → empty string', sanitizeHeaderValue(null), '');

// --- stolen from autotask-mcp: expanded placeholder list + template detection ---
check('placeholder: unresolved ${...} template', isPlaceholder('${user_config.s2s_secret}'), true);
check('placeholder: password', isPlaceholder('password'), true);
check('placeholder: test', isPlaceholder('test'), true);
check('placeholder: xxxx', isPlaceholder('xxxx'), true);
check('placeholder: real 64-hex secret not flagged', isPlaceholder('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'), false);

// --- stolen: cache is bounded (MAX_CACHE_ENTRIES, evict oldest) ---
{
  resourceCache.clear();
  for (let i = 0; i < MAX_CACHE_ENTRIES + 5; i++) cacheSet(`u${i}@x.com`, { id: i, at: Date.now() });
  check('cache cap: size bounded', resourceCache.size <= MAX_CACHE_ENTRIES, true);
  check('cache cap: newest entry kept', resourceCache.has(`u${MAX_CACHE_ENTRIES + 4}@x.com`), true);
  check('cache cap: oldest evicted', resourceCache.has('u0@x.com'), false);
}

// --- stolen: concurrent lookups for one user share a single query ---
{
  resourceCache.clear();
  const origFetch = globalThis.fetch;
  let queryCalls = 0;
  globalThis.fetch = async (url, opts) => {
    if (url.includes('zoneInformation')) return { ok: true, json: async () => ({ url: 'https://na1.autotask.net/atservicesrest/api' }) };
    if (url.includes('Resources/query')) { queryCalls++; await new Promise((r) => setTimeout(r, 20)); return { ok: true, json: async () => ({ items: [{ id: 42, email: 'tech@example.com', isActive: true }] }) }; }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    const [a, b] = await Promise.all([resolveResourceId('tech@example.com'), resolveResourceId('tech@example.com')]);
    check('inflight: both callers get the same id', [a, b], [42, 42]);
    check('inflight: only one query fired', queryCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
}

// --- stolen: resource lookup filters to ACTIVE resources ---
{
  resourceCache.clear();
  const origFetch = globalThis.fetch;
  let lastBody = null;
  globalThis.fetch = async (url, opts) => {
    if (url.includes('zoneInformation')) return { ok: true, json: async () => ({ url: 'https://na1.autotask.net/atservicesrest/api' }) };
    if (url.includes('Resources/query')) { lastBody = JSON.parse(opts.body); return { ok: true, json: async () => ({ items: [{ id: 7, email: 'gone@example.com', isActive: true }] }) }; }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    const id = await resolveResourceId('gone@example.com');
    check('isActive: resolves the active resource', id, 7);
    check('isActive: query filters isActive=true', lastBody.filter.some((f) => f.field === 'isActive' && f.value === true), true);
  } finally {
    globalThis.fetch = origFetch;
  }
}

// --- stolen: a full result page is treated as ambiguous (fail closed) ---
{
  resourceCache.clear();
  const origFetch = globalThis.fetch;
  const five = Array.from({ length: 5 }, (_, i) => ({ id: i, email: `x${i}@example.com`, isActive: true }));
  globalThis.fetch = async (url) => {
    if (url.includes('zoneInformation')) return { ok: true, json: async () => ({ url: 'https://na1.autotask.net/atservicesrest/api' }) };
    if (url.includes('Resources/query')) return { ok: true, json: async () => ({ items: five }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    await resolveResourceId('x0@example.com');
    check('full page: throws (ambiguous)', false, true);
  } catch (e) {
    check('full page: throws 403', e.status, 403);
  } finally {
    globalThis.fetch = origFetch;
  }
}

// --- F2: read-only is the fail-safe default ---
check('F2: readOnly defaults to true when unset', CFG.readOnly, true);

// --- F1: the meta-tool's real arg is toolName ---
{
  const r = { method: 'tools/call', params: { name: 'autotask_execute_tool', arguments: { toolName: 'autotask_create_ticket' } } };
  check('F1: targetTool reads toolName', targetTool(r), 'autotask_create_ticket');
  const legacy = { method: 'tools/call', params: { name: 'autotask_execute_tool', arguments: { tool: 'autotask_create_ticket' } } };
  check('F1: targetTool falls back to tool', targetTool(legacy), 'autotask_create_ticket');
  const direct = { method: 'tools/call', params: { name: 'autotask_search_tickets' } };
  check('F1: targetTool passes direct name through', targetTool(direct), 'autotask_search_tickets');
  // the actual F1 bug: a write in the meta-tool must be caught by the read-only gate
  check('F1: write in meta-tool (toolName) is caught', writeToolInCall(r), 'autotask_create_ticket');
}

// --- policyDecision: raw_request always blocked, allow-list, role-gated writes ---
{
  const ro = { method: 'tools/call', params: { name: 'autotask_raw_request', arguments: { method: 'POST', path: '/Tickets' } } };
  check('policy: raw_request blocked even when not readOnly', policyDecision(ro, { roles: ['Autotask.Writer'] }), 'blocked: autotask_raw_request');

  TOOL_ALLOWLIST.add('autotask_search_tickets');
  const listed = { method: 'tools/call', params: { name: 'autotask_search_tickets' } };
  const unlisted = { method: 'tools/call', params: { name: 'autotask_get_company' } };
  check('policy: allow-listed tool passes', policyDecision(listed, { roles: [] }), null);
  check('policy: non-allow-listed tool rejected', policyDecision(unlisted, { roles: [] }), 'not allow-listed: autotask_get_company');
  TOOL_ALLOWLIST.clear();

  // write needs read-only-off + the writer role
  const w = { method: 'tools/call', params: { name: 'autotask_create_ticket' } };
  const savedReadOnly = CFG.readOnly;
  CFG.readOnly = false;
  CFG.requiredAppRoles = ['Autotask.Writer'];
  check('policy: write without role rejected', policyDecision(w, { roles: [] }), 'write not permitted: autotask_create_ticket needs the Autotask.Writer role');
  check('policy: write with role passes', policyDecision(w, { roles: ['Autotask.Writer'] }), null);
  CFG.requiredAppRoles = [];
  CFG.readOnly = savedReadOnly;
}

// --- F5: exact-match-only drops the loose single match ---
{
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.includes('zoneInformation')) return { ok: true, json: async () => ({ url: 'https://na1.autotask.net/atservicesrest/api' }) };
    if (url.includes('Resources/query')) return { ok: true, json: async () => ({ items: [{ id: 9, email: 'someone-else@example.com', isActive: true }] }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    resourceCache.clear();
    CFG.exactEmailOnly = true;
    let threw = null;
    try { await resolveResourceId('me@example.com', 'oid-1'); } catch (e) { threw = e; }
    check('F5: exact-only rejects a loose single match', threw && threw.status, 403);

    resourceCache.clear();
    CFG.exactEmailOnly = false;
    const id = await resolveResourceId('me@example.com', 'oid-2');
    check('F5: loose mode accepts the single match', id, 9);
    CFG.exactEmailOnly = true;
  } finally {
    globalThis.fetch = origFetch;
  }
}

// --- F4: cache is keyed on oid, not upn ---
{
  resourceCache.clear();
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    if (url.includes('zoneInformation')) return { ok: true, json: async () => ({ url: 'https://na1.autotask.net/atservicesrest/api' }) };
    if (url.includes('Resources/query')) { calls++; return { ok: true, json: async () => ({ items: [{ id: 5, email: 'tech@example.com', isActive: true }] }) }; }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    await resolveResourceId('tech@example.com', 'oid-A');
    await resolveResourceId('tech@example.com', 'oid-A'); // same oid → cached, no second query
    check('F4: same oid reuses the cache (one query)', calls, 1);
    check('F4: cache keyed on oid', resourceCache.has('oid-A'), true);
  } finally {
    globalThis.fetch = origFetch;
  }
}

// --- scope claim: Entra uses 'scp' in JWT, not 'scope' ---
{
  // policyDecision doesn't reach the scope check; test CFG.requiredScope behaviour
  // by probing the check directly via a mock claims object.
  const checkScope = (claims) => {
    const r = CFG.requiredScope;
    return r ? String(claims.scp || claims.scope || '').split(' ').includes(r) : true;
  };
  const saved = CFG.requiredScope;
  CFG.requiredScope = 'Autotask.Access';
  check('scp: Entra-style scp claim passes', checkScope({ scp: 'Autotask.Access' }), true);
  check('scp: scope claim also accepted (fallback)', checkScope({ scope: 'Autotask.Access' }), true);
  check('scp: wrong scope in scp fails', checkScope({ scp: 'OtherScope' }), false);
  check('scp: missing scp and scope fails', checkScope({}), false);
  check('scp: qualified form in scp fails (bare expected)', checkScope({ scp: 'api://67b1a1a9-b783-4a4e-ad8b-7b8f3a6d5005/Autotask.Access' }), false);
  CFG.requiredScope = saved;
}

// --- MCP 2026-07-28 standard headers are forwarded upstream ---
{
  const fwd = mcpForwardHeaders({
    'mcp-method': 'server/discover',
    'mcp-name': 'autotask_search_tickets',
    'mcp-protocol-version': '2026-07-28',
    'mcp-session-id': 'abc',
    authorization: 'Bearer secret',
    'x-api-key': 'attacker',
    'x-impersonation-resource-id': '1',
    host: 'evil',
  });
  check('mcp hdr: Mcp-Method forwarded', fwd['mcp-method'], 'server/discover');
  check('mcp hdr: Mcp-Name forwarded', fwd['mcp-name'], 'autotask_search_tickets');
  check('mcp hdr: protocol version + session forwarded', [fwd['mcp-protocol-version'], fwd['mcp-session-id']], ['2026-07-28', 'abc']);
  check('mcp hdr: only mcp-* headers pass', Object.keys(fwd).sort(), ['mcp-method', 'mcp-name', 'mcp-protocol-version', 'mcp-session-id']);
  check('mcp hdr: control chars stripped', mcpForwardHeaders({ 'mcp-method': 'tools/call\r\nx-api-key: x' })['mcp-method'], 'tools/callx-api-key: x');
  const longUri = 'resource://' + 'a'.repeat(1000);
  check('mcp hdr: long Mcp-Name (URI) not truncated at 256', mcpForwardHeaders({ 'mcp-name': longUri })['mcp-name'], longUri);
  check('mcp hdr: empty input safe', mcpForwardHeaders(undefined), {});
}

// --- split runner: tools/list advertises read/write runners with readOnlyHint ---
{
  const upstreamList = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [
    { name: 'autotask_list_categories', inputSchema: { type: 'object' } },
    { name: 'autotask_list_category_tools', inputSchema: { type: 'object' } },
    { name: 'autotask_router', inputSchema: { type: 'object' } },
    { name: EXEC_TOOL, description: 'Execute any Autotask tool by name.', inputSchema: { type: 'object', properties: { toolName: { type: 'string' } }, required: ['toolName'] } },
    { name: 'autotask_create_ticket', inputSchema: { type: 'object' } },
    { name: 'autotask_search_odd', annotations: { readOnlyHint: false }, inputSchema: { type: 'object' } },
  ] } });
  const byName = (list) => Object.fromEntries(list.result.tools.map((t) => [t.name, t]));
  const saved = CFG.readOnly;

  CFG.readOnly = true;
  const ro = byName(JSON.parse(await transformToolsList(fakeUpstream('application/json', upstreamList))));
  check('split: upstream runner not advertised', EXEC_TOOL in ro, false);
  check('split: read runner advertised read-only', ro[EXEC_READ]?.annotations?.readOnlyHint, true);
  check('split: read runner keeps upstream inputSchema', ro[EXEC_READ]?.inputSchema?.required, ['toolName']);
  check('split: write runner hidden while READ_ONLY', EXEC_WRITE in ro, false);
  check('split: menu tools marked read-only', ['autotask_list_categories', 'autotask_list_category_tools', 'autotask_router'].map((n) => ro[n].annotations.readOnlyHint), [true, true, true]);
  check('split: docs tools marked read-only', [ro.autotask_docs_search.annotations.readOnlyHint, ro.autotask_docs_get.annotations.readOnlyHint], [true, true]);
  check('split: write tool marked not read-only', ro.autotask_create_ticket.annotations.readOnlyHint, false);
  check('split: upstream readOnlyHint:false wins over read-looking name', ro.autotask_search_odd.annotations.readOnlyHint, false);

  CFG.readOnly = false;
  const rw = byName(JSON.parse(await transformToolsList(fakeUpstream('application/json', upstreamList))));
  check('split: write runner advertised when writes on', rw[EXEC_WRITE]?.annotations?.readOnlyHint, false);
  check('split: read runner still advertised when writes on', rw[EXEC_READ]?.annotations?.readOnlyHint, true);

  const sse = await transformToolsList(fakeUpstream('text/event-stream', 'event: message\ndata: ' + upstreamList + '\n\n'));
  check('split: SSE tools/list also split', sse.includes(EXEC_READ) && !sse.includes(`"name":"${EXEC_TOOL}"`), true);
  CFG.readOnly = saved;
}

// --- split runner: tools/call rewritten back to the upstream runner ---
{
  const call = (name, toolName) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { toolName, arguments: {} } } });
  let r = call(EXEC_READ, 'autotask_search_tickets');
  check('rewrite: read runner + read tool passes', rewriteSplitExecute(r), { reason: null, changed: true });
  check('rewrite: read runner renamed to upstream runner', r.params.name, EXEC_TOOL);
  const savedMode = CFG.readOnly;
  CFG.readOnly = true;
  r = call(EXEC_READ, 'autotask_create_ticket');
  check('rewrite: READ_ONLY: write via read runner gets the read-only message', rewriteSplitExecute(r).reason, 'read-only pilot: autotask_create_ticket changes data, and writes are turned off');
  check('rewrite: READ_ONLY: direct runner points only at the read runner', rewriteSplitExecute(call(EXEC_TOOL, 'autotask_search_tickets')).reason, `call ${EXEC_READ}, not ${EXEC_TOOL}`);
  CFG.readOnly = false;
  r = call(EXEC_READ, 'autotask_create_ticket');
  check('rewrite: writes on: write via read runner points at the write runner', rewriteSplitExecute(r).reason, `autotask_create_ticket changes data: call it with ${EXEC_WRITE}`);
  r = call(EXEC_WRITE, 'autotask_create_ticket');
  check('rewrite: write runner + write tool renamed', [rewriteSplitExecute(r).reason, r.params.name], [null, EXEC_TOOL]);
  check('rewrite: writes on: direct upstream runner rejected', rewriteSplitExecute(call(EXEC_TOOL, 'autotask_search_tickets')).reason, `call ${EXEC_READ} or ${EXEC_WRITE}, not ${EXEC_TOOL}`);
  check('rewrite: missing toolName gets a clear reason', rewriteSplitExecute({ method: 'tools/call', params: { name: EXEC_READ, arguments: {} } }).reason, `${EXEC_READ} needs toolName`);
  check('rewrite: ordinary tool untouched', rewriteSplitExecute({ method: 'tools/call', params: { name: 'autotask_docs_search' } }), { reason: null, changed: false });
  check('rewrite: non-call untouched', rewriteSplitExecute({ method: 'tools/list' }), { reason: null, changed: false });
  check('rewrite: null safe', rewriteSplitExecute(null), { reason: null, changed: false });
  const batch = [call(EXEC_READ, 'autotask_search_tickets'), call(EXEC_READ, 'autotask_delete_ticket_charge')];
  check('rewrite: write smuggled in a batch via read runner rejected', rewriteSplitExecute(batch).reason, `autotask_delete_ticket_charge changes data: call it with ${EXEC_WRITE}`);
  CFG.readOnly = savedMode;

  const saved = CFG.readOnly;
  CFG.readOnly = true;
  r = call(EXEC_WRITE, 'autotask_create_ticket');
  rewriteSplitExecute(r);
  check('rewrite: write runner still blocked by READ_ONLY policy', policyDecision(r, { roles: [] }), readOnlyRefusal('autotask_create_ticket'));
  CFG.readOnly = saved;
}

// --- refusals: a tool result with isError for a single tools/call, JSON-RPC error otherwise ---
{
  const one = refusalBody({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'x' } }, 'nope');
  check('refusal: single call → 200', one.status, 200);
  check('refusal: single call → isError tool result with the reason', one.body, { jsonrpc: '2.0', id: 9, result: { content: [{ type: 'text', text: 'Refused by the Autotask gateway: nope' }], isError: true } });
  const batch = refusalBody([{ id: 1, method: 'tools/call' }], 'nope');
  check('refusal: batch → 403 JSON-RPC error, null id', [batch.status, batch.body.id, batch.body.error.code], [403, null, -32003]);
}

// --- advertised scope is qualified with the Application ID URI ---
{
  const [savedScope, savedAud] = [CFG.requiredScope, CFG.audiences];
  CFG.requiredScope = 'Autotask.Access';
  CFG.audiences = ['67b1a1a9-b783-4a4e-ad8b-7b8f3a6d5005', 'https://autotask.conceptdata.com.au'];
  check('scope: qualified with the https audience', advertisedScope(), 'https://autotask.conceptdata.com.au/Autotask.Access');
  CFG.audiences = ['67b1a1a9-b783-4a4e-ad8b-7b8f3a6d5005'];
  check('scope: bare when no URI audience', advertisedScope(), 'Autotask.Access');
  CFG.audiences = ['https://example.com/'];
  check('scope: trailing slash not doubled', advertisedScope(), 'https://example.com/Autotask.Access');
  CFG.requiredScope = 'api://x/Autotask.Access';
  check('scope: already-qualified left alone', advertisedScope(), 'api://x/Autotask.Access');
  CFG.requiredScope = '';
  check('scope: empty stays empty', advertisedScope(), '');
  [CFG.requiredScope, CFG.audiences] = [savedScope, savedAud];
}

// --- WRITE_APP_ROLE: writes need their own role; non-writers never see the write runner ---
{
  const saved = [CFG.readOnly, CFG.requiredAppRoles, CFG.writeAppRole];
  [CFG.readOnly, CFG.requiredAppRoles, CFG.writeAppRole] = [false, ['Autotask.User'], 'Autotask.Writer'];
  const reader = { roles: ['Autotask.User'] };
  const writer = { roles: ['Autotask.User', 'Autotask.Writer'] };
  const w = { method: 'tools/call', params: { name: 'autotask_create_ticket_note' } };
  check('writer role: reader cannot write', policyDecision(w, reader), 'write not permitted: autotask_create_ticket_note needs the Autotask.Writer role');
  check('writer role: writer can write', policyDecision(w, writer), null);
  check('writer role: canWrite', [canWrite(reader), canWrite(writer)], [false, true]);
  check('writer role: reads unaffected for a reader', policyDecision({ method: 'tools/call', params: { name: 'autotask_search_tickets' } }, reader), null);

  const call = (name, toolName) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { toolName, arguments: {} } } });
  check('writer role: reader sending a write via the read runner gets the role message',
    rewriteSplitExecute(call(EXEC_READ, 'autotask_create_ticket_note'), reader).reason, 'write not permitted: autotask_create_ticket_note needs the Autotask.Writer role');
  check('writer role: writer sending a write via the read runner is pointed at the write runner',
    rewriteSplitExecute(call(EXEC_READ, 'autotask_create_ticket_note'), writer).reason, `autotask_create_ticket_note changes data: call it with ${EXEC_WRITE}`);
  const viaWrite = call(EXEC_WRITE, 'autotask_create_ticket_note');
  check('writer role: writer through the write runner passes', [rewriteSplitExecute(viaWrite, writer).reason, policyDecision(viaWrite, writer)], [null, null]);
  const viaWriteReader = call(EXEC_WRITE, 'autotask_create_ticket_note');
  rewriteSplitExecute(viaWriteReader, reader);
  check('writer role: reader through the write runner refused by policy', policyDecision(viaWriteReader, reader), 'write not permitted: autotask_create_ticket_note needs the Autotask.Writer role');

  const list = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: EXEC_TOOL, inputSchema: { type: 'object' } }] } });
  const names = async (claims) => JSON.parse(await transformToolsList(fakeUpstream('application/json', list), claims)).result.tools.map((t) => t.name);
  check('writer role: reader sees no write runner', (await names(reader)).includes(EXEC_WRITE), false);
  check('writer role: writer sees the write runner', (await names(writer)).includes(EXEC_WRITE), true);

  CFG.writeAppRole = '';
  check('writer role: unset falls back to REQUIRED_APP_ROLE', [canWrite(reader), canWrite({ roles: [] })], [true, false]);
  // REQUIRED_APP_ROLE as a list: a writer alone gets in, and can still write
  CFG.writeAppRole = 'Autotask.Writer';
  CFG.requiredAppRoles = ['Autotask.User', 'Autotask.Writer'];
  const writerOnly = { roles: ['Autotask.Writer'] };
  check('required roles: user only, writer only, both, neither',
    [reader, writerOnly, writer, { roles: [] }, {}].map(hasRequiredRole), [true, true, true, false, false]);
  check('required roles: writer only can write, user only cannot', [canWrite(writerOnly), canWrite(reader)], [true, false]);
  CFG.requiredAppRoles = [];
  check('required roles: none configured lets any token in', hasRequiredRole({}), true);
  [CFG.readOnly, CFG.requiredAppRoles, CFG.writeAppRole] = saved;
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
