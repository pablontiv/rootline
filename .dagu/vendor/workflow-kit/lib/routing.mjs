import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import defaults from './routing.json' with { type: 'json' };
import { EXIT, KitError, options, requireThat } from './runtime.mjs';

export const record = value => value && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && /^[\w][\w.:-]*$/.test(value);
const pause = message => new KitError(EXIT.unavailable, `Routing paused: ${message}. Escalate to Pones.`);
const own = (object, key) => Object.hasOwn(object ?? {}, key) ? object[key] : undefined;

function findLane(project) {
  for (let dir = resolve(project); ; dir = dirname(dir)) {
    const file = join(dir, '.dagu', 'lane.env');
    if (existsSync(file)) return { dir, env: parseEnv(readFileSync(file, 'utf8')) };
    if (existsSync(join(dir, '.git')) || dirname(dir) === dir) return { dir: project, env: {} };
  }
}

export function loadRouting(project = process.cwd(), env = undefined) {
  try {
    if (env === undefined) ({ dir: project, env } = findLane(project));
    const config = env.ROUTING_CONFIG
      ? JSON.parse(readFileSync(resolve(project, env.ROUTING_CONFIG), 'utf8')) : defaults;
    const { providers, targets, pools } = config;
    if (![providers, targets, pools].every(record)) throw new Error('expected providers, targets and pools');
    const families = new Map();
    for (const [provider, entry] of Object.entries(providers)) {
      if (!record(entry) || !Array.isArray(entry.instances) || !entry.instances.length ||
          (entry.aliases !== undefined && !Array.isArray(entry.aliases))) throw new Error(`invalid provider ${provider}`);
      for (const name of new Set([provider, ...entry.instances, ...entry.aliases ?? [], ...entry.pi ? [entry.pi] : []])) {
        if (!id(name) || families.has(name)) throw new Error(`invalid or duplicate provider alias ${name}`);
        families.set(name, provider);
      }
    }
    for (const [name, target] of Object.entries(targets)) {
      const provider = families.get(target?.instanceId);
      if (!id(name) || !own(providers, provider)?.instances.includes(target?.instanceId) || !id(target.model) ||
          !record(target.options) || !Object.keys(target.options).length ||
          !Object.entries(target.options).every(([key, value]) => id(key) && id(value))) throw new Error(`invalid target ${name}`);
    }
    for (const [role, pool] of Object.entries(pools)) {
      if (!id(role) || !Array.isArray(pool) || !pool.every(name => own(targets, name))) throw new Error(`invalid pool ${role}`);
    }
    const family = name => {
      if (!name) return undefined;
      const provider = families.get(name);
      if (!provider) throw pause(`unknown provider ${name}`);
      return provider;
    };
    return { providers, targets, pools, env, family };
  } catch (error) {
    throw pause(`cannot load routing config (${error.code ?? error.message})`);
  }
}

function preferred(routing, pool, override) {
  const [prefix, suffix, extra] = override.split('/');
  const model = suffix ?? prefix;
  const catalog = [...pool, ...Object.values(routing.targets)];
  const known = catalog.filter(target => target.model === model);
  const families = new Set(known.map(target => routing.family(target.instanceId)));
  const provider = suffix ? routing.family(prefix) : families.size === 1 ? [...families][0] : undefined;
  if (!provider || !id(model) || extra !== undefined) throw pause(`cannot identify provider for model override ${override}`);
  const template = pool.find(target => routing.family(target.instanceId) === provider && target.model === model) ??
    pool.find(target => routing.family(target.instanceId) === provider);
  if (!template) throw pause(`model override requires a ${provider} target in the role pool`);
  return { ...template, model };
}

/** @param {{parent?: string, implementers?: string[], transport?: 't3' | 'pi'}} [context] */
export function resolveRoute(routing, role, context = {}) {
  const { parent, implementers = [], transport = 't3' } = context;
  const excluded = new Set([parent, ...implementers].map(routing.family).filter(Boolean));
  const pool = (own(routing.pools, role) ?? []).map(name => routing.targets[name]);
  const override = role === 'implementation' ? routing.env.IMPL_MODEL : role === 'qa' ? routing.env.QA_MODEL : undefined;
  if (override) pool.unshift(preferred(routing, pool, override));
  for (const target of pool) {
    const provider = routing.family(target.instanceId);
    const piProvider = routing.providers[provider].pi;
    if (excluded.has(provider) || (transport === 'pi' && !piProvider)) continue;
    return { ...target, provider, piModel: piProvider ? `${piProvider}/${target.model}` : undefined };
  }
  throw pause(`no eligible ${role} provider (${transport}; excludes ${[...excluded].join(', ') || 'none'})`);
}

export function deliveryRoutes(config) {
  const routing = loadRouting(config.root, config.env);
  const parent = routing.env.ROUTING_PARENT_PROVIDER;
  const impl = resolveRoute(routing, 'implementation', { parent, transport: 'pi' });
  const qa = resolveRoute(routing, 'qa', { parent, implementers: [impl.provider], transport: 'pi' });
  return { impl_model: impl.piModel, qa_model: qa.piModel };
}

export function route(args) {
  const { values } = options(args, { project: { type: 'string' }, role: { type: 'string' },
    parent: { type: 'string' }, implementer: { type: 'string', multiple: true } });
  requireThat(values.role && values.parent, 'route --role ROLE --parent PROVIDER [--implementer PROVIDER] [--project DIR]');
  const routing = loadRouting(values.project ?? process.cwd());
  const implementers = Array.isArray(values.implementer) ? values.implementer : (values.role === 'qa'
    ? [resolveRoute(routing, 'implementation', { parent: values.parent }).provider] : []);
  const { instanceId, model, options: targetOptions, provider } = resolveRoute(routing, values.role, { parent: values.parent, implementers });
  console.log(JSON.stringify({ provider, instanceId, model, options: targetOptions }));
}
