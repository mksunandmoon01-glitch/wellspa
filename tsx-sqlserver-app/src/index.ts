import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import { closePool, getPool, getSqlConfig } from './db';

const app = express();
app.use(express.json());

const port = Number(process.env.PORT || 3000);

app.get('/', (_req: Request, res: Response) => {
  res.json({
    service: 'tsx-sqlserver-app',
    status: 'running',
    healthEndpoint: '/health',
  });
});

app.get('/health', async (_req: Request, res: Response) => {
  const cfg = getSqlConfig();
  try {
    const pool = await getPool();
    const result = await pool.request().query('SELECT 1 AS ok');
    res.json({
      ok: true,
      server: `${cfg.server}:${cfg.port}`,
      database: cfg.database,
      result: result.recordset,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(503).json({
      ok: false,
      server: `${cfg.server}:${cfg.port}`,
      database: cfg.database,
      error: message,
    });
  }
});

const server = app.listen(port, () => {
  console.log(`Server listening on http://localhost:${port}`);
  void getPool()
    .then(() => {
      const cfg = getSqlConfig();
      console.log(`Connected to SQL Server at ${cfg.server}:${cfg.port}/${cfg.database}`);
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`SQL Server not connected yet: ${message}`);
    });
});

async function shutdown(): Promise<void> {
  server.close();
  await closePool();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
