// Minimal RFC 4180 CSV parser: quoted fields, "" escapes, embedded
// delimiters and newlines, CRLF or LF line ends.
export function parseCsv(text, delimiter = ',') {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// [[header...], [values...], ...] → [{header: value}, ...]
export function rowsToObjects(rows) {
  const [header, ...body] = rows;
  return body.map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

// Column index by header name; throws naming the file when one is missing.
export function columnIndex(header, names, label) {
  const idx = {};
  for (const n of names) {
    idx[n] = header.indexOf(n);
    if (idx[n] < 0) throw new Error(`${label}: missing column "${n}" (have: ${header.join(', ')})`);
  }
  return idx;
}
