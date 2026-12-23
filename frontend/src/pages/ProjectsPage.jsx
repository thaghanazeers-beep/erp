import { useState, useEffect } from 'react';
import { getProjects, createProject, deleteProject } from '../api';
import { useTeamspace, useTaskAccess } from '../context/TeamspaceContext';
import TasksPage from './TasksPage';
import ViewTabs from '../components/ViewTabs';
import './ProjectsPage.css';

const PROJECT_ICONS = ['📁', '🚀', '💼', '🎯', '📊', '🛠️', '🎨', '📝', '🔬', '🌐', '📱', '🏗️'];
const PROJECT_COLORS = ['#2383e2', '#0d9488', '#c14c8a', '#d9730d', '#2e9e6b', '#d44c47', '#8a63d2', '#b7791f', '#0e7490', '#64748b'];
export default function ProjectsPage() {
  const { activeTeamspaceId } = useTeamspace();
  // The team new projects/tasks belong to: the one you're working in (none in Personal).
  const currentTeam = activeTeamspaceId && activeTeamspaceId !== '__personal__' ? activeTeamspaceId : null;
  // In a team, only its Leaders and the Admin add projects (your Personal space is your own).
  const { isLeaderOf } = useTaskAccess();
  const canCreateProject = !currentTeam || isLeaderOf(currentTeam);
  const [projects, setProjects] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState('📁');
  const [color, setColor] = useState('#2383e2');

  // Active project view
  const [activeProject, setActiveProject] = useState(null);

  const [views, setViews] = useState(() => {
    const saved = localStorage.getItem('projects_views');
    return saved ? JSON.parse(saved) : [
      { id: 'v1', type: 'cards', name: 'Cards' },
      { id: 'v2', type: 'list', name: 'List' },
      { id: 'v3', type: 'gallery', name: 'Gallery' }
    ];
  });
  const [activeViewId, setActiveViewId] = useState(views[0]?.id || 'v1');
  const viewType = views.find(v => v.id === activeViewId)?.type || 'cards';
  
  useEffect(() => {
    localStorage.setItem('projects_views', JSON.stringify(views));
  }, [views]);

  const handleAddView = (type, label) => {
    const newId = `v${Date.now()}`;
    setViews(prev => [...prev, { id: newId, type, name: label }]);
    setActiveViewId(newId);
  };

  useEffect(() => { fetchAll(); }, [activeTeamspaceId]);

  const fetchAll = async () => {
    try {
      const pRes = await getProjects(activeTeamspaceId);
      setProjects(pRes.data);
    } catch (err) { console.error(err); }
    finally { setLoading(false); }
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    try {
      await createProject({ name, description, icon, color, teamspaceId: currentTeam });
      setShowCreate(false);
      setName(''); setDescription(''); setIcon('📁'); setColor('#2383e2');
      fetchAll();
    } catch (err) { console.error(err); }
  };

  const handleDelete = async (id) => {
    if (!confirm('Delete this project and unlink its tasks?')) return;
    try { await deleteProject(id); fetchAll(); } catch (err) { console.error(err); }
  };

  if (loading) return <div className="tasks-loading"><div className="spinner" style={{ width: 32, height: 32 }} /></div>;

  // Inside a project — the regular Tasks page, limited to this project
  if (activeProject) {
    return <TasksPage key={activeProject._id} project={activeProject} onBack={() => { setActiveProject(null); fetchAll(); }} />;
  }

  // Project grid
  return (
    <div className="projects-page">
      <div className="team-toolbar" style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, margin: 0 }}>Projects</h1>
        <ViewTabs 
          views={views} 
          activeViewId={activeViewId} 
          onChangeView={setActiveViewId} 
          onAddView={handleAddView} 
        />
        <div style={{ flex: 1 }} />
        {canCreateProject && <button className="btn btn-primary btn-sm" onClick={() => setShowCreate(true)}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          New Project
        </button>}
      </div>

      {viewType === 'cards' && (
        <div className="projects-grid animate-in">
          {projects.map((p, i) => (
            <div className="project-card" key={p._id} style={{ animationDelay: `${i * 0.05}s`, borderLeft: `3px solid ${p.color}` }}
              onClick={() => setActiveProject(p)}
            >
              <div className="project-card-top">
                <span className="project-icon">{p.icon}</span>
                <button className="btn-icon" style={{ width: 28, height: 28 }} onClick={(e) => { e.stopPropagation(); handleDelete(p._id); }}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="3,6 5,6 21,6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
                </button>
              </div>
              <h3 className="project-name">{p.name}</h3>
              {p.description && <p className="project-desc">{p.description}</p>}
              <div className="project-card-bottom">
                <span className="project-task-count">{p.taskCount || 0} tasks</span>
                <span className="project-date">Created {new Date(p.createdDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {viewType === 'gallery' && (
        <div className="projects-gallery animate-in">
          {projects.map((p, i) => (
            <div className="project-gallery-card" key={p._id} onClick={() => setActiveProject(p)}>
              <div className="project-gallery-cover" style={{ background: p.color + '22' }}>
                <span style={{ fontSize: '3rem' }}>{p.icon}</span>
              </div>
              <div className="project-gallery-body">
                <h3>{p.name}</h3>
                <p>{p.description || 'No description'}</p>
                <div className="project-gallery-footer">
                  <span>{p.taskCount || 0} tasks</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {viewType === 'list' && (
        <div className="table-wrapper animate-in">
          <table className="task-table">
            <thead>
              <tr><th>Icon</th><th>Project Name</th><th>Tasks</th><th>Created</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {projects.map(p => (
                <tr key={p._id} onClick={() => setActiveProject(p)}>
                  <td style={{ fontSize: '1.2rem' }}>{p.icon}</td>
                  <td style={{ fontWeight: 600 }}>{p.name}</td>
                  <td>{p.taskCount || 0}</td>
                  <td>{new Date(p.createdDate).toLocaleDateString()}</td>
                  <td>
                    <button className="btn-icon" onClick={(e) => { e.stopPropagation(); handleDelete(p._id); }}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="3,6 5,6 21,6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showCreate && (
        <div className="modal-overlay" onClick={() => setShowCreate(false)}>
          <div className="modal animate-in" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>New Project</h2>
              <button className="btn-icon" onClick={() => setShowCreate(false)}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              </button>
            </div>
            <form onSubmit={handleCreate} className="modal-form">
              <div className="form-field">
                <label className="label">Project Name</label>
                <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Seyo App, Marketing..." required autoFocus />
              </div>
              <div className="form-field">
                <label className="label">Description</label>
                <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Brief description..." />
              </div>
              <div className="form-field">
                <label className="label">Icon</label>
                <div className="picker-row">
                  {PROJECT_ICONS.map(ic => (
                    <button type="button" key={ic} className={`picker-item ${icon === ic ? 'active' : ''}`} onClick={() => setIcon(ic)}>{ic}</button>
                  ))}
                </div>
              </div>
              <div className="form-field">
                <label className="label">Color</label>
                <div className="picker-row">
                  {PROJECT_COLORS.map(c => (
                    <button type="button" key={c} className={`color-swatch ${color === c ? 'active' : ''}`} style={{ background: c }} onClick={() => setColor(c)} />
                  ))}
                </div>
              </div>
              <div className="modal-actions">
                <div style={{ flex: 1 }} />
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowCreate(false)}>Cancel</button>
                <button type="submit" className="btn btn-primary btn-sm">Create Project</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
