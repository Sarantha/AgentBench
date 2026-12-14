import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, NavLink, Route, Routes, Link } from 'react-router-dom';
import { FlaskConical, LayoutGrid, Plus } from 'lucide-react';
import './styles.css';
import { useExperiments } from './api';
import { Toasts } from './components';
import { HomePage } from './pages/Home';
import { NewExperimentPage } from './pages/NewExperiment';
import { ExperimentPage } from './pages/Experiment';

function Sidebar() {
  const { experiments } = useExperiments();
  return (
    <aside className="sidebar" aria-label="Primary">
      <Link to="/" className="brand">
        <span className="brand-mark" aria-hidden>
          <i style={{ height: 9, background: 'var(--arm-baseline)' }} />
          <i style={{ height: 13, background: 'var(--arm-rosetta)' }} />
          <i style={{ height: 18, background: 'var(--arm-graphify)' }} />
          <i style={{ height: 15, background: 'var(--arm-both)' }} />
        </span>
        AgentBench
      </Link>
      <nav className="nav-section">
        <NavLink to="/" end className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}><LayoutGrid size={16} aria-hidden /> Overview</NavLink>
        <NavLink to="/new" className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}><Plus size={16} aria-hidden /> New experiment</NavLink>
      </nav>
      <div className="nav-label">Experiments</div>
      <nav className="nav-section" style={{ overflow: 'auto', paddingTop: 0 }}>
        {experiments.map((e) => {
          const waiting = Object.values(e.tasks).filter((t) => t.status === 'awaiting_input').length;
          return (
            <NavLink key={e.id} to={`/e/${e.id}`} className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`} title={e.sourcePath}>
              <FlaskConical size={15} aria-hidden style={{ flex: 'none' }} />
              <span className="grow">{e.name}</span>
              {waiting > 0 && <span className="badge" aria-label={`${waiting} waiting for input`}>{waiting}</span>}
            </NavLink>
          );
        })}
        {experiments.length === 0 && <div className="small muted" style={{ padding: '4px 10px' }}>None yet</div>}
      </nav>
      <div className="sidebar-foot">Rosetta × Graphify effectiveness bench</div>
    </aside>
  );
}

function App() {
  return (
    <BrowserRouter>
      <div className="shell">
        <Sidebar />
        <main className="main">
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/new" element={<NewExperimentPage />} />
            <Route path="/e/:id/*" element={<ExperimentPage />} />
          </Routes>
        </main>
      </div>
      <Toasts />
    </BrowserRouter>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
