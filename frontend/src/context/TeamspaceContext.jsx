import { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { useAuth } from './AuthContext';
import { getTeamspaces } from '../api';

const TeamspaceContext = createContext();

/**
 * Active teamspace (team) + the teams the signed-in person belongs to, with
 * their access level in each (Leader / Member / Viewer). The server sends
 * `myLevel` per team; Admins see every team.
 */
export function TeamspaceProvider({ children }) {
  const { user } = useAuth();
  const [activeTeamspaceId, setActiveTeamspaceId] = useState(() => {
    const val = localStorage.getItem('mayvel_activeTeamspace');
    return (val === 'undefined' || val === 'null' || !val) ? '' : val;
  });
  const [teamspaces, setTeamspaces] = useState([]);

  useEffect(() => {
    localStorage.setItem('mayvel_activeTeamspace', activeTeamspaceId || '');
  }, [activeTeamspaceId]);

  const refreshTeamspaces = useCallback(async () => {
    try {
      const res = await getTeamspaces();
      setTeamspaces(res.data || []);
      return res.data || [];
    } catch (e) {
      console.error('Failed to load teamspaces', e);
      return [];
    }
  }, []);

  useEffect(() => { if (user) refreshTeamspaces(); else setTeamspaces([]); }, [user?._id, refreshTeamspaces]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <TeamspaceContext.Provider value={{ activeTeamspaceId, setActiveTeamspaceId, teamspaces, refreshTeamspaces }}>
      {children}
    </TeamspaceContext.Provider>
  );
}

export function useTeamspace() {
  return useContext(TeamspaceContext);
}

/**
 * Task permissions for the signed-in person — mirrors backend/services/teamAccess.js.
 *   Admin  — everything
 *   Leader — edits every task in the team; approves/rejects tasks in review (not their own)
 *   Member — edits tasks assigned to them or not yet assigned; submits for review
 *   Viewer — read-only
 * Tasks without a team: only their assignee (and Admins) can edit them.
 */
export function useTaskAccess() {
  const { user } = useAuth();
  const { teamspaces } = useTeamspace();
  const isAdmin = user?.role === 'Admin';
  const levelFor = (tsId) => {
    if (!tsId) return null;
    const ts = teamspaces.find(t => t._id === String(tsId));
    return ts?.myLevel && ts.myLevel !== 'Admin' ? ts.myLevel : null;
  };
  const canEditTask = (task) => {
    if (!task) return false;
    if (isAdmin) return true;
    if (!task.teamspaceId) return task.assignee === user?.name;
    const level = levelFor(task.teamspaceId);
    return level === 'Leader' || level === 'Member'; // Members edit and assign any task in their team
  };
  const canDeleteTask = (task) => {
    if (!task) return false;
    if (isAdmin) return true;
    if (!task.teamspaceId) return task.assignee === user?.name;
    const level = levelFor(task.teamspaceId);
    if (level === 'Leader') return true;
    if (level === 'Member') return !task.assignee || task.assignee === user?.name;
    return false;
  };
  const canApprove = (task) => {
    if (!task) return false;
    if (isAdmin) return true;
    return !!task.teamspaceId && levelFor(task.teamspaceId) === 'Leader';
  };
  const canChangeStatusTo = (task, newStatus) => {
    if (!canEditTask(task)) return false;
    if (newStatus === 'Completed' || newStatus === 'Rejected') return canApprove(task);
    return true;
  };
  const canContribute = (tsId) => isAdmin || ['Leader', 'Member'].includes(levelFor(tsId));
  const isLeaderOf = (tsId) => isAdmin || levelFor(tsId) === 'Leader';
  return { isAdmin, levelFor, canEditTask, canDeleteTask, canApprove, canChangeStatusTo, canContribute, isLeaderOf };
}
