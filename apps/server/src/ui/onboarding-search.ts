// TanStack Router parses search params as JSON first, so a hand-typed
// `?restart=1` arrives as the number 1 and `?restart=true` as the boolean.
// Accept every spelling a person or a runbook link would use; the in-app
// navigation passes the boolean. Anything else means no restart was asked for.
export function parseRestartFlag(value: unknown): true | undefined {
  return value === true || value === 1 || value === '1' || value === 'true' ? true : undefined;
}
