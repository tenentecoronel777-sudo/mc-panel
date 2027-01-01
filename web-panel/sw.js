// Service Worker do painel (PWA). Guarda o app shell e os módulos para abrir offline.
// NUNCA guarda /api/* nem /internal/* (dados ao vivo, autenticados e sensíveis).

const CACHE = 'mcpanel-shell-v2';
const SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/views/overview.js',
  '/views/console.js',
  '/views/players.js',
  '/views/mods.js',
  '/views/files.js',
  '/views/backups.js',
  '/views/history.js',
  '/views/settings.js',
  '/views/account.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // addAll falha inteiro se um item faltar; adiciona individualmente para ser resiliente.
      await Promise.all(
        SHELL.map(async (url) => {
          try {
            const res = await fetch(url, { cache: 'reload' });
            if (res.ok) await cache.put(url, res);
          } catch {
            // item indisponível agora; tenta de novo no próximo carregamento online
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

function isPrivatePath(pathname) {
  return (
    pathname.startsWith('/api/') ||
    pathname === '/api' ||
    pathname.startsWith('/internal/') ||
    pathname === '/sw.js'
  );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isPrivatePath(url.pathname)) return;

  // Navegação (abrir o painel): rede primeiro; offline cai no index guardado.
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(req, { cache: 'no-store' });
          if (fresh.ok) {
            const cache = await caches.open(CACHE);
            cache.put('/index.html', fresh.clone()).catch(() => {});
          }
          return fresh;
        } catch {
          const cache = await caches.open(CACHE);
          return (await cache.match('/index.html')) || (await cache.match('/')) || Response.error();
        }
      })(),
    );
    return;
  }

  // Arquivos estáticos do painel: rede primeiro para pegar deploys novos; cache como reserva offline.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok && fresh.type === 'basic') {
          cache.put(req, fresh.clone()).catch(() => {});
        }
        return fresh;
      } catch {
        const hit = await cache.match(req);
        if (hit) return hit;
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      }
    })(),
  );
});
