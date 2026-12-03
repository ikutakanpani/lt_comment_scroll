'use strict';

// 試験用の偽の IdP（Google・GitHub の振る舞いをまねる）。仕様: doc/v2/03_accounts_auth.md §9
//   http://127.0.0.1:<port>/google（OIDC: discovery・token・jwks）、/github（OAuth 2.0: access_token・api/user・api/user/emails）。
//   ログインの画面は無い。試験が start の返した URL を issueCode に渡し、そこに入っている state・nonce・PKCE で
//   コードを作ってから、LT の戻り（/auth/sso/{idp}/callback）を呼ぶ。
//   トークンの窓口は本物と同じことを確かめる: コードは 1 回だけ・redirect_uri・client_id・client secret・PKCE。

const http = require('node:http');
const crypto = require('node:crypto');

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/**
 * @param {{ google: {clientId: string, clientSecret: string}, github: {clientId: string, clientSecret: string} }} clients
 */
async function startFakeIdp(clients) {
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = 'fake-key-1';
  const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  const codes = new Map(); // code → {kind, profile, nonce, challenge, redirectUri, clientId}
  const githubTokens = new Map(); // access token → profile
  const log = []; // 窓口への要求（試験が確かめる）
  const tamper = { idToken: null, githubToken: null }; // 次の ID トークンの中身を変える（試験: nonce・aud の誤り）。
  // githubToken: 次の GitHub のトークンの応答を {status, body} に置き換える（1 回だけ。GitHub は誤りも 200 で返す）
  let base = '';

  const signIdToken = (claims) => {
    const input = `${b64({ alg: 'RS256', kid, typ: 'JWT' })}.${b64(claims)}`;
    return `${input}.${crypto.sign('sha256', Buffer.from(input), rsa.privateKey).toString('base64url')}`;
  };
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  async function token(kind, req, res) {
    const f = new URLSearchParams(await readBody(req));
    log.push({ kind, path: 'token', params: Object.fromEntries(f) });
    const c = codes.get(f.get('code'));
    codes.delete(f.get('code')); // 1 回だけ
    const conf = clients[kind];
    if (!c || c.kind !== kind) return json(res, 400, { error: 'invalid_grant' });
    if (f.get('grant_type') !== 'authorization_code' || f.get('redirect_uri') !== c.redirectUri || f.get('client_id') !== conf.clientId) {
      return json(res, 400, { error: 'invalid_request' });
    }
    if (f.get('client_secret') !== conf.clientSecret) return json(res, 401, { error: 'invalid_client' });
    if (c.challenge) {
      const v = f.get('code_verifier') || '';
      if (crypto.createHash('sha256').update(v).digest('base64url') !== c.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE' });
    }
    if (kind === 'github' && tamper.githubToken) {
      const t = tamper.githubToken;
      tamper.githubToken = null;
      return json(res, t.status, t.body);
    }
    if (kind === 'github') {
      const at = crypto.randomBytes(16).toString('hex');
      githubTokens.set(at, c.profile);
      return json(res, 200, { access_token: at, token_type: 'bearer', scope: 'read:user,user:email' });
    }
    const now = Math.floor(Date.now() / 1000);
    const p = c.profile;
    const claims = {
      iss: `${base}/${kind}`, aud: conf.clientId, sub: p.sub, iat: now, exp: now + 600, nonce: c.nonce,
      ...(p.email ? { email: p.email, email_verified: p.emailVerified !== false } : {}),
      ...(p.name ? { name: p.name } : {}),
      ...(tamper.idToken || {}),
    };
    tamper.idToken = null;
    return json(res, 200, { access_token: crypto.randomBytes(16).toString('hex'), token_type: 'Bearer', expires_in: 3600, id_token: signIdToken(claims) });
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, base);
    const [, kind, ...rest] = u.pathname.split('/');
    const path = rest.join('/');
    try {
      if (kind === 'google' && path === '.well-known/openid-configuration') {
        return json(res, 200, {
          issuer: `${base}/${kind}`,
          authorization_endpoint: `${base}/${kind}/authorize`,
          token_endpoint: `${base}/${kind}/token`,
          jwks_uri: `${base}/${kind}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
          code_challenge_methods_supported: ['plain', 'S256'],
        });
      }
      if (kind === 'google' && path === 'jwks') return json(res, 200, { keys: [jwk] });
      if (kind === 'google' && path === 'token' && req.method === 'POST') return token(kind, req, res);
      if (kind === 'github' && path === 'login/oauth/access_token' && req.method === 'POST') return token('github', req, res);
      if (kind === 'github' && path.startsWith('api/')) {
        const at = (req.headers.authorization || '').replace(/^Bearer /, '');
        const p = githubTokens.get(at);
        if (!p) return json(res, 401, { message: 'Bad credentials' });
        if (path === 'api/user') return json(res, 200, { id: Number(p.sub), login: p.login || 'octo', name: p.name ?? null });
        if (path === 'api/user/emails') return json(res, 200, p.emails || []);
      }
      return json(res, 404, { error: 'not_found' });
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    log,
    tamper,
    /** LT の createSso に渡す窓口の差し替え */
    overrides: {
      google: { issuer: `${base}/google` },
      github: {
        authorizationEndpoint: `${base}/github/login/oauth/authorize`,
        tokenEndpoint: `${base}/github/login/oauth/access_token`,
        api: `${base}/github/api`,
      },
    },
    /**
     * 利用者が IdP でログインして同意した、ことにする。start の返した認可 URL を確かめ、コードを作る。
     * @returns {{ code: string, state: string, url: URL, iss?: string }} url は認可の要求（試験が中身を確かめる）。iss は戻りに付ける発行者
     */
    issueCode(kind, authorizeUrl, profile) {
      const url = new URL(authorizeUrl);
      const q = url.searchParams;
      if (q.get('client_id') !== clients[kind].clientId) throw new Error(`client_id が違う: ${q.get('client_id')}`);
      const code = crypto.randomBytes(16).toString('hex');
      codes.set(code, {
        kind, profile, nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri'), clientId: q.get('client_id'),
      });
      // GitHub は戻りの URL に iss（RFC 9207）を付ける（2026 年 4 月ごろから。本物と同じ値）
      return { code, state: q.get('state'), url, ...(kind === 'github' ? { iss: 'https://github.com/login/oauth' } : {}) };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = { startFakeIdp };
