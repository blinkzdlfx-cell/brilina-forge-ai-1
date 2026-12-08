import test from 'node:test';
import assert from 'node:assert/strict';
import { isNeonDatabaseConfigured } from './executionStore';

test('Neon execution store recognizes the explicit runtime URL', () => {
  assert.equal(isNeonDatabaseConfigured({ NEON_DATABASE_URL: 'postgresql://app' }), true);
});

test('Neon execution store accepts the DATABASE_URL injected by Neon Functions', () => {
  assert.equal(isNeonDatabaseConfigured({ DATABASE_URL: 'postgresql://app' }), true);
});

test('Neon execution store remains unconfigured without a database URL', () => {
  assert.equal(isNeonDatabaseConfigured({}), false);
  assert.equal(isNeonDatabaseConfigured({ NEON_DATABASE_URL: '  ', DATABASE_URL: '' }), false);
});
