import { Router } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { ModuleManager } from '../../src/bootstrap/module-manager.js';
import type { AppModule, Logger, ModuleHealth, ModuleName } from '../../src/shared/index.js';

function createLogger(): Logger {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };
}

function createModule(
  name: ModuleName,
  hooks: {
    onStart?: () => void;
    onStop?: () => void;
    health?: () => ModuleHealth;
  } = {},
): AppModule {
  return {
    name,
    mountPath: `/${name}`,
    router: Router(),
    start: () => {
      hooks.onStart?.();
    },
    stop: () => {
      hooks.onStop?.();
    },
    health: () => hooks.health?.() ?? { status: 'up' },
  };
}

describe('ModuleManager', () => {
  it('starts in order and stops in reverse order', async () => {
    const events: string[] = [];
    const manager = new ModuleManager(
      [
        createModule('tenant', {
          onStart: () => events.push('start:tenant'),
          onStop: () => events.push('stop:tenant'),
        }),
        createModule('billing', {
          onStart: () => events.push('start:billing'),
          onStop: () => events.push('stop:billing'),
        }),
        createModule('outreach', {
          onStart: () => events.push('start:outreach'),
          onStop: () => events.push('stop:outreach'),
        }),
      ],
      createLogger(),
    );

    await manager.start();
    await manager.stop();

    expect(events).toEqual([
      'start:tenant',
      'start:billing',
      'start:outreach',
      'stop:outreach',
      'stop:billing',
      'stop:tenant',
    ]);
  });

  it('rolls back already-started modules when a later start fails', async () => {
    const stopped: ModuleName[] = [];
    const manager = new ModuleManager(
      [
        createModule('tenant', {
          onStop: () => stopped.push('tenant'),
        }),
        createModule('billing', {
          onStart: () => {
            throw new Error('billing unavailable');
          },
          onStop: () => stopped.push('billing'),
        }),
        createModule('discovery', {
          onStop: () => stopped.push('discovery'),
        }),
      ],
      createLogger(),
    );

    await expect(manager.start()).rejects.toThrow('Module "billing" failed to start');
    expect(stopped).toEqual(['tenant']);
  });

  it('rejects duplicate module names and mount paths', () => {
    expect(
      () => new ModuleManager([createModule('tenant'), createModule('tenant')], createLogger()),
    ).toThrow('Duplicate module name');

    expect(
      () =>
        new ModuleManager(
          [
            createModule('tenant'),
            {
              ...createModule('billing'),
              mountPath: '/tenant',
            },
          ],
          createLogger(),
        ),
    ).toThrow('Duplicate module mount path');
  });

  it('reports a throwing module health check as down', async () => {
    const manager = new ModuleManager(
      [
        createModule('tenant'),
        createModule('billing', {
          health: () => {
            throw new Error('health probe failed');
          },
        }),
      ],
      createLogger(),
    );

    const health = await manager.health();

    expect(health).toEqual([
      { name: 'tenant', status: 'up' },
      { name: 'billing', status: 'down' },
    ]);
  });
});
