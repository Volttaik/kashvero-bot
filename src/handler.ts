import pino, { type Logger } from 'pino';
import { ApiError, KashveroApi, type BotContext, type BotInvoiceSummary, type BotProductSummary, type EmailResponse } from './api.js';
import { matchCommand, MENU_ALIASES, MENU_SECTIONS, type CommandMatch } from './commands.js';
import {
  draftNameFromCaption,
  formatNaira as naira,
  normalizeConnectionId,
  parseInvoiceInput,
  parseMoney,
  parseDraftCaption,
  parseProductCaption,
  parseProductLines,
} from './parser.js';
import { SessionStore, type ShopLinkSession } from './sessions.js';

export const NOT_CONNECTED = [
  'This WhatsApp number is not connected to KashVero yet.',
  '',
  'Open KashVero → WhatsApp → Connect WhatsApp. Choose this number and tap Create connection ID. Then send the ID here, for example KV-7K4P-9QMX.',
].join('\n');

export const GREETING = [
  'Hello 👋 This is the KashVero WhatsApp bot service.',
  '',
  'Send your bot ID to get connected, for example KV-7K4P-9QMX.',
  'You can find your bot ID in KashVero → WhatsApp → Connect WhatsApp.',
].join('\n');

const GREETING_RE = /^(?:hi+|hello+|hey+|hiya|howdy|good\s+(?:morning|afternoon|evening))(?:[\s,!.]*(?:there|kashvero|bot))?[!.]*$/i;

export type BotReplyImage = { url: string; caption?: string };
export type BotReplyListRow = { id: string; title: string; description?: string };
export type BotReplyList = {
  /** Text on the list button, for example "Open menu". */
  buttonText: string;
  title?: string;
  sections: { title: string; rows: BotReplyListRow[] }[];
};
export type BotReplyButton = { id: string; label: string };
export type BotReply = string | {
  text?: string;
  logo?: boolean;
  images?: BotReplyImage[];
  /** WhatsApp list picker (single select) shown under the message. */
  list?: BotReplyList;
  /** Up to 3 quick reply buttons. */
  buttons?: BotReplyButton[];
};

type DeliveryLike = { count: number; delivered: number; configured: boolean };

type ProductMatch = { product?: BotProductSummary; error?: string };

/** Handles one owner message at a time. Kept separate from Baileys so it can be tested. */
const SECTION_ICONS: Record<string, string> = { products: '📦', finance: '💰', invoices: '📄', links: '🔗' };

const SECTION_SHORT: Record<string, string> = { products: 'Products', finance: 'Finance', invoices: 'Invoices', links: 'Links' };

const SECTION_DESCRIPTIONS: Record<string, string> = {
  products: 'Products, stock, prices and photos',
  finance: 'Sales, balance and who owes you',
  invoices: 'Invoices, payment links and reminders',
  links: 'Space Link and Shop Links',
};

/** Clips text to WhatsApp's interactive limits. */
function clip(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** Turns a documented command like "/price <product> <price>" into a tappable command id. */
function commandId(command: string): string {
  return command.replace(/\s*<[^>]+>/g, '').replace(/\s*\[[^\]]+\]/g, '').trim();
}

/** Full plain-text fallback for a list picker, used when interactive messages are not supported. */
export function listFallback(list: BotReplyList): string {
  const lines: string[] = [];
  for (const section of list.sections) {
    lines.push(`*${section.title}*`);
    for (const row of section.rows) {
      lines.push(`• ${row.title}${row.description ? ` — ${row.description}` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}

export class BotHandler {
  private readonly api: KashveroApi;
  private readonly logger: Logger;
  private readonly sessions: SessionStore;

  constructor(api: KashveroApi, options: { logger?: Logger; sessions?: SessionStore } = {}) {
    this.api = api;
    this.logger = options.logger ?? pino({ level: 'silent' });
    this.sessions = options.sessions ?? new SessionStore();
  }

  async handleText(phone: string, text: string): Promise<BotReply | null> {
    const raw = text.trim();
    if (!raw) return null;
    try {
      // A simple greeting always works, even before the number is connected.
      if (GREETING_RE.test(raw)) return GREETING;

      // An unconnected owner starts by sending their connection ID from the dashboard.
      const connectionId = normalizeConnectionId(raw);
      if (connectionId) return await this.verifyConnection(phone, connectionId);

      const ctx = await this.api.context(phone);
      const session = this.sessions.get(phone);

      if (session) {
        if (/^\/?(?:cancel|stop)$/i.test(raw)) {
          this.sessions.delete(phone);
          return session.kind === 'shop_link'
            ? 'Shop Link creation cancelled. Send /menu to see commands.'
            : 'Invoice link creation cancelled. Send /menu to see commands.';
        }
        if (session.kind === 'shop_link') {
          const done = /^\/?done(?:\s+([\s\S]+))?$/i.exec(raw);
          if (done) return await this.finishShopLink(ctx, phone, session, done[1]?.trim());
          const cmd = matchCommand(raw);
          if (cmd?.name === 'help') return this.menuReply(ctx.account.businessName, 'You are still building a Shop Link. Send /done when ready, or /cancel to stop.');
          if (cmd) return 'You are building a Shop Link. Send product photos or product lines, then /done <title>. Send /cancel to stop.';
          return await this.addProductLines(ctx, phone, session, raw);
        }
        if (session.kind === 'invoice_link') {
          const cmd = matchCommand(raw);
          if (cmd?.name === 'help') return this.menuReply(ctx.account.businessName, 'You are creating an invoice link. Send the details, or /cancel to stop.');
          if (cmd) return 'You are creating an invoice link. Send the invoice details, or /cancel to stop.';
          return await this.createInvoiceFromText(ctx, phone, raw);
        }
      }

      const cmd = matchCommand(raw);
      if (!cmd) {
        return this.menuReply(
          ctx.account.businessName,
          'I could not match that to a command. Open the menu, or send a product photo with a caption like "Rice 50kg - 45000".',
        );
      }
      return await this.runCommand(cmd, ctx, phone);
    } catch (error) {
      return this.errorReply(error);
    }
  }

  async handleImage(input: { phone: string; photo: string; caption?: string }): Promise<BotReply | null> {
    const { phone, photo } = input;
    const caption = (input.caption ?? '').trim();
    try {
      const ctx = await this.api.context(phone);
      const session = this.sessions.get(phone);
      if (session?.kind === 'invoice_link') {
        return 'You are creating an invoice link. Send the invoice details as text, or /cancel first.';
      }

      // A caption that says "draft" (or "draft <name>") always saves a draft.
      // Photos without a clear name and price are saved as drafts too.
      const draftCaption = parseDraftCaption(caption);
      const parsed = draftCaption ? null : parseProductCaption(caption);
      const draft = Boolean(draftCaption) || !parsed;
      const draftName = draftCaption ? draftCaption.name : !parsed ? draftNameFromCaption(caption) : undefined;
      const res = await this.api.createProduct(
        phone,
        parsed
          ? { name: parsed.name, price: parsed.price, stock: parsed.stock ?? 0, photo, draft: false }
          : { ...(draftName ? { name: draftName } : {}), photo, draft: true },
      );
      const product = res.product;
      const name = product?.name ?? parsed?.name ?? 'Draft product';

      if (session?.kind === 'shop_link') {
        if (product) {
          session.productIds.push(product.id);
          if (draft) session.drafts += 1;
        }
        const lines: string[] = [];
        if (parsed) {
          lines.push(`✅ Added *${name}* — ${naira(parsed.price)}${parsed.stock !== undefined ? ` · stock ${parsed.stock}` : ''}`);
          lines.push(`Live on your Space Link: ${res.spaceLink}`);
        } else if (draftCaption) {
          lines.push(`📝 Photo saved as a draft — *${name}*. Open Products in KashVero to add its name and price, then publish it.`);
        } else {
          lines.push(`📝 Photo saved as a draft — *${name}*. The caption needs a product name and price to publish now.`);
        }
        lines.push('');
        lines.push(`${session.productIds.length} product(s) in this Shop Link${session.drafts ? ` (${session.drafts} draft${session.drafts === 1 ? '' : 's'})` : ''}.`);
        lines.push('Send more products, or /done <link title> when finished. /cancel stops.');
        return lines.join('\n');
      }

      if (parsed) {
        let message = `✅ Added *${name}* — ${naira(parsed.price)}${parsed.stock !== undefined ? ` · stock ${parsed.stock}` : ''}\nLive on your Space Link: ${res.spaceLink}`;
        if (res.emails?.count) message += `\n${this.newProductEmailLine(res.emails)}`;
        return message;
      }
      if (draftCaption) {
        return `📝 Photo saved as a draft — *${name}*.\nOpen Products in KashVero to add its name and price, then publish it.`;
      }
      return `📝 Photo saved as a draft — *${name}*. The caption did not include a clear name and price.\nOpen Products in KashVero to add its name and price, then publish it. You can also use /price <product> <price> and /publish <product>.`;
    } catch (error) {
      return this.errorReply(error);
    }
  }

  private async verifyConnection(phone: string, connectionId: string): Promise<BotReply> {
    const res = await this.api.verify(connectionId, phone);
    const a = res.account;
    const name = a.ownerName.split(' ')[0] || 'there';
    const lines = [
      `✅ *Connected!*`,
      `Welcome ${name} — *${a.businessName}* is now linked to this WhatsApp number.`,
    ];
    if (a.email) lines.push(`Account: ${a.email}`);
    lines.push('', `Your Space Link: ${a.spaceLink}`);
    if (a.shopLinks.length) {
      lines.push('Your Shop Links:');
      for (const link of a.shopLinks.slice(0, 5)) lines.push(`• ${link.title}: ${link.url}`);
    }
    try {
      const ctx = await this.api.context(phone);
      const s = ctx.stats;
      lines.push(
        '',
        '📊 *Inventory overview*',
        '',
        `• Products: *${s.products}* — ${s.activeProducts} live · ${s.draftProducts} draft${s.draftProducts === 1 ? '' : 's'}`,
        `• Stock alerts: *${s.outOfStock}* out of stock · *${s.lowStock}* low on stock`,
        `• Shop Links: *${s.links}* — ${s.activeLinks} active`,
        `• Customers: *${s.customers}*`,
        `• Unpaid invoices: *${s.unpaidCount}*${s.unpaidCount ? ` (${naira(s.unpaidTotal)})` : ''}`,
        `• Available balance: *${naira(s.balance)}*`,
      );
      if (ctx.lowStockItems.length) {
        lines.push(
          '',
          '⚠️ *Low stock items*',
          ...ctx.lowStockItems.slice(0, 5).map((item) => `• ${item.name} — ${item.stock} left`),
        );
      }
    } catch {
      // The account is verified even if the overview cannot be loaded right now.
    }
    const menu = this.menuReply(a.businessName);
    return {
      text: lines.join('\n'),
      logo: true,
      list: typeof menu === 'object' ? menu.list : undefined,
    };
  }

  private async runCommand(cmd: CommandMatch, ctx: BotContext, phone: string): Promise<BotReply> {
    const arg = cmd.arg.trim();
    switch (cmd.name) {
      case 'help':
        return this.menuReply(ctx.account.businessName, undefined, arg);
      case 'sales':
        return this.salesReply(ctx);
      case 'balance':
        return this.balanceReply(ctx);
      case 'owing':
        return await this.owingReply(phone, ctx);
      case 'invoices':
        return await this.invoicesReply(phone, arg);
      case 'products':
        return await this.productsReply(phone);
      case 'search':
        return await this.searchReply(phone, arg);
      case 'images':
        return await this.imagesReply(phone, arg);
      case 'stock':
        return await this.stockReply(phone, arg);
      case 'add_product':
        return await this.addProductCommand(phone, arg);
      case 'price':
        return await this.priceCommand(phone, arg);
      case 'publish':
        return await this.setProductActiveCommand(phone, ctx, arg, true);
      case 'draft':
        return await this.setProductActiveCommand(phone, ctx, arg, false);
      case 'delete_product':
        return await this.deleteProductCommand(phone, arg);
      case 'create_shop_link':
      case 'new_link':
        if (cmd.name === 'new_link' && arg) return await this.createQuickLink(ctx, phone, arg);
        return this.startShopLink(phone, arg);
      case 'links':
        return await this.linksReply(phone);
      case 'space':
        return await this.spaceReply(ctx);
      case 'pause_link':
        return await this.setLinkActive(ctx, phone, arg, false);
      case 'resume_link':
        return await this.setLinkActive(ctx, phone, arg, true);
      case 'create_invoice_link':
        if (!arg) {
          this.sessions.set(phone, { kind: 'invoice_link', createdAt: Date.now() });
          return this.invoicePrompt();
        }
        return await this.createInvoiceFromText(ctx, phone, arg);
      case 'invoice_legacy':
        if (!arg) {
          this.sessions.set(phone, { kind: 'invoice_link', createdAt: Date.now() });
          return this.invoicePrompt();
        }
        return await this.createInvoiceFromText(ctx, phone, arg);
      case 'paid':
        return await this.paidCommand(phone, arg);
      case 'email_new_product':
        return await this.emailNewProduct(phone, ctx, arg);
      case 'email_invoice':
      case 'email_reminder':
        return await this.emailInvoiceCommand(phone, ctx, arg, cmd.name === 'email_invoice' ? 'invoice' : 'reminder');
      default:
        return this.menuReply(ctx.account.businessName);
    }
  }

  // ---- Money and overview ----

  private salesReply(ctx: BotContext): string {
    const s = ctx.stats;
    return [
      `📊 *Sales today*`,
      '',
      `• Money received: *${naira(s.salesToday)}*`,
      `• Orders today: *${s.ordersToday}*`,
      `• Unpaid invoices: *${s.unpaidCount}*${s.unpaidCount ? ` (${naira(s.unpaidTotal)})` : ''}`,
      `• Available balance: *${naira(s.balance)}*`,
      '',
      ctx.plan.emailActive ? `✉️ Email plan: active${ctx.plan.renewsAt ? ` until ${ctx.plan.renewsAt.slice(0, 10)}` : ''}` : '✉️ Email plan: off',
    ].join('\n');
  }

  private balanceReply(ctx: BotContext): string {
    const s = ctx.stats;
    const lines = [`💰 *Available balance*`, '', `*${naira(s.balance)}*`];
    const details: string[] = [];
    if (s.pendingWithdrawals > 0) details.push(`• Pending withdrawals: ${naira(s.pendingWithdrawals)}`);
    if (s.unpaidTotal > 0) details.push(`• Still to collect: ${naira(s.unpaidTotal)} from ${s.unpaidCount} unpaid invoice${s.unpaidCount === 1 ? '' : 's'}`);
    if (details.length) lines.push('', ...details);
    if (s.bankAccounts === 0) lines.push('', 'No bank account yet. Add one in KashVero to request a payout.');
    return lines.join('\n');
  }

  private async owingReply(phone: string, ctx: BotContext): Promise<string> {
    const res = await this.api.listInvoices(phone, 'unpaid');
    if (!res.invoices.length) return '✅ No unpaid invoices. Everyone is settled.';
    const lines = [`💸 *Unpaid invoices*`, `${naira(ctx.stats.unpaidTotal)} outstanding · ${res.count} invoice${res.count === 1 ? '' : 's'}`, ''];
    res.invoices.slice(0, 8).forEach((inv, i) => {
      lines.push(`${i + 1}. *${inv.invoiceNumber}* · ${naira(inv.total)}`);
      lines.push(`   ${inv.customer}${inv.due ? ` · due ${inv.due}` : ''}`);
      lines.push(`   ${inv.url}`);
      lines.push('');
    });
    if (res.count > 8) lines.push(`…and ${res.count - 8} more. Send /invoices unpaid.`, '');
    lines.push('Record a payment: /paid <invoice number> bank|cash|card|ussd');
    return lines.join('\n');
  }

  private async invoicesReply(phone: string, arg: string): Promise<string> {
    const filter = (arg || 'all').toLowerCase() as 'all' | 'unpaid' | 'paid';
    if (!['all', 'unpaid', 'paid'].includes(filter)) return 'Use /invoices, /invoices unpaid or /invoices paid.';
    const res = await this.api.listInvoices(phone, filter);
    if (!res.invoices.length) return `No invoices found (${filter}). Create one with /create invoice link.`;
    const lines = [`🧾 *Invoices* · ${filter} · ${res.count}`, ''];
    res.invoices.slice(0, 8).forEach((inv, i) => {
      lines.push(`${i + 1}. *${inv.invoiceNumber}* · ${inv.status} · ${naira(inv.total)}`);
      lines.push(`   ${inv.customer}${inv.participant ? ' · customer details in' : ''}`);
      lines.push(`   ${inv.url}`);
      lines.push('');
    });
    if (res.count > 8) lines.push(`…and ${res.count - 8} more.`);
    return lines.join('\n');
  }

  // ---- Products ----

  private async searchReply(phone: string, query: string): Promise<string> {
    if (!query) return 'Use: /search <product>. Example: /search rice';
    const res = await this.api.listProducts(phone);
    const q = query.toLowerCase();
    const matches = res.products.filter((p) =>
      [p.name, p.group, p.description].some((value) => (value ?? '').toLowerCase().includes(q)),
    );
    if (!matches.length) return `No products match “${query}”. Send /products to see all your products.`;
    const lines = [`🔎 *Search: ${query}* — ${matches.length} result${matches.length === 1 ? '' : 's'}`, ''];
    for (const p of matches.slice(0, 15)) {
      lines.push(
        `• *${p.name}* — ${naira(p.price)} · stock ${p.stock}${p.stock <= 0 ? ' (out)' : ''}${p.active ? '' : ' · draft'}`,
      );
    }
    if (matches.length > 15) lines.push(`…and ${matches.length - 15} more.`);
    if (matches.length === 1 && matches[0].photo) lines.push('', `Send /images ${matches[0].name} to see its photo.`);
    return lines.join('\n');
  }

  private async imagesReply(phone: string, arg: string): Promise<BotReply> {
    const res = await this.api.listProducts(phone);
    if (!res.products.length) return 'No products yet. Send a product photo with a caption like "Rice 50kg - 45000" or "draft".';
    let matches = res.products;
    if (arg) {
      const found = this.resolveProduct(res.products, arg);
      if (found.error || !found.product) return found.error ?? 'Product not found.';
      matches = [found.product];
    }
    const withPhotos = matches.filter((p) => Boolean(p.photo));
    if (!withPhotos.length) {
      return arg && matches[0]
        ? `*${matches[0].name}* has no photo yet. Send a product photo to add one.`
        : 'No product photos yet. Send product photos to add them to your catalog.';
    }
    const shown = withPhotos.slice(0, arg ? 1 : 8);
    const lines = [
      `📸 *Product images* — ${shown.length} photo${shown.length === 1 ? '' : 's'}`,
      '',
      ...shown.map(
        (p) =>
          `• *${p.name}* — ${naira(p.price)} · stock ${p.stock}${p.active ? '' : ' · draft'}`,
      ),
    ];
    if (withPhotos.length > shown.length) lines.push(`…and ${withPhotos.length - shown.length} more with photos.`);
    lines.push('', 'Send /images <product> to show one product photo.');
    return {
      text: lines.join('\n'),
      images: shown.map((p) => ({
        url: p.photo as string,
        caption: `${p.name} — ${naira(p.price)}${p.active ? '' : ' (draft)'}`,
      })),
    };
  }

  private async productsReply(phone: string): Promise<string> {
    const res = await this.api.listProducts(phone);
    if (!res.products.length) {
      return 'No products yet. Send a product photo with a caption like "Rice 50kg - 45000" or "Ankara fabric | 12000 | 5". Photos without a clear name and price are saved as drafts.';
    }
    const active = res.products.filter((p) => p.active);
    const drafts = res.products.filter((p) => !p.active);
    const lines = [`📦 *Products*`, `${active.length} live · ${drafts.length} draft${drafts.length === 1 ? '' : 's'}`, ''];
    active.slice(0, 15).forEach((p, i) => {
      lines.push(`${i + 1}. *${p.name}*`);
      lines.push(`   ${naira(p.price)}${p.stock <= 0 ? ' · out of stock' : ` · stock ${p.stock}`}`);
    });
    if (active.length > 15) lines.push(`…and ${active.length - 15} more live products.`);
    if (drafts.length) {
      lines.push('', `📝 *Drafts* (${drafts.length})`);
      drafts.slice(0, 10).forEach((p, i) => {
        lines.push(`${i + 1}. *${p.name}*`);
        lines.push(`   ${p.price > 0 ? naira(p.price) : 'No price yet'}`);
      });
      if (drafts.length > 10) lines.push(`…and ${drafts.length - 10} more drafts.`);
      lines.push('', 'Publish a draft with /publish <product> after adding a price.');
    }
    lines.push('', `🔗 Space Link: ${res.spaceLink}`);
    return lines.join('\n');
  }

  private stockView(p: BotProductSummary): string {
    const lines = [
      `📦 *${p.name}*`,
      `Price: ${naira(p.price)}`,
      `Stock: ${p.stock}${p.stock <= 0 ? ' (out of stock)' : ''}`,
      p.group && p.group !== 'Ungrouped' ? `Category: ${p.group}` : '',
      p.active ? 'Status: live on your Space Link' : 'Status: draft (not public yet)',
    ].filter(Boolean);
    if (!p.active) lines.push('Use /price <product> <price> if needed, then /publish <product>.');
    else if (p.stock <= 0) lines.push('Restock with /stock <product> <new stock>.');
    return lines.join('\n');
  }

  private async stockReply(phone: string, arg: string): Promise<string> {
    const list = await this.api.listProducts(phone);
    const all = list.products;
    if (!arg) {
      if (!all.length) return 'No products yet. Send a product photo first.';
      const low = all.filter((p) => p.active && p.stock <= 10).sort((a, b) => a.stock - b.stock);
      const out = all.filter((p) => p.active && p.stock <= 0).length;
      const lines = [`📦 *Stock* — ${all.filter((p) => p.active).length} live · ${all.filter((p) => !p.active).length} drafts · ${out} out of stock`];
      if (low.length) {
        lines.push('', 'Low stock:');
        for (const p of low.slice(0, 10)) lines.push(`• ${p.name}: ${p.stock} left`);
      } else {
        lines.push('', 'No low-stock products.');
      }
      lines.push('', 'Check one with /stock <product>. Set stock with /stock <product> 20 or /stock <product> = 20.');
      return lines.join('\n');
    }

    const explicit = /^set\s+(.+?)\s+(\d+)$/i.exec(arg) ?? /^(.+?)\s*=\s*(\d+)$/.exec(arg);
    let setName: string | undefined;
    let newStock: number | undefined;

    if (explicit) {
      setName = explicit[1].trim();
      newStock = Number(explicit[2]);
    } else {
      const direct = this.findProducts(all, arg);
      if (direct.length === 1) return this.stockView(direct[0]);
      if (direct.length > 1) return this.multipleProductsReply(direct);
      const trailing = /^(.+?)\s+(\d+)$/.exec(arg);
      if (trailing) {
        const matches = this.findProducts(all, trailing[1]);
        if (matches.length === 1) {
          setName = matches[0].name;
          newStock = Number(trailing[2]);
        } else if (matches.length > 1) {
          return this.multipleProductsReply(matches);
        }
      }
    }

    if (!setName) return `No product matches “${arg}”. Send /products to see your product names.`;
    const found = this.resolveProduct(all, setName);
    if (found.error || !found.product) return found.error ?? 'Product not found.';
    if (newStock === undefined || !Number.isInteger(newStock) || newStock < 0) {
      return 'Stock must be a whole number, zero or more. Example: /stock rice 20';
    }
    const res = await this.api.updateProduct(phone, found.product.id, { stock: newStock });
    const p = res.product ?? found.product;
    return `✅ Stock for *${p.name}* updated from ${found.product.stock} to ${p.stock}.\n${p.stock <= 0 ? 'This product is now out of stock.' : p.stock <= 10 ? 'This product is now low on stock.' : 'Stock looks healthy.'}`;
  }

  private async addProductCommand(phone: string, arg: string): Promise<string> {
    if (!arg) {
      return [
        '📸 *Add a product*',
        'Send a photo with a caption that has the name and price:',
        '• Golden Penny Rice 50kg - 45000',
        '• Ankara fabric | 12000 | 5',
        '• Rice 50kg price 45000 stock 10',
        '',
        'Photos without a clear name and price are saved as drafts.',
        'You can also type /add product Name | price | stock without a photo.',
      ].join('\n');
    }
    const { items, failed } = parseProductLines(arg);
    if (!items.length) {
      return 'Add a price to the product. Example: /add product Ankara fabric | 12000 | 5';
    }
    const added: string[] = [];
    const errors: string[] = [];
    for (const item of items) {
      try {
        const res = await this.api.createProduct(phone, {
          name: item.name,
          price: item.price,
          stock: item.stock ?? 0,
          draft: false,
        });
        if (res.product) added.push(`• ${res.product.name} — ${naira(item.price)}${item.stock !== undefined ? ` · stock ${item.stock}` : ''}`);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 0)) throw error;
        errors.push(`• ${item.name}: ${error instanceof Error ? error.message : 'could not add'}`);
      }
    }
    const lines = added.length ? [`✅ Added ${added.length} product(s):`, ...added] : ['No products were added.'];
    if (errors.length) lines.push('', 'Could not add:', ...errors);
    if (failed.length) lines.push('', 'Skipped lines with no clear product and price:', ...failed.slice(0, 5).map((line) => `• ${line}`));
    const list = await this.api.listProducts(phone).catch(() => null);
    if (list) lines.push('', `Space Link: ${list.spaceLink}`);
    return lines.join('\n');
  }

  private async priceCommand(phone: string, arg: string): Promise<string> {
    if (!arg) return 'Use: /price <product> <new price>. Example: /price Rice 50kg 48000';
    const match = /^(.*?)[\s=]+((?:₦\s*|NGN\s*|N\s*)?\d[\d,]*(?:\.\d+)?\s*k?)$/i.exec(arg);
    if (!match || !match[1].trim()) return 'Use: /price <product> <new price>. Example: /price Rice 50kg 48000';
    const price = parseMoney(match[2]);
    if (price == null || price <= 0) return 'Enter a price above zero. Example: /price Rice 50kg 48000';
    const list = await this.api.listProducts(phone);
    const found = this.resolveProduct(list.products, match[1].trim());
    if (found.error || !found.product) return found.error ?? 'Product not found.';
    const res = await this.api.updateProduct(phone, found.product.id, { price });
    const p = res.product ?? found.product;
    return `✅ Price for *${p.name}* updated to ${naira(price)}.${p.active ? '' : '\nIt is still a draft. Use /publish <product> to make it live.'}`;
  }

  private async setProductActiveCommand(phone: string, ctx: BotContext, arg: string, active: boolean): Promise<string> {
    if (!arg) return active ? 'Use: /publish <product>. Example: /publish Ankara fabric' : 'Use: /draft <product>. Example: /draft Ankara fabric';
    const list = await this.api.listProducts(phone);
    const found = this.resolveProduct(list.products, arg);
    if (found.error || !found.product) return found.error ?? 'Product not found.';
    const p = found.product;
    if (active) {
      if (p.active) return `*${p.name}* is already live on your Space Link:\n${list.spaceLink}`;
      if (!(p.price > 0)) return `*${p.name}* has no price yet. Set one first: /price ${p.name} 5000`;
      const res = await this.api.updateProduct(phone, p.id, { active: true });
      const updated = res.product ?? p;
      return `✅ Published *${updated.name}* — now live on your Space Link:\n${res.spaceLink || list.spaceLink}`;
    }
    if (!p.active) return `*${p.name}* is already a draft and not public.`;
    await this.api.updateProduct(phone, p.id, { active: false });
    return `📝 *${p.name}* moved to drafts. It is hidden from your Space Link and Shop Links until you publish it again.`;
  }

  private async deleteProductCommand(phone: string, arg: string): Promise<string> {
    if (!arg) return 'Use: /delete <product>. Example: /delete Ankara fabric';
    const list = await this.api.listProducts(phone);
    const found = this.resolveProduct(list.products, arg);
    if (found.error || !found.product) return found.error ?? 'Product not found.';
    await this.api.deleteProduct(phone, found.product.id);
    return `🗑️ Deleted *${found.product.name}* from your catalog and Shop Links.`;
  }

  // ---- Shop Link collection flow ----

  private startShopLink(phone: string, title: string): string {
    const cleanTitle = title.trim();
    this.sessions.set(phone, {
      kind: 'shop_link',
      title: cleanTitle || undefined,
      productIds: [],
      drafts: 0,
      createdAt: Date.now(),
    });
    const lines = [
      cleanTitle ? `🛍 *Create Shop Link: ${cleanTitle}*` : '🛍 *Create Shop Link*',
      '',
      'Send the products for this link now.',
      '',
      '📸 *Photos* — send one or many with a caption:',
      '• Golden Penny Rice 50kg - 45000',
      '• Ankara fabric | 12000 | 5',
      '',
      '📝 *Text list* — one product per line:',
      '• Rice 50kg - 45000',
      '• Beans 5kg | 9500 | 10',
      '',
      'Photos without a name or price are saved as drafts.',
      '',
      'When finished, send /done <link title> (or /done to use the current title).',
      'Send /cancel to stop.',
    ];
    return lines.join('\n');
  }

  private async addProductLines(ctx: BotContext, phone: string, session: ShopLinkSession, raw: string): Promise<string> {
    const { items, failed } = parseProductLines(raw);
    if (!items.length) {
      return [
        'I need a product name and price on each line.',
        'Example: Rice 50kg - 45000',
        'Or send a photo with the caption "Rice 50kg - 45000".',
        '',
        'Send /done <link title> when finished, or /cancel to stop.',
      ].join('\n');
    }
    const added: string[] = [];
    const errors: string[] = [];
    for (const item of items) {
      try {
        const res = await this.api.createProduct(phone, {
          name: item.name,
          price: item.price,
          stock: item.stock ?? 0,
          draft: false,
        });
        if (res.product) {
          session.productIds.push(res.product.id);
          added.push(`• ${res.product.name} — ${naira(item.price)}${item.stock !== undefined ? ` · stock ${item.stock}` : ''}`);
        }
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 0)) throw error;
        errors.push(`• ${item.name}: ${error instanceof Error ? error.message : 'could not add'}`);
      }
    }
    const lines: string[] = [];
    if (added.length) lines.push(`✅ Added ${added.length} product(s) to your Space Link:`, ...added);
    else lines.push('No products were added.');
    if (errors.length) lines.push('', 'Could not add:', ...errors);
    if (failed.length) lines.push('', 'Skipped lines with no clear product and price:', ...failed.slice(0, 5).map((line) => `• ${line}`));
    lines.push('', `${session.productIds.length} product(s) in this Shop Link${session.drafts ? ` (${session.drafts} draft${session.drafts === 1 ? '' : 's'})` : ''}.`);
    lines.push('Send more products, or /done <link title> when finished. /cancel stops.');
    return lines.join('\n');
  }

  private async finishShopLink(ctx: BotContext, phone: string, session: ShopLinkSession, doneTitle?: string): Promise<string> {
    if (!session.productIds.length) {
      return 'No products yet for this Shop Link. Send product photos or a product list first, or /cancel to stop.';
    }
    const title = (doneTitle || session.title || 'Shop Link').trim();
    if (title.length < 2) return 'Give the Shop Link a name: /done Christmas Deals';
    if (title.length > 60) return 'Keep the Shop Link name under 60 characters.';
    try {
      const res = await this.api.createLink(phone, { title, productIds: session.productIds });
      this.sessions.delete(phone);
      const lines = [
        `✅ *Shop Link created: ${res.link.title}*`,
        res.link.url,
        `${res.products} product(s) included.`,
      ];
      if (res.draftsInLink > 0) {
        lines.push(`${res.draftsInLink} draft(s) are hidden until you publish them with /publish <product>.`);
      }
      lines.push('Share this link with your customers.');
      return lines.join('\n');
    } catch (error) {
      // Keep the session so the owner can fix the title and try /done again.
      return this.errorReply(error, ctx);
    }
  }

  private async createQuickLink(ctx: BotContext, phone: string, title: string): Promise<string> {
    try {
      const res = await this.api.createLink(phone, { title });
      const lines = [`✅ *Shop Link created: ${res.link.title}*`, res.link.url, `${res.products} product(s) included.`];
      if (res.draftsInLink > 0) lines.push(`${res.draftsInLink} draft(s) are hidden until you publish them.`);
      return lines.join('\n');
    } catch (error) {
      return this.errorReply(error, ctx);
    }
  }

  private async linksReply(phone: string): Promise<string> {
    const res = await this.api.listLinks(phone);
    const lines = [
      `🔗 *Your links*`,
      '',
      '🏪 *Space Link*',
      `${res.spaceLink.activeProducts} live · ${res.spaceLink.draftProducts} draft${res.spaceLink.draftProducts === 1 ? '' : 's'}`,
      res.spaceLink.url,
      '',
    ];
    if (res.links.length) {
      lines.push(`🛍️ *Shop Links* (${res.links.length})`);
      res.links.forEach((link, i) => {
        lines.push('', `${i + 1}. *${link.title}* · ${link.active ? 'Open' : 'Paused'}`);
        lines.push(`   ${link.productCount} product${link.productCount === 1 ? '' : 's'}`);
        lines.push(`   ${link.url}`);
      });
    } else {
      lines.push('No Shop Links yet. Use /create shop link to make one.');
    }
    return lines.join('\n');
  }

  private async spaceReply(ctx: BotContext): Promise<string> {
    const res = await this.api.listLinks(ctx.account.phone);
    return [
      `🔗 *Space Link*`,
      `_${ctx.account.businessName}_`,
      '',
      res.spaceLink.url,
      '',
      `• Live products: *${res.spaceLink.activeProducts}*`,
      `• Drafts: *${res.spaceLink.draftProducts}*`,
      ...(res.spaceLink.draftProducts ? ['', 'Drafts stay hidden until you publish them.'] : []),
    ].join('\n');
  }

  private async setLinkActive(ctx: BotContext, phone: string, arg: string, active: boolean): Promise<string> {
    if (!arg) return active ? 'Use: /resume link <title>. Example: /resume link Christmas' : 'Use: /pause link <title>. Example: /pause link Christmas';
    const list = await this.api.listLinks(phone);
    const q = arg.toLowerCase();
    const exact = list.links.filter((l) => l.title.toLowerCase() === q);
    const matches = exact.length ? exact : list.links.filter((l) => l.title.toLowerCase().includes(q));
    if (!matches.length) return `No Shop Link matches “${arg}”. Send /links to see your Shop Links.`;
    if (matches.length > 1) return `More than one Shop Link matches:\n${matches.map((l) => `• ${l.title}`).join('\n')}\nSend the full title.`;
    const link = matches[0];
    if (link.active === active) return active ? `*${link.title}* is already open.` : `*${link.title}* is already paused.`;
    try {
      const res = await this.api.updateLink(phone, link.id, { active });
      const updated = res.link ?? link;
      return active
        ? `▶️ Resumed *${updated.title}*:\n${updated.url}`
        : `⏸️ Paused *${updated.title}*. Customers cannot open it until you resume it with /resume link ${updated.title}.`;
    } catch (error) {
      return this.errorReply(error, ctx);
    }
  }

  // ---- Invoices ----

  private invoicePrompt(): string {
    return [
      '🧾 *Create invoice link*',
      '',
      'Send the invoice details in one message:',
      'Tunde Adeyemi | Rice 50kg | 45000 | 2026-12-31',
      '',
      '• Customer name and due date are optional.',
      '• Tunde Adeyemi | 45000',
      '• 45000 (the customer fills their name on the link)',
      '',
      'The invoice is created as *unpaid*. The link lets your customer fill in their contact and delivery details.',
      'Send /cancel to stop.',
    ].join('\n');
  }

  private async createInvoiceFromText(ctx: BotContext, phone: string, raw: string): Promise<string> {
    const parsed = parseInvoiceInput(raw);
    if (!parsed.ok) {
      return `⚠️ ${parsed.error}\nExample: Tunde Adeyemi | Rice 50kg | 45000 | 2026-12-31`;
    }
    const inv = parsed.invoice;
    try {
      const res = await this.api.createInvoice(phone, {
        customerName: inv.customerName,
        itemName: inv.itemName,
        amount: inv.amount,
        dueDate: inv.dueDate,
      });
      this.sessions.delete(phone);
      return [
        `🧾 *Invoice ${res.invoice.invoiceNumber} created*`,
        `Customer: ${res.invoice.customer}`,
        `Item: ${inv.itemName}${inv.amount !== res.invoice.total ? ` (${naira(inv.amount)})` : ''}`,
        `Amount: ${naira(res.invoice.total)}`,
        `Status: Unpaid`,
        ...(inv.dueDate ? [`Due: ${inv.dueDate}`] : []),
        '',
        'Send this link to your customer:',
        res.link,
        '',
        'They can open it to fill in their details. The invoice stays unpaid until you record payment with /paid.',
      ].join('\n');
    } catch (error) {
      // Keep the session open so the owner can retry after fixing the details.
      return this.errorReply(error, ctx);
    }
  }

  private async paidCommand(phone: string, arg: string): Promise<string> {
    if (!arg) return 'Use: /paid INV-1001 [bank|cash|card|ussd]. Example: /paid INV-1001 bank';
    const tokens = arg.split(/\s+/);
    const ref = tokens[0];
    const rest = tokens.slice(1).join(' ').toLowerCase();
    let method: 'Bank transfer' | 'Cash' | 'Card' | 'USSD' = 'Bank transfer';
    if (rest.includes('cash')) method = 'Cash';
    else if (rest.includes('card')) method = 'Card';
    else if (rest.includes('ussd')) method = 'USSD';
    else if (rest.includes('bank') || rest.includes('transfer') || rest === '') method = 'Bank transfer';
    else return 'Unknown payment method. Use bank, cash, card or ussd. Example: /paid INV-1001 cash';

    const found = await this.findInvoice(phone, ref);
    if ('error' in found) return found.error;
    const inv = found.invoice;
    if (inv.status === 'Paid') return `✅ Invoice ${inv.invoiceNumber} is already paid.`;
    if (inv.status === 'Cancelled') return `Invoice ${inv.invoiceNumber} was cancelled. It cannot be marked paid.`;
    const res = await this.api.markPaid(phone, inv.id, method);
    return `✅ Invoice *${res.invoice.invoiceNumber}* marked paid (${method}) — ${naira(res.invoice.total)}.`;
  }

  private async emailNewProduct(phone: string, ctx: BotContext, arg: string): Promise<string> {
    const list = await this.api.listProducts(phone);
    const active = list.products.filter((p) => p.active);
    if (!active.length) return 'No live products yet. Send a product photo first, then send /email new product.';
    let product = active[0];
    if (arg) {
      const matches = this.findProducts(active, arg);
      if (!matches.length) return `No live product matches “${arg}”.`;
      if (matches.length > 1) return this.multipleProductsReply(matches);
      product = matches[0];
    }
    const res = await this.api.sendEmail(phone, { kind: 'product-update', productId: product.id });
    if (res.recipientCount === 0) return 'No customers have an email address yet. Add emails to your customers first.';
    return [`📧 *New product email: ${product.name}*`, `Customers: ${res.recipientCount}`, this.emailDeliveryText(res)].join('\n');
  }

  private async emailInvoiceCommand(phone: string, ctx: BotContext, arg: string, kind: 'invoice' | 'reminder'): Promise<string> {
    if (!arg) return kind === 'invoice' ? 'Use: /email invoice INV-1001' : 'Use: /email reminder INV-1001';
    const found = await this.findInvoice(phone, arg.split(/\s+/)[0]);
    if ('error' in found) return found.error;
    const inv = found.invoice;
    if (inv.status === 'Cancelled') return `Invoice ${inv.invoiceNumber} was cancelled.`;
    const res = await this.api.sendEmail(phone, { kind, orderId: inv.id });
    const label = kind === 'invoice' ? 'Invoice email' : 'Payment reminder';
    return [`📧 *${label}: ${inv.invoiceNumber}*`, `Customer: ${inv.customer}`, this.emailDeliveryText(res)].join('\n');
  }

  private emailDeliveryText(res: EmailResponse): string {
    if (!res.configured) {
      return 'Resend is not connected (RESEND_API_KEY is missing), so the message(s) are saved in “Messages sent” only.';
    }
    if (res.delivered >= res.recipientCount && res.recipientCount > 0) return `Resend delivered ${res.delivered} email(s).`;
    if (res.delivered > 0) return `Resend delivered ${res.delivered} of ${res.recipientCount} email(s). Check the rest in Messages sent.`;
    return 'Resend is connected, but the send failed. The message(s) are saved in “Messages sent”. Check the website logs.';
  }

  private newProductEmailLine(emails: DeliveryLike): string {
    if (emails.configured && emails.delivered > 0) return `📧 Emailed ${emails.delivered} customer(s) about the new product.`;
    return `📧 ${emails.count} email(s) saved in “Messages sent” (email delivery is not connected).`;
  }

  // ---- Helpers ----

  private menuReply(businessName?: string, extra?: string, section?: string): BotReply {
    const rawSection = (section ?? '').trim().toLowerCase();
    const key = rawSection ? (MENU_ALIASES[rawSection] ?? rawSection) : '';
    if (key && MENU_SECTIONS[key]) {
      const sec = MENU_SECTIONS[key];
      const rows: BotReplyListRow[] = sec.items.map((item) => ({
        id: commandId(item.command),
        title: clip(item.command, 24),
        description: clip(item.description, 72),
      }));
      const text = [
        `${SECTION_ICONS[key]} *${sec.title}*`,
        '',
        'Pick a command below, or type it.',
        ...(extra?.trim() ? ['', extra.trim()] : []),
      ].join('\n');
      return {
        text,
        logo: true,
        list: {
          buttonText: 'Choose a command',
          title: clip(sec.title, 24),
          sections: [
            { title: clip(sec.title, 24), rows },
            { title: 'Navigation', rows: [{ id: '/menu', title: 'Main menu', description: 'Back to all sections' }] },
          ],
        },
      };
    }

    let note = extra?.trim() ?? '';
    if (rawSection) {
      note = `Unknown menu section “${section}”. Pick a section below.${note ? `\n${note}` : ''}`;
    }
    const rows: BotReplyListRow[] = Object.keys(MENU_SECTIONS).map((k) => ({
      id: `/menu ${k}`,
      title: clip(`${SECTION_ICONS[k]} ${SECTION_SHORT[k] ?? MENU_SECTIONS[k].title.replace(/ commands$/i, '')}`, 24),
      description: SECTION_DESCRIPTIONS[k] ?? '',
    }));
    rows.push(
      { id: '/products', title: '📦 Product list', description: 'See live products, drafts and stock' },
      { id: '/links', title: '🔗 My links', description: 'See your Space Link and Shop Links' },
    );
    const text = [
      `🛍️ *KashVero Assistant*`,
      ...(businessName ? [`_${businessName}_`] : []),
      '',
      note || 'What do you want to do? Open the menu below, or type a command.',
    ].join('\n');
    return {
      text,
      logo: true,
      list: {
        buttonText: 'Open menu',
        title: 'Main menu',
        sections: [{ title: 'KashVero menu', rows }],
      },
    };
  }

  private findProducts(products: BotProductSummary[], query: string): BotProductSummary[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const exact = products.filter((p) => p.name.toLowerCase() === q);
    if (exact.length) return exact;
    return products.filter((p) => p.name.toLowerCase().includes(q));
  }

  private resolveProduct(products: BotProductSummary[], query: string): ProductMatch {
    const matches = this.findProducts(products, query);
    if (!matches.length) {
      const hint = products.length ? ' Send /products to see your product names.' : ' Add a product first with a photo.';
      return { error: `No product matches “${query}”.${hint}` };
    }
    if (matches.length > 1) return { error: this.multipleProductsReply(matches) };
    return { product: matches[0] };
  }

  private multipleProductsReply(matches: BotProductSummary[]): string {
    return `More than one product matches:\n${matches.slice(0, 8).map((p) => `• ${p.name}`).join('\n')}\nSend the full product name.`;
  }

  private async findInvoice(
    phone: string,
    ref: string,
  ): Promise<{ invoice: BotInvoiceSummary } | { error: string }> {
    const clean = ref.trim();
    if (!clean) return { error: 'Send an invoice number, for example INV-1001.' };
    const res = await this.api.listInvoices(phone, 'all');
    const upper = clean.toUpperCase();
    const digits = clean.replace(/[^\d]/g, '');
    const found =
      res.invoices.find((inv) => inv.id === clean) ??
      res.invoices.find((inv) => inv.invoiceNumber.toUpperCase() === upper) ??
      (digits && /^(?:INV-?)?\d+$/i.test(clean) ? res.invoices.find((inv) => String(inv.number) === String(Number(digits))) : undefined);
    if (!found) return { error: `No invoice matches “${clean}”. Send /invoices to see your invoice numbers.` };
    return { invoice: found };
  }

  private errorReply(error: unknown, ctx?: BotContext): string {
    if (error instanceof ApiError) {
      if (error.upgradeRequired) {
        return `⚠️ ${error.message}\n\nTurn on the Email plan in your KashVero dashboard: ${ctx?.plan.upgradeUrl ?? 'Dashboard → Email plan'}`;
      }
      if (error.status === 403) return NOT_CONNECTED;
      return `⚠️ ${error.message}`;
    }
    this.logger.error({ err: error instanceof Error ? error.message : String(error) }, 'bot handler error');
    return 'Something went wrong on my side. Please try again in a moment.';
  }
}
