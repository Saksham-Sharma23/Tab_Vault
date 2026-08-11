import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../theme.css';
import '../components/components.css';
import './popup.css';
import { bootTheme } from '../theme';
import { Popup } from './Popup';

// Stamp the theme before the first paint so dark mode never flashes white.
bootTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Popup />
  </StrictMode>,
);
