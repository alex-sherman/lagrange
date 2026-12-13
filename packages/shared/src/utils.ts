export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::";
}

export function toLoopbackHost(host: string): string {
  return isWildcardHost(host) ? "127.0.0.1" : host;
}
