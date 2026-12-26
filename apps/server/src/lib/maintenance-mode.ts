export function isMaintenance(): boolean {
  return process.env.TS_MAINTENANCE === '1';
}
