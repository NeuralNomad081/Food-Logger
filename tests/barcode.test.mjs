import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidBarcode } from '../pwa/barcode.js';

test('isValidBarcode accepts EAN-13, UPC-A and EAN-8 with valid check digits', () => {
  assert.equal(isValidBarcode('4006381333931'), true);
  assert.equal(isValidBarcode('036000291452'), true);
  assert.equal(isValidBarcode('96385074'), true);
});

test('isValidBarcode rejects bad check digits, wrong lengths and non-digits', () => {
  assert.equal(isValidBarcode('4006381333932'), false);
  assert.equal(isValidBarcode('123'), false);
  assert.equal(isValidBarcode('abc'), false);
  assert.equal(isValidBarcode(''), false);
});
