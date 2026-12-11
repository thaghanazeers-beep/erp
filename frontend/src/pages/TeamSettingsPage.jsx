import { useState, useEffect, useMemo } from 'react';
import Avatar from '../components/Avatar';
import { getTeam, inviteUser, removeUser, updateUser } from '../api';
import { useAuth } from '../context/AuthContext';
import { useOrg } from '../context/OrgContext';
import { useTeamspace } from '../context/TeamspaceContext';
import './TeamSettingsPage.css';

// Company-wide roles the server accepts. Only Admin carries special rights;
// what someone can do inside a team is their level on that team's Team Members page.
const COMPANY_ROLES = ['Member', 'Admin'];
const FILTERS = [
  { id: 'all', label: 'Everyone' },
  { id: 'admins', label: 'Admins' },
  { id: 'noteam', label: 'Not in a team' },
  { id: 'inactive', label: 'Deactivated', adminOnly: true },
];

/**
 * Company people: who is here, their company role, and which teams they are in.
 * Admins change roles, invite, and deactivate / reactivate accounts. Removing
 * someone from ONE team is done on that team's Team Members page, not here.
 */
export default function TeamSettingsPage() {
  const { user } = useAuth();
  const { getOrgRole, getManagerChain } = useOrg();
  const { teamspaces, setActiveTeamspaceId } = useTeamspace();
  const isAdmin = user?.role === 'Admin';

  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [showInvite, setShowInvite] = useState(false);
  const [invEmail, setInvEmail] = useState('');
  const [invRole, setInvRole] = useState('Member');
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState('');

  const refresh = () => getTeam(isAdmin).then(res => setMembers(res.data || [])).catch(() => setError('Could not load people.')).finally(() => setLoading(false));
  useEffect(() => { refresh(); }, []);

  // userId → [{ id, name, icon, level }]
  const teamsByUser = useMemo(() => {
    const map = new Map();
    for (const ts of teamspaces) {
      for (const m of ts.members || []) {
        const id = String(m.userId?._id || m.userId || '');
        if (!id) continue;
        if (!map.has(id)) map.set(id, []);
        map.get(id).push({ id: ts._id, name: ts.name, icon: ts.icon, level: m.role });
      }
    }
    for (const list of map.values()) list.sort((a, b) => (a.level === 'Leader' ? -1 : 0) - (b.level === 'Leader' ? -1 : 0) || a.name.localeCompare(b.name));
    return map;
  }, [teamspaces]);

  const q = search.trim().toLowerCase();
  const active = members.filter(m => m.active !== false);
  const inactive = members.filter(m => m.active === false);
  const noTeam = (m) => m.role !== 'Admin' && !(teamsByUser.get(m._id) || []).length;
  const pool = { all: active, admins: active.filter(m => m.role === 'Admin'), noteam: active.filter(noTeam), inactive }[filter] || active;
  const rows = pool
    .filter(m => !q || m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q))
    .sort((a, b) => (a.role === 'Admin' ? -1 : 0) - (b.role === 'Admin' ? -1 : 0) || a.name.localeCompare(b.name));
  const counts = { all: active.length, admins: active.filter(m => m.role === 'Admin').length, noteam: active.filter(noTeam).length, inactive: inactive.length };

  const changeRole = async (m, role) => {
    if (role === m.role) return;
    if (role === 'Admin' && !confirm(`Make ${m.name} an Admin? Admins see every team and can approve any task.`)) return;
    setBusyId(m._id); setError('');
    try { await updateUser(m._id, { role }); await refresh(); }
    catch (err) { setError(err?.response?.data?.message || `Could not change ${m.name}'s role.`); }
    finally { setBusyId(null); }
  };

  const deactivate = async (m) => {
    const teams = (teamsByUser.get(m._id) || []).map(t => t.name);
    if (!confirm(`Deactivate ${m.name}'s Mayvel account?\n\nThey will not be able to sign in and will disappear from ${teams.length ? `all their teams (${teams.join(', ')})` : 'every team'}.\n\nTo remove someone from just one team, use that team's Team Members page instead.`)) return;
    setBusyId(m._id); setError('');
    try { await removeUser(m._id); await refresh(); }
    catch { setError(`Could not deactivate ${m.name}.`); }
    finally { setBusyId(null); }
  };
  const reactivate = async (m) => {
    setBusyId(m._id); setError('');
    try { await updateUser(m._id, { active: true }); await refresh(); }
    catch (err) { setError(err?.response?.data?.message || `Could not reactivate ${m.name}.`); }
    finally { setBusyId(null); }
  };

  const invite = async (e) => {
    e.preventDefault();
    setError('');
    try {
      await inviteUser(invEmail, invRole, user?.name || 'Admin');
      setShowInvite(false); setInvEmail(''); setInvRole('Member');
      refresh();
    } catch (err) {
      setError(err?.response?.data?.message || err?.response?.data?.error || 'Could not send the invite.');
    }
  };

  const openTeam = (tsId) => { setActiveTeamspaceId(tsId); window.location.assign('#/ts-members'); };

  return (
    <div className="ps-page">
      <header className="ps-head">
        <div>
          <h1 className="ps-title">People</h1>
          <p className="ps-sub">Everyone at Mayvel, their company role, and the teams they belong to. To add or remove someone in one team, open that team’s Team Members page (click a team chip).</p>
        </div>
        {isAdmin && (
          <button className="btn btn-primary btn-sm" onClick={() => setShowInvite(true)}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
            Invite person
          </button>
        )}
      </header>

      <div className="ps-toolbar">
        <div className="ps-search">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input className="input" placeholder="Search by name or email" value={search} onChange={e => setSearch(e.target.value)} aria-label="Search people" />
        </div>
        <div className="ps-filters" role="tablist" aria-label="Filter people">
          {FILTERS.filter(f => !f.adminOnly || isAdmin).map(f => (
            <button key={f.id} role="tab" aria-selected={filter === f.id} className={`ps-filter ${filter === f.id ? 'active' : ''} ${f.id === 'noteam' && counts.noteam ? 'warn' : ''}`} onClick={() => setFilter(f.id)}>
              {f.label}<span className="ps-count">{counts[f.id]}</span>
            </button>
          ))}
        </div>
      </div>

      {error && <p className="ps-error" role="alert">{error}</p>}

      <section className="ps-card">
        <div className="ps-row ps-row-head" aria-hidden="true">
          <span>Person</span><span>Teams</span><span>Company role</span><span />
        </div>
        {loading ? (
          <div className="ps-empty"><span className="spinner" style={{ width: 24, height: 24 }} /></div>
        ) : rows.length === 0 ? (
          <p className="ps-empty">{q ? `No one matches “${search}”.` : filter === 'noteam' ? 'Everyone is in at least one team.' : filter === 'inactive' ? 'No deactivated accounts.' : 'No people found.'}</p>
        ) : rows.map(m => {
          const teams = teamsByUser.get(m._id) || [];
          const orgTitle = getOrgRole(m._id);
          const manager = getManagerChain(m._id)[0];
          const isMe = m._id === user?._id;
          return (
            <div key={m._id} className={`ps-row ${m.active === false ? 'ps-inactive' : ''}`}>
              <div className="ps-person">
                <div className="ps-avatar"><Avatar name={m.name} src={m.profilePictureUrl || ''} fill /></div>
                <div className="ps-person-text">
                  <span className="ps-name">{m.name}{isMe && <span className="ps-you">you</span>}</span>
                  <span className="ps-email">{m.email}</span>
                  {(orgTitle || manager) && (
                    <span className="ps-org">{[orgTitle, manager && `reports to ${manager.name}`].filter(Boolean).join(' · ')}</span>
                  )}
                </div>
              </div>

              <div className="ps-teams">
                {m.active === false ? (
                  <span className="ps-muted">Deactivated — cannot sign in</span>
                ) : m.role === 'Admin' && !teams.length ? (
                  <span className="ps-muted">All teams (Admin)</span>
                ) : teams.length ? teams.map(t => (
                  <button key={t.id} className={`ps-chip ${t.level === 'Leader' ? 'lead' : ''}`} onClick={() => openTeam(t.id)} title={`${t.level} in ${t.name} — open team`}>
                    <span aria-hidden="true">{t.icon}</span>{t.name}{t.level !== 'Member' && <em>{t.level}</em>}
                  </button>
                )) : (
                  <span className="ps-none">Not in a team</span>
                )}
              </div>

              <div className="ps-role">
                {m.active === false ? (
                  <span className="ps-badge">{m.role}</span>
                ) : isAdmin && !isMe ? (
                  <select className="input ps-role-select" value={COMPANY_ROLES.includes(m.role) ? m.role : 'Member'} disabled={busyId === m._id} onChange={e => changeRole(m, e.target.value)} aria-label={`Company role for ${m.name}`}>
                    {COMPANY_ROLES.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                ) : (
                  <span className={`ps-badge ${m.role === 'Admin' ? 'admin' : ''}`}>{m.role}</span>
                )}
              </div>

              <div className="ps-actions">
                {isAdmin && m.active === false && (
                  <button className="btn btn-ghost btn-sm ps-reactivate" disabled={busyId === m._id} onClick={() => reactivate(m)}>Reactivate</button>
                )}
                {isAdmin && !isMe && m.active !== false && (
                  <button className="btn-icon ps-remove" disabled={busyId === m._id} onClick={() => deactivate(m)} title={`Deactivate ${m.name}'s account (removes them from every team)`} aria-label={`Deactivate ${m.name}'s account`}>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </section>

      {showInvite && (
        <div className="modal-overlay" onClick={() => setShowInvite(false)}>
          <div className="modal animate-in" style={{ maxWidth: 440 }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Invite a person</h2>
              <button className="btn-icon" onClick={() => setShowInvite(false)} aria-label="Close">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              </button>
            </div>
            <form onSubmit={invite} className="modal-form">
              <div className="form-field">
                <label className="label" htmlFor="inv-email">Work email</label>
                <input id="inv-email" className="input" type="email" value={invEmail} onChange={e => setInvEmail(e.target.value)} placeholder="name@mayvel.ai" required autoFocus />
              </div>
              <div className="form-field">
                <label className="label" htmlFor="inv-role">Company role</label>
                <select id="inv-role" className="input" value={invRole} onChange={e => setInvRole(e.target.value)}>
                  {COMPANY_ROLES.map(r => <option key={r} value={r}>{r}</option>)}
                </select>
                <p className="ps-hint">After they join, add them to teams from each team’s Team Members page.</p>
              </div>
              <div className="modal-actions">
                <div style={{ flex: 1 }} />
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowInvite(false)}>Cancel</button>
                <button type="submit" className="btn btn-primary btn-sm">Send invite</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
