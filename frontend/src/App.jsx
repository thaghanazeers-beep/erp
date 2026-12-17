import { useState, useEffect } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { useToast, ToastContainer } from './components/Toast';
import AuthPage from './pages/AuthPage';
import DashboardPage from './pages/DashboardPage';
import TasksPage from './pages/TasksPage';
import ProjectsPage from './pages/ProjectsPage';
import WorkflowsPage from './pages/WorkflowsPage';
import SprintsPage from './pages/SprintsPage';
import TeamPage from './pages/TeamPage';
import ProfilePage from './pages/ProfilePage';
import OrgChartPage from './pages/OrgChartPage';
import TeamSettingsPage from './pages/TeamSettingsPage';
import TeamspaceControlPage from './pages/TeamspaceControlPage';
import TeamspaceMembersPage from './pages/TeamspaceMembersPage';
import Layout from './components/Layout';
import ErpTimesheetPage from './pages/erp/ErpTimesheetPage';
import ErpApprovalsPage from './pages/erp/ErpApprovalsPage';
import ErpTeamPage from './pages/erp/ErpTeamPage';
import ErpPnlPage from './pages/erp/ErpPnlPage';
import ErpReportsPage from './pages/erp/ErpReportsPage';
import ErpResourcesPage from './pages/erp/ErpResourcesPage';
import ErpKpiPage from './pages/erp/ErpKpiPage';

const PAGES = ['dashboard', 'tasks', 'projects', 'sprints', 'workflows', 'team', 'ts-members', 'organization', 'team-settings', 'teamspace-control', 'profile', 'timesheet', 'approvals', 'erp-team', 'pnl', 'erp-reports', 'erp-resources', 'erp-kpi'];
// "#/tasks/<taskId>/<task-name>" is still the tasks page; the rest of the path is read by that page.
const pageFromHash = () => {
  const p = window.location.hash.replace(/^#\/?/, '').split(/[/?]/)[0];
  return PAGES.includes(p) ? p : 'dashboard';
};

function AppContent() {
  const { user } = useAuth();
  // The URL hash is the source of truth for the active page, so a reload
  // (or browser back/forward) lands on the same page instead of the dashboard.
  const [activePage, setActivePage] = useState(pageFromHash);
  const { toasts, addToast, removeToast } = useToast();
  // Bumped when a Notion sync finishes: remounts the open page so it reloads its data.
  const [dataVersion, setDataVersion] = useState(0);

  const navigate = (page) => {
    if (!PAGES.includes(page)) return;
    setActivePage(page);
    if (pageFromHash() !== page || window.location.hash !== `#/${page}`) window.location.hash = `/${page}`;
  };

  useEffect(() => {
    const onHash = () => setActivePage(pageFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const onSynced = () => setDataVersion(v => v + 1);
    window.addEventListener('NOTION_SYNCED', onSynced);
    return () => window.removeEventListener('NOTION_SYNCED', onSynced);
  }, []);

  useEffect(() => {
    const handleNav = () => navigate('tasks');
    window.addEventListener('NAVIGATE_TO_TASK', handleNav);
    return () => window.removeEventListener('NAVIGATE_TO_TASK', handleNav);
  }, []);

  if (!user) return <AuthPage />;

  return (
    <>
      <Layout activePage={activePage} onNavigate={navigate} onToast={addToast}>
        <div key={dataVersion} style={{ display: 'contents' }}>
        {activePage === 'dashboard' && <DashboardPage />}
        {activePage === 'tasks'     && <TasksPage />}
        {activePage === 'projects'  && <ProjectsPage />}
        {activePage === 'sprints'   && <SprintsPage />}
        {activePage === 'workflows' && <WorkflowsPage />}
        {activePage === 'team'              && <TeamPage />}
        {activePage === 'ts-members'        && <TeamspaceMembersPage />}
        {activePage === 'organization'       && <OrgChartPage />}
        {activePage === 'team-settings'      && <TeamSettingsPage />}
        {activePage === 'teamspace-control'  && <TeamspaceControlPage />}
        {activePage === 'profile'            && <ProfilePage />}
        {activePage === 'timesheet'     && <ErpTimesheetPage />}
        {activePage === 'approvals'     && <ErpApprovalsPage />}
        {activePage === 'erp-team'      && <ErpTeamPage />}
        {activePage === 'pnl'           && <ErpPnlPage />}
        {activePage === 'erp-reports'   && <ErpReportsPage />}
        {activePage === 'erp-resources' && <ErpResourcesPage />}
        {activePage === 'erp-kpi'       && <ErpKpiPage />}
        </div>
      </Layout>
      <ToastContainer toasts={toasts} onRemove={removeToast} />
    </>
  );
}

import { TeamspaceProvider } from './context/TeamspaceContext';
import { OrgProvider } from './context/OrgContext';

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <TeamspaceProvider>
          <OrgProvider>
            <AppContent />
          </OrgProvider>
        </TeamspaceProvider>
      </AuthProvider>
    </ThemeProvider>
  );
}
