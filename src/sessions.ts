/** Short-lived in-memory conversation state for guided flows (shop link, invoice link). */

export type ShopLinkSession = {
  kind: 'shop_link';
  title?: string;
  productIds: string[];
  drafts: number;
  createdAt: number;
};

export type InvoiceLinkSession = {
  kind: 'invoice_link';
  createdAt: number;
};

export type Session = ShopLinkSession | InvoiceLinkSession;

const SESSION_TTL_MS = 30 * 60 * 1000;

export class SessionStore {
  private readonly sessions = new Map<string, Session>();

  get(phone: string): Session | undefined {
    const session = this.sessions.get(phone);
    if (!session) return undefined;
    if (Date.now() - session.createdAt > SESSION_TTL_MS) {
      this.sessions.delete(phone);
      return undefined;
    }
    return session;
  }

  set(phone: string, session: Session): void {
    this.sessions.set(phone, session);
  }

  delete(phone: string): void {
    this.sessions.delete(phone);
  }

  clear(): void {
    this.sessions.clear();
  }
}
