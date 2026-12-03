'use strict';

// 権限 ID と、ロールとの対応表。仕様: doc/v2/04_roles_permissions.md §3・§4（本書の表と一致させる）
//   第 2 段階の ID も定義しておき、ENABLED_STAGE が届くまでは誰にも許可しない（D-20）。
//   範囲（scope）: sys = サーバ、tenant = テナント、event = 大会（トラック・演目を含む）、program = 演目。
//   grants: その権限を持つロール。
//     server_admin … サーバ管理者（テナントの中身は、自分をテナント管理者に加えてから。D-15）
//     tenant_admin … テナント管理者（そのテナントの全大会の大会管理者を含む）
//     event_admin  … 大会管理者（その大会）
//     event_staff  … 運営スタッフ（第 2 段階。track = 担当トラックだけ、event = 大会のどれかを担当していれば）
//     presenter    … 発表者（その演目。program の権限だけ）
//     member       … 聴講者（有効なメンバー）
//     guest        … ゲスト（その大会だけ）
//     device       … キオスク（割り当てられたトラック・演目の閲覧だけ。08 §7。W8）
//   states: 大会の状態で使えないもの（archived = 終了: 閲覧だけ、draft = 下書き）。
//   needsOpenProgram: 演目の受付が終了（closed）なら使えない（投稿）。

const ENABLED_STAGE = 1;

const P = (scope, stage, grants, extra = {}) => Object.freeze({ scope, stage, grants: Object.freeze(grants), ...extra });

const PERMISSIONS = Object.freeze({
  // ===== サーバ =====
  'sys.settings': P('sys', 1, ['server_admin']),
  'sys.tenants': P('sys', 1, ['server_admin']),
  'sys.media_servers': P('sys', 1, ['server_admin']),
  'sys.iot_numbers': P('sys', 1, ['server_admin']),
  'sys.users': P('sys', 1, ['server_admin']),
  'sys.idps': P('sys', 1, ['server_admin']), // 外部 SSO（2026-11-30 に第 1 段階へ。03 §9）
  'sys.metrics': P('sys', 1, ['server_admin']), // サーバの状態（メトリクス画面。2026-12-03。07 §18）
  'sys.quotas': P('sys', 2, ['server_admin']),
  'sys.audit': P('sys', 2, ['server_admin']),

  // ===== テナント =====
  'tenant.view': P('tenant', 1, ['tenant_admin', 'event_admin', 'event_staff', 'presenter', 'member']),
  'tenant.members': P('tenant', 1, ['tenant_admin']),
  'tenant.member_lookup': P('tenant', 1, ['tenant_admin', 'event_admin']),
  'tenant.roles': P('tenant', 1, ['tenant_admin']),
  'tenant.invites': P('tenant', 1, ['tenant_admin']),
  'tenant.guest_links': P('tenant', 1, ['tenant_admin']),
  'tenant.devices': P('tenant', 1, ['tenant_admin']),
  'tenant.events': P('tenant', 1, ['tenant_admin']),
  'tenant.settings': P('tenant', 1, ['tenant_admin']),
  'tenant.recovery': P('tenant', 1, ['tenant_admin']),
  'tenant.export': P('tenant', 2, ['tenant_admin']),
  'tenant.audit': P('tenant', 2, ['tenant_admin']),

  // ===== 大会 =====
  'event.view': P('event', 1, ['tenant_admin', 'event_admin', 'event_staff', 'presenter', 'member', 'guest', 'device']),
  'event.participate': P('event', 1, ['tenant_admin', 'event_admin', 'event_staff', 'presenter', 'member', 'guest'],
    { states: ['draft', 'archived'], needsOpenProgram: true }),
  'event.manage': P('event', 1, ['tenant_admin', 'event_admin']),
  'event.presenter_invites': P('event', 2, ['tenant_admin', 'event_admin']),
  'event.operate': P('event', 1, ['tenant_admin', 'event_admin', 'event_staff'], { states: ['archived'], staffByTrack: true }),
  'event.moderate': P('event', 1, ['tenant_admin', 'event_admin', 'event_staff'], { staffByTrack: true }),
  'event.outputs': P('event', 1, ['tenant_admin', 'event_admin']),
  'event.devices_view': P('event', 1, ['tenant_admin', 'event_admin', 'event_staff'], { staffByTrack: true }),
  'event.export': P('event', 2, ['tenant_admin', 'event_admin']),

  // ===== 演目 =====
  'program.publish': P('program', 1, ['tenant_admin', 'event_admin', 'event_staff', 'presenter'], { states: ['archived'], staffByTrack: true }),
  'program.present': P('program', 1, ['tenant_admin', 'event_admin', 'event_staff', 'presenter'], { staffByTrack: true }),
  // 自分の演目の題名・説明（発表者だけ。設定で「できる」のときだけ。API が設定を確かめる。04 §4.6。2026-11-30）
  'program.edit_own': P('program', 1, ['presenter'], { states: ['archived'] }),
});

const IDS = Object.freeze(Object.keys(PERMISSIONS));

function permission(id) {
  const p = PERMISSIONS[id];
  if (!p) throw new Error(`未知の権限: ${id}`);
  return p;
}

module.exports = { PERMISSIONS, IDS, ENABLED_STAGE, permission };
