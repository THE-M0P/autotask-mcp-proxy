// Preload: serve the test JWKS in place of login.microsoftonline.com; everything else is real.
const real = globalThis.fetch;
const jwks = JSON.parse(process.env.E2E_JWKS);
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  const json = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
  if (u.startsWith('https://login.microsoftonline.com/') && u.endsWith('/openid-configuration')) return json({ jwks_uri: 'https://stub.invalid/jwks' });
  if (u === 'https://stub.invalid/jwks') return json(jwks);
  return real(url, opts);
};
