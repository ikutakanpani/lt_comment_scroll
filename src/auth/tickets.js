'use strict';

// 登録の入口（アカウントを作ってテナントに参加する元になるリンク）。仕様: doc/v2/03_accounts_auth.md §3・§7.1
//   招待リンク（/invite/{token}）と、アカウントでの参加を受けるゲスト参加リンク（/g/{token}。account_mode が none 以外）を、
//   登録の流れ（パスキー・外部 SSO）から同じ形で扱う。
//   途中状態には ref（{inviteId} か {guestLinkId}）を置き、完了のときに ID から引き直して行を押さえる。

const { findUsableInvite, findUsableInviteById, joinWithInvite } = require('./invites');
const { findUsableGuestLink, findUsableGuestLinkById, joinWithGuestLink, eventPathOf } = require('./guests');

function fromInvite(row) {
  if (!row) return null;
  return {
    kind: 'invite',
    ref: { inviteId: row.id },
    tenantId: row.tenant_id,
    tenant: { slug: row.tenant_slug, name: row.tenant_name },
    activeNext: `/t/${row.tenant_slug}`, // 有効になったときの行き先
    join: (q, userId) => joinWithInvite(q, row, userId),
  };
}

function fromGuestLink(row) {
  if (!row || row.account_mode === 'none') return null;
  return {
    kind: 'guest_link',
    ref: { guestLinkId: row.id },
    tenantId: row.tenant_id,
    tenant: { slug: row.tenant_slug, name: row.tenant_name },
    activeNext: eventPathOf(row), // ゲスト参加リンクは大会の入口なので、大会ページへ
    join: (q, userId) => joinWithGuestLink(q, row, userId),
  };
}

/** トークンから（どちらか一方を渡す）。使えなければ null。 */
async function findTicket(q, { invite, guestLink }, opts) {
  if (typeof guestLink === 'string' && guestLink) return fromGuestLink(await findUsableGuestLink(q, guestLink, opts));
  return fromInvite(await findUsableInvite(q, invite, opts));
}

/** 途中状態の ref から（完了のとき。行を押さえて確かめ直す）。使えなければ null。 */
async function findTicketByRef(q, ref, opts) {
  if (ref && ref.guestLinkId) return fromGuestLink(await findUsableGuestLinkById(q, ref.guestLinkId, opts));
  if (ref && ref.inviteId) return fromInvite(await findUsableInviteById(q, ref.inviteId, opts));
  return null;
}

/** 画面のパス（外部 SSO から戻すとき）。ref と、控えておいたトークンから作る。 */
function ticketPagePath(ref, token) {
  if (!token) return null;
  return ref && ref.guestLinkId ? `/g/${encodeURIComponent(token)}` : `/invite/${encodeURIComponent(token)}`;
}

module.exports = { findTicket, findTicketByRef, ticketPagePath };
