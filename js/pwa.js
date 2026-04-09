if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('service-worker.js')
      .catch(err => console.error('Service worker registration failed:', err));
  });
}

let deferredInstallPrompt;
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  deferredInstallPrompt = event;
  console.log('Chanime install prompt available.');
});

window.addEventListener('appinstalled', () => {
  console.log('Chanime was installed.');
  deferredInstallPrompt = null;
});
