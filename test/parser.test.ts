import test from 'node:test';
import assert from 'node:assert/strict';
import { matchCommand } from '../src/commands.ts';
import {
  draftNameFromCaption,
  normalizeConnectionId,
  normalizePhone,
  parseInvoiceInput,
  parseMoney,
  parseProductCaption,
  parseProductLines,
} from '../src/parser.ts';

test('normalizes phone numbers', () => {
  assert.equal(normalizePhone('0803 555 0101'), '+2348035550101');
  assert.equal(normalizePhone('2348035550101'), '+2348035550101');
  assert.equal(normalizePhone('+234 803 555 0101'), '+2348035550101');
  assert.equal(normalizePhone('12345'), null);
});

test('normalizes connection IDs', () => {
  assert.equal(normalizeConnectionId('KV-PTDT-RFPG'), 'KV-PTDT-RFPG');
  assert.equal(normalizeConnectionId(' kvptdtrfpg '), 'KV-PTDT-RFPG');
  assert.equal(normalizeConnectionId('KV-1234-RF'), null);
  assert.equal(normalizeConnectionId('hello'), null);
});

test('parses money formats', () => {
  assert.equal(parseMoney('45000'), 45000);
  assert.equal(parseMoney('45,000'), 45000);
  assert.equal(parseMoney('₦45,000'), 45000);
  assert.equal(parseMoney('N45,000'), 45000);
  assert.equal(parseMoney('NGN 45000'), 45000);
  assert.equal(parseMoney('45k'), 45000);
  assert.equal(parseMoney('12.5k'), 12500);
  assert.equal(parseMoney('50kg'), null);
  assert.equal(parseMoney('0'), null);
  assert.equal(parseMoney('free'), null);
});

test('parses product captions', () => {
  assert.deepEqual(parseProductCaption('Golden Penny Rice 50kg - ₦45,000'), { name: 'Golden Penny Rice 50kg', price: 45000 });
  assert.deepEqual(parseProductCaption('Golden Penny Rice 50kg 45000'), { name: 'Golden Penny Rice 50kg', price: 45000 });
  assert.deepEqual(parseProductCaption('Ankara fabric | 12000 | 5'), { name: 'Ankara fabric', price: 12000, stock: 5 });
  assert.deepEqual(parseProductCaption('Name: Ankara | Price: 12000 | Stock: 5'), { name: 'Ankara', price: 12000, stock: 5 });
  assert.deepEqual(parseProductCaption('Rice 50kg price 45000 stock 10'), { name: 'Rice 50kg', price: 45000, stock: 10 });
  assert.deepEqual(parseProductCaption('Beans | 9500 | 4 units'), { name: 'Beans', price: 9500, stock: 4 });
  assert.equal(parseProductCaption('Golden Penny Rice 50kg'), null);
  assert.equal(parseProductCaption(''), null);
});

test('uses caption as draft name', () => {
  assert.equal(draftNameFromCaption('Golden Penny Rice 50kg'), 'Golden Penny Rice 50kg');
  assert.equal(draftNameFromCaption('Name: Ankara | Price 12000'), 'Name: Ankara');
  assert.equal(draftNameFromCaption(''), undefined);
  assert.equal(draftNameFromCaption('🔥'), undefined);
});

test('parses product lists', () => {
  const out = parseProductLines('Rice 50kg - 45000\nBeans 5kg | 9500 | 10\nnot a product');
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].name, 'Rice 50kg');
  assert.equal(out.items[1].stock, 10);
  assert.deepEqual(out.failed, ['not a product']);
});

test('parses invoice inputs', () => {
  assert.deepEqual(parseInvoiceInput('Tunde Adeyemi | Rice 50kg | 45000 | 2026-12-31'), {
    ok: true,
    invoice: { customerName: 'Tunde Adeyemi', itemName: 'Rice 50kg', amount: 45000, dueDate: '2026-12-31' },
  });
  assert.deepEqual(parseInvoiceInput('Tunde | 45000'), {
    ok: true,
    invoice: { customerName: 'Tunde', itemName: 'Invoice', amount: 45000, dueDate: null },
  });
  assert.deepEqual(parseInvoiceInput('45000'), {
    ok: true,
    invoice: { customerName: undefined, itemName: 'Invoice', amount: 45000, dueDate: null },
  });
  assert.deepEqual(parseInvoiceInput('Tunde 20000'), {
    ok: true,
    invoice: { customerName: 'Tunde', itemName: 'Invoice', amount: 20000, dueDate: null },
  });
  assert.deepEqual(parseInvoiceInput('Tunde | Cake | 12000 | 31/12/2026'), {
    ok: true,
    invoice: { customerName: 'Tunde', itemName: 'Cake', amount: 12000, dueDate: '2026-12-31' },
  });
  assert.deepEqual(parseInvoiceInput('Tunde\nCake\n12000'), {
    ok: true,
    invoice: { customerName: 'Tunde', itemName: 'Cake', amount: 12000, dueDate: null },
  });
  assert.equal(parseInvoiceInput('Tunde | Cake | 12000 | 2026-13-40').ok, false);
  assert.equal(parseInvoiceInput('Tunde | Cake').ok, false);
  assert.equal(parseInvoiceInput('Tunde').ok, false);
});

test('matches slash commands and legacy aliases', () => {
  assert.deepEqual(matchCommand('/create shop link Christmas Deals'), { name: 'create_shop_link', arg: 'Christmas Deals' });
  assert.deepEqual(matchCommand('/create-shop-link'), { name: 'create_shop_link', arg: '' });
  assert.deepEqual(matchCommand('/create invoice link Tunde | 20000'), { name: 'create_invoice_link', arg: 'Tunde | 20000' });
  assert.deepEqual(matchCommand('/email new product Rice 50kg'), { name: 'email_new_product', arg: 'Rice 50kg' });
  assert.deepEqual(matchCommand('sales today'), { name: 'sales', arg: '' });
  assert.deepEqual(matchCommand('stock rice'), { name: 'stock', arg: 'rice' });
  assert.deepEqual(matchCommand('new link Christmas'), { name: 'new_link', arg: 'Christmas' });
  assert.deepEqual(matchCommand('/delete rice'), { name: 'delete_product', arg: 'rice' });
  assert.deepEqual(matchCommand('/delete product rice'), { name: 'delete_product', arg: 'rice' });
  assert.deepEqual(matchCommand('/done Christmas'), null);
  assert.deepEqual(matchCommand('KV-PTDT-RFPG'), null);
});
