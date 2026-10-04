import React, { useContext } from 'react';

/* What every tab can read from the shell: health (active plant, sim clock), plant-type names,
 * the live state stream, and navigation. Provided by App.jsx. */
export const ConsoleContext = React.createContext(null);
export const useConsole = () => useContext(ConsoleContext);
