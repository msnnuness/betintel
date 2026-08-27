import { Pool } from 'pg';
import { createServer } from './server.js';
import { SmsWorker } from './worker.js';

// Um binario, dois modos. `npm start` sobe a API, `npm run worker` sobe o
// consumidor da fila. Mesmo build, processos separados no Render.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('render.com') ? { rejectUnauthorized: false } : undefined,
});

// Falhar no boot e melhor que falhar na primeira campanha as 3 da manha.
for (const v of ['DATABASE_URL', 'MASTER_KEY', 'ADMIN_API_KEY']) {
  if (!process.env[v]) {
    console.error(`[fatal] variavel ${v} nao configurada`);
    process.exit(1);
  }
}

const mode = process.argv[2] ?? 'api';

if (mode === 'worker') {
  const worker = new SmsWorker(pool, { batchSize: 50, idleMs: 2000 });
  process.on('SIGTERM', () => worker.stop());
  console.log('[worker] iniciado');
  await worker.start();
} else {
  const port = Number(process.env.PORT ?? 3000);
  createServer(pool).listen(port, () => console.log(`[api] porta ${port}`));
}
