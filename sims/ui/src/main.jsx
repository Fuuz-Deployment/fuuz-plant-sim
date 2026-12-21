import React from 'react';
import { createRoot } from 'react-dom/client';
/* Fonts are bundled, not fetched: the simulators run on plant networks with no internet.
   Roboto and Roboto Mono, the Kojo hub's faces (and the lettering of the device drawings in ./views). */
import '@fontsource/roboto/latin-400.css';
import '@fontsource/roboto/latin-500.css';
import '@fontsource/roboto/latin-700.css';
import '@fontsource/roboto-mono/latin-400.css';
import '@fontsource/roboto-mono/latin-700.css';
import './theme/fuuzBrand.js';
import App from './App.jsx';

createRoot(document.getElementById('root')).render(<App />);
