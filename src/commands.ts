/** Bot command matching. Slash commands are preferred; plain legacy aliases still work. */

export type CommandName =
  | 'help'
  | 'create_shop_link'
  | 'create_invoice_link'
  | 'email_new_product'
  | 'email_invoice'
  | 'email_reminder'
  | 'sales'
  | 'balance'
  | 'owing'
  | 'invoices'
  | 'products'
  | 'stock'
  | 'add_product'
  | 'price'
  | 'publish'
  | 'draft'
  | 'delete_product'
  | 'links'
  | 'space'
  | 'pause_link'
  | 'resume_link'
  | 'paid'
  | 'new_link'
  | 'invoice_legacy';

export type CommandMatch = { name: CommandName; arg: string };

type Pattern = { name: CommandName; re: RegExp };

// Longer, more specific commands come before shorter ones.
const PATTERNS: Pattern[] = [
  { name: 'create_shop_link', re: /^\/?create[\s_-]+shop[\s_-]+link(?:\s+([\s\S]+))?$/i },
  { name: 'create_invoice_link', re: /^\/?create[\s_-]+invoice[\s_-]+link(?:\s+([\s\S]+))?$/i },
  { name: 'email_new_product', re: /^\/?email[\s_-]+(?:new[\s_-]+)?products?(?:\s+([\s\S]+))?$/i },
  { name: 'email_invoice', re: /^\/?email[\s_-]+invoice(?:\s+([\s\S]+))?$/i },
  { name: 'email_reminder', re: /^\/?email[\s_-]+reminder(?:\s+([\s\S]+))?$/i },
  { name: 'new_link', re: /^\/?new[\s_-]+link(?:\s+([\s\S]+))?$/i },
  { name: 'pause_link', re: /^\/?pause[\s_-]+link(?:\s+([\s\S]+))?$/i },
  { name: 'resume_link', re: /^\/?resume[\s_-]+link(?:\s+([\s\S]+))?$/i },
  { name: 'delete_product', re: /^\/?delete(?:[\s_-]+product)?[\s_-]+([\s\S]+)$/i },
  { name: 'add_product', re: /^\/?(?:add(?:[\s_-]+product)?|new[\s_-]+product)(?:\s+([\s\S]+))?$/i },
  { name: 'paid', re: /^\/?(?:paid|mark[\s_-]+paid)(?:\s+([\s\S]+))?$/i },
  { name: 'stock', re: /^\/?stock(?:\s+([\s\S]+))?$/i },
  { name: 'price', re: /^\/?price(?:\s+([\s\S]+))?$/i },
  { name: 'publish', re: /^\/?publish(?:\s+([\s\S]+))?$/i },
  { name: 'draft', re: /^\/?(?:draft|unpublish)(?:\s+([\s\S]+))?$/i },
  { name: 'sales', re: /^\/?sales(?:\s+today)?$/i },
  { name: 'balance', re: /^\/?balance$/i },
  { name: 'owing', re: /^\/?owing(?:\s+now)?$/i },
  { name: 'invoices', re: /^\/?invoices(?:\s+(all|unpaid|paid))?$/i },
  { name: 'products', re: /^\/?(?:products|catalog)$/i },
  { name: 'space', re: /^\/?space(?:[\s_-]+link)?$/i },
  { name: 'links', re: /^\/?(?:links|shop[\s_-]+links)$/i },
  { name: 'invoice_legacy', re: /^\/?invoice(?:\s+([\s\S]+))?$/i },
  { name: 'help', re: /^\/?(?:menu|help|commands|start)$/i },
];

export function matchCommand(text: string): CommandMatch | null {
  const clean = text.trim();
  if (!clean) return null;
  for (const { name, re } of PATTERNS) {
    const found = re.exec(clean);
    if (found) return { name, arg: (found[1] ?? '').trim() };
  }
  return null;
}

export const MENU_ITEMS: { command: string; description: string }[] = [
  { command: '/menu', description: 'Show this list' },
  { command: '/create shop link', description: 'Collect products and make a Shop Link' },
  { command: '/create invoice link', description: 'Make an unpaid invoice link for a customer' },
  { command: '/products', description: 'List products, drafts and stock' },
  { command: '/stock <product>', description: 'Check stock, or set it with /stock rice 20' },
  { command: '/sales', description: 'Today’s orders and money received' },
  { command: '/owing', description: 'Unpaid invoices and customers who owe you' },
  { command: '/email new product', description: 'Email customers about a new product (Email plan)' },
  { command: '/balance', description: 'Your available balance' },
];
