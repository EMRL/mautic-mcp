import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { MauticApiClient } from '../api/client.js';

const modes = z.enum(['reporting', 'readonly', 'full']);
export type AccessMode = z.infer<typeof modes>;

const endpoint = z.string().url().refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || (url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
});

const fileSchema = z.object({
  instances: z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/), z.object({
    name: z.string().trim().min(1),
    enabled: z.boolean().default(true),
    accessMode: modes.default('readonly'),
    credentialPrefix: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    baseUrl: endpoint,
    tokenEndpoint: endpoint,
  }).strict()),
}).strict();

interface Instance {
  id: string;
  name: string;
  accessMode: AccessMode;
  client: MauticApiClient;
}

function readConfig(path: string) {
  try {
    return fileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    // Never print raw JSON or schema values in startup logs.
    const field = error instanceof z.ZodError ? error.issues[0].path.join('.') : '';
    throw new Error('Cannot load MAUTIC_INSTANCES_FILE' + (field ? ' at ' + field : ''));
  }
}

export function loadInstances(env: NodeJS.ProcessEnv) {
  const ceiling = modes.safeParse(env.MCP_ACCESS_MODE ?? 'readonly');
  if (!ceiling.success) throw new Error('Invalid MCP_ACCESS_MODE. Use reporting, readonly, or full.');
  const required = (key: string) => {
    const value = env[key];
    if (!value?.trim()) throw new Error('Missing ' + key);
    return value;
  };
  const registry = new Map<string, Instance>();
  if (env.MAUTIC_INSTANCES_FILE === undefined) {
    const client = new MauticApiClient({
      baseUrl: required('MAUTIC_BASE_URL'),
      tokenEndpoint: required('MAUTIC_TOKEN_ENDPOINT'),
      clientId: required('MAUTIC_CLIENT_ID'),
      clientSecret: required('MAUTIC_CLIENT_SECRET'),
    });
    registry.set('default', { id: 'default', name: 'Default', accessMode: ceiling.data, client });
    return { registry, legacy: true };
  }

  const { instances } = readConfig(required('MAUTIC_INSTANCES_FILE'));
  const prefixes = new Set<string>();
  for (const [id, config] of Object.entries(instances)) {
    if (!config.enabled) continue;
    const { name, baseUrl, tokenEndpoint, credentialPrefix } = config;
    if (prefixes.has(credentialPrefix)) throw new Error('Duplicate credentialPrefix for ' + id);
    prefixes.add(credentialPrefix);
    const client = new MauticApiClient({
      baseUrl, tokenEndpoint,
      clientId: required('MAUTIC_' + credentialPrefix + '_CLIENT_ID'),
      clientSecret: required('MAUTIC_' + credentialPrefix + '_CLIENT_SECRET'),
    });
    const accessMode = modes.options.indexOf(config.accessMode) < modes.options.indexOf(ceiling.data)
      ? config.accessMode : ceiling.data;
    registry.set(id, { id, name, accessMode, client });
  }
  if (!registry.size) throw new Error('No enabled Mautic instances');
  return { registry, legacy: false };
}
