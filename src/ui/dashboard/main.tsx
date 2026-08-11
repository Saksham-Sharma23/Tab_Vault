import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../theme.css';
import '../components/components.css';
import './dashboard.css';
import { bootTheme } from '../theme';
import { Dashboard } from './Dashboard';

bootTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Dashboard />
  </StrictMode>,
);
