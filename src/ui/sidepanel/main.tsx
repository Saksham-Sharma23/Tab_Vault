import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../theme.css';
import '../components/components.css';
import './sidepanel.css';
import { bootTheme } from '../theme';
import { SidePanel } from './SidePanel';

bootTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SidePanel />
  </StrictMode>,
);
