'use strict';
const { ipcRenderer } = require('electron');

// The page reports every state change through this channel; main.js writes it
// to stdout. Nothing else is exposed to the page.
window.addEventListener('fixture-event', (e) => {
  if (typeof e.detail === 'string') ipcRenderer.send('fixture-event', JSON.parse(e.detail));
});
