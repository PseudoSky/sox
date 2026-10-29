import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { GraphExplorerApp } from './app/GraphExplorerApp';
import './app/app.css';

const container = document.getElementById('root');
if (container === null) throw new Error('index.html is missing <div id="root">');
createRoot(container).render(
  <StrictMode>
    <GraphExplorerApp />
  </StrictMode>,
);
