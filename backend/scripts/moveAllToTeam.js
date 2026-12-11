/**
 * Move every project and task into one team, and make sure everyone who has
 * tasks can still see them (they join that team as Members; existing members
 * keep their level).
 *
 *   node scripts/moveAllToTeam.js "Product Design"           # dry run
 *   node scripts/moveAllToTeam.js "Product Design" --apply   # writes it
 *
 * Projects are moved too, otherwise the Notion sync would put their tasks back
 * in the project's previous team.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env'), quiet: true });
const mongoose = require('mongoose');
const Teamspace = require('../models/Teamspace');
const Project = require('../models/Project');
const User = require('../models/User');
const { Task } = require('../models/Task');

const APPLY = process.argv.includes('--apply');
const teamName = process.argv.slice(2).find(a => !a.startsWith('--'));

(async () => {
  if (!teamName) throw new Error('Usage: node scripts/moveAllToTeam.js "<team name>" [--apply]');
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(APPLY ? '== APPLYING ==' : '== DRY RUN (add --apply to write) ==');
  const team = await Teamspace.findOne({ name: teamName });
  if (!team) throw new Error(`Team "${teamName}" not found`);

  const before = await Task.aggregate([{ $group: { _id: '$teamspaceId', n: { $sum: 1 } } }]);
  const names = new Map((await Teamspace.find({}, 'name').lean()).map(t => [String(t._id), t.name]));
  console.log('Tasks per team now:', before.map(b => `${names.get(String(b._id)) || 'no team'} ${b.n}`).join(', '));

  const projMoves = await Project.countDocuments({ teamspaceId: { $ne: team._id } });
  const taskMoves = await Task.countDocuments({ teamspaceId: { $ne: team._id } });
  console.log(`Projects to move: ${projMoves}. Tasks to move: ${taskMoves}.`);

  // Everyone with assigned tasks joins the team (Admins already see everything)
  const assignees = new Set(await Task.distinct('assignee', { assignee: { $nin: ['', null] } }));
  const people = await User.find({ active: { $ne: false }, role: { $ne: 'Admin' } }, 'name');
  const have = new Set(team.members.map(m => String(m.userId)));
  const add = people.filter(u => assignees.has(u.name) && !have.has(String(u._id)));
  console.log(`Add to ${team.name} as Member: ${add.length ? add.map(u => u.name).join(', ') : 'nobody'}`);

  if (APPLY) {
    await Project.updateMany({}, { teamspaceId: team._id });
    await Task.updateMany({}, { teamspaceId: team._id });
    if (add.length) { team.members.push(...add.map(u => ({ userId: u._id, role: 'Member' }))); await team.save(); }
    const left = await Task.countDocuments({ teamspaceId: { $ne: team._id } });
    console.log(`Done. Tasks outside ${team.name}: ${left}. ${team.name} members: ${team.members.length}.`);
  }
  await mongoose.disconnect();
})().catch(e => { console.error(e.message); process.exit(1); });
