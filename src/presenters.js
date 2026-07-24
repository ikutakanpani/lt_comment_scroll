'use strict';

// DB 行 → クライアント配信用の公開表現へ変換する。
// author_secret は決して含めない（詳細設計 5.2 / 6.1）。

function publicEvent(row) {
  return {
    slug: row.slug,
    title: row.title,
    createdAt: row.created_at,
  };
}

function publicRoom(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status,
    createdAt: row.created_at,
    sortOrder: row.sort_order,
  };
}

// 管理画面向けの部屋表現。presenter_key（配信キー）を含むため公開 API へは決して使わない。
function adminRoom(row) {
  return { ...publicRoom(row), presenterKey: row.presenter_key };
}

// 管理画面向けのイベント表現。control_key（ステージ切替キー）を含むため公開 API へは決して使わない。
function adminEvent(row) {
  return { ...publicEvent(row), controlKey: row.control_key, activeRoomId: row.active_room_id || null };
}

function publicComment(row, reactions) {
  return {
    id: row.id,
    roomId: row.room_id,
    authorId: row.author_id,
    displayName: row.display_name,
    body: row.body,
    status: row.status,
    edited: !!row.edited,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reactions: reactions || {},
  };
}

module.exports = { publicEvent, adminEvent, publicRoom, adminRoom, publicComment };
