'use strict';

// 判定: authorize(主体, 権限 ID, リソース)。仕様: doc/v2/04_roles_permissions.md §4・§4.5・§7
//   手順: (1) 見えるか（所属・テナントの状態・大会の下書き）→ (2) 段階 → (3) 状態による制限 → (4) ロール。既定は拒否。
//   見る権限（そのテナント・大会が見えるか）が無ければ 404（存在を明かさない）。見えているものへの許されない操作は 403。
//   主体（principal）:
//     { kind: 'user', userId, isServerAdmin, memberships: Map<tenantId, status>, roles: [{tenantId, role, eventId, trackId, programId}] }
//     { kind: 'guest', guestId, tenantId, eventId }
//     { kind: 'device', deviceId, tenantId, assignment: {eventId, trackId, programId, mode} | null }（キオスク。W8）
//   リソース（resource）:
//     { tenant: {id, status}, event?: {id, status}, track?: {id}, program?: {id, status, trackId} }
//   キオスクは割り当てられた大会の、割り当てられたトラック（とその演目）だけが見える（役割 device。08 §7）。
//   NanoKVM・オーバーレイ送出・サービス（変換）はキーで直接認証する（src/http/livekitRoutes.js・overlayRoutes.js）。

const { permission, ENABLED_STAGE } = require('./permissions');

const OK = Object.freeze({ ok: true });
const deny = (status, code) => Object.freeze({ ok: false, status, code });
const UNAUTHENTICATED = deny(401, 'UNAUTHENTICATED');
const FORBIDDEN = deny(403, 'FORBIDDEN');
const NOT_FOUND = deny(404, 'NOT_FOUND');
const PENDING = deny(403, 'MEMBERSHIP_PENDING');
const SUSPENDED = deny(403, 'TENANT_SUSPENDED');

/** リソースのトラック（トラック・演目のどちらからでも）。無ければ null（大会全体のもの）。 */
const trackOf = (resource) => (resource.track ? resource.track.id : resource.program ? resource.program.trackId : null);

/**
 * 利用者がこのリソースで持つロール。
 * @returns {{ roles: Set<string>, canSeeDraft: boolean }}
 */
function userRoles(principal, perm, resource, stage) {
  const tenantId = resource.tenant.id;
  const mine = principal.roles.filter((r) => r.tenantId === tenantId);
  const roles = new Set(['member']);
  const isTA = mine.some((r) => r.role === 'tenant_admin');
  if (isTA) roles.add('tenant_admin');
  let canSeeDraft = isTA;
  const ev = resource.event ? resource.event.id : null;
  if (ev) {
    if (mine.some((r) => r.role === 'event_admin' && r.eventId === ev)) {
      roles.add('event_admin');
      canSeeDraft = true;
    }
    if (mine.some((r) => r.role === 'presenter' && r.eventId === ev)) canSeeDraft = true; // 自分の演目がある大会
    if (resource.program && mine.some((r) => r.role === 'presenter' && r.programId === resource.program.id)) {
      roles.add('presenter');
    }
    // 運営スタッフ（第 2 段階）。track_id が空＝全トラック
    if (stage >= 2) {
      const staff = mine.filter((r) => r.role === 'event_staff' && r.eventId === ev);
      if (staff.length) {
        canSeeDraft = true;
        const track = trackOf(resource);
        const covers = track === null || staff.some((r) => r.trackId === null || r.trackId === track);
        if (!perm.staffByTrack || covers) roles.add('event_staff');
      }
    }
  } else {
    // 大会を指さないテナント単位の権限（例: メンバー検索の画面の出し分け）は、どれかの大会のロールで足りる
    if (mine.some((r) => r.role === 'event_admin')) roles.add('event_admin');
    if (stage >= 2 && mine.some((r) => r.role === 'event_staff')) roles.add('event_staff');
  }
  return { roles, canSeeDraft };
}

/**
 * @param {object|null} principal
 * @param {string} permId
 * @param {object} [resource]
 * @param {{ stage?: number }} [opts]
 * @returns {{ok: true} | {ok: false, status: number, code: string}}
 */
function authorize(principal, permId, resource = {}, { stage = ENABLED_STAGE } = {}) {
  const perm = permission(permId);
  if (!principal) return UNAUTHENTICATED;

  // ===== サーバ =====
  if (perm.scope === 'sys') {
    if (principal.kind === 'user' && principal.isServerAdmin && perm.stage <= stage) return OK;
    return FORBIDDEN;
  }

  const { tenant, event } = resource;
  if (!tenant) throw new Error('resource.tenant が要ります');
  if (perm.scope !== 'tenant' && !event) throw new Error(`${permId} には resource.event が要ります`);
  if (perm.scope === 'program' && !resource.program) throw new Error(`${permId} には resource.program が要ります`);

  // ===== (1) 見えるか =====
  let roles;
  if (principal.kind === 'guest') {
    // ゲストは 1 つの大会の中だけの聴講者（テナントのホームは見えない）
    if (perm.scope === 'tenant' || principal.tenantId !== tenant.id || principal.eventId !== event.id) return NOT_FOUND;
    if (tenant.status !== 'active') return SUSPENDED;
    if (event.status === 'draft') return NOT_FOUND;
    roles = new Set(['guest']);
  } else if (principal.kind === 'user') {
    const status = principal.memberships.get(tenant.id);
    if (status !== 'active') return status === 'pending' ? PENDING : NOT_FOUND;
    if (tenant.status !== 'active') return SUSPENDED;
    const r = userRoles(principal, perm, resource, stage);
    if (event && event.status === 'draft' && !r.canSeeDraft) return NOT_FOUND;
    roles = r.roles;
  } else if (principal.kind === 'device') {
    // キオスク: 割り当てられた大会・トラックの中だけ（下書き・終了でも出す。割り当てたのは管理者）
    const a = principal.assignment;
    if (perm.scope === 'tenant' || principal.tenantId !== tenant.id || !a || a.eventId !== event.id) return NOT_FOUND;
    if (tenant.status !== 'active') return SUSPENDED;
    const track = trackOf(resource);
    if (track !== null && track !== a.trackId) return NOT_FOUND;
    roles = new Set(['device']);
  } else {
    return FORBIDDEN;
  }

  // ===== (2) 段階 =====
  if (perm.stage > stage) return FORBIDDEN;
  // ===== (3) 状態による制限 =====
  if (event && perm.states && perm.states.includes(event.status)) return FORBIDDEN;
  if (perm.needsOpenProgram && resource.program && resource.program.status !== 'open') return FORBIDDEN;
  // ===== (4) ロール =====
  return perm.grants.some((g) => roles.has(g)) ? OK : FORBIDDEN;
}

/** 画面で使う権限の要約（サーバの権限と、有効な所属のテナントごとのテナント単位の権限）。 */
function summarize(principal, tenants, { stage = ENABLED_STAGE } = {}) {
  const { IDS, PERMISSIONS } = require('./permissions');
  const out = { sys: [], tenants: {} };
  if (!principal || principal.kind !== 'user') return out;
  out.sys = IDS.filter((id) => PERMISSIONS[id].scope === 'sys' && authorize(principal, id, {}, { stage }).ok);
  for (const t of tenants) {
    const list = IDS.filter((id) => PERMISSIONS[id].scope === 'tenant' && authorize(principal, id, { tenant: t }, { stage }).ok);
    if (list.length) out.tenants[t.slug] = list;
  }
  return out;
}

module.exports = { authorize, summarize, OK, FORBIDDEN, NOT_FOUND, UNAUTHENTICATED };
