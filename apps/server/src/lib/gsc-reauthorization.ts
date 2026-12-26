export class GscIntegrationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'GscIntegrationError';
  }
}

export class GscProviderError extends Error {
  constructor(public readonly code: 'credential_invalid' | 'provider_request_failed') {
    super(code);
    this.name = 'GscProviderError';
  }
}

export function isGscCredentialInvalidError(error: unknown): boolean {
  return error instanceof GscProviderError && error.code === 'credential_invalid';
}

export function validateGscReauthorizationCandidate(input: {
  currentEmail: string | null;
  candidateEmail: string | null;
  boundProperties: string[];
  visibleProperties: string[];
}): void {
  if (
    !input.currentEmail ||
    !input.candidateEmail ||
    input.currentEmail.toLowerCase() !== input.candidateEmail.toLowerCase()
  ) {
    throw new GscIntegrationError(
      'grant_binding_mismatch',
      'Authorize the same Google account that owns the existing Search Console bindings.',
      409,
    );
  }
  const visible = new Set(input.visibleProperties);
  if (input.boundProperties.some((property) => !visible.has(property))) {
    throw new GscIntegrationError(
      'grant_binding_mismatch',
      'The new Google authorization cannot access every Search Console property already bound in this workspace.',
      409,
    );
  }
}
