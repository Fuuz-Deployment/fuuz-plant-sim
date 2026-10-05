import React from 'react';
import { createRoot } from 'react-dom/client';
/* Roboto is bundled (not fetched from a CDN): the console runs on plant networks with no internet,
   and it is the Fuuz platform's typeface, so the console reads as a sibling of the MES screens. */
import '@fontsource/roboto/latin-300.css';
import '@fontsource/roboto/latin-400.css';
import '@fontsource/roboto/latin-500.css';
import '@fontsource/roboto/latin-600.css';
import '@fontsource/roboto-mono/latin-400.css';
import '@fontsource/roboto-mono/latin-500.css';
import './theme.css';
import App from './App.jsx';

createRoot(document.getElementById('root')).render(<App />);
