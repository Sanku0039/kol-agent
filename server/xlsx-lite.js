/**
 * Read the cell values of an .xlsx file with no dependencies.
 *
 * An .xlsx is a zip of XML files. We only need cell values (no styles, no
 * formulas), so this reads the zip directory, inflates the few parts we
 * need with zlib, and pulls cells out of the sheet XML. Good enough for
 * the operator's work logs; not a general spreadsheet library.
 */
const zlib = require('zlib');

function unzip(buf) {
  // End of central directory: the last 0x06054b50 within the trailing 64 KB.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not an .xlsx file (no zip directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Broken zip directory');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    files.set(name, { method, size, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return (name) => {
    const f = files.get(name);
    if (!f) return null;
    const start = f.local + 30 + buf.readUInt16LE(f.local + 26) + buf.readUInt16LE(f.local + 28);
    const data = buf.subarray(start, start + f.size);
    if (f.method === 0) return data.toString('utf8');
    if (f.method === 8) return zlib.inflateRawSync(data).toString('utf8');
    throw new Error(`Unsupported zip compression ${f.method}`);
  };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

/** Text of an <si> / <is> element: every <t> run joined (phonetic runs skipped). */
function runsText(xml) {
  const noPhonetic = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  for (const m of noPhonetic.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += decode(m[1]);
  return out;
}

function colIndex(ref) {
  const letters = /^[A-Z]+/.exec(ref)[0];
  let n = 0;
  for (const ch of letters) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

/**
 * @returns {{ name: string, rows: { row: number, cells: (string|null)[] }[] }[]}
 * Cell values are strings exactly as stored (numbers and date serials too).
 */
function readXlsx(buf) {
  const read = unzip(buf);
  const shared = [];
  const sst = read('xl/sharedStrings.xml');
  if (sst) for (const m of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(runsText(m[1]));

  const wb = read('xl/workbook.xml');
  const rels = read('xl/_rels/workbook.xml.rels') || '';
  if (!wb) throw new Error('Not an .xlsx file (no workbook)');
  const target = {};
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[0]);
    const t = /\bTarget="([^"]+)"/.exec(m[0]);
    if (id && t) target[id[1]] = t[1];
  }
  const sheets = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = decode((/\bname="([^"]*)"/.exec(m[0]) || [])[1] || '');
    const rid = (/\br:id="([^"]+)"/.exec(m[0]) || [])[1];
    let path = target[rid];
    if (!path) continue;
    path = path.replace(/^\//, '');
    if (!path.startsWith('xl/')) path = `xl/${path}`;
    const xml = read(path);
    if (!xml) continue;
    const rows = [];
    for (const r of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const rowNum = parseInt((/\br="(\d+)"/.exec(r[1]) || [])[1], 10);
      const cells = {};
      for (const c of (r[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = (/\br="([A-Z]+\d+)"/.exec(c[1]) || [])[1];
        if (!ref) continue;
        const type = (/\bt="([^"]+)"/.exec(c[1]) || [])[1];
        const body = c[2] || '';
        let val = null;
        if (type === 'inlineStr') val = runsText(body);
        else {
          const v = /<v>([\s\S]*?)<\/v>/.exec(body);
          if (v) val = type === 's' ? shared[parseInt(v[1], 10)] : decode(v[1]);
        }
        if (val != null && val !== '') cells[colIndex(ref)] = val;
      }
      const keys = Object.keys(cells).map(Number);
      if (!keys.length) continue;
      const width = Math.max(...keys) + 1;
      rows.push({ row: rowNum, cells: Array.from({ length: width }, (_, i) => cells[i] ?? null) });
    }
    sheets.push({ name, rows });
  }
  return sheets;
}

module.exports = { readXlsx };
