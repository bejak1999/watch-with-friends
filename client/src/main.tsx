import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { AppProvider } from './state/AppState';
import { App } from './App';
import './styles/global.css';
import { installOverflowTitles } from './lib/overflowTitles';
import { installPageDiagnostics } from './lib/diag';
import { installLayoutMode } from './lib/layoutMode';

installLayoutMode();
installOverflowTitles();
installPageDiagnostics();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <AppProvider>
        <App />
      </AppProvider>
    </BrowserRouter>
  </StrictMode>
);
