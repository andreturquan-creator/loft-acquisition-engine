import type { Router } from 'express';
import type { AppModule, Logger, ModuleHealth, ModuleName } from '../shared/index.js';

export interface ModuleHealthEntry extends ModuleHealth {
  readonly name: ModuleName;
}

export class ModuleManager {
  private readonly registeredModules: readonly AppModule[];
  private startedModules: AppModule[] = [];
  private running = false;

  constructor(
    modules: readonly AppModule[],
    private readonly logger: Logger,
  ) {
    this.registeredModules = modules;
    this.validate(modules);
  }

  private validate(modules: readonly AppModule[]): void {
    const names = new Set<ModuleName>();
    const mountPaths = new Set<string>();

    for (const module of modules) {
      if (names.has(module.name)) {
        throw new Error(`Duplicate module name: ${module.name}`);
      }
      if (mountPaths.has(module.mountPath)) {
        throw new Error(`Duplicate module mount path: ${module.mountPath}`);
      }
      if (!/^\/[a-z0-9-]+$/.test(module.mountPath)) {
        throw new Error(`Invalid mount path for module ${module.name}: ${module.mountPath}`);
      }

      names.add(module.name);
      mountPaths.add(module.mountPath);
    }
  }

  get modules(): readonly AppModule[] {
    return this.registeredModules;
  }

  names(): readonly ModuleName[] {
    return this.registeredModules.map((module) => module.name);
  }

  mount(router: Router): void {
    for (const module of this.registeredModules) {
      router.use(module.mountPath, module.router);
    }
  }

  /**
   * Starts modules in canonical order. If any module fails, already-started
   * modules are stopped in reverse order before the error escapes, so startup
   * never leaves a half-initialized process serving traffic.
   */
  async start(): Promise<void> {
    if (this.running) {
      return;
    }

    for (const module of this.registeredModules) {
      try {
        await module.start?.();
        this.startedModules.push(module);
        this.logger.info({ module: module.name }, 'module started');
      } catch (error) {
        this.logger.error({ err: error, module: module.name }, 'module failed to start');
        await this.stop();
        throw new Error(`Module "${module.name}" failed to start`, { cause: error });
      }
    }

    this.running = true;
  }

  async stop(): Promise<void> {
    const modules = [...this.startedModules].reverse();
    this.startedModules = [];
    this.running = false;

    for (const module of modules) {
      try {
        await module.stop?.();
        this.logger.info({ module: module.name }, 'module stopped');
      } catch (error) {
        this.logger.error({ err: error, module: module.name }, 'module failed to stop');
      }
    }
  }

  async health(): Promise<readonly ModuleHealthEntry[]> {
    return Promise.all(
      this.registeredModules.map(async (module): Promise<ModuleHealthEntry> => {
        try {
          const health = await module.health();
          return { name: module.name, ...health };
        } catch (error) {
          this.logger.error({ err: error, module: module.name }, 'module health check failed');
          return { name: module.name, status: 'down' };
        }
      }),
    );
  }
}
