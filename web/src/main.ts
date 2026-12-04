import { createApp } from './app.ts'
import { Session, browserStorage } from './session.ts'

const root = document.getElementById('app')
if (root) createApp(root, { session: new Session(browserStorage()) })

// Worker for /app/ only: caches the static shell and never touches API traffic.
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
    // The app works without it; offline loading just will not be available.
  })
}
