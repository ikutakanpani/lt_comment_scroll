'use strict';

// 権限マトリクス（doc/v2/04_roles_permissions.md §4・§4.5）の全組合せ: ロール × 権限 × リソースの状態。
// 期待値は仕様書の表を写したもの（実装の判定とは別に書く）。第 2 段階の行は、第 1 段階では全員拒否。

const test = require('node:test');
const assert = require('node:assert/strict');
const { authorize, summarize } = require('../../src/authz/authorize');
const { IDS, PERMISSIONS } = require('../../src/authz/permissions');

const T = 't-1';
const T2 = 't-2';
const E = 'e-1'; // 対象の大会
const E2 = 'e-2'; // 同じテナントの別の大会
const K = 'k-1'; // E のトラック
const K2 = 'k-2'; // E の別のトラック
const G = 'g-1'; // 対象の演目（K）
const G2 = 'g-2'; // E の別の演目（K2）
const G3 = 'g-3'; // E2 の演目

const user = ({ admin = false, memberships = {}, roles = [] } = {}) => ({
  kind: 'user', userId: 'u', isServerAdmin: admin, memberships: new Map(Object.entries(memberships)), roles,
});
const role = (r, extra = {}) => ({ tenantId: T, role: r, eventId: null, trackId: null, programId: null, ...extra });

// 列: ロール
const PRINCIPALS = {
  sa: user({ admin: true }), // サーバ管理者（テナントに入っていない）
  saTa: user({ admin: true, memberships: { [T]: 'active' }, roles: [role('tenant_admin')] }),
  ta: user({ memberships: { [T]: 'active' }, roles: [role('tenant_admin')] }),
  ea: user({ memberships: { [T]: 'active' }, roles: [role('event_admin', { eventId: E })] }),
  eaX: user({ memberships: { [T]: 'active' }, roles: [role('event_admin', { eventId: E2 })] }),
  pr: user({ memberships: { [T]: 'active' }, roles: [role('presenter', { eventId: E, programId: G })] }),
  prX: user({ memberships: { [T]: 'active' }, roles: [role('presenter', { eventId: E, programId: G2 })] }),
  prE: user({ memberships: { [T]: 'active' }, roles: [role('presenter', { eventId: E2, programId: G3 })] }),
  mem: user({ memberships: { [T]: 'active' } }),
  pend: user({ memberships: { [T]: 'pending' } }),
  rej: user({ memberships: { [T]: 'rejected' } }),
  ban: user({ memberships: { [T]: 'banned' } }),
  out: user({ memberships: { [T2]: 'active' }, roles: [{ ...role('tenant_admin'), tenantId: T2 }] }),
  gst: { kind: 'guest', guestId: 'x', tenantId: T, eventId: E },
  gstX: { kind: 'guest', guestId: 'y', tenantId: T, eventId: E2 },
};
const COLS = Object.keys(PRINCIPALS);

// 公開中の大会・有効なテナント・受付中の演目での期待値。ok=許可 / 403 / 404 / P=403 MEMBERSHIP_PENDING
const PUBLISHED = `
perm                     sa   saTa ta   ea   eaX  pr   prX  prE  mem  pend rej  ban  out  gst  gstX
sys.settings             ok   ok   403  403  403  403  403  403  403  403  403  403  403  403  403
sys.tenants              ok   ok   403  403  403  403  403  403  403  403  403  403  403  403  403
sys.media_servers        ok   ok   403  403  403  403  403  403  403  403  403  403  403  403  403
sys.iot_numbers          ok   ok   403  403  403  403  403  403  403  403  403  403  403  403  403
sys.users                ok   ok   403  403  403  403  403  403  403  403  403  403  403  403  403
sys.idps                 ok   ok   403  403  403  403  403  403  403  403  403  403  403  403  403
sys.metrics              ok   ok   403  403  403  403  403  403  403  403  403  403  403  403  403
sys.quotas               403  403  403  403  403  403  403  403  403  403  403  403  403  403  403
sys.audit                403  403  403  403  403  403  403  403  403  403  403  403  403  403  403
tenant.view              404  ok   ok   ok   ok   ok   ok   ok   ok   P    404  404  404  404  404
tenant.members           404  ok   ok   403  403  403  403  403  403  P    404  404  404  404  404
tenant.member_lookup     404  ok   ok   ok   ok   403  403  403  403  P    404  404  404  404  404
tenant.roles             404  ok   ok   403  403  403  403  403  403  P    404  404  404  404  404
tenant.invites           404  ok   ok   403  403  403  403  403  403  P    404  404  404  404  404
tenant.guest_links       404  ok   ok   403  403  403  403  403  403  P    404  404  404  404  404
tenant.devices           404  ok   ok   403  403  403  403  403  403  P    404  404  404  404  404
tenant.events            404  ok   ok   403  403  403  403  403  403  P    404  404  404  404  404
tenant.settings          404  ok   ok   403  403  403  403  403  403  P    404  404  404  404  404
tenant.recovery          404  ok   ok   403  403  403  403  403  403  P    404  404  404  404  404
tenant.export            404  403  403  403  403  403  403  403  403  P    404  404  404  404  404
tenant.audit             404  403  403  403  403  403  403  403  403  P    404  404  404  404  404
event.view               404  ok   ok   ok   ok   ok   ok   ok   ok   P    404  404  404  ok   404
event.participate        404  ok   ok   ok   ok   ok   ok   ok   ok   P    404  404  404  ok   404
event.manage             404  ok   ok   ok   403  403  403  403  403  P    404  404  404  403  404
event.presenter_invites  404  403  403  403  403  403  403  403  403  P    404  404  404  403  404
event.operate            404  ok   ok   ok   403  403  403  403  403  P    404  404  404  403  404
event.moderate           404  ok   ok   ok   403  403  403  403  403  P    404  404  404  403  404
event.outputs            404  ok   ok   ok   403  403  403  403  403  P    404  404  404  403  404
event.devices_view       404  ok   ok   ok   403  403  403  403  403  P    404  404  404  403  404
event.export             404  403  403  403  403  403  403  403  403  P    404  404  404  403  404
program.publish          404  ok   ok   ok   403  ok   403  403  403  P    404  404  404  403  404
program.present          404  ok   ok   ok   403  ok   403  403  403  P    404  404  404  403  404
program.edit_own         404  403  403  403  403  ok   403  403  403  P    404  404  404  403  404
`;

function parseTable(text) {
  const lines = text.trim().split('\n').map((l) => l.trim().split(/\s+/));
  const [, ...cols] = lines[0];
  assert.deepEqual(cols, COLS);
  const out = {};
  for (const [perm, ...cells] of lines.slice(1)) {
    assert.equal(cells.length, cols.length, perm);
    out[perm] = Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
  }
  return out;
}

const EXPECT = parseTable(PUBLISHED);

function outcome(d) {
  if (d.ok) return 'ok';
  if (d.code === 'MEMBERSHIP_PENDING') return 'P';
  if (d.code === 'TENANT_SUSPENDED') return 'S';
  return String(d.status);
}

function resourceFor(permId, { eventStatus = 'published', tenantStatus = 'active', programStatus = 'open' } = {}) {
  const scope = PERMISSIONS[permId].scope;
  const r = { tenant: { id: T, status: tenantStatus } };
  if (scope === 'event' || scope === 'program') {
    r.event = { id: E, status: eventStatus };
    r.track = { id: K };
    r.program = { id: G, status: programStatus, trackId: K };
  }
  return r;
}

// 下書き: 見えるのはテナント管理者・大会管理者・その大会に演目を持つ発表者だけ。参加（投稿）は誰も不可
const DRAFT_VISIBLE = new Set(['saTa', 'ta', 'ea', 'pr', 'prX']);
function expectDraft(perm, col, base) {
  const scope = PERMISSIONS[perm].scope;
  if (scope === 'sys' || scope === 'tenant') return base;
  if (['pend', 'rej', 'ban', 'out', 'sa', 'gstX'].includes(col)) return base; // そもそも見えない人は同じ
  if (!DRAFT_VISIBLE.has(col)) return '404';
  if (perm === 'event.participate') return '403';
  return base;
}

// 終了: 閲覧だけ。コメント・配信・進行・発表者による演目の編集は不可
const ARCHIVED_DENY = new Set(['event.participate', 'event.operate', 'program.publish', 'program.edit_own']);
function expectArchived(perm, col, base) {
  if (ARCHIVED_DENY.has(perm) && (base === 'ok')) return '403';
  return base;
}

// テナント停止中: そのテナントの有効なメンバーとゲストには TENANT_SUSPENDED（サーバの権限は別）
function expectSuspended(perm, col, base) {
  const scope = PERMISSIONS[perm].scope;
  if (scope === 'sys') return base;
  if (['sa', 'pend', 'rej', 'ban', 'out', 'gstX'].includes(col)) return base;
  if (col === 'gst' && scope === 'tenant') return base; // ゲストにテナントは見えない
  return 'S';
}

// 演目の受付が終了: その演目への投稿だけ不可
function expectClosed(perm, col, base) {
  return perm === 'event.participate' && base === 'ok' ? '403' : base;
}

test('表に全部の権限 ID がある（第 2 段階の ID も）', () => {
  assert.deepEqual(Object.keys(EXPECT).sort(), [...IDS].sort());
});

for (const [name, state, adjust] of [
  ['公開中', {}, (p, c, b) => b],
  ['下書き', { eventStatus: 'draft' }, expectDraft],
  ['終了', { eventStatus: 'archived' }, expectArchived],
  ['テナント停止中', { tenantStatus: 'suspended' }, expectSuspended],
  ['演目の受付終了', { programStatus: 'closed' }, expectClosed],
]) {
  test(`権限マトリクス（${name}）: ロール × 権限の全組合せ`, () => {
    const mismatches = [];
    for (const perm of IDS) {
      for (const col of COLS) {
        const want = adjust(perm, col, EXPECT[perm][col]);
        const got = outcome(authorize(PRINCIPALS[col], perm, resourceFor(perm, state)));
        if (got !== want) mismatches.push(`${perm} × ${col}: 期待 ${want}・実際 ${got}`);
      }
    }
    assert.deepEqual(mismatches, []);
  });
}

test('ログインしていなければ 401・未知の権限 ID は例外・リソースの不足は例外', () => {
  assert.equal(authorize(null, 'event.view', resourceFor('event.view')).status, 401);
  assert.throws(() => authorize(PRINCIPALS.ta, 'event.nope', resourceFor('event.view')));
  assert.throws(() => authorize(PRINCIPALS.ta, 'event.view', { tenant: { id: T, status: 'active' } }));
  assert.throws(() => authorize(PRINCIPALS.ta, 'program.publish', { tenant: { id: T, status: 'active' }, event: { id: E, status: 'published' } }));
});

test('メンバー検索は、大会を指したらその大会の大会管理者だけ', () => {
  const r = { tenant: { id: T, status: 'active' }, event: { id: E, status: 'published' } };
  assert.equal(authorize(PRINCIPALS.ea, 'tenant.member_lookup', r).ok, true);
  assert.equal(authorize(PRINCIPALS.eaX, 'tenant.member_lookup', r).status, 403);
});

test('第 2 段階: 運営スタッフは担当トラックだけ（全トラック指名も）・第 1 段階では何もできない', () => {
  const staffK = user({ memberships: { [T]: 'active' }, roles: [role('event_staff', { eventId: E, trackId: K })] });
  const staffAll = user({ memberships: { [T]: 'active' }, roles: [role('event_staff', { eventId: E, trackId: null })] });
  const onK = { tenant: { id: T, status: 'active' }, event: { id: E, status: 'published' }, track: { id: K } };
  const onK2 = { tenant: { id: T, status: 'active' }, event: { id: E, status: 'published' }, track: { id: K2 } };
  const progK2 = { ...onK2, program: { id: G2, status: 'open', trackId: K2 } };
  const eventWide = { tenant: { id: T, status: 'active' }, event: { id: E, status: 'published' } };
  const draft = { tenant: { id: T, status: 'active' }, event: { id: E, status: 'draft' }, track: { id: K } };
  // 第 1 段階: ロールがあっても聴講者と同じ
  assert.equal(authorize(staffK, 'event.operate', onK).status, 403);
  assert.equal(authorize(staffK, 'event.view', draft).status, 404);
  // 第 2 段階
  const s2 = { stage: 2 };
  assert.equal(authorize(staffK, 'event.operate', onK, s2).ok, true);
  assert.equal(authorize(staffK, 'event.operate', onK2, s2).status, 403);
  assert.equal(authorize(staffK, 'program.publish', progK2, s2).status, 403);
  assert.equal(authorize(staffK, 'event.moderate', eventWide, s2).ok, true); // 大会の NG 語
  assert.equal(authorize(staffK, 'event.manage', onK, s2).status, 403);
  assert.equal(authorize(staffK, 'event.view', draft, s2).ok, true);
  assert.equal(authorize(staffAll, 'event.operate', onK2, s2).ok, true);
  assert.equal(authorize(staffAll, 'program.publish', progK2, s2).ok, true);
  // 別の大会のスタッフは何もできない
  const other = { tenant: { id: T, status: 'active' }, event: { id: E2, status: 'published' }, track: { id: 'k-9' } };
  assert.equal(authorize(staffAll, 'event.operate', other, s2).status, 403);
});

test('画面用の権限の要約', () => {
  const tenants = [{ id: T, slug: 'demo', status: 'active' }];
  assert.deepEqual(summarize(PRINCIPALS.mem, tenants), { sys: [], tenants: { demo: ['tenant.view'] } });
  const ta = summarize(PRINCIPALS.saTa, tenants);
  assert.deepEqual(ta.sys, ['sys.settings', 'sys.tenants', 'sys.media_servers', 'sys.iot_numbers', 'sys.users', 'sys.idps', 'sys.metrics']);
  assert.ok(ta.tenants.demo.includes('tenant.members'));
  assert.ok(!ta.tenants.demo.includes('tenant.export')); // 第 2 段階
  assert.deepEqual(summarize(PRINCIPALS.pend, tenants), { sys: [], tenants: {} });
  assert.deepEqual(summarize(PRINCIPALS.gst, tenants), { sys: [], tenants: {} });
});

test('キオスク（device の主体。W8）: 割り当てられた大会・トラックの閲覧だけ（下書き・終了でも）。投稿・操作・テナント単位は不可', () => {
  const kiosk = { kind: 'device', deviceId: 'd-1', tenantId: T, assignment: { eventId: E, trackId: K, programId: null, mode: 'follow_track' } };
  const res = (o = {}) => ({
    tenant: { id: T, status: o.tenantStatus || 'active' }, event: { id: o.event || E, status: o.eventStatus || 'published' },
    ...(o.track ? { track: { id: o.track } } : {}), ...(o.program ? { program: { id: o.program, status: 'open', trackId: o.programTrack } } : {}),
  });
  const out = (perm, r) => {
    const d = authorize(kiosk, perm, r);
    return d.ok ? 'ok' : (d.code === 'TENANT_SUSPENDED' ? 'S' : String(d.status));
  };
  for (const perm of IDS) {
    const scope = PERMISSIONS[perm].scope;
    if (scope === 'sys') assert.equal(out(perm, {}), '403', perm);
    else if (scope === 'tenant') assert.equal(out(perm, { tenant: { id: T, status: 'active' } }), '404', perm);
    else assert.equal(out(perm, res({ track: K, program: G, programTrack: K })), perm === 'event.view' ? 'ok' : '403', perm);
  }
  assert.equal(out('event.view', res()), 'ok', '大会そのもの');
  assert.equal(out('event.view', res({ track: K2 })), '404', 'ほかのトラック');
  assert.equal(out('event.view', res({ program: G2, programTrack: K2 })), '404', 'ほかのトラックの演目');
  assert.equal(out('event.view', res({ event: E2 })), '404', 'ほかの大会');
  assert.equal(out('event.view', res({ eventStatus: 'draft' })), 'ok', '下書きでも出す（割り当てたのは管理者）');
  assert.equal(out('event.view', res({ tenantStatus: 'suspended' })), 'S');
  assert.equal(out('event.view', { tenant: { id: T2, status: 'active' }, event: { id: E, status: 'published' } }), '404');
  assert.equal(authorize({ ...kiosk, assignment: null }, 'event.view', res()).status, 404, '未割り当て');
});
