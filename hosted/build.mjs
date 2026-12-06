import { mkdir, readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const routes = [
  ['/', 'index.html', 'text/html'],
  ['/lock.js', '../lock-ui.js', 'text/javascript'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/styles.css', 'styles.css', 'text/css']
];
const assets = await Promise.all(routes.map(async ([route, file, type]) => {
  const content = await readFile(new URL('hosted/public/' + file, root), 'utf8');
  const body = route === '/'
    ? content.replace('<html lang="en">', '<html lang="en" data-hosted="true">').replace('</head>', '<script src="/lock.js" defer></script></head>')
    : content;
  return [route, { type, body }];
}));
const lock = await readFile(new URL('hosted/lock.mjs', root), 'utf8');
const worker = await readFile(new URL('hosted/worker.mjs', root), 'utf8');
const dist = new URL('dist/server/', root);
await mkdir(dist, { recursive: true });
await writeFile(new URL('index.js', dist), 'const assets = new Map(' + JSON.stringify(assets) + ');\n' + lock + '\n' + worker);
