import { env as runtimeEnv } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { STAGED_CANARY_TARGET } from '../src/publication/canary-target';

describe('Kirisame staged caller configuration', () => {
  it('binds only Soyuz to the named private entrypoint and keeps dispatch held off', () => {
    const config = JSON.parse((runtimeEnv as unknown as { TEST_WRANGLER_CONFIG: string }).TEST_WRANGLER_CONFIG) as {
      services: Array<{ binding: string; service: string; entrypoint?: string }>;
      vars: Record<string, string>;
      secrets: { required: string[] };
    };
    const kirisame = config.services.find((binding) => binding.binding === 'KIRISAME');
    const rules = JSON.parse(config.vars.PUBLICATION_REPOSITORY_ALLOWLIST ?? 'null') as unknown;

    expect(kirisame).toEqual({ binding: 'KIRISAME', service: 'kirisame', entrypoint: 'PublisherEntrypoint' });
    expect(config.vars.PUBLICATION_DISPATCH_ENABLED).toBe('false');
    expect(config.vars.SOYUZ_SYNTHETIC_SMOKE_ENABLED).toBe('false');
    expect(config.vars.SOYUZ_SYNTHETIC_SMOKE_EXPIRES_AT).toBe('');
    expect(config.vars.KIRISAME_CALLER_ID).toBe('soyuz');
    expect(config.secrets.required).not.toContain('KIRISAME_API_KEY');
    expect(rules).toEqual([{
      owner: STAGED_CANARY_TARGET.owner,
      name: STAGED_CANARY_TARGET.repository,
      modes: [STAGED_CANARY_TARGET.mode],
      baseRefs: [STAGED_CANARY_TARGET.baseRef],
    }]);
  });
});
