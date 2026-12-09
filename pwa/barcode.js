/*
 * Barcode helpers for packaged foods: GS1 check-digit validation and
 * decoding a barcode from a still photo. Uses the native BarcodeDetector
 * where it exists (Chrome/Android) and otherwise loads zxing from jsDelivr
 * on demand (iOS Safari has no BarcodeDetector).
 */

const ZXING_URL = 'https://cdn.jsdelivr.net/npm/@zxing/browser@0.2.1/+esm';
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];

// EAN-8, UPC-A (12) or EAN-13 with a valid GS1 check digit.
export function isValidBarcode(code) {
  if (typeof code !== 'string' || !/^(\d{8}|\d{12}|\d{13})$/.test(code)) return false;
  const digits = [...code].map(Number);
  const check = digits.pop();
  const sum = digits.reverse().reduce((s, d, i) => s + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

async function decodeNative(file) {
  const detector = new globalThis.BarcodeDetector({ formats: FORMATS });
  const bitmap = await createImageBitmap(file);
  try {
    const found = await detector.detect(bitmap);
    return found.map(b => b.rawValue);
  } finally {
    bitmap.close?.();
  }
}

async function decodeZxing(file) {
  const { BrowserMultiFormatReader } = await import(ZXING_URL);
  const url = URL.createObjectURL(file);
  try {
    const result = await new BrowserMultiFormatReader().decodeFromImageUrl(url);
    return [result.getText()];
  } catch {
    return []; // zxing throws when it finds nothing
  } finally {
    URL.revokeObjectURL(url);
  }
}

// The first valid barcode in the photo, or null.
export async function decodeBarcodeFromFile(file) {
  let values = [];
  if ('BarcodeDetector' in globalThis) {
    try { values = await decodeNative(file); } catch { values = []; }
  }
  if (!values.length) values = await decodeZxing(file);
  return values.find(isValidBarcode) ?? null;
}
