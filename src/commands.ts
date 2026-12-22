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
  | 'search'
  | 'images'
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
  { name: 'search', re: /^\/?(?:search|find)(?:\s+([\s\S]+))?$/i },
  { name: 'images', re: /^\/?(?:images?|photos?)(?:\s+([\s\S]+))?$/i },
  { name: 'products', re: /^\/?(?:products|catalog)$/i },
  { name: 'space', re: /^\/?space(?:[\s_-]+link)?$/i },
  { name: 'links', re: /^\/?(?:links|shop[\s_-]+links)$/i },
  { name: 'invoice_legacy', re: /^\/?invoice(?:\s+([\s\S]+))?$/i },
  { name: 'help', re: /^\/?(?:menu|help|commands|start)(?:\s+([\s\S]+))?$/i },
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

export type MenuItem = { command: string; description: string };

export const MENU_ITEMS: MenuItem[] = [
  { command: '/menu', description: 'Show every command' },
  { command: '/menu products', description: 'Product commands only' },
  { command: '/menu finance', description: 'Sales, balance and money commands' },
  { command: '/menu invoices', description: 'Invoice and payment commands' },
  { command: '/menu links', description: 'Space Link and Shop Link commands' },
  { command: '/products', description: 'List products, drafts and stock' },
  { command: '/search <product>', description: 'Find a product by name or category' },
  { command: '/images [product]', description: 'Send product photos' },
  { command: '/stock <product>', description: 'Check stock, or set it with /stock rice 20' },
  { command: '/add product', description: 'Add a product from text' },
  { command: '/price <product> <price>', description: 'Change a product price' },
  { command: '/publish <product>', description: 'Publish a draft' },
  { command: '/draft <product>', description: 'Move a product to drafts' },
  { command: '/delete <product>', description: 'Delete a product' },
  { command: '/create shop link', description: 'Collect products and make a Shop Link' },
  { command: '/links', description: 'Show your Shop Links' },
  { command: '/space', description: 'Show your Space Link' },
  { command: '/pause link <title>', description: 'Pause a Shop Link' },
  { command: '/resume link <title>', description: 'Resume a paused Shop Link' },
  { command: '/create invoice link', description: 'Make an unpaid invoice link for a customer' },
  { command: '/invoices [unpaid|paid]', description: 'List invoices and links' },
  { command: '/owing', description: 'Unpaid invoices and customers who owe you' },
  { command: '/paid <invoice> [method]', description: 'Record a payment (bank, cash, card, ussd)' },
  { command: '/email new product', description: 'Email customers about a new product' },
  { command: '/email invoice <invoice>', description: 'Email an invoice with its link' },
  { command: '/email reminder <invoice>', description: 'Email a payment reminder' },
  { command: '/sales', description: 'Today’s orders and money received' },
  { command: '/balance', description: 'Available balance and pending payouts' },
];

export const MENU_SECTIONS: Record<string, { title: string; items: MenuItem[] }> = {
  products: {
    title: 'Product commands',
    items: [
      { command: '/products', description: 'List live products, drafts and stock' },
      { command: '/search <product>', description: 'Find a product by name, category or description' },
      { command: '/images [product]', description: 'Send product photos (all, or one product)' },
      { command: '/stock <product>', description: 'Check stock, or set it with /stock rice 20' },
      { command: '/add product', description: 'Add a product from text: Name | price | stock' },
      { command: '/price <product> <price>', description: 'Change a product price' },
      { command: '/publish <product>', description: 'Publish a draft to your Space Link' },
      { command: '/draft <product>', description: 'Move a product to drafts' },
      { command: '/delete <product>', description: 'Delete a product' },
      { command: '/email new product', description: 'Email customers about a new product' },
    ],
  },
  finance: {
    title: 'Finance commands',
    items: [
      { command: '/sales', description: 'Today’s orders and money received' },
      { command: '/balance', description: 'Available balance and pending payouts' },
      { command: '/owing', description: 'Unpaid invoices and customers who owe you' },
      { command: '/paid <invoice> [method]', description: 'Record a payment (bank, cash, card, ussd)' },
    ],
  },
  invoices: {
    title: 'Invoice commands',
    items: [
      { command: '/create invoice link', description: 'Make an unpaid invoice link for a customer' },
      { command: '/invoices [unpaid|paid]', description: 'List invoices and their links' },
      { command: '/owing', description: 'Unpaid invoices and customers who owe you' },
      { command: '/paid <invoice> [method]', description: 'Record a payment (bank, cash, card, ussd)' },
      { command: '/email invoice <invoice>', description: 'Email an invoice with its link' },
      { command: '/email reminder <invoice>', description: 'Email a payment reminder' },
    ],
  },
  links: {
    title: 'Link commands',
    items: [
      { command: '/space', description: 'Show your Space Link' },
      { command: '/links', description: 'Show all your Shop Links' },
      { command: '/create shop link', description: 'Collect products and make a Shop Link' },
      { command: '/pause link <title>', description: 'Pause a Shop Link' },
      { command: '/resume link <title>', description: 'Resume a paused Shop Link' },
    ],
  },
};

export const MENU_ALIASES: Record<string, string> = {
  product: 'products',
  catalog: 'products',
  item: 'products',
  items: 'products',
  money: 'finance',
  sales: 'finance',
  balance: 'finance',
  invoice: 'invoices',
  owing: 'invoices',
  payment: 'invoices',
  payments: 'invoices',
  link: 'links',
  shop: 'links',
  space: 'links',
};
