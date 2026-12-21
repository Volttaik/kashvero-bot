/** Pure parsing helpers for WhatsApp messages from shop owners. */

export type ParsedProduct = { name: string; price: number; stock?: number };

const MONEY_AT_END = /^(.*?)[\s,;:=-]+((?:₦\s*|NGN\s*|N\s*)?\d[\d,]*(?:\.\d+)?\s*k?)$/i;

export function formatNaira(value: number): string {
  return '₦' + Math.round(value).toLocaleString('en-US');
}

export function normalizePhone(input: string | null | undefined): string | null {
  if (!input) return null;
  let digits = String(input).trim().replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('0')) digits = `234${digits.slice(1)}`;
  else if (digits.length === 10 && /^[789]/.test(digits)) digits = `234${digits}`;
  if (digits.length < 10 || digits.length > 15 || digits.startsWith('0')) return null;
  return `+${digits}`;
}

/** Turns KV-PTDT-RFPG / kvptdtrfpg into KV-PTDT-RFPG. */
export function normalizeConnectionId(raw: string): string | null {
  const compact = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const match = /^KV([A-Z0-9]{4})([A-Z0-9]{4})$/.exec(compact);
  return match ? `KV-${match[1]}-${match[2]}` : null;
}

/** Reads 45000, 45,000, ₦45,000, N45,000, NGN 45000 or 45k. Returns null if it is not money. */
export function parseMoney(input: string): number | null {
  let s = input.trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/₦/g, '').replace(/^(?:ngn|naira|n)\s*/, '').replace(/,/g, '').replace(/\s+/g, '');
  if (!s) return null;
  let multiplier = 1;
  if (s.endsWith('k')) {
    multiplier = 1000;
    s = s.slice(0, -1);
  }
  if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
  const value = Number(s) * multiplier;
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100) / 100;
}

function cleanName(input: string): string {
  return input
    .replace(/[|;,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'`*_~\-–—:]+|[\s"'`*_~\-–—:]+$/g, '')
    .trim()
    .slice(0, 80)
    .trim();
}

function parsePipeProduct(line: string): ParsedProduct | null {
  const parts = line.split('|').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  let name = '';
  let price: number | null = null;
  let stock: number | undefined;

  for (const part of parts) {
    const priceLabel = /^(?:price|amount|cost)\s*[:=-]?\s*(.+)$/i.exec(part);
    const stockLabel = /^(?:stock|qty|quantity|units)\s*[:=-]?\s*(\d+)\s*(?:units?|pcs?)?$/i.exec(part);
    const nameLabel = /^name\s*[:=-]?\s*(.+)$/i.exec(part);

    if (stockLabel) {
      stock = Number(stockLabel[1]);
      continue;
    }
    if (priceLabel) {
      const money = parseMoney(priceLabel[1]);
      if (money == null) return null;
      price = money;
      continue;
    }
    if (nameLabel) {
      name = nameLabel[1].trim();
      continue;
    }
    if (price == null) {
      const money = parseMoney(part);
      const looksNumeric = /^(?:₦|ngn|n)?\s*[\d,.\s]+k?$/i.test(part);
      if (money != null && (name || looksNumeric || parts.length === 2)) {
        price = money;
        continue;
      }
    }
    if (stock === undefined && name && /^\d+\s*(?:units?|pcs?)?$/i.test(part)) {
      stock = Number(part.match(/\d+/)?.[0] ?? 0);
      continue;
    }
    name = name ? `${name} ${part}` : part;
  }

  name = cleanName(name);
  if (name.length < 2 || price == null) return null;
  return { name, price, ...(stock !== undefined ? { stock } : {}) };
}

function parseLabeledProduct(line: string): ParsedProduct | null {
  const priceLabel = /(?:price|amount|cost)\s*[:=-]?\s*((?:₦\s*|NGN\s*|N\s*)?\d[\d,]*(?:\.\d+)?\s*k?)/i.exec(line);
  if (!priceLabel) return null;
  const price = parseMoney(priceLabel[1]);
  if (price == null) return null;

  let rest = `${line.slice(0, priceLabel.index)} ${line.slice(priceLabel.index + priceLabel[0].length)}`;
  let stock: number | undefined;
  const stockLabel = /(?:stock|qty|quantity|units)\s*[:=-]?\s*(\d+)/i.exec(rest);
  if (stockLabel) {
    stock = Number(stockLabel[1]);
    rest = `${rest.slice(0, stockLabel.index)} ${rest.slice(stockLabel.index + stockLabel[0].length)}`;
  }
  const nameLabel = /name\s*[:=-]\s*(.+)/i.exec(rest);
  const name = cleanName(nameLabel ? nameLabel[1] : rest);
  if (name.length < 2) return null;
  return { name, price, ...(stock !== undefined ? { stock } : {}) };
}

function parseMoneyWithExtras(input: string): { price: number; stock?: number } | null {
  const match = /^((?:₦\s*|NGN\s*|N\s*)?\d[\d,]*(?:\.\d+)?\s*k?)(?:\s*(.*))?$/i.exec(input.trim());
  if (!match) return null;
  const price = parseMoney(match[1]);
  if (price == null) return null;
  const tail = match[2] ?? '';
  if (tail.trim() && !/(?:stock|qty|quantity|units|x)\b/i.test(tail)) return null;
  const stockMatch = /(?:stock|qty|quantity|units|x)\s*[:=-]?\s*(\d+)/i.exec(tail);
  return { price, ...(stockMatch ? { stock: Number(stockMatch[1]) } : {}) };
}

/**
 * Parses a product caption. Supported forms:
 *   Golden Penny Rice 50kg - ₦45,000
 *   Golden Penny Rice 50kg 45000
 *   Ankara fabric | 12000 | 5
 *   Name: Ankara | Price: 12000 | Stock: 5
 *   Rice 50kg price 45000 stock 10
 */
export function parseProductCaption(raw: string | null | undefined): ParsedProduct | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const line = text.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  if (!line) return null;

  if (line.includes('|')) {
    const piped = parsePipeProduct(line);
    if (piped) return piped;
  }

  const labeled = parseLabeledProduct(line);
  if (labeled) return labeled;

  const dash = /^(.+?)\s+[-–—]\s+(.+)$/.exec(line);
  if (dash) {
    const name = cleanName(dash[1]);
    const money = parseMoneyWithExtras(dash[2]);
    if (name.length >= 2 && money) return { name, price: money.price, ...(money.stock !== undefined ? { stock: money.stock } : {}) };
  }

  const trailing = MONEY_AT_END.exec(line);
  if (trailing) {
    const name = cleanName(trailing[1]);
    const price = parseMoney(trailing[2]);
    if (name.length >= 2 && price != null) return { name, price };
  }
  return null;
}

/** Reads captions that ask to save a photo as a draft, e.g. "draft" or "draft Ankara". */
export function parseDraftCaption(raw: string | null | undefined): { name?: string } | null {
  const text = (raw ?? '').trim();
  const match = /^\/?draft\b[\s:,-]*(.*)$/i.exec(text);
  if (!match) return null;
  const rest = cleanName(match[1] ?? '');
  return rest.length >= 2 ? { name: rest.slice(0, 60) } : {};
}

/** Uses the caption as a draft product name when there is no clear price. */
export function draftNameFromCaption(raw: string | null | undefined): string | undefined {
  const first = (raw ?? '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
  const cleaned = cleanName(
    first
      .replace(/\b(?:price|amount|cost|stock|qty|quantity)\b.*$/i, '')
      .replace(/[|,;]+/g, ' '),
  );
  const meaningful = cleaned.replace(/[^\p{L}\p{N}]/gu, '').trim();
  if (meaningful.length < 2) return undefined;
  return cleaned.slice(0, 60).trim();
}

/** Parses one product per line; used while collecting products for a Shop Link. */
export function parseProductLines(raw: string): { items: ParsedProduct[]; failed: string[] } {
  const items: ParsedProduct[] = [];
  const failed: string[] = [];
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const line of lines) {
    const parsed = parseProductCaption(line);
    if (parsed) items.push(parsed);
    else failed.push(line);
  }
  return { items, failed };
}

export type ParsedInvoice = {
  customerName?: string;
  itemName: string;
  amount: number;
  dueDate: string | null;
};

export type InvoiceParseResult = { ok: true; invoice: ParsedInvoice } | { ok: false; error: string };

function parseDueDate(input: string): string | null {
  const raw = input.trim();
  let year: string, month: string, day: string;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (iso) {
    [, year, month, day] = iso;
  } else {
    const local = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
    if (!local) return null;
    [, day, month, year] = local;
  }
  const normal = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const date = new Date(`${normal}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== normal) return null;
  return normal;
}

const looksLikeDate = (value: string) => /^\d{4}-\d{1,2}-\d{1,2}$/.test(value.trim()) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(value.trim());

/**
 * Parses invoice details. Supported forms:
 *   Tunde | Rice 50kg | 45000 | 2026-12-31
 *   Tunde | 45000
 *   45000
 *   Tunde 20000
 * Multi-line input uses each line as a part.
 */
export function parseInvoiceInput(raw: string): InvoiceParseResult {
  const text = raw.trim();
  if (!text) return { ok: false, error: 'Send the invoice details first.' };
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  let parts: string[];
  if (text.includes('|')) parts = text.split('|').map((s) => s.trim());
  else if (lines.length >= 2) parts = lines;
  else parts = [lines[0]];

  let dueDate: string | null = null;
  if (parts.length >= 2 && looksLikeDate(parts[parts.length - 1])) {
    const parsed = parseDueDate(parts[parts.length - 1]);
    if (!parsed) return { ok: false, error: 'Use a real due date, for example 2026-12-31.' };
    dueDate = parsed;
    parts = parts.slice(0, -1);
  }

  let customerName: string | undefined;
  let itemName = 'Invoice';
  let amount: number | null = null;

  if (parts.length >= 3) {
    customerName = cleanName(parts[0]) || undefined;
    itemName = parts[1].trim();
    amount = parseMoney(parts[2]);
    if (!itemName) itemName = 'Invoice';
    if (parts.length > 3) return { ok: false, error: 'Use: Customer name | Item | Amount | Due date (optional).' };
  } else if (parts.length === 2) {
    if (parts[0] === '' && parts[1] === '') return { ok: false, error: 'Send the invoice details first.' };
    if (parts[0] === '') {
      amount = parseMoney(parts[1]);
      itemName = 'Invoice';
    } else if (parts[1] === '') {
      return { ok: false, error: 'Add an amount, for example: Tunde | 45000.' };
    } else {
      amount = parseMoney(parts[1]);
      customerName = cleanName(parts[0]) || undefined;
      itemName = 'Invoice';
    }
  } else {
    const whole = parts[0].trim();
    const wholeMoney = parseMoney(whole);
    if (wholeMoney != null) {
      amount = wholeMoney;
    } else {
      const trailing = MONEY_AT_END.exec(whole);
      if (trailing) {
        customerName = cleanName(trailing[1]) || undefined;
        amount = parseMoney(trailing[2]);
        itemName = 'Invoice';
      }
    }
  }

  if (amount == null || !(amount > 0)) {
    return { ok: false, error: 'Add an amount above zero. Example: Tunde | Rice 50kg | 45000.' };
  }
  if (customerName && customerName.length > 80) return { ok: false, error: 'Keep the customer name under 80 characters.' };
  if (itemName.length > 120) return { ok: false, error: 'Keep the item name under 120 characters.' };
  return { ok: true, invoice: { customerName, itemName, amount: Math.round(amount), dueDate } };
}
