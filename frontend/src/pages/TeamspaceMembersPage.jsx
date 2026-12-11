import { useEffect, useMemo, useState } from 'react';
import Avatar from '../components/Avatar';
import { getTeam, getProjects, updateProject, updateTeamspaceMembers } from '../api';
import { useAuth } from '../context/AuthContext';
import { useTeamspace } from '../context/TeamspaceContext';
import './TeamspaceMembersPage.css';

const LEVELS = ['Leader', 'Member', 'Viewer'];
const LEVEL_HELP = {
  Leader: 'Approves or rejects completed tasks, manages members and workflows, edits every task',
  Member: 'Creates tasks and works on their own; submits them for review',
  Viewer: 'Read-only (can comment)',
};

/**
 * One team (teamspace): who is in it and at what access level, and which
 * projects belong to it. Leaders and Admins edit members; only Admins move
 * projects between teams (their tasks move with them).
 */
export default function TeamspaceMembersPage() {
  const { user } = useAuth();
  const { activeTeamspaceId, teamspaces, refreshTeamspaces } = useTeamspace();
  const team = teamspaces.find(t => t._id === activeTeamspaceId);
  const isAdmin = user?.role === 'Admin';
  const canManage = isAdmin || team?.myLevel === 'Leader';

  const [people, setPeople] = useState([]);
  const [projects, setProjects] = useState([]);
  const [addId, setAddId] = useState('');
  const [addLevel, setAddLevel] = useState('Member');
  const [addProjectId, setAddProjectId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => { getTeam().then(r => setPeople(r.data || [])).catch(() => {}); }, []);
  const loadProjects = () => getProjects().then(r => setProjects(r.data || [])).catch(() => {});
  useEffect(() => { loadProjects(); }, [activeTeamspaceId]);

  const members = useMemo(() => (team?.members || [])
    .filter(m => m.userId)
    .map(m => ({ userId: m.userId._id || m.userId, name: m.userId.name || '', email: m.userId.email || '', photo: m.userId.profilePictureUrl || '', role: m.role }))
    .sort((a, b) => LEVELS.indexOf(a.role) - LEVELS.indexOf(b.role) || a.name.localeCompare(b.name)), [team]);
  const memberIds = new Set(members.map(m => String(m.userId)));
  const addable = people.filter(p => p.active !== false && !memberIds.has(String(p._id))).sort((a, b) => a.name.localeCompare(b.name));
  const teamProjects = projects.filter(p => String(p.teamspaceId || '') === activeTeamspaceId);
  const otherProjects = projects.filter(p => String(p.teamspaceId || '') !== activeTeamspaceId);
  const teamName = (id) => teamspaces.find(t => t._id === String(id))?.name;

  const save = async (next) => {
    setBusy(true); setError('');
    try {
      await updateTeamspaceMembers(activeTeamspaceId, next.map(m => ({ userId: m.userId, role: m.role })));
      await refreshTeamspaces();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not save the team. Try again.');
    } finally { setBusy(false); }
  };
  const setLevel = (userId, role) => save(members.map(m => (String(m.userId) === String(userId) ? { ...m, role } : m)));
  const remove = (userId) => save(members.filter(m => String(m.userId) !== String(userId)));
  const add = () => { if (!addId) return; save([...members, { userId: addId, role: addLevel }]).then(() => setAddId('')); };

  const moveProject = async (projectId, teamspaceId) => {
    setBusy(true); setError('');
    try { await updateProject(projectId, { teamspaceId }); await loadProjects(); }
    catch (err) { setError(err.response?.data?.message || 'Could not move the project.'); }
    finally { setBusy(false); }
  };

  if (!team) {
    return <div className="tsm-page"><p className="tsm-muted">Pick a team in the sidebar to see its members.</p></div>;
  }

  return (
    <div className="tsm-page">
      <header className="tsm-head">
        <div className="tsm-icon">{team.icon || '🏢'}</div>
        <div>
          <h1 className="tsm-title">{team.name}</h1>
          <p className="tsm-muted">
            {members.length} {members.length === 1 ? 'member' : 'members'}
            {team.myLevel && team.myLevel !== 'Admin' ? ` · Your access: ${team.myLevel}` : isAdmin ? ' · You are an Admin (full access)' : ''}
          </p>
        </div>
      </header>

      {error && <p className="tsm-error" role="alert">{error}</p>}

      <section className="tsm-card">
        <div className="tsm-card-head">
          <h2>Members</h2>
          {!canManage && <span className="tsm-muted">Only a team Leader or an Admin can change members</span>}
        </div>
        {canManage && (
          <div className="tsm-add">
            <select className="input" value={addId} onChange={e => setAddId(e.target.value)} aria-label="Person to add">
              <option value="">Add a person…</option>
              {addable.map(p => <option key={p._id} value={p._id}>{p.name} · {p.email}</option>)}
            </select>
            <select className="input tsm-level-select" value={addLevel} onChange={e => setAddLevel(e.target.value)} aria-label="Access level">
              {LEVELS.map(l => <option key={l} value={l}>{l}</option>)}
            </select>
            <button className="btn btn-primary btn-sm tsm-end-btn" disabled={!addId || busy} onClick={add}>Add</button>
          </div>
        )}
        {members.length === 0 ? (
          <p className="tsm-empty">No members yet.{canManage ? ' Add people above — pick at least one Leader to review this team’s tasks.' : ''}</p>
        ) : (
          <ul className="tsm-list">
            {members.map(m => (
              <li key={m.userId} className="tsm-row">
                <div className="tsm-avatar"><Avatar name={m.name} src={m.photo} fill /></div>
                <div className="tsm-person">
                  <span className="tsm-name">{m.name}{String(m.userId) === String(user?._id) && <span className="tsm-you">you</span>}</span>
                  <span className="tsm-email">{m.email}</span>
                </div>
                {canManage ? (
                  <select className="input tsm-level-select" value={m.role} disabled={busy} onChange={e => setLevel(m.userId, e.target.value)} aria-label={`Access level for ${m.name}`} title={LEVEL_HELP[m.role]}>
                    {LEVELS.map(l => <option key={l} value={l}>{l}</option>)}
                  </select>
                ) : (
                  <span className={`tsm-level tsm-level-${m.role.toLowerCase()}`} title={LEVEL_HELP[m.role]}>{m.role}</span>
                )}
                {canManage && (
                  <span className="tsm-end">
                    <button className="btn-icon tsm-remove" disabled={busy} onClick={() => remove(m.userId)} title={`Remove ${m.name} from ${team.name}`} aria-label={`Remove ${m.name} from ${team.name}`}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        <dl className="tsm-legend">
          {LEVELS.map(l => <div key={l}><dt>{l}</dt><dd>{LEVEL_HELP[l]}</dd></div>)}
        </dl>
      </section>

      <section className="tsm-card">
        <div className="tsm-card-head">
          <h2>Projects</h2>
          <span className="tsm-muted">Tasks belong to their project’s team</span>
        </div>
        {isAdmin && (
          <div className="tsm-add">
            <select className="input" value={addProjectId} onChange={e => setAddProjectId(e.target.value)} aria-label="Project to move into this team">
              <option value="">Move a project into {team.name}…</option>
              {otherProjects.map(p => <option key={p._id} value={p._id}>{p.name}{p.teamspaceId ? ` (now in ${teamName(p.teamspaceId) || 'another team'})` : ' (no team)'}</option>)}
            </select>
            <button className="btn btn-primary btn-sm" disabled={!addProjectId || busy} onClick={() => moveProject(addProjectId, activeTeamspaceId).then(() => setAddProjectId(''))}>Move here</button>
          </div>
        )}
        {teamProjects.length === 0 ? (
          <p className="tsm-empty">No projects in this team yet.</p>
        ) : (
          <ul className="tsm-list">
            {teamProjects.map(p => (
              <li key={p._id} className="tsm-row">
                <div className="tsm-person">
                  <span className="tsm-name">{p.name}</span>
                  <span className="tsm-email">{p.taskCount || 0} tasks</span>
                </div>
                {isAdmin && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => moveProject(p._id, '')} title="Take this project (and its tasks) out of the team">Remove</button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
