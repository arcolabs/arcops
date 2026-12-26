import { randomUUID } from 'node:crypto';
import postgres from 'postgres';

const providedCommand = Bun.argv.slice(2);
const command =
  providedCommand.length > 0 ? providedCommand : ['bun', 'test', 'src/tests/cross-tenant.test.ts'];

if (command.length === 0) {
  console.error('Usage: bun scripts/run-with-disposable-postgres.ts -- <command> [args...]');
  process.exit(2);
}

const containerName = `arcops-test-pg-${process.pid}-${randomUUID().slice(0, 8)}`;
const databaseName = 'arcops_test_local';
const databaseUser = 'arcops_test';
const databasePassword = 'arcops_test';

async function captured(
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const process = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

let started = false;
try {
  const start = await captured([
    'docker',
    'run',
    '--rm',
    '--detach',
    '--name',
    containerName,
    '--env',
    `POSTGRES_DB=${databaseName}`,
    '--env',
    `POSTGRES_USER=${databaseUser}`,
    '--env',
    `POSTGRES_PASSWORD=${databasePassword}`,
    '--publish',
    '127.0.0.1::5432',
    'postgres:17-alpine',
  ]);
  if (start.exitCode !== 0)
    throw new Error(start.stderr.trim() || 'Could not start disposable PostgreSQL.');
  started = true;

  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const probe = await captured([
      'docker',
      'exec',
      containerName,
      'pg_isready',
      '-U',
      databaseUser,
      '-d',
      databaseName,
    ]);
    if (probe.exitCode === 0) {
      ready = true;
      break;
    }
    await Bun.sleep(500);
  }
  if (!ready) throw new Error('Disposable PostgreSQL did not become ready within 30 seconds.');

  const port = await captured(['docker', 'port', containerName, '5432/tcp']);
  if (port.exitCode !== 0)
    throw new Error(port.stderr.trim() || 'Could not resolve disposable PostgreSQL port.');
  const match = port.stdout.trim().match(/:(\d+)$/);
  if (!match) throw new Error(`Unexpected docker port output: ${port.stdout.trim()}`);

  const databaseUrl = `postgresql://${databaseUser}:${databasePassword}@127.0.0.1:${match[1]}/${databaseName}`;
  const readinessClient = postgres(databaseUrl, {
    max: 1,
    prepare: false,
    connect_timeout: 1,
  });
  ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      await readinessClient.unsafe('SELECT 1');
      ready = true;
      break;
    } catch {
      await Bun.sleep(500);
    }
  }
  await readinessClient.end({ timeout: 1 });
  if (!ready)
    throw new Error('Disposable PostgreSQL host port did not become ready within 30 seconds.');

  const child = Bun.spawn(command, {
    cwd: import.meta.dir.endsWith('/scripts') ? joinAppRoot(import.meta.dir) : process.cwd(),
    env: {
      ...process.env,
      TEST_DATABASE_URL: databaseUrl,
      ARCOPS_TEST_PG_URL: databaseUrl,
      DATABASE_URL: databaseUrl,
      DATABASE_URL_MIGRATE: databaseUrl,
    },
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  process.exitCode = await child.exited;
  if (process.exitCode !== 0) {
    const logs = await captured(['docker', 'logs', '--tail', '80', containerName]);
    if (logs.stdout.trim()) console.error(logs.stdout.trim());
    if (logs.stderr.trim()) console.error(logs.stderr.trim());
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  if (started) await captured(['docker', 'rm', '--force', containerName]);
}

function joinAppRoot(scriptDirectory: string): string {
  return scriptDirectory.replace(/\/scripts$/, '');
}
