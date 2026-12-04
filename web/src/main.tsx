import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/theme.css';
import App from './App';

// Text fields can match :focus-visible after a pointer click. Keep their
// keyboard ring for Tab navigation without changing the pointer-focused frame.
document.addEventListener('pointerdown', () => {
  document.documentElement.setAttribute('data-pointer-input', '');
}, { capture: true, passive: true });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Tab') document.documentElement.removeAttribute('data-pointer-input');
}, { capture: true });

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
