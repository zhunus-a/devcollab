'use strict';
// Central project authorization. Every HTTP route and WebSocket handler asks
// this module what the current user may do; nothing trusts the client.
//
// Roles (strongest first):
//   owner  – projects.owner_id; everything, including deleting the project
//   admin  – manage members (except other admins), edit settings and code
//   editor – edit code, live editing, flags, comments, chat
//   viewer – read-only: open the project, read code, flags, comments, chat
// Non-members get no role. They can read a project only if it is public
// (read-only); private projects answer 404 so their existence is not leaked.

const db = require('./db');

const ROLE_RANK = { viewer: 1, editor: 2, admin: 3, owner: 4 };
const MEMBER_ROLES = ['viewer', 'editor', 'admin'];

function rankOf(role) {
  return ROLE_RANK[role] || 0;
}

function isValidId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

// row needs owner_id, is_public and member_role (the caller's role in
// project_members, or null).
function describeAccess(row, userId) {
  const isOwner = Boolean(userId && row.owner_id && row.owner_id === userId);
  const role = isOwner
    ? 'owner'
    : (userId && MEMBER_ROLES.includes(row.member_role) ? row.member_role : null);
  const rank = rankOf(role);

  return {
    row,
    role,
    isOwner,
    isMember: rank > 0,
    isPublic: Boolean(row.is_public),
    canView: rank > 0 || Boolean(row.is_public),
    canEdit: rank >= ROLE_RANK.editor,
    canManageMembers: rank >= ROLE_RANK.admin,
    canUpdateSettings: rank >= ROLE_RANK.admin,
    canDelete: rank === ROLE_RANK.owner,
  };
}

// What the client is told about its own permissions (used for UI only; the
// server enforces the same rules on every request).
function publicPermissions(access) {
  return {
    role: access.role,
    canView: access.canView,
    canEdit: access.canEdit,
    canManageMembers: access.canManageMembers,
    canDelete: access.canDelete,
    canChat: access.isMember,
  };
}

// One indexed query: the project row plus the caller's membership.
async function getAccess(projectId, userId, client = db) {
  if (!isValidId(projectId)) return null;
  const { rows } = await client.query(
    `SELECT p.id, p.name, p.owner_id, p.is_public, p.created_at,
            p.files_revision, m.role AS member_role
     FROM projects p
     LEFT JOIN project_members m
       ON m.project_id = p.id AND m.user_id = $2
     WHERE p.id = $1`,
    [projectId, userId || null]
  );
  return rows[0] ? describeAccess(rows[0], userId) : null;
}

// Re-checks many WebSocket connections in a single query: is each session
// still valid, and what is that user's current role in that project?
// entries: [{ tokenHash, projectId }] -> [{ userId, role } | null]
async function checkConnections(entries) {
  if (!entries.length) return [];
  const { rows } = await db.query(
    `SELECT x.idx::int AS idx, s.user_id, p.owner_id, p.is_public,
            m.role AS member_role
     FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
          AS x(token_hash, project_id, idx)
     LEFT JOIN sessions s
       ON s.token_hash = x.token_hash AND s.expires_at > now()
     LEFT JOIN projects p ON p.id = x.project_id
     LEFT JOIN project_members m
       ON m.project_id = p.id AND m.user_id = s.user_id`,
    [entries.map(e => e.tokenHash), entries.map(e => e.projectId)]
  );
  const result = new Array(entries.length).fill(null);
  for (const row of rows) {
    if (!row.user_id || row.is_public === null) continue; // no session / no project
    const access = describeAccess(row, row.user_id);
    result[row.idx - 1] = { userId: row.user_id, role: access.role, access };
  }
  return result;
}

module.exports = {
  ROLE_RANK,
  MEMBER_ROLES,
  rankOf,
  isValidId,
  describeAccess,
  publicPermissions,
  getAccess,
  checkConnections,
};
