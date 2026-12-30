/**
 * PDF tamaño carta sin dependencias: texto en Helvetica (viene en todo lector, no hay que incrustar
 * fuentes ni instalar nada en el servidor), rectángulos y líneas. Coordenadas desde arriba a la izquierda.
 */
const zlib = require('node:zlib');

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;

// Anchos de Helvetica (milésimas de em) para los caracteres 32-126.
const REGULAR = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
// Lo que Windows-1252 pone fuera de Latin-1.
const WIN_ANSI = { '€': 0x80, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99 };

/** Deja sólo caracteres que la fuente puede pintar (los emojis se quitan). */
function encodable(value) {
  return Array.from(String(value ?? '').normalize('NFC').replace(/\s+/g, ' '))
    .filter((char) => WIN_ANSI[char] || (char.codePointAt(0) >= 32 && char.codePointAt(0) < 127) || (char.codePointAt(0) >= 160 && char.codePointAt(0) <= 255))
    .join('');
}

function textWidth(value, size, bold = false) {
  const widths = bold ? BOLD : REGULAR;
  let total = 0;
  for (const char of encodable(value)) {
    const base = char.normalize('NFD').charCodeAt(0);
    total += widths[base - 32] || 556;
  }
  return (total * size) / 1000;
}

function wrapText(value, width, size, bold = false) {
  const lines = [];
  let line = '';
  for (let word of encodable(value).split(' ').filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, size, bold) <= width) { line = next; continue; }
    if (line) lines.push(line);
    // Una palabra más ancha que la columna se parte.
    while (textWidth(word, size, bold) > width && word.length > 1) {
      let cut = word.length - 1;
      while (cut > 1 && textWidth(word.slice(0, cut), size, bold) > width) cut -= 1;
      lines.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    line = word;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

function clip(value, width, size, bold) {
  let text = encodable(value);
  if (textWidth(text, size, bold) <= width) return text;
  while (text && textWidth(`${text}…`, size, bold) > width) text = text.slice(0, -1);
  return `${text.trimEnd()}…`;
}

const num = (value) => Number(value.toFixed(2)).toString();

function color(hex, operator) {
  const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '') || [0, '00', '00', '00'];
  return `${match.slice(1).map((part) => num(parseInt(part, 16) / 255)).join(' ')} ${operator}`;
}

function pdfString(value) {
  let out = '';
  for (const char of encodable(value)) {
    const code = WIN_ANSI[char] || char.charCodeAt(0);
    out += '()\\'.includes(char) ? `\\${char}` : code > 126 ? `\\${code.toString(8).padStart(3, '0')}` : char;
  }
  return `(${out})`;
}

function createPdf({ title = '' } = {}) {
  const pages = [];
  let current = null;

  const api = {
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    get pageCount() { return pages.length; },
    addPage() { current = []; pages.push(current); return api; },
    /** Escribe en una página ya creada (p. ej. «Hoja 1 de 3» al final). */
    onPage(index, draw) { const last = current; current = pages[index]; draw(); current = last; return api; },
    text(value, x, y, { size = 10, bold = false, fill = '#111827', align = 'left', width = 0 } = {}) {
      const content = width ? clip(value, width, size, bold) : encodable(value);
      const own = align === 'left' ? 0 : textWidth(content, size, bold);
      const left = align === 'right' ? x - own : align === 'center' ? x - own / 2 : x;
      current.push(`BT ${color(fill, 'rg')} /${bold ? 'F2' : 'F1'} ${num(size)} Tf ${num(left)} ${num(PAGE_HEIGHT - y)} Td ${pdfString(content)} Tj ET`);
      return api;
    },
    rect(x, y, width, height, { fill = null, stroke = null, lineWidth = 0.8 } = {}) {
      const operator = fill && stroke ? 'B' : fill ? 'f' : 'S';
      current.push([fill && color(fill, 'rg'), stroke && `${color(stroke, 'RG')} ${num(lineWidth)} w`,
        `${num(x)} ${num(PAGE_HEIGHT - y - height)} ${num(width)} ${num(height)} re ${operator}`].filter(Boolean).join(' '));
      return api;
    },
    line(x1, y1, x2, y2, { stroke = '#d1d5db', lineWidth = 0.8 } = {}) {
      current.push(`${color(stroke, 'RG')} ${num(lineWidth)} w ${num(x1)} ${num(PAGE_HEIGHT - y1)} m ${num(x2)} ${num(PAGE_HEIGHT - y2)} l S`);
      return api;
    },
    toBuffer() {
      const objects = [];
      const add = (body) => { objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1')); return objects.length; };
      add('<< /Type /Catalog /Pages 2 0 R >>');
      add('');
      const font = (name) => add(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`);
      const regular = font('Helvetica');
      const bold = font('Helvetica-Bold');
      const info = add(`<< /Title ${pdfString(title)} /Producer (ChatBotPro) >>`);
      const kids = pages.map((commands) => {
        const stream = zlib.deflateSync(Buffer.from(commands.join('\n'), 'latin1'));
        const content = add(Buffer.concat([Buffer.from(`<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`), stream, Buffer.from('\nendstream')]));
        return add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 ${regular} 0 R /F2 ${bold} 0 R >> >> /Contents ${content} 0 R >>`);
      });
      objects[1] = Buffer.from(`<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((id) => `${id} 0 R`).join(' ')}] >>`);
      const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
      let offset = parts[0].length;
      const offsets = objects.map((body, index) => {
        const start = offset;
        const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
        parts.push(chunk);
        offset += chunk.length;
        return start;
      });
      parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((start) => `${String(start).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${offset}\n%%EOF\n`));
      return Buffer.concat(parts);
    },
  };
  return api;
}

module.exports = { createPdf, textWidth, wrapText, encodable };
