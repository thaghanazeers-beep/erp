/**
 * Team (teamspace) access rules — one place for "who can see / edit / approve".
 *
 * Access levels inside a team:
 *   Leader — approves or rejects completed tasks, manages the team's members and
 *            workflows, edits every task in the team
 *   Member — creates tasks and works on the ones assigned to them (or not yet
 *            assigned); submits them for review, cannot approve
 *   Viewer — read-only (may still comment)
 *
 * The company Admin (User.role === 'Admin') sees and approves everything.
 * A person can belong to several teams with a different level in each.
 * Tasks without a team are visible only to their assignee (and Admins).
 */
const Teamspace = require('../models/Teamspace');
const User = require('../models/User');

const LEVELS = ['Leader', 'Member', 'Viewer'];
const isAdmin = (user) => user?.role === 'Admin';
const idOf = (v) => (v ? String(v._id || v) : '');

// Legacy teamspace member role 'Admin' counts as Leader. Access comes from the
// member list only: owning a team (the Admin who created it) does not make
// someone its Leader, so the Admin view switch shows a true member's view.
const normLevel = (role) => (role === 'Admin' ? 'Leader' : LEVELS.includes(role) ? role : 'Member');

/** Map of teamspaceId → level for this user (cached on req.user for the request). */
async function myTeams(user) {
  if (user._teams) return user._teams;
  const uid = idOf(user._id);
  const spaces = await Teamspace.find({ 'members.userId': user._id }, 'members').lean();
  const map = new Map();
  for (const ts of spaces) {
    const m = (ts.members || []).find(x => idOf(x.userId) === uid);
    if (m) map.set(String(ts._id), normLevel(m.role));
  }
  user._teams = map;
  return map;
}

async function levelFor(user, teamspaceId) {
  if (!teamspaceId) return null;
  return (await myTeams(user)).get(idOf(teamspaceId)) || null;
}

/** Mongo filter limiting tasks to what this user may see (null = no limit). */
async function taskScope(user) {
  if (isAdmin(user)) return null;
  const ids = [...(await myTeams(user)).keys()];
  return { $or: [
    { teamspaceId: { $in: ids } },
    { teamspaceId: null, assignee: user.name },
  ] };
}

/** Mongo filter for projects this user may see (team projects + projects without a team). */
async function projectScope(user) {
  if (isAdmin(user)) return null;
  const ids = [...(await myTeams(user)).keys()];
  return { $or: [{ teamspaceId: { $in: ids } }, { teamspaceId: null }] };
}

async function canSeeTask(user, task) {
  if (isAdmin(user)) return true;
  if (!task.teamspaceId) return task.assignee === user.name;
  return !!(await levelFor(user, task.teamspaceId));
}

/** Edit (incl. assign) a task: Admin, or a Leader/Member of its team. Viewers read only. */
async function canEditTask(user, task) {
  if (isAdmin(user)) return true;
  if (!task.teamspaceId) return task.assignee === user.name;
  const level = await levelFor(user, task.teamspaceId);
  return level === 'Leader' || level === 'Member';
}

/** Delete a task: Admin, a Leader of its team, or a Member for their own / unassigned tasks. */
async function canDeleteTask(user, task) {
  if (isAdmin(user)) return true;
  if (!task.teamspaceId) return task.assignee === user.name;
  const level = await levelFor(user, task.teamspaceId);
  if (level === 'Leader') return true;
  if (level === 'Member') return !task.assignee || task.assignee === user.name;
  return false;
}

/** Can create tasks / work in this team (Leader or Member). */
async function canContribute(user, teamspaceId) {
  if (isAdmin(user)) return true;
  const level = await levelFor(user, teamspaceId);
  return level === 'Leader' || level === 'Member';
}

/** Approve/reject (or complete) a task: Admin, or any Leader of its team — including on their own tasks. */
async function canApprove(user, task) {
  if (isAdmin(user)) return true;
  if (!task.teamspaceId) return false;
  return (await levelFor(user, task.teamspaceId)) === 'Leader';
}

async function isLeaderOf(user, teamspaceId) {
  return isAdmin(user) || (await levelFor(user, teamspaceId)) === 'Leader';
}

/**
 * Names of the people to notify for review: the team's Leaders (minus the
 * assignee). The team owner is not notified unless also listed as a Leader —
 * otherwise the Admin who created every team would get every review. Falls
 * back to the Admins when the team has no other Leader.
 */
async function reviewersFor(task) {
  const names = new Set();
  if (task.teamspaceId) {
    const ts = await Teamspace.findById(task.teamspaceId, 'members').lean();
    const leaderIds = (ts?.members || []).filter(m => normLevel(m.role) === 'Leader').map(m => m.userId);
    const leaders = await User.find({ _id: { $in: leaderIds }, active: { $ne: false } }, 'name').lean();
    leaders.forEach(u => { if (u.name !== task.assignee) names.add(u.name); });
  }
  if (!names.size) {
    const admins = await User.find({ role: 'Admin', active: { $ne: false } }, 'name').lean();
    admins.forEach(u => names.add(u.name));
  }
  return [...names];
}

module.exports = {
  LEVELS, isAdmin, normLevel, myTeams, levelFor, taskScope, projectScope,
  canSeeTask, canEditTask, canDeleteTask, canContribute, canApprove, isLeaderOf, reviewersFor,
};
