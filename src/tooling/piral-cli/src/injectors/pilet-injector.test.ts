import PiletInjector from './pilet-injector';
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { KrasRequest } from 'kras';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function createPilet(name: string) {
  const root = mkdtempSync(join(tmpdir(), 'pilet-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  writeFileSync(join(root, 'index.js'), '//@pilet v:2');
  const listeners: Array<() => void> = [];
  return {
    root,
    bundler: {
      bundle: { dir: root, name: 'index.js', hash: '' },
      ready: () => Promise.resolve(),
      on: (cb: () => void) => listeners.push(cb),
      off: (cb: () => void) => listeners.splice(listeners.indexOf(cb), 1),
      emit: () => listeners.forEach((cb) => cb()),
    },
  } as any;
}

function wait(ms = 50) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const optionsMock = {
  pilets: [],
  publicUrl: '/',
  api: '',
  app: '',
  active: true,
  meta: '',
  headers: {},
};

const configMock: any = {
  port: 1234,
};

describe('Piral-CLI pilet injector', () => {
  it('PiletInjector is active when configured', () => {
    const core = new EventEmitter();
    const injector = new PiletInjector(optionsMock, configMock, core);
    expect(injector.active).toBeTruthy();
  });

  it('PiletInjector properties can be accessed', () => {
    // Arrange
    const core = new EventEmitter();
    const injector = new PiletInjector(optionsMock, configMock, core);

    // Act
    injector.active = false;
    injector.name;
    injector.getOptions();
    //injector.getMetaOf(0);
    injector.getIndexMeta('http://localhost:9000');

    // Assert
    expect(injector.active).toBeFalsy();
  });

  it('PiletInjector does not send empty content', async () => {
    // Arrange
    const core = new EventEmitter();
    const injector = new PiletInjector(optionsMock, configMock, core);
    const target = '';
    const url = '';

    let hasFailed = false;

    // Act
    try {
      await injector.sendFile(target, url); // this file does not exist
    } catch {
      hasFailed = true;
    }
    // Assert
    expect(hasFailed).toBeTruthy();
  });

  it('PiletInjector does not crash when sending invalid content', () => {
    // Arrange
    const core = new EventEmitter();
    const injector = new PiletInjector(optionsMock, configMock, core);

    // Act
    const res = injector.sendContent('someContent', 'application/json', 'invalidUrl');

    // Assert
    expect(res).not.toBeUndefined();
  });

  it('PiletInjector can send response and fails with invalid path', async () => {
    // Arrange
    const core = new EventEmitter();
    const injector = new PiletInjector(optionsMock, configMock, core);

    // Act
    const res = await injector.sendResponse('some/nice/invalid/path', 'localhost:1234', 'http://localhost:9000');

    // Assert
    expect(res).toBeUndefined();
  });

  it('PiletInjector wont crash on mocked request', async () => {
    // Arrange
    const optionsMock = {
      pilets: [],
      api: 'http://someFakeApi:1234',
      app: '',
      publicUrl: '/',
      meta: '',
      headers: {},
      active: true,
    };

    const core = new EventEmitter();
    const injector = new PiletInjector(optionsMock, configMock, core);
    const request = {
      content: 'someFakeContent',
      headers: {},
      method: 'PUT',
      query: {},
      target: optionsMock.api,
      url: 'localhost:1234',
    } as KrasRequest;

    // Act
    const res = await injector.handle(request);

    // Assert
    expect(res).toBeUndefined();
  });

  it('PiletInjector wont crash on request with no target', async () => {
    // Arrange
    const optionsMock = {
      pilets: [],
      api: 'http://someFakeApi:1234',
      app: '',
      publicUrl: '/',
      meta: '',
      headers: {},
      active: true,
    };
    const core = new EventEmitter();
    const injector = new PiletInjector(optionsMock, configMock, core);
    const request = {
      content: 'someFakeContent',
      headers: {},
      method: 'PUT',
      query: {},
      target: '',
      url: 'localhost:1234',
    } as KrasRequest;

    // Act
    const res = await injector.handle(request);

    // Assert
    expect(res).toBeUndefined();
  });

  it('PiletInjector keeps the paths of the pilets stable and reports removed pilets', async () => {
    // Arrange
    const core = new EventEmitter();
    const injector = new PiletInjector(
      { ...optionsMock, active: true, api: '/$pilet-api', pilets: [] },
      configMock,
      core,
    );
    const messages: Array<any> = [];
    core.emit('user-connected', {
      id: 'browser',
      target: '*',
      url: '$pilet-api',
      req: { headers: { origin: 'http://localhost:1234' } },
      ws: { send: (msg: string) => messages.push(JSON.parse(msg)) },
    });
    const a = createPilet('pilet-a');
    const b = createPilet('pilet-b');

    // Act
    injector.setOptions({ pilets: [a, b] });
    await wait();
    const before = JSON.parse(await injector.getIndexMeta('http://localhost:1234', {}));
    injector.setOptions({ pilets: [b] });
    await wait();
    const after = JSON.parse(await injector.getIndexMeta('http://localhost:1234', {}));
    const response = await injector.sendResponse('1/index.js', { url: '/1/index.js', headers: {} } as any, '');

    // Assert
    expect(before.map((m) => m.name)).toEqual(['pilet-a', 'pilet-b']);
    expect(before[1].link).toContain('/$pilet-api/1/index.js');
    expect(after.map((m) => m.name)).toEqual(['pilet-b']);
    expect(after[0].link).toContain('/$pilet-api/1/index.js');
    expect(messages).toContainEqual({ type: 'remove-pilet', name: 'pilet-a' });
    expect(response.status.code).toBe(200);
  });
});
