/**
 * One-time setup of the company teams (teamspaces) and the project → team map.
 *
 *   node scripts/setupTeams.js            # dry run: prints what would change
 *   node scripts/setupTeams.js --apply    # writes it
 *
 * Idempotent: existing teams are reused by name, nothing is deleted, and a
 * project that already has a team is left alone. Tasks follow their project.
 * People assigned tasks in a team are added to it as Members.
 * Projects not listed below stay without a team; assign them on the Projects
 * page (Admin) and their tasks move with them.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env'), quiet: true });
const mongoose = require('mongoose');
const Teamspace = require('../models/Teamspace');
const Project = require('../models/Project');
const User = require('../models/User');
const { Task } = require('../models/Task');

const APPLY = process.argv.includes('--apply');
const ADMIN_EMAIL = 'thaghanazeer.s@mayvel.ai';

const TEAMS = [
  ['Product Design', '🎨'], ['Seyo', '📱'], ['Pro-Inspector', '🔍'], ['SGC', '🏗️'], ['MHS', '🏥'],
  ['Account', '💰'], ['HR', '🧑‍🤝‍🧑'], ['Management', '🧭'], ['Business Development', '📈'],
  ['Bacsys', '🧪'], ['Inoset', '⚙️'], ['Admin', '🗂️'], ['dev', '💻'],
];

// Only the mappings that are unambiguous from the project names.
const PROJECT_TEAM = {
  'Pro Inspector': 'Pro-Inspector', 'PI': 'Pro-Inspector', 'PI - Brakes India - UI': 'Pro-Inspector',
  'PI - JIO - UI': 'Pro-Inspector', 'PI - L&T - UI': 'Pro-Inspector',
  'Seyo Product and Design': 'Seyo', 'Seyo UI Design': 'Seyo',
  'Bacsys': 'Bacsys', 'MHS': 'MHS',
  'Sales': 'Business Development', 'Marketing': 'Business Development',
};

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(APPLY ? '== APPLYING ==' : '== DRY RUN (add --apply to write) ==');
  const admin = await User.findOne({ email: ADMIN_EMAIL });
  if (!admin) throw new Error(`${ADMIN_EMAIL} not found`);
  if (admin.role !== 'Admin') { console.log(`${ADMIN_EMAIL}: role ${admin.role} → Admin`); if (APPLY) { admin.role = 'Admin'; await admin.save(); } }

  // Teams
  const byName = new Map();
  for (const [name, icon] of TEAMS) {
    let ts = await Teamspace.findOne({ name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
    if (!ts) {
      console.log(`create team  ${name}`);
      if (APPLY) ts = await Teamspace.create({ name, icon, ownerId: admin._id, members: [] });
    } else {
      // Legacy member role 'Admin' becomes 'Leader'
      const legacy = ts.members.filter(m => m.role === 'Admin').length;
      if (legacy) { console.log(`team ${ts.name}: ${legacy} member role Admin → Leader`); if (APPLY) { ts.members.forEach(m => { if (m.role === 'Admin') m.role = 'Leader'; }); await ts.save(); } }
      else console.log(`keep team    ${ts.name}`);
    }
    byName.set(name, ts || { name, members: [] }); // placeholder in a dry run
  }

  // Projects → teams, tasks follow
  let taskMoves = 0;
  for (const p of await Project.find({}, 'name teamspaceId')) {
    const teamName = PROJECT_TEAM[p.name.trim()];
    if (!teamName) { if (!p.teamspaceId) console.log(`  (no team)   ${p.name}`); continue; }
    if (p.teamspaceId) { console.log(`  keep        ${p.name} (already in a team)`); continue; }
    const ts = byName.get(teamName);
    const n = await Task.countDocuments({ projectId: p._id.toString() });
    taskMoves += n;
    console.log(`  project     ${p.name} → ${teamName} (${n} tasks)`);
    if (APPLY && ts) {
      p.teamspaceId = ts._id; await p.save();
      await Task.updateMany({ projectId: p._id.toString() }, { teamspaceId: ts._id });
    }
  }
  // Members from task history: everyone assigned tasks in a team joins it as a
  // Member (never downgrades an existing member; Admins already see everything).
  // Leaders are picked by an Admin on each team's Team Members page.
  console.log('\nMembers from existing tasks:');
  const active = await User.find({ active: { $ne: false }, role: { $ne: 'Admin' } }, 'name');
  const userByName = new Map(active.map(u => [u.name, u]));
  for (const [teamName, ts] of byName) {
    const projectIds = Object.entries(PROJECT_TEAM).filter(([, t]) => t === teamName).map(([pn]) => pn);
    const projIds = (await Project.find({ name: { $in: projectIds.flatMap(n => [n, `${n} `]) } }, '_id')).map(p => p._id.toString());
    const teamFilter = APPLY ? { teamspaceId: ts._id } : { projectId: { $in: projIds } };
    const assignees = (await Task.distinct('assignee', teamFilter)).filter(n => userByName.has(n));
    const have = new Set((ts.members || []).map(m => String(m.userId)));
    const add = assignees.map(n => userByName.get(n)).filter(u => !have.has(String(u._id)));
    if (!add.length) continue;
    console.log(`  ${teamName}: + ${add.map(u => u.name).join(', ')} (Member)`);
    if (APPLY) { ts.members.push(...add.map(u => ({ userId: u._id, role: 'Member' }))); await ts.save(); }
  }

  const noTeam = await Task.countDocuments({ teamspaceId: null });
  console.log(`\nTasks moved into teams: ${taskMoves}. Tasks without a team ${APPLY ? 'now' : 'before'}: ${noTeam}`);
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
