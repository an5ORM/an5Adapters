const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SUPPORTED_CONTRACT_MAJOR,
  assertCompatibleContractVersion,
  setAdapterMetadata,
} = require('../dist/index.js');

test('TypeScript adapter accepts matching and legacy metadata contractVersion', () => {
  assert.equal(SUPPORTED_CONTRACT_MAJOR, 1);
  assert.doesNotThrow(() => assertCompatibleContractVersion(undefined));
  assert.doesNotThrow(() => assertCompatibleContractVersion('1.0.0'));
  assert.doesNotThrow(() => assertCompatibleContractVersion('1.9.3'));
  assert.doesNotThrow(() => setAdapterMetadata({ contractVersion: '1.0.0', modelToTable: {}, modelFields: {}, relationMap: {} }));
});

test('TypeScript adapter rejects incompatible or malformed metadata contractVersion', () => {
  assert.throws(
    () => setAdapterMetadata({ contractVersion: '2.0.0', modelToTable: {} }),
    /Incompatible AN5 contractVersion "2\.0\.0"/
  );
  assert.throws(
    () => setAdapterMetadata({ contractVersion: 'invalid', modelToTable: {} }),
    /Invalid AN5 contractVersion "invalid"/
  );
  assert.throws(
    () => assertCompatibleContractVersion(' 1.0.0 '),
    /Invalid AN5 contractVersion " 1\.0\.0 "/
  );
  assert.throws(
    () => assertCompatibleContractVersion(123),
    /Invalid AN5 contractVersion/
  );
});
