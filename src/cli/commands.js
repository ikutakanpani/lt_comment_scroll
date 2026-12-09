'use strict';

// ltcs のコマンド。仕様: doc/v2/03_accounts_auth.md §14・§15、05_database.md §10、07_media_servers.md §2・§3
//   操作はすべて監査ログに残す（実行者 = SUDO_USER）。Web のプロセスへの知らせ（開いている画面の切断）は
//   トランザクションの中で busBridge.publish する（コミットしたときだけ届く）。

const { record } = require('../services/audit');
const { publish } = require('../services/busBridge');
const { createInvite } = require('../auth/invites');
const { issueRecoveryLink } = require('../auth/recovery');
const { revokeUserSessions } = require('../auth/sessions');
const { normalizeLabel } = require('../auth/validate');
const { TENANT_SLUG_RE } = require('../authz/resolve');
const media = require('../services/mediaServers');
const { purge } = require('../services/purge');
const tenants = require('../domain/tenants');
const events = require('../domain/events');
const v1migration = require('./migrateV1');
const {
  UsageError, parse, parseDuration, parsePositiveInt, table, fmtTime, findUser, SELECT_USER, USER_COLUMNS,
} = require('./util');

const C = {};

async function tenantBySlug(q, slug, { forUpdate = false } = {}) {
  if (!TENANT_SLUG_RE.test(String(slug))) throw new UsageError(`テナントの slug の形が違います: ${slug}`);
  const r = await q(`SELECT id, slug, name, status FROM tenants WHERE slug = $1${forUpdate ? ' FOR UPDATE' : ''}`, [slug]);
  if (!r.rowCount) throw new Error(`テナントが見つかりません: ${slug}`);
  return r.rows[0];
}

async function serverByRef(q, ref) {
  const row = await media.findMediaServer(q, ref);
  if (!row) throw new Error(`中継サーバが見つかりません: ${ref}`);
  return row;
}

// ===================== テナント =====================

C['tenant create'] = async (ctx, args) => {
  const { values } = parse(args, { slug: { type: 'string' }, name: { type: 'string' } });
  if (!values.slug || !TENANT_SLUG_RE.test(values.slug)) throw new UsageError('--slug は英小文字・数字・ハイフン 3〜32 文字（先頭と末尾は英数字）');
  const name = normalizeLabel(values.name, 64);
  if (!name) throw new UsageError('--name は 1〜64 文字');
  const t = await ctx.tx(async (q) => {
    const dup = await q('SELECT 1 FROM tenants WHERE slug = $1', [values.slug]);
    if (dup.rowCount) throw new Error(`その slug はすでに使われています: ${values.slug}`);
    const r = (await q('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id, slug, name', [values.slug, name])).rows[0];
    await record(q, { tenantId: r.id, actor: ctx.actor, action: 'tenant.create', targetType: 'tenant', targetId: r.id, details: { slug: r.slug, name: r.name } });
    return r;
  });
  ctx.out(`テナントを作りました: ${t.slug}（${t.name}） id=${t.id}`);
  ctx.out(`次の手順: ltcs media-server allow <サーバ> --tenant ${t.slug} --default`);
  ctx.out(`          ltcs invite create --tenant ${t.slug} --approval auto --expires 1d --max-uses 1`);
  return 0;
};

C['tenant list'] = async (ctx, args) => {
  parse(args);
  const r = await ctx.q(
    `SELECT t.slug, t.name, t.status, t.created_at,
            (SELECT count(*) FROM tenant_memberships m WHERE m.tenant_id = t.id AND m.status = 'active') AS members,
            (SELECT count(*) FROM tenant_memberships m WHERE m.tenant_id = t.id AND m.status = 'pending') AS pending,
            (SELECT count(*) FROM role_assignments ra WHERE ra.tenant_id = t.id AND ra.role = 'tenant_admin') AS admins,
            (SELECT count(*) FROM events e WHERE e.tenant_id = t.id) AS events
       FROM tenants t ORDER BY t.slug`,
  );
  for (const line of table(r.rows, [
    ['slug', 'slug'], ['名前', 'name'], ['状態', (x) => (x.status === 'active' ? '有効' : '停止中')], ['メンバー', 'members'],
    ['申請中', 'pending'], ['テナント管理者', 'admins'], ['大会', 'events'], ['作成', (x) => fmtTime(x.created_at)],
  ])) ctx.out(line);
  return 0;
};

function setTenantStatus(status) {
  return async (ctx, args) => {
    const { positionals } = parse(args, {}, { positionals: 1 });
    const t = await ctx.tx(async (q) => {
      const row = await tenantBySlug(q, positionals[0], { forUpdate: true });
      if (row.status === status) return { ...row, unchanged: true };
      await q('UPDATE tenants SET status = $2 WHERE id = $1', [row.id, status]);
      await record(q, { tenantId: row.id, actor: ctx.actor, action: status === 'suspended' ? 'tenant.suspend' : 'tenant.resume', targetType: 'tenant', targetId: row.id });
      if (status === 'suspended') await publish(q, 'tenant.suspended', { tenantId: row.id });
      return row;
    });
    const label = status === 'suspended' ? '停止' : '再開';
    ctx.out(t.unchanged ? `すでに${label}しています: ${t.slug}` : `${label}しました: ${t.slug}`);
    return 0;
  };
}
C['tenant suspend'] = setTenantStatus('suspended');
C['tenant resume'] = setTenantStatus('active');

C['tenant delete'] = async (ctx, args) => {
  const { values, positionals } = parse(args, { confirm: { type: 'string' } }, { positionals: 1 });
  const slug = positionals[0];
  if (values.confirm !== slug) {
    throw new UsageError(`確認のため --confirm ${slug} を付けてください（配下の大会・メンバー・コメントもすべて消えます。先に ltcs backup を取ってください）`);
  }
  const t = await ctx.tx(async (q) => {
    const row = await tenantBySlug(q, slug, { forUpdate: true });
    // 演目・デバイスは「テナントが使える中継サーバ・IoT 番号」を参照している（外したら止まる外部キー）。
    // テナントを一度に消すと、連鎖の順番によってはそちらが先に消えて止まるので、大会（演目）→ デバイス → テナントの順に消す
    await q('DELETE FROM events WHERE tenant_id = $1', [row.id]);
    await q('DELETE FROM devices WHERE tenant_id = $1', [row.id]);
    await q('DELETE FROM tenants WHERE id = $1', [row.id]);
    await record(q, { actor: ctx.actor, action: 'tenant.delete', targetType: 'tenant', targetId: row.id, details: { slug: row.slug, name: row.name } });
    await publish(q, 'tenant.deleted', { tenantId: row.id });
    return row;
  });
  ctx.out(`削除しました: ${t.slug}（${t.name}）。戻すときはバックアップから復元します`);
  return 0;
};

C['tenant add-admin'] = async (ctx, args) => {
  const { values, positionals } = parse(args, { force: { type: 'boolean' } }, { positionals: 2 });
  const out = await ctx.tx(async (q) => {
    const t = await tenantBySlug(q, positionals[0], { forUpdate: true });
    const u = await findUser(q, positionals[1]);
    let r;
    try {
      r = await tenants.addTenantAdmin(q, { tenantId: t.id, userId: u.id, force: !!values.force });
    } catch (e) {
      if (e.code === 'CONFLICT') throw new Error('この人はテナントで参加禁止になっています。解除して指名するなら --force を付けてください');
      throw e;
    }
    const base = { tenantId: t.id, actor: ctx.actor, targetType: 'user', targetId: u.id };
    if (r.memberAdded) await record(q, { ...base, action: 'member.add', details: { previousStatus: r.previousStatus } });
    if (r.granted) await record(q, { ...base, action: 'role.grant', details: { role: 'tenant_admin' } });
    if (r.memberAdded || r.granted) await publish(q, 'roles.changed', { tenantId: t.id, userId: u.id });
    return { t, u, ...r };
  });
  if (!out.granted) ctx.out(`すでにテナント管理者です: ${out.u.nickname}（${out.u.id}） @ ${out.t.slug}`);
  else ctx.out(`テナント管理者に指名しました: ${out.u.nickname}（${out.u.id}） @ ${out.t.slug}${out.memberAdded ? '（有効なメンバーとして加えました）' : ''}`);
  return 0;
};

// ===================== 招待リンク =====================

C['invite create'] = async (ctx, args) => {
  const { values } = parse(args, {
    tenant: { type: 'string' }, approval: { type: 'string', default: 'manual' }, expires: { type: 'string', default: '14d' },
    'max-uses': { type: 'string' }, label: { type: 'string', default: '' },
  });
  if (!values.tenant) throw new UsageError('--tenant <slug> が要ります');
  if (!['auto', 'manual'].includes(values.approval)) throw new UsageError('--approval は auto か manual');
  const expiresAt = new Date(Date.now() + parseDuration(values.expires));
  const maxUses = parsePositiveInt(values['max-uses'], 'max-uses');
  const res = await ctx.tx(async (q) => {
    const t = await tenantBySlug(q, values.tenant);
    const created = await createInvite(q, { cipher: ctx.cipher(), publicOrigin: ctx.publicOrigin() }, {
      tenantId: t.id, approvalMode: values.approval, expiresAt, maxUses, label: values.label,
    });
    await record(q, {
      tenantId: t.id, actor: ctx.actor, action: 'invite.create', targetType: 'invite', targetId: created.invite.id,
      details: { approvalMode: values.approval, expiresAt: created.invite.expiresAt, maxUses: maxUses ?? null, label: created.invite.label },
    });
    return { t, created };
  });
  if (res.t.status !== 'active') ctx.err(`注意: テナント ${res.t.slug} は停止中です（再開するまでリンクは使えません）`);
  ctx.out(res.created.url);
  ctx.out(`テナント: ${res.t.slug}・承認: ${values.approval === 'auto' ? '自動' : '承認制'}・期限: ${fmtTime(res.created.invite.expiresAt)}・回数: ${maxUses ?? '無制限'}`);
  return 0;
};

// ===================== 利用者 =====================

C['user list'] = async (ctx, args) => {
  const { values } = parse(args, { email: { type: 'string' }, tenant: { type: 'string' }, limit: { type: 'string', default: '200' } });
  const limit = parsePositiveInt(values.limit, 'limit');
  const params = [];
  const where = [];
  if (values.email) {
    params.push(`%${values.email.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`u.email LIKE $${params.length}`);
  }
  if (values.tenant) {
    const t = await tenantBySlug(ctx.q, values.tenant);
    params.push(t.id);
    where.push(`EXISTS (SELECT 1 FROM tenant_memberships m WHERE m.user_id = u.id AND m.tenant_id = $${params.length})`);
  }
  params.push(limit);
  const r = await ctx.q(`${SELECT_USER}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY u.created_at LIMIT $${params.length}`, params);
  for (const line of table(r.rows, USER_COLUMNS)) ctx.out(line);
  ctx.out(`${r.rowCount} 件${r.rowCount === limit ? '（--limit で増やせます）' : ''}。メールアドレスは本人の自己申告で、確認していません`);
  return 0;
};

C['user promote'] = async (ctx, args) => {
  const { positionals } = parse(args, {}, { positionals: 1 });
  const u = await ctx.tx(async (q) => {
    const user = await findUser(q, positionals[0], { forUpdate: true });
    if (user.is_server_admin) return { ...user, unchanged: true };
    if (user.status !== 'active') throw new Error('停止中のアカウントは昇格できません（先に ltcs user enable）');
    await q('UPDATE users SET is_server_admin = true WHERE id = $1', [user.id]);
    await record(q, { actor: ctx.actor, action: 'user.promote', targetType: 'user', targetId: user.id });
    await publish(q, 'roles.changed', { userId: user.id });
    return user;
  });
  ctx.out(u.unchanged ? `すでにサーバ管理者です: ${u.nickname}（${u.id}）` : `サーバ管理者に昇格しました: ${u.nickname}（${u.id}）`);
  return 0;
};

C['user demote'] = async (ctx, args) => {
  const { positionals } = parse(args, {}, { positionals: 1 });
  const u = await ctx.tx(async (q) => {
    // 同時の解除で 0 人にならないよう、サーバ管理者の行を全部押さえてから数える
    const admins = (await q("SELECT id FROM users WHERE is_server_admin AND status = 'active' ORDER BY id FOR UPDATE")).rows.map((x) => x.id);
    const user = await findUser(q, positionals[0], { forUpdate: true });
    if (!user.is_server_admin) return { ...user, unchanged: true };
    if (admins.length <= 1 && admins.includes(user.id)) throw new Error('最後のサーバ管理者は解除できません（先に別の人を ltcs user promote）');
    await q('UPDATE users SET is_server_admin = false WHERE id = $1', [user.id]);
    await record(q, { actor: ctx.actor, action: 'user.demote', targetType: 'user', targetId: user.id });
    await publish(q, 'roles.changed', { userId: user.id });
    return user;
  });
  ctx.out(u.unchanged ? `サーバ管理者ではありません: ${u.nickname}（${u.id}）` : `サーバ管理者を解除しました: ${u.nickname}（${u.id}）`);
  return 0;
};

C['user disable'] = async (ctx, args) => {
  const { positionals } = parse(args, {}, { positionals: 1 });
  const out = await ctx.tx(async (q) => {
    const admins = (await q("SELECT id FROM users WHERE is_server_admin AND status = 'active' ORDER BY id FOR UPDATE")).rows.map((x) => x.id);
    const user = await findUser(q, positionals[0], { forUpdate: true });
    if (user.status === 'disabled') return { user, unchanged: true, revoked: 0 };
    if (user.is_server_admin && admins.length <= 1) throw new Error('有効なサーバ管理者が 1 人だけなので停止できません');
    await q("UPDATE users SET status = 'disabled' WHERE id = $1", [user.id]);
    const revoked = await revokeUserSessions(q, user.id);
    await record(q, { actor: ctx.actor, action: 'user.disable', targetType: 'user', targetId: user.id, details: { revokedSessions: revoked.length } });
    await publish(q, 'user.disabled', { userId: user.id });
    return { user, revoked: revoked.length };
  });
  if (out.unchanged) ctx.out(`すでに停止しています: ${out.user.nickname}（${out.user.id}）`);
  else ctx.out(`停止しました: ${out.user.nickname}（${out.user.id}）。セッション ${out.revoked} 件を失効`);
  return 0;
};

C['user enable'] = async (ctx, args) => {
  const { positionals } = parse(args, {}, { positionals: 1 });
  const out = await ctx.tx(async (q) => {
    const user = await findUser(q, positionals[0], { forUpdate: true });
    if (user.status === 'active') return { user, unchanged: true };
    await q("UPDATE users SET status = 'active' WHERE id = $1", [user.id]);
    await record(q, { actor: ctx.actor, action: 'user.enable', targetType: 'user', targetId: user.id });
    return { user };
  });
  ctx.out(out.unchanged ? `停止していません: ${out.user.nickname}（${out.user.id}）` : `再開しました: ${out.user.nickname}（${out.user.id}）`);
  return 0;
};

C['user recovery-link'] = async (ctx, args) => {
  const { positionals } = parse(args, {}, { positionals: 1 });
  const out = await ctx.tx(async (q) => {
    const user = await findUser(q, positionals[0]);
    const link = await issueRecoveryLink(q, { publicOrigin: ctx.publicOrigin() }, { userId: user.id, via: 'cli' });
    await record(q, { actor: ctx.actor, action: 'recovery.issue', targetType: 'user', targetId: user.id, details: { via: 'cli', recoveryId: link.id } });
    return { user, link };
  });
  ctx.out(out.link.url);
  ctx.out(`対象: ${out.user.nickname}（${out.user.id}）・期限: ${fmtTime(out.link.expiresAt)}（1 回限り。前に出した未使用のリンクは無効になりました）`);
  ctx.err('本人であることを確かめてから、本人だけに渡してください。使うと、その人のほかのセッションはすべて失効します');
  return 0;
};

C['session revoke'] = async (ctx, args) => {
  const { positionals } = parse(args, {}, { positionals: 1 });
  const out = await ctx.tx(async (q) => {
    const user = await findUser(q, positionals[0]);
    const revoked = await revokeUserSessions(q, user.id);
    await record(q, { actor: ctx.actor, action: 'session.revoke_all', targetType: 'user', targetId: user.id, details: { count: revoked.length } });
    await publish(q, 'sessions.revoked', { userId: user.id, all: true });
    return { user, revoked: revoked.length };
  });
  ctx.out(`失効しました: ${out.user.nickname}（${out.user.id}）のセッション ${out.revoked} 件`);
  return 0;
};

// ===================== 中継サーバ =====================

C['media-server add'] = async (ctx, args) => {
  const { values } = parse(args, {
    name: { type: 'string' }, url: { type: 'string' }, 'api-url': { type: 'string' }, 'api-key': { type: 'string' },
    'fallback-url': { type: 'string' }, 'max-live': { type: 'string' }, note: { type: 'string' },
  });
  if (!values.name || !values.url || !values['api-key']) throw new UsageError('--name・--url・--api-key が要ります（API Secret は入力を求めます。標準入力からも渡せます）');
  const apiSecret = await ctx.readSecret('API Secret（表示しません）: ');
  const row = await ctx.tx(async (q) => {
    const r = await media.addMediaServer(q, ctx.cipher(), {
      name: values.name, wsUrl: values.url, apiUrl: values['api-url'], apiKey: values['api-key'], apiSecret,
      fallbackUrl: values['fallback-url'], maxLivePrograms: values['max-live'], note: values.note,
    });
    await record(q, { actor: ctx.actor, action: 'media_server.add', targetType: 'media_server', targetId: r.id, details: { name: r.name, wsUrl: r.ws_url } });
    await publish(q, 'media_servers.changed', {}); // 動いている Web のプロセスのメモリの台帳を読み直させる
    return r;
  });
  ctx.out(`登録しました: ${row.name} id=${row.id}（接続 ${row.ws_url}・API ${row.api_url}）`);
  ctx.out(`次の手順: ltcs media-server test "${row.name}" ／ ltcs media-server allow "${row.name}" --tenant <slug> --default`);
  return 0;
};

C['media-server list'] = async (ctx, args) => {
  parse(args);
  const rows = await media.listMediaServers(ctx.q);
  for (const line of table(rows, [
    ['名前', 'name'], ['ID', 'id'], ['接続 URL', 'ws_url'], ['API URL', 'api_url'], ['API Key', 'api_key'],
    ['状態', (r) => ({ active: '使用中', draining: '縮退中', disabled: '停止' }[r.status])],
    ['テナント（*=既定）', (r) => r.tenants.map((t) => `${t.slug}${t.isDefault ? '*' : ''}`).join(', ')],
    ['演目', 'program_count'],
  ])) ctx.out(line);
  return 0;
};

C['media-server test'] = async (ctx, args) => {
  const { positionals } = parse(args, {}, { positionals: 1 });
  const row = await serverByRef(ctx.q, positionals[0]);
  let secret;
  try {
    secret = media.decryptSecret(ctx.cipher(), row);
  } catch {
    throw new Error('API Secret を復号できません（LTCS_MASTER_KEY が登録時と違う）。登録し直してください');
  }
  const r = await media.testMediaServer(row, secret);
  if (!r.ok) {
    ctx.err(`つながりません: ${row.name}（${row.api_url}）: ${r.error}`);
    return 1;
  }
  ctx.out(`つながりました: ${row.name}（${row.api_url}）・部屋 ${r.rooms} 件・${r.ms} ms`);
  return 0;
};

// 合成プログラム（サーバ合成。16 §6.1）のキー。表示は 1 回だけ（前のキーは無効になる）。合成サーバの合成プログラムの設定に書く
C['media-server compose-key'] = async (ctx, args) => {
  const { positionals } = parse(args, {}, { positionals: 1 });
  const out = await ctx.tx(async (q) => {
    const s = await serverByRef(q, positionals[0]);
    const r = await media.issueComposeKey(q, s.id);
    await record(q, { actor: ctx.actor, action: 'media_server.compose_key', targetType: 'media_server', targetId: s.id, details: { name: s.name } });
    await publish(q, 'media_servers.changed', {});
    return { s, key: r.key };
  });
  ctx.out(`合成キーを発行しました: ${out.s.name}（前のキーは無効です。この表示は 1 回だけ）`);
  ctx.out(out.key);
  return 0;
};

// 縮小変換（一括プレビュー）のサービスキー。表示は 1 回だけ（前のキーは無効になる）。中継サーバの変換プログラムの設定に書く
C['media-server preview-key'] = async (ctx, args) => {
  const { positionals } = parse(args, {}, { positionals: 1 });
  const out = await ctx.tx(async (q) => {
    const s = await serverByRef(q, positionals[0]);
    const r = await media.issuePreviewKey(q, s.id);
    await record(q, { actor: ctx.actor, action: 'media_server.preview_key', targetType: 'media_server', targetId: s.id, details: { name: s.name } });
    await publish(q, 'media_servers.changed', {});
    return { s, key: r.key };
  });
  ctx.out(`縮小変換のサービスキーを発行しました: ${out.s.name}（前のキーは無効です。この表示は 1 回だけ）`);
  ctx.out(out.key);
  ctx.out('中継サーバの変換プログラムの設定（PREVIEW_SERVICE_KEY）に書いてください');
  return 0;
};

C['media-server allow'] = async (ctx, args) => {
  const { values, positionals } = parse(args, { tenant: { type: 'string' }, default: { type: 'boolean' } }, { positionals: 1 });
  if (!values.tenant) throw new UsageError('--tenant <slug> が要ります');
  const out = await ctx.tx(async (q) => {
    const t = await tenantBySlug(q, values.tenant, { forUpdate: true });
    const s = await serverByRef(q, positionals[0]);
    await media.allowMediaServer(q, { tenantId: t.id, mediaServerId: s.id, isDefault: !!values.default });
    // 既定を変えた: テナントの既定に従っているトラックの演目も、一緒に移る（07 §4。配信中の発表者は外さない＝別のプロセスのため）
    const moved = values.default ? (await events.alignProgramServers(q, { tenantId: t.id })).length : 0;
    await record(q, { tenantId: t.id, actor: ctx.actor, action: 'media_server.allow', targetType: 'media_server', targetId: s.id, details: { name: s.name, isDefault: !!values.default, ...(moved ? { movedPrograms: moved } : {}) } });
    return { t, s, moved };
  });
  ctx.out(`テナント ${out.t.slug} が ${out.s.name} を使えるようにしました${values.default ? '（既定）' : ''}`);
  if (out.moved) ctx.out(`テナントの既定に従っているトラックの演目 ${out.moved} 件を ${out.s.name} へ移しました`);
  return 0;
};

// ===================== 掃除・監査ログ =====================

C.purge = async (ctx, args) => {
  const { values } = parse(args, { 'dry-run': { type: 'boolean' } });
  const DRY = Symbol('dry-run');
  let counts;
  try {
    await ctx.tx(async (q) => {
      counts = await purge(q);
      if (values['dry-run']) throw DRY; // 取り消して件数だけ見せる
    });
  } catch (e) {
    if (e !== DRY) throw e;
  }
  const body = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ');
  ctx.out(`${values['dry-run'] ? '（試し・変更なし）' : ''}${body}`);
  return 0;
};

C['audit tail'] = async (ctx, args) => {
  const { values } = parse(args, { tenant: { type: 'string' }, limit: { type: 'string', default: '50' }, action: { type: 'string' } });
  const limit = parsePositiveInt(values.limit, 'limit');
  const params = [];
  const where = [];
  if (values.tenant) {
    const t = await tenantBySlug(ctx.q, values.tenant);
    params.push(t.id);
    where.push(`a.tenant_id = $${params.length}`);
  }
  if (values.action) {
    params.push(`${values.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`a.action LIKE $${params.length}`);
  }
  params.push(limit);
  const r = await ctx.q(
    `SELECT * FROM (
       SELECT a.id, a.at, t.slug AS tenant, a.actor_kind, a.actor_label, a.action, a.target_type, a.target_id, a.details, a.ip
         FROM audit_logs a LEFT JOIN tenants t ON t.id = a.tenant_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY a.id DESC LIMIT $${params.length}) x ORDER BY id`,
    params,
  );
  for (const line of table(r.rows, [
    ['日時', (x) => fmtTime(x.at)], ['テナント', 'tenant'], ['実行者', (x) => `${x.actor_kind}:${x.actor_label}`],
    ['操作', 'action'], ['対象', (x) => (x.target_type ? `${x.target_type}:${x.target_id}` : '')],
    ['IP', 'ip'], ['詳細', (x) => (Object.keys(x.details || {}).length ? JSON.stringify(x.details).slice(0, 120) : '')],
  ])) ctx.out(line);
  return 0;
};

// ===================== v1 からの移行（W12。doc/v2/10_migration_cutover.md §3）=====================

/** --publish-since: 「60d」（今から何日前）か日付（2026-10-01）。既定 60 日 */
function publishSinceOf(text, now = Date.now()) {
  if (text === undefined) return new Date(now - 60 * 86_400_000);
  const d = /^(\d{1,4})d$/.exec(text);
  if (d) return new Date(now - Number(d[1]) * 86_400_000);
  const t = Date.parse(text);
  if (/^\d{4}-\d{2}-\d{2}/.test(text) && Number.isFinite(t)) return new Date(t);
  throw new UsageError(`--publish-since は 60d のような日数か、2026-10-01 のような日付です: ${text}`);
}

C['migrate-v1'] = async (ctx, args) => {
  const { values } = parse(args, {
    sqlite: { type: 'string' }, tenant: { type: 'string' }, 'tenant-name': { type: 'string' }, 'v1-env': { type: 'string' },
    'publish-since': { type: 'string' }, 'dry-run': { type: 'boolean' },
  });
  if (!values.sqlite || !values.tenant || !values['tenant-name']) {
    throw new UsageError('--sqlite <v1 の DB のコピー>・--tenant <slug>・--tenant-name <名前> が要ります（v1 の env は --v1-env <ファイル>）');
  }
  if (!TENANT_SLUG_RE.test(values.tenant)) throw new UsageError('--tenant は英小文字・数字・ハイフン 3〜32 文字（先頭と末尾は英数字）');
  const tenantName = normalizeLabel(values['tenant-name'], 64);
  if (!tenantName) throw new UsageError('--tenant-name は 1〜64 文字');
  const publishSince = publishSinceOf(values['publish-since']);
  // v1 の env（LIVEKIT_*・PREVIEW_SERVICE_KEY・NG_WORD_MODE）。切替では /etc/ltcs.env が v2 のものに替わっているので、退避した v1 の env を渡す
  // eslint-disable-next-line global-require
  const env = values['v1-env'] ? v1migration.parseEnvFile(require('node:fs').readFileSync(values['v1-env'], 'utf8')) : ctx.env;
  const v1 = v1migration.readV1(values.sqlite);
  const dryRun = !!values['dry-run'];
  const DRY = Symbol('dry-run');
  let result;
  try {
    await ctx.tx(async (q) => {
      result = await v1migration.migrateV1(q, {
        v1, env, tenantSlug: values.tenant, tenantName, publishSince, cipher: ctx.cipher(), actor: ctx.actor,
      });
      if (dryRun) throw DRY; // 取り消して報告だけ
    });
  } catch (e) {
    if (e !== DRY) throw e;
  }
  ctx.out(v1migration.formatReport(result, { dryRun, publishSince, tenantSlug: values.tenant }));
  if (!dryRun) {
    ctx.out('');
    ctx.out('次の手順: sudo ltcs backup --label after-migrate');
    ctx.out(`          sudo ltcs invite create --tenant ${values.tenant} --approval auto --expires 1d --max-uses 1（管理者のアカウント。03 §15）`);
  }
  return 0;
};

module.exports = C;
