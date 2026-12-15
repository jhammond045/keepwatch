import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/glance.css';
import './styles/network-logs.css';
import './styles/actions.css';
import './styles/orchard.css';
import './styles/briefing.css';
import './styles/shelf.css';
import './styles/machines.css';
import './styles/activity.css';
import './styles/orchard-services.css';
import './styles/orchard-management.css';
import './styles/orchard-backups.css';
import './styles/orchard-network.css';
import './styles/standalone.css';
import { App } from './App';
import { registerServiceWorker } from './pwa/register';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

registerServiceWorker();
