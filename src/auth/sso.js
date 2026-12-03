'use strict';

// 外部 SSO（Google・GitHub）。仕様: doc/v2/03_accounts_auth.md §9、05_database.md §4.5
//   Apple は Apple Developer Program（有料）が要るので実装しない（利用者の判断。2026-11-30。03 §9）。
//   IdP はサーバ全体で 1 社 1 つ（identity_providers。秘密はマスターキーで暗号化）。本人は (IdP, subject) で識別し、
//   メールアドレスでは結び付けない。途中状態は auth_flows（kind=oidc・10 分）と、ブラウザに結び付ける Cookie
//   （値は flowId と乱数。DB には乱数の SHA-256 だけ）。IdP のトークンは保存しない。
//   PKCE・state・nonce・ID トークンの検証（iss・aud・exp・iat・nonce・JWKS の署名）は openid-client に任せる。
//   すべて ltcs_system（src/auth/ の部品）から呼ぶ。

const crypto = require('node:crypto');
const client = require('openid-client');
const { randomToken } = require('../services/crypto');
const { createFlow, consumeFlow, peekFlow } = require('./flows');

const FLOW_TTL_SEC = 600;
const KINDS = Object.freeze(['google', 'github']);

// 各社の決まり（03 §9.1）。窓口の URL は試験で差し替える（createSso の overrides）
const DEFS = Object.freeze({
  google: { name: 'Google', issuer: 'https://accounts.google.com', scope: 'openid email profile', oidc: true, pkce: true },
  github: {
    // issuer: GitHub が認可の応答（戻りの URL）に付ける iss（RFC 9207）と同じ値。2026 年 4 月ごろから付くようになり、
    // 'https://github.com' のままだと、ライブラリが「発行者が違う」として引き換えの前に断っていた（2026-12-02）
    name: 'GitHub', issuer: 'https://github.com/login/oauth', scope: 'read:user user:email', oidc: false, pkce: true,
    authorizationEndpoint: 'https://github.com/login/oauth/authorize',
    tokenEndpoint: 'https://github.com/login/oauth/access_token',
    api: 'https://api.github.com',
  },
});

const purposeOf = (kind) => `idp:${kind}:secret`;
const hashHex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length
  && crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

/** 失敗の理由（画面の ?sso= に付ける。画面が日本語の文言にする） */
class SsoError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/** Cookie の値（"flowId.乱数"）を分ける。形が違えば null。 */
function parseBinding(value) {
  if (typeof value !== 'string') return null;
  const m = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(value);
  return m ? { flowId: m[1], secret: m[2] } : null;
}

// ===== 台帳（identity_providers）=====

const PROVIDER_COLS = 'id, kind, slug, display_name, client_id, allow_signup, enabled, updated_at';

/** 設定済みの IdP（秘密なし）。 */
async function listProviders(q) {
  const r = await q(`SELECT ${PROVIDER_COLS},
                            (SELECT count(*)::int FROM external_identities x WHERE x.provider_id = p.id) AS linked
                       FROM identity_providers p WHERE kind = ANY($1::text[]) ORDER BY array_position($1::text[], kind)`, [KINDS]);
  return r.rows;
}

/** 1 社（秘密を復号して）。無ければ null。 */
async function getProvider(q, cipher, kind) {
  if (!KINDS.includes(kind)) return null;
  const r = await q(`SELECT ${PROVIDER_COLS}, client_secret_enc FROM identity_providers WHERE kind = $1`, [kind]);
  const row = r.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    name: row.display_name,
    clientId: row.client_id,
    allowSignup: row.allow_signup,
    enabled: row.enabled,
    secret: cipher.decrypt(row.client_secret_enc, purposeOf(kind)).toString('utf8'),
  };
}

/**
 * 設定する（無ければ作る）。秘密は省けば今のまま（作るときは要る）。
 * @returns {Promise<{created: boolean, id: string}>}
 */
async function saveProvider(q, cipher, kind, v) {
  const cur = await q('SELECT id FROM identity_providers WHERE kind = $1 FOR UPDATE', [kind]);
  const d = DEFS[kind];
  const secretEnc = v.secret ? cipher.encrypt(v.secret, purposeOf(kind)) : null;
  if (!cur.rowCount) {
    const r = await q(
      `INSERT INTO identity_providers (kind, slug, display_name, issuer, client_id, client_secret_enc, scopes, allow_signup, enabled)
       VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [kind, v.displayName || d.name, d.issuer, v.clientId, secretEnc, d.scope, v.allowSignup, v.enabled],
    );
    return { created: true, id: r.rows[0].id };
  }
  await q(
    `UPDATE identity_providers
        SET display_name = $2, client_id = $3, client_secret_enc = COALESCE($4, client_secret_enc),
            allow_signup = $5, enabled = $6, issuer = $7
      WHERE id = $1`,
    [cur.rows[0].id, v.displayName || d.name, v.clientId, secretEnc, v.allowSignup, v.enabled, d.issuer],
  );
  return { created: false, id: cur.rows[0].id };
}

// ===== 連携（external_identities）=====

async function findIdentity(q, providerId, subject) {
  const r = await q(
    `SELECT x.id, x.user_id, u.status, u.nickname
       FROM external_identities x JOIN users u ON u.id = x.user_id
      WHERE x.provider_id = $1 AND x.subject = $2`,
    [providerId, subject],
  );
  return r.rows[0] || null;
}

/** ログイン方法の数（パスキーと連携の合計。最後の 1 つは消せない。03 §8・§9.2） */
async function loginMethodCount(q, userId) {
  const r = await q(
    `SELECT (SELECT count(*) FROM passkeys WHERE user_id = $1)::int + (SELECT count(*) FROM external_identities WHERE user_id = $1)::int AS n`,
    [userId],
  );
  return r.rows[0].n;
}

/** 自分の連携の一覧（IdP の種類・名前・IdP 上のメール・日時） */
async function listIdentities(q, userId) {
  const r = await q(
    `SELECT x.id, p.kind, p.display_name, x.email, x.created_at, x.last_used_at
       FROM external_identities x JOIN identity_providers p ON p.id = x.provider_id
      WHERE x.user_id = $1 ORDER BY x.created_at`,
    [userId],
  );
  return r.rows;
}

// ===== 流れ =====

/**
 * @param {{ cipher: object, publicOrigin: string, overrides?: object, insecure?: boolean, log?: object }} o
 *   overrides: 試験用に各社の窓口を差し替える（{google: {issuer}, github: {authorizationEndpoint, tokenEndpoint, api}}）。
 *   insecure: 試験の http の IdP を許す。
 */
/**
 * IdP がトークンの窓口で返した誤りの種類（error と error_description）だけを、ログに足す形で取り出す。本文のほかの値
 * （トークンなど）は書かない。GitHub は誤りも HTTP 200 の本文 {error, error_description} で返すので、ライブラリは
 * 「トークンが無い」としか言わない（例: unverified_user_email・incorrect_client_credentials・redirect_uri_mismatch・
 * bad_verification_code）。2026-12-02: 本番で GitHub の登録が失敗し、理由がログに残らなかった。
 * @returns {string} ' [error: error_description]' か ''
 */
function idpErrorOf(e) {
  const candidates = [e, e && e.cause, e && e.cause && e.cause.cause && e.cause.cause.body, e && e.cause && e.cause.body];
  const found = candidates.find((o) => o && typeof o === 'object' && typeof o.error === 'string' && o.error);
  if (!found) return '';
  const clean = (s, n) => String(s).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, n);
  const desc = typeof found.error_description === 'string' && found.error_description ? `: ${clean(found.error_description, 160)}` : '';
  return ` [${clean(found.error, 60)}${desc}]`;
}

/**
 * 引き換えの失敗の詳しい理由。IdP の誤りの種類（idpErrorOf）があればそれ、無ければライブラリが断った理由の文
 * （例: unexpected "iss" (issuer) response parameter value。値は含まない固定の文）を括弧で足す。
 */
function failureDetailOf(e) {
  const idp = idpErrorOf(e);
  if (idp) return idp;
  const m = e && e.cause && typeof e.cause.message === 'string' ? e.cause.message : '';
  return m && m !== (e && e.message) ? ` (${m.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 160)})` : '';
}

function createSso({ cipher, publicOrigin, overrides = {}, insecure = false, log = console }) {
  const metaCache = new Map(); // kind → {at, meta}（discovery の結果。1 時間）
  const def = (kind) => ({ ...DEFS[kind], ...(overrides[kind] || {}) });
  const redirectUri = (kind) => `${publicOrigin}/auth/sso/${kind}/callback`;

  async function serverMetadata(kind) {
    const d = def(kind);
    if (!d.oidc) return { issuer: d.issuer, authorization_endpoint: d.authorizationEndpoint, token_endpoint: d.tokenEndpoint };
    const hit = metaCache.get(kind);
    if (hit && Date.now() - hit.at < 3_600_000) return hit.meta;
    const conf = await client.discovery(new URL(d.issuer), 'discovery', undefined, client.None(),
      insecure ? { execute: [client.allowInsecureRequests] } : undefined);
    const meta = conf.serverMetadata();
    metaCache.set(kind, { at: Date.now(), meta });
    return meta;
  }

  async function configFor(p) {
    const d = def(p.kind);
    const meta = await serverMetadata(p.kind);
    const config = new client.Configuration(meta, p.clientId, undefined, client.ClientSecretPost(p.secret));
    if (insecure) client.allowInsecureRequests(config);
    if (d.oidc) client.enableNonRepudiationChecks(config); // ID トークンの署名も JWKS で確かめる
    return config;
  }

  /**
   * 始める: 途中状態を作り、IdP の認可 URL と結び付けの Cookie の値を返す。
   * @param {Function} q 自動コミットの接続
   * @param {object} p getProvider の結果
   * @param {{ intent: 'login'|'signup'|'link'|'reauth', userId?: string|null, sessionHash?: string|null,
   *           inviteId?: string|null, guestLinkId?: string|null, inviteToken?: string|null, returnTo?: string|null }} o
   */
  async function start(q, p, o) {
    const d = def(p.kind);
    const state = client.randomState();
    const nonce = d.oidc ? client.randomNonce() : null;
    const verifier = d.pkce ? client.randomPKCECodeVerifier() : null;
    const secret = randomToken();
    const config = await configFor(p); // 先に discovery（IdP に届かなければ途中状態を作らない）
    const flowId = await createFlow(q, 'oidc', {
      idp: p.kind,
      providerId: p.id,
      intent: o.intent,
      state,
      nonce,
      verifier,
      bind: hashHex(secret),
      userId: o.userId || null,
      sessionHash: o.sessionHash || null,
      inviteId: o.inviteId || null,
      guestLinkId: o.guestLinkId || null, // アカウントでの参加を受けるゲスト参加リンクから（03 §7.1）。inviteToken はそのリンクのトークン
      inviteToken: o.inviteToken ? cipher.encrypt(o.inviteToken, 'sso:invite').toString('base64') : null,
      returnTo: o.returnTo || null,
    }, FLOW_TTL_SEC);
    const params = { redirect_uri: redirectUri(p.kind), scope: d.scope, state };
    if (nonce) params.nonce = nonce;
    if (verifier) {
      params.code_challenge = await client.calculatePKCECodeChallenge(verifier);
      params.code_challenge_method = 'S256';
    }
    if (p.kind === 'google') params.prompt = 'select_account'; // 共用の端末でも、どのアカウントか選ばせる
    return { url: client.buildAuthorizationUrl(config, params).href, cookie: `${flowId}.${secret}` };
  }

  /**
   * 戻り: Cookie で途中状態を取り出して消す（1 回だけ）。Cookie が無い・合わない・期限切れは SsoError('expired')。
   * @returns {Promise<object>} 途中状態の payload（inviteToken は復号した値）
   */
  async function takeFlow(q, cookieValue, { flowKind = 'oidc', idp = null } = {}) {
    const b = parseBinding(cookieValue);
    if (!b) throw new SsoError('expired');
    const flow = await consumeFlow(q, b.flowId, flowKind);
    if (!flow || (idp && flow.idp !== idp) || (flowKind === 'signup' && !flow.sso) || !sameHex(flow.bind, hashHex(b.secret))) {
      throw new SsoError('expired');
    }
    return { ...flow, inviteToken: flow.inviteToken ? cipher.decrypt(Buffer.from(flow.inviteToken, 'base64'), 'sso:invite').toString('utf8') : null };
  }

  /** 登録の途中（kind=signup）を、消さずに見る（招待の画面に初期値を出す） */
  async function peekSignup(q, cookieValue) {
    const b = parseBinding(cookieValue);
    if (!b) return null;
    const flow = await peekFlow(q, b.flowId, 'signup');
    if (!flow || !flow.sso || !sameHex(flow.bind, hashHex(b.secret))) return null;
    return flow;
  }

  /** 登録の途中を作る（IdP から受け取った本人の情報。10 分）。Cookie の値を返す */
  async function holdSignup(q, flow, profile) {
    const secret = randomToken();
    const flowId = await createFlow(q, 'signup', {
      sso: true,
      idp: flow.idp,
      providerId: flow.providerId,
      subject: profile.subject,
      email: profile.email || null,
      emailVerified: !!profile.emailVerified,
      name: profile.name || null,
      inviteId: flow.inviteId,
      guestLinkId: flow.guestLinkId || null,
      inviteToken: flow.inviteToken ? cipher.encrypt(flow.inviteToken, 'sso:invite').toString('base64') : null,
      bind: hashHex(secret),
    }, FLOW_TTL_SEC);
    return `${flowId}.${secret}`;
  }

  /**
   * コードを引き換えて本人の情報を得る。
   * @param {object} p getProvider の結果
   * @param {object} flow takeFlow の結果
   * @param {Record<string, string>} params 戻りの値（query の code・state・iss・error）
   * @returns {Promise<{subject: string, email: string|null, emailVerified: boolean, name: string|null}>}
   */
  async function finish(p, flow, params) {
    if (params.error) throw new SsoError(params.error === 'access_denied' ? 'cancelled' : 'failed');
    const d = def(p.kind);
    const config = await configFor(p);
    const url = new URL(redirectUri(p.kind));
    // 認可の応答として読むのは code・state・iss だけ
    for (const k of ['code', 'state', 'iss']) if (typeof params[k] === 'string') url.searchParams.set(k, params[k]);
    const checks = { expectedState: flow.state, idTokenExpected: !!d.oidc };
    if (flow.verifier) checks.pkceCodeVerifier = flow.verifier;
    if (d.oidc) checks.expectedNonce = flow.nonce;
    let tokens;
    try {
      tokens = await client.authorizationCodeGrant(config, url, checks);
    } catch (e) {
      log.warn(`[sso] ${p.kind} の引き換えに失敗しました: ${e.code || ''} ${e.message}${failureDetailOf(e)}`.slice(0, 400));
      throw new SsoError('failed');
    }
    if (d.oidc) {
      const c = tokens.claims();
      if (!c || typeof c.sub !== 'string' || !c.sub) throw new SsoError('failed');
      const verified = c.email_verified === true || c.email_verified === 'true';
      return {
        subject: c.sub,
        email: typeof c.email === 'string' ? c.email : null,
        emailVerified: verified,
        name: typeof c.name === 'string' ? c.name : null,
      };
    }
    // GitHub: 利用者の番号（ログイン名は変えられる）と、primary かつ verified のメール
    const get = async (path) => {
      const r = await fetch(`${d.api}${path}`, {
        headers: {
          Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ltcs',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) throw new SsoError('failed', `GitHub ${path} ${r.status}`);
      return r.json();
    };
    let user;
    let emails = [];
    try {
      user = await get('/user');
      emails = await get('/user/emails').catch(() => []);
    } catch (e) {
      log.warn(`[sso] github の利用者を読めませんでした: ${e.message}`.slice(0, 300));
      throw new SsoError('failed');
    }
    if (!user || (typeof user.id !== 'number' && typeof user.id !== 'string')) throw new SsoError('failed');
    const list = Array.isArray(emails) ? emails : [];
    const primary = list.find((e) => e && e.primary && e.verified) || list.find((e) => e && e.verified);
    return {
      subject: String(user.id),
      email: primary && typeof primary.email === 'string' ? primary.email : null,
      emailVerified: !!primary,
      name: (typeof user.name === 'string' && user.name.trim()) || (typeof user.login === 'string' ? user.login : null),
    };
  }

  return { start, takeFlow, peekSignup, holdSignup, finish, redirectUri, def };
}

module.exports = {
  KINDS, DEFS, FLOW_TTL_SEC, SsoError, createSso, parseBinding,
  listProviders, getProvider, saveProvider, findIdentity, loginMethodCount, listIdentities,
};
