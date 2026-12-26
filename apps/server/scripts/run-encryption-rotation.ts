/** One bounded, provider-free ciphertext rotation pass for an operator. */
const databaseUrl = process.env.PG_URL;
if (!databaseUrl) {
  console.error('PG_URL is required.');
  process.exit(2);
}

const args = process.argv.slice(2);
const confirmHost = args[args.indexOf('--confirm-host') + 1];
const confirmPort = args[args.indexOf('--confirm-port') + 1];
const confirmDatabase = args[args.indexOf('--confirm-database') + 1];
const confirmSchema = args[args.indexOf('--confirm-schema') + 1];
const batchArg = args[args.indexOf('--batch-size') + 1];
const batchSize = batchArg ? Number(batchArg) : 25;
const parsed = new URL(databaseUrl);
const fingerprint = {
  host: parsed.hostname,
  port: parsed.port || '5432',
  database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
  schema: parsed.searchParams.get('schema') || 'public',
};
if (
  !/^[a-z_][a-z0-9_]*$/.test(fingerprint.schema) ||
  !confirmHost ||
  confirmHost !== fingerprint.host ||
  !confirmPort ||
  confirmPort !== fingerprint.port ||
  !confirmDatabase ||
  confirmDatabase !== fingerprint.database ||
  !confirmSchema ||
  confirmSchema !== fingerprint.schema ||
  !Number.isInteger(batchSize) ||
  batchSize < 1 ||
  batchSize > 250
) {
  console.error(
    'Refusing to run: exact database fingerprint and a batch size from 1 to 250 are required.',
  );
  process.exit(2);
}

// crypto-rotation imports the system DB at module evaluation time. Deliberately
// bind that one import to the operator-confirmed endpoint before loading it.
process.env.DATABASE_URL = databaseUrl;
const { runCiphertextRotationBatch } = await import('@/lib/crypto-rotation');
const result = await runCiphertextRotationBatch({ batchSize });
console.log(JSON.stringify({ fingerprint, ...result }, null, 2));
process.exitCode = result.failed > 0 ? 1 : 0;
