// OWNER: foundation (core). Entry point.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/styles/glass/tokens.css';
import '@/styles/global.css';
import '@/store/auth'; // initializes the API singleton from persisted session
import '@/offline/sidecars'; // offline sidecar tracks: resumes queued extra audio / subtitle downloads
import App from './App';
import { registerServiceWorker } from '@/pwa/register';
import { PwaPrompts } from '@/pwa/InstallBanner';
import { initLiquidGlass } from '@/lib/glass';
import { GlassBackdrop } from '@/components/glass';

initLiquidGlass(); // glass agent: sets <html data-glass/data-wallpaper>, starts lenses + lighting

registerServiceWorker();

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing');

createRoot(root).render(
  <StrictMode>
    <GlassBackdrop />
    <App />
    <PwaPrompts />
  </StrictMode>,
);
