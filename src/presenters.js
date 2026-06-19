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

module.exports = { publicEvent, publicRoom, publicComment };
