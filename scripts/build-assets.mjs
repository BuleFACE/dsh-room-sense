import { copyFileSync } from 'node:fs';
import { build } from 'esbuild';
await build({
  entryPoints: ['packages/room-sense/web/app.tsx'],
  bundle: true,
  minify: true,
  outdir: 'dist/admin',
  define: { 'process.env.NODE_ENV': '"production"' },
});
copyFileSync('packages/room-sense/web/index.html', 'dist/admin/index.html');
for (const pkg of ['gateway', 'room-sense']) {
  copyFileSync(`packages/${pkg}/src/schema.sql`, `dist/${pkg}/src/schema.sql`);
}
