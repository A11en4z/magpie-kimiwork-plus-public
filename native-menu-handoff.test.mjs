import { expect, test } from 'bun:test';
import { handoffExpiryTarget } from './native-menu-handoff.mjs';

const instanceId = 'a1b2c3d4e5f6a7b8';
const generation = 'b1c2d3e4f5a6b7c8';
const bootstrap = {
  hostPid: 100,
  ownerToken: 'a'.repeat(64),
};
const owner = (hostPid, ownerToken = 'b'.repeat(64)) => ({
  schemaVersion: 1,
  bundledOwnership: { instanceId, generation, hostPid, ownerToken },
});

test('expiry uses the currently committed dead owner, not an uncommitted acknowledgement', () => {
  expect(handoffExpiryTarget(owner(200), {
    instanceId, generation, bootstrap, deadHosts: new Set([100, 200]),
  })).toEqual({
    expectedHostPid: 200,
    expectedOwnerToken: 'b'.repeat(64),
    allowMissingOwner: false,
  });
});

test('a live current owner prevents expiry even when the previous owner died', () => {
  expect(handoffExpiryTarget(owner(200), {
    instanceId, generation, bootstrap, deadHosts: new Set([100]),
  })).toBeNull();
});

test('an uncommitted owner can expire after every acknowledged host died', () => {
  expect(handoffExpiryTarget(null, {
    instanceId, generation, bootstrap, deadHosts: new Set([100, 200]),
  })).toEqual({
    expectedHostPid: 100,
    expectedOwnerToken: 'a'.repeat(64),
    allowMissingOwner: true,
  });
  expect(handoffExpiryTarget(null, {
    instanceId, generation, bootstrap, deadHosts: new Set([200]),
  })).toBeNull();
});

test('a different generation cannot be expired by a stale worker', () => {
  expect(handoffExpiryTarget({
    schemaVersion: 1,
    bundledOwnership: {
      instanceId: 'c1d2e3f4a5b6c7d8', generation, hostPid: 200, ownerToken: 'b'.repeat(64),
    },
  }, {
    instanceId, generation, bootstrap, deadHosts: new Set([100, 200]),
  })).toBeNull();
});
