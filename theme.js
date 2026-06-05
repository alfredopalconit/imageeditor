(() => {
  const KEY = 'webtools.theme';
  const apply = (t) => document.documentElement.setAttribute('data-theme', t === 'light' ? 'light' : 'dark');
  apply(localStorage.getItem(KEY) || 'dark');
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) apply(e.newValue);
  });
})();
