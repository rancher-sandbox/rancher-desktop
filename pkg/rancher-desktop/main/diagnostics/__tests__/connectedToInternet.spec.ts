import { EventEmitter } from 'node:events';

import { jest } from '@jest/globals';

import mockModules from '@pkg/utils/testUtils/mockModules';

const request = Object.assign(new EventEmitter(), { end: jest.fn() });

mockModules({ '@pkg/utils/logging': undefined });
mockModules({ electron: { net: { request: () => request } } });

const { default: checker } = await import('../connectedToInternet');

it('handles a proxy authentication challenge followed by a tunnel error', async() => {
  const response = Object.assign(new EventEmitter(), { statusCode: 407 });
  const error = new Error('net::ERR_TUNNEL_CONNECTION_FAILED');
  const result = checker.check();

  request.emit('response', response);
  request.emit('error', error);
  response.emit('error', error);

  await expect(result).resolves.toMatchObject({ passed: false });
});
