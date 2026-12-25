import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { declaredAccess, type AccessPolicy } from '../../src/common/access-policy';
import { ROLES_KEY } from '../../src/auth/decorators/roles.decorator';
import { SERVICE_SCOPE_KEY } from '../../src/service-api/service-token.guard';

/**
 * Every HTTP route the application registers, read from decorator metadata
 * alone: no Nest application is created, nothing connects to a database or
 * to Redis. The walk starts at a root module and follows `imports`, so a
 * controller that no module registers is not a route and is not listed.
 */
export interface RouteRecord {
  /** `METHOD /path`, the key a baseline entry is stored under. */
  key: string;
  method: string;
  path: string;
  controller: string;
  handler: string;
  /** Guard class names, the controller's first and then the handler's: the order Nest runs them in. */
  guards: string[];
  /** `@Roles(...)` as RolesGuard reads it: the handler's, or else the controller's. */
  roles: string[];
  /** `@ServiceScope(...)` as ServiceTokenGuard reads it. */
  serviceScope?: string;
  /** The declared access policy: the handler's, or else the controller's. */
  policy?: AccessPolicy;
  /** `false` when the declared policy is a target the guards do not hold to yet. */
  enforced?: boolean;
  /** The controller class and the handler function, as Nest's ExecutionContext gives them. */
  controllerClass: Class;
  handlerRef: (...args: any[]) => unknown;
}

// Nest's own metadata keys (@nestjs/common/constants), stable across majors.
const MODULE_IMPORTS = 'imports';
const MODULE_CONTROLLERS = 'controllers';
const PATH = 'path';
const METHOD = 'method';
const GUARDS = '__guards__';

type Class = new (...args: any[]) => unknown;

function isClass(value: unknown): value is Class {
  return typeof value === 'function';
}

/** A module's class, whether it was imported plainly, as a dynamic module or through forwardRef. */
function moduleClassOf(entry: any): { cls?: Class; dynamic?: any } {
  if (!entry) return {};
  if (isClass(entry)) return { cls: entry };
  if (typeof entry.forwardRef === 'function') return moduleClassOf(entry.forwardRef());
  if (isClass(entry.module)) return { cls: entry.module, dynamic: entry };
  return {};
}

export function controllersOf(rootModule: Class): Class[] {
  const seen = new Set<Class>();
  const controllers = new Set<Class>();
  const visit = (entry: unknown) => {
    const { cls, dynamic } = moduleClassOf(entry);
    if (!cls) return;
    for (const controller of dynamic?.controllers ?? []) controllers.add(controller);
    for (const imported of dynamic?.imports ?? []) visit(imported);
    if (seen.has(cls)) return;
    seen.add(cls);
    for (const controller of Reflect.getMetadata(MODULE_CONTROLLERS, cls) ?? []) {
      controllers.add(controller);
    }
    for (const imported of Reflect.getMetadata(MODULE_IMPORTS, cls) ?? []) visit(imported);
  };
  visit(rootModule);
  return [...controllers];
}

function paths(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value ?? ''];
  return list.map((p) => String(p ?? ''));
}

function join(prefix: string, suffix: string): string {
  const parts = [prefix, suffix].flatMap((p) => p.split('/')).filter(Boolean);
  return `/${parts.join('/')}`;
}

function guardNames(target: object): string[] {
  const guards: unknown[] = Reflect.getMetadata(GUARDS, target) ?? [];
  return guards.map((g) => (isClass(g) ? g.name : ((g as object)?.constructor?.name ?? 'unknown')));
}

function handlerNames(controller: Class): string[] {
  const names = new Set<string>();
  for (
    let proto = controller.prototype;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor') continue;
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (typeof descriptor?.value === 'function') names.add(name);
    }
  }
  return [...names];
}

export function routesOf(rootModule: Class): RouteRecord[] {
  const routes: RouteRecord[] = [];
  for (const controller of controllersOf(rootModule)) {
    const prefixes = paths(Reflect.getMetadata(PATH, controller));
    for (const name of handlerNames(controller)) {
      const handler = controller.prototype[name];
      const verb: RequestMethod | undefined = Reflect.getMetadata(METHOD, handler);
      if (verb === undefined) continue;
      const method = RequestMethod[verb];
      for (const prefix of prefixes) {
        for (const suffix of paths(Reflect.getMetadata(PATH, handler))) {
          const path = join(prefix, suffix);
          routes.push({
            key: `${method} ${path}`,
            method,
            path,
            controller: controller.name,
            handler: name,
            guards: [...guardNames(controller), ...guardNames(handler)],
            roles:
              Reflect.getMetadata(ROLES_KEY, handler) ??
              Reflect.getMetadata(ROLES_KEY, controller) ??
              [],
            serviceScope:
              Reflect.getMetadata(SERVICE_SCOPE_KEY, handler) ??
              Reflect.getMetadata(SERVICE_SCOPE_KEY, controller),
            policy: declaredAccess(handler, controller)?.policy,
            enforced: declaredAccess(handler, controller)?.enforced,
            controllerClass: controller,
            handlerRef: handler,
          });
        }
      }
    }
  }
  return routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}
