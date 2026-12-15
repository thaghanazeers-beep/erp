// Unit tests for the team (teamspace) access rules in services/teamAccess.js.
// The Teamspace / User models are stubbed, so no database is needed.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const TEAM_A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const TEAM_B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const users = {
  admin:  { _id: '000000000000000000000001', name: 'Admin Person', role: 'Admin' },
  lead:   { _id: '000000000000000000000002', name: 'Lena Leader', role: 'Member' },
  lead2:  { _id: '000000000000000000000003', name: 'Liam Leader', role: 'Member' },
  member: { _id: '000000000000000000000004', name: 'Mia Member', role: 'Member' },
  viewer: { _id: '000000000000000000000005', name: 'Vic Viewer', role: 'Member' },
  multi:  { _id: '000000000000000000000006', name: 'Max Multi', role: 'Member' },
  out:    { _id: '000000000000000000000007', name: 'Olga Outsider', role: 'Member' },
};
const teams = [
  { _id: TEAM_A, ownerId: users.admin._id, members: [
    { userId: users.lead._id, role: 'Leader' }, { userId: users.lead2._id, role: 'Admin' /* legacy → Leader */ },
    { userId: users.member._id, role: 'Member' }, { userId: users.viewer._id, role: 'Viewer' },
    { userId: users.multi._id, role: 'Leader' },
  ] },
  { _id: TEAM_B, ownerId: null, members: [{ userId: users.multi._id, role: 'Member' }] },
];

// ── stub the models before loading the module ──
const lean = (v) => ({ lean: async () => v });
const stub = (rel, exports) => {
  const p = require.resolve(path.join(__dirname, '..', rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
stub('models/Teamspace.js', {
  find: (q) => {
    const uid = String(q['members.userId']);
    return lean(teams.filter(t => t.members.some(m => String(m.userId) === uid)));
  },
  findById: (id) => lean(teams.find(t => t._id === String(id)) || null),
});
stub('models/User.js', {
  find: (q) => lean(q.role === 'Admin'
    ? [users.admin]
    : Object.values(users).filter(u => (q._id.$in || []).map(String).includes(u._id))),
});
const access = require('../services/teamAccess');
const fresh = (u) => ({ ...u }); // myTeams caches on the user object
const task = (o) => ({ title: 't', assignee: '', ...o });

test('levels: legacy "Admin" members count as Leader; owning a team is not membership; different level per team', async () => {
  assert.strictEqual(await access.levelFor(fresh(users.lead2), TEAM_A), 'Leader');
  assert.strictEqual(await access.levelFor(fresh(users.admin), TEAM_A), null); // owner but not a member
  const multi = fresh(users.multi);
  assert.strictEqual(await access.levelFor(multi, TEAM_A), 'Leader');
  assert.strictEqual(await access.levelFor(multi, TEAM_B), 'Member');
  assert.strictEqual(await access.levelFor(fresh(users.out), TEAM_A), null);
});

test('visibility: team members see team tasks; outsiders do not; team-less tasks only their assignee', async () => {
  const t = task({ teamspaceId: TEAM_A });
  for (const u of ['lead', 'member', 'viewer', 'multi', 'admin']) assert.ok(await access.canSeeTask(fresh(users[u]), t), u);
  assert.ok(!(await access.canSeeTask(fresh(users.out), t)));
  const personal = task({ teamspaceId: null, assignee: users.out.name });
  assert.ok(await access.canSeeTask(fresh(users.out), personal));
  assert.ok(!(await access.canSeeTask(fresh(users.member), personal)));
  assert.ok(await access.canSeeTask(fresh(users.admin), personal));
});

test('task scope filter: Admin unlimited; others limited to their teams + own team-less tasks', async () => {
  assert.strictEqual(await access.taskScope(fresh(users.admin)), null);
  const scope = await access.taskScope(fresh(users.multi));
  assert.deepStrictEqual(scope.$or[0].teamspaceId.$in.sort(), [TEAM_A, TEAM_B]);
  assert.deepStrictEqual(scope.$or[1], { teamspaceId: null, assignee: users.multi.name });
});

test('editing: Leaders and Members edit (and assign) any team task; Viewer and outsiders never', async () => {
  const mine = task({ teamspaceId: TEAM_A, assignee: users.member.name });
  const others = task({ teamspaceId: TEAM_A, assignee: users.lead.name });
  const open = task({ teamspaceId: TEAM_A, assignee: '' });
  assert.ok(await access.canEditTask(fresh(users.lead), mine));
  assert.ok(await access.canEditTask(fresh(users.member), mine));
  assert.ok(await access.canEditTask(fresh(users.member), open));
  assert.ok(await access.canEditTask(fresh(users.member), others), 'Member edits/assigns others\' tasks');
  assert.ok(!(await access.canDeleteTask(fresh(users.member), others)), 'but cannot delete them');
  assert.ok(await access.canDeleteTask(fresh(users.member), mine));
  assert.ok(await access.canDeleteTask(fresh(users.lead), mine));
  assert.ok(!(await access.canDeleteTask(fresh(users.viewer), open)));
  assert.ok(!(await access.canEditTask(fresh(users.viewer), open)));
  assert.ok(!(await access.canEditTask(fresh(users.out), open)));
});

test('approval: a Leader approves others\' tasks but not their own; Members/Viewers never; Admin always', async () => {
  const membersTask = task({ teamspaceId: TEAM_A, assignee: users.member.name });
  const leadersTask = task({ teamspaceId: TEAM_A, assignee: users.lead.name });
  assert.ok(await access.canApprove(fresh(users.lead), membersTask));
  assert.ok(await access.canApprove(fresh(users.lead), leadersTask), 'Leader completes own task');
  assert.ok(await access.canApprove(fresh(users.lead2), leadersTask), 'another leader can');
  assert.ok(!(await access.canApprove(fresh(users.member), membersTask)));
  assert.ok(!(await access.canApprove(fresh(users.viewer), membersTask)));
  assert.ok(await access.canApprove(fresh(users.admin), leadersTask));
  assert.ok(!(await access.canApprove(fresh(users.multi), task({ teamspaceId: TEAM_B, assignee: users.member.name }))), 'Member in team B');
  assert.ok(!(await access.canApprove(fresh(users.lead), task({ teamspaceId: null }))), 'team-less: Admin only');
});

test('contribute: Leaders and Members can create in a team; Viewers and outsiders cannot', async () => {
  assert.ok(await access.canContribute(fresh(users.member), TEAM_A));
  assert.ok(await access.canContribute(fresh(users.multi), TEAM_B));
  assert.ok(!(await access.canContribute(fresh(users.viewer), TEAM_A)));
  assert.ok(!(await access.canContribute(fresh(users.out), TEAM_A)));
});

test('reviewers: the team\'s Leaders minus the assignee; Admins when the team has no other Leader', async () => {
  const r = await access.reviewersFor(task({ teamspaceId: TEAM_A, assignee: users.lead.name }));
  assert.ok(r.includes(users.lead2.name) && r.includes(users.multi.name));
  assert.ok(!r.includes(users.admin.name), 'the team owner (Admin) is not pinged while the team has Leaders');
  assert.ok(!r.includes(users.lead.name), 'assignee is not their own reviewer');
  assert.deepStrictEqual(await access.reviewersFor(task({ teamspaceId: TEAM_B, assignee: users.multi.name })), [users.admin.name]);
  assert.deepStrictEqual(await access.reviewersFor(task({ teamspaceId: null })), [users.admin.name]);
});
