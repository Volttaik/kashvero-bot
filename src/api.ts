/** HTTP client for the KashVero website bot API. All database access goes through these calls. */

export class ApiError extends Error {
  status: number;
  upgradeRequired: boolean;

  constructor(message: string, status: number, upgradeRequired = false) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.upgradeRequired = upgradeRequired;
  }
}

export type BotAccount = {
  userId: string;
  ownerName: string;
  email: string;
  phone: string;
  businessName: string;
  businessPhone: string;
  industry?: string;
  spaceSlug?: string;
  spaceLink: string;
  shopLinks: { title: string; url: string }[];
};

export type VerifyResponse = {
  verified: true;
  account: BotAccount;
};

export type BotContext = {
  connected: true;
  account: BotAccount;
  plan: { emailActive: boolean; price: number; renewsAt: string | null; upgradeUrl: string };
  integrations: { emailDelivery: boolean; paystack: boolean };
  stats: {
    balance: number;
    salesToday: number;
    ordersToday: number;
    unpaidCount: number;
    unpaidTotal: number;
    overdueCount: number;
    owingCustomers: number;
    products: number;
    activeProducts: number;
    draftProducts: number;
    lowStock: number;
    outOfStock: number;
    links: number;
    activeLinks: number;
    customers: number;
    pendingWithdrawals: number;
    bankAccounts: number;
  };
  lowStockItems: { id: string; name: string; stock: number; lowStock: number }[];
};

export type BotProductSummary = {
  id: string;
  name: string;
  price: number;
  stock: number;
  group: string;
  active: boolean;
  draft: boolean;
  description: string;
  hasPhoto: boolean;
  photo?: string | null;
};

export type ProductListResponse = {
  products: BotProductSummary[];
  count: number;
  total: number;
  spaceLink: string;
};

export type ProductResponse = {
  product: BotProductSummary | null;
  draft?: boolean;
  spaceLink: string;
  emails?: { count: number; delivered: number; configured: boolean };
};

export type CreateProductInput = {
  name?: string;
  price?: number;
  stock?: number;
  group?: string;
  description?: string;
  photo?: string | null;
  draft?: boolean;
};

export type UpdateProductInput = Partial<CreateProductInput> & { active?: boolean; lowStock?: number };

export type BotLinkSummary = {
  id: string;
  title: string;
  slug: string;
  url: string;
  active: boolean;
  productCount: number;
  style: string;
  color: string;
  created: string;
};

export type LinkListResponse = {
  spaceLink: { slug: string; url: string; activeProducts: number; draftProducts: number };
  links: BotLinkSummary[];
};

export type CreateLinkInput = { title: string; productIds?: string[]; style?: string; color?: string };
export type CreateLinkResponse = { link: BotLinkSummary; draftsInLink: number; products: number };

export type BotInvoiceSummary = {
  id: string;
  number: number;
  invoiceNumber: string;
  status: 'Paid' | 'Due' | 'Overdue' | 'Cancelled';
  customer: string;
  total: number;
  credit: number;
  due: string | null;
  created: string;
  itemCount: number;
  participant: boolean;
  url: string;
  unpaid?: boolean;
};

export type InvoiceListResponse = { invoices: BotInvoiceSummary[]; count: number };
export type CreateInvoiceInput = {
  customerName?: string;
  itemName?: string;
  amount: number;
  dueDate?: string | null;
};
export type CreateInvoiceResponse = { invoice: BotInvoiceSummary; link: string };
export type InvoiceActionResponse = { ok: true; invoice: BotInvoiceSummary };

export type EmailKind = 'product-update' | 'invoice' | 'reminder';
export type SendEmailInput = { kind: EmailKind; productId?: string; orderId?: string };
export type EmailResponse = {
  ok: true;
  kind: EmailKind;
  recipientCount: number;
  delivered: number;
  configured: boolean;
  planEmailActive: boolean;
};

export type BotPresenceStatus =
  | 'starting'
  | 'qr'
  | 'pairing'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'logged_out'
  | 'error'
  | 'offline';

export type BotPresenceState = {
  status: BotPresenceStatus;
  phone: string | null;
  pushName: string | null;
  qr: string | null;
  qrUpdatedAt: string | null;
  pairingCode: string | null;
  pairingPhone: string | null;
  lastError: string | null;
  connectedAt: string | null;
};

export type BotControlCommandType = 'connect_qr' | 'connect_pairing' | 'logout' | 'restart' | 'send_message';

export type BotControlCommand = {
  id: string;
  type: BotControlCommandType;
  payload: Record<string, string>;
  status: string;
  result: string | null;
  created: string;
  completed: string | null;
};

export type BotMessageLogInput = {
  direction: 'in' | 'out';
  phone: string;
  name?: string | null;
  kind?: string;
  body: string;
  at?: string;
};

export class KashveroApi {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(options: { baseUrl: string; apiKey: string; timeoutMs?: number }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 25_000;
  }

  private async request<T>(
    path: string,
    options: { method?: string; body?: unknown; phone?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'network error';
      throw new ApiError(`Could not reach KashVero at ${this.baseUrl} (${reason}). Is the website running?`, 0);
    }
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; upgradeRequired?: boolean };
    if (!res.ok) {
      throw new ApiError(data.error || `KashVero request failed (${res.status})`, res.status, Boolean(data.upgradeRequired));
    }
    return data as T;
  }

  verify(connectionId: string, phone: string): Promise<VerifyResponse> {
    return this.request<VerifyResponse>('/api/whatsapp/verify', {
      method: 'POST',
      body: { connectionId, phone },
    });
  }

  context(phone: string): Promise<BotContext> {
    return this.request<BotContext>(`/api/bot/context?phone=${encodeURIComponent(phone)}`);
  }

  listProducts(phone: string, options: { q?: string; active?: boolean } = {}): Promise<ProductListResponse> {
    const params = new URLSearchParams({ phone });
    if (options.q) params.set('q', options.q);
    if (options.active !== undefined) params.set('active', options.active ? '1' : '0');
    return this.request<ProductListResponse>(`/api/bot/products?${params.toString()}`);
  }

  createProduct(phone: string, input: CreateProductInput): Promise<ProductResponse> {
    return this.request<ProductResponse>('/api/bot/products', {
      method: 'POST',
      body: { phone, ...input },
    });
  }

  updateProduct(phone: string, id: string, input: UpdateProductInput): Promise<ProductResponse> {
    return this.request<ProductResponse>(`/api/bot/products/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { phone, ...input },
    });
  }

  deleteProduct(phone: string, id: string): Promise<{ ok: true; id: string }> {
    return this.request(`/api/bot/products/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: { phone },
    });
  }

  listLinks(phone: string): Promise<LinkListResponse> {
    return this.request<LinkListResponse>(`/api/bot/links?phone=${encodeURIComponent(phone)}`);
  }

  createLink(phone: string, input: CreateLinkInput): Promise<CreateLinkResponse> {
    return this.request<CreateLinkResponse>('/api/bot/links', {
      method: 'POST',
      body: { phone, ...input },
    });
  }

  updateLink(
    phone: string,
    id: string,
    input: { active?: boolean; remove?: boolean },
  ): Promise<{ ok: true; link?: BotLinkSummary | null; removed?: boolean; id?: string }> {
    return this.request(`/api/bot/links/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { phone, ...input },
    });
  }

  listInvoices(phone: string, filter: 'all' | 'unpaid' | 'paid' = 'all'): Promise<InvoiceListResponse> {
    const params = new URLSearchParams({ phone, filter });
    return this.request<InvoiceListResponse>(`/api/bot/invoices?${params.toString()}`);
  }

  createInvoice(phone: string, input: CreateInvoiceInput): Promise<CreateInvoiceResponse> {
    return this.request<CreateInvoiceResponse>('/api/bot/invoices', {
      method: 'POST',
      body: { phone, ...input },
    });
  }

  markPaid(phone: string, id: string, method?: string): Promise<InvoiceActionResponse> {
    return this.request<InvoiceActionResponse>(`/api/bot/invoices/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { phone, action: 'mark-paid', method: method ?? 'Bank transfer' },
    });
  }

  cancelInvoice(phone: string, id: string): Promise<InvoiceActionResponse> {
    return this.request<InvoiceActionResponse>(`/api/bot/invoices/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { phone, action: 'cancel' },
    });
  }

  sendEmail(phone: string, input: SendEmailInput): Promise<EmailResponse> {
    return this.request<EmailResponse>('/api/bot/emails', {
      method: 'POST',
      body: { phone, ...input },
    });
  }

  /** Reports the bot's live WhatsApp connection state to the console. */
  heartbeat(state: BotPresenceState): Promise<{ ok: true; runtime: unknown }> {
    return this.request('/api/bot/runtime/heartbeat', { method: 'POST', body: state });
  }

  /** Reads the next operator command queued from the bot console. */
  async nextCommand(): Promise<BotControlCommand | null> {
    const data = await this.request<{ command: BotControlCommand | null }>('/api/bot/runtime/commands');
    return data.command ?? null;
  }

  /** Marks an operator command as done or failed. */
  completeCommand(id: string, ok: boolean, result: string): Promise<{ ok: true }> {
    return this.request(`/api/bot/runtime/commands/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: { ok, result },
    });
  }

  /** Adds an inbound or outbound WhatsApp message to the console log. */
  logMessage(input: BotMessageLogInput): Promise<{ ok: true; id: string }> {
    return this.request('/api/bot/runtime/log', { method: 'POST', body: input });
  }
}
