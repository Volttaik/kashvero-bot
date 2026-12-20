# KashVero WhatsApp Bot

The KashVero personal assistant for shop owners. It runs on WhatsApp through [Baileys](https://github.com/WhiskeySockets/Baileys) and manages the shop through the KashVero website API.

The bot does **not** open the database directly. The KashVero website owns the database (local SQLite now; Postgres/Turso/D1 later). The bot calls secured `/api/bot/*` endpoints on the website. When you move the website to a live database, the bot needs no code change.

## What the bot can do

- Connect an owner with a connection ID from **KashVero → WhatsApp → Connect WhatsApp**. After verification it sends the command list.
- Add products from photos with captions such as `Golden Penny Rice 50kg - ₦45,000`, `Ankara fabric | 12000 | 5` or `Rice 50kg price 45000 stock 10`.
- Save photos without a clear name and price as drafts. Add details later with `/price` and `/publish`.
- Run the guided `/create shop link` flow. Send multiple photos, or a text list, then `/done <title>`. Unnamed photos go in as drafts and stay hidden until published.
- Manage links: `/links`, `/space`, `/pause link <title>`, `/resume link <title>`.
- Create unpaid invoice links with `/create invoice link`. The customer opens the link to fill in their details. The invoice stays unpaid until payment is recorded.
- Track invoices and money: `/invoices`, `/invoices unpaid`, `/owing`, `/paid INV-1001 bank|cash|card|ussd`, `/sales`, `/balance`.
- Manage products: `/products`, `/stock <product> [new stock]`, `/price <product> <price>`, `/publish <product>`, `/draft <product>`, `/delete <product>`.
- Email customers about a new product with `/email new product [product]`. This is part of the **Email plan** on KashVero. Email invoice and reminder commands also work on the plan.
- Keep legacy plain-text commands working: `sales today`, `balance`, `owing`, `stock rice`, `new link Christmas`, `invoice Tunde 20000`.

Send `/menu` inside WhatsApp to see the command list at any time.

## How it works

```
Owner's WhatsApp  ⇄  Baileys bot process  ⇄  KashVero website API (/api/bot/*)  ⇄  Database
                                                    │
                                                    ├─ /api/whatsapp/verify
                                                    ├─ /api/bot/context
                                                    ├─ /api/bot/products
                                                    ├─ /api/bot/links
                                                    ├─ /api/bot/invoices
                                                    └─ /api/bot/emails
```

- Every bot API request needs `Authorization: Bearer <KASHERVO_WHATSAPP_API_KEY>`.
- Every bot request also sends the sender's WhatsApp number. The website checks that the number has a verified connection and that the owner has not disconnected it.
- If the owner disconnects WhatsApp in KashVero, the bot stops serving that number immediately.
- Incoming photos are downloaded from WhatsApp, resized to JPEG, and sent as small data URLs to the website. The website compresses and stores them with the product.
- Guided flows (`/create shop link`, `/create invoice link`) are kept in memory for 30 minutes. They reset if the bot restarts; the owner can simply start the command again.
- The bot checks messages from direct chats only. It ignores groups, broadcasts and its own messages.

## Requirements

- Node.js 20 or newer (tested on Node 24)
- The KashVero website running locally or deployed
- A WhatsApp account for the bot number (a separate number is best)
- `KASHERVO_WHATSAPP_API_KEY` set on the website and the same value in `KASHERVO_BOT_API_KEY` here
- `KASHERVO_WHATSAPP_NUMBER` on the website set to the bot's number in international format
- `APP_URL` on the website set to its public URL so links in messages are correct

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env` and fill it in:

   ```env
   KASHERVO_API_URL=http://localhost:3000
   KASHERVO_BOT_API_KEY=the-same-value-as-KASHERVO_WHATSAPP_API_KEY-on-the-website
   AUTH_DIR=./data/auth
   LOG_LEVEL=info
   ```

   Optional: set `BOT_PAIRING_NUMBER=2348012345678` to log in with a pairing code instead of a QR code.

3. Start the website with `KASHERVO_WHATSAPP_NUMBER` and `KASHERVO_WHATSAPP_API_KEY` set.

4. Start the bot:

   ```bash
   npm run dev        # development with auto-restart
   # or
   npm run build && npm start
   ```

5. On first start, scan the QR code shown in the terminal:
   **WhatsApp → Linked devices → Link a device**. If you set `BOT_PAIRING_NUMBER`, enter the printed pairing code in **Link with phone number** instead.
   The login is saved in `AUTH_DIR`. Keep this folder private and persistent. Do not commit it.

6. In KashVero, open **WhatsApp → Connect WhatsApp**, choose the owner's number and tap **Create connection ID**. Send that ID to the bot's WhatsApp number from the owner's phone.

7. The bot verifies the connection and replies with a welcome message, the account links and the command menu.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `KASHERVO_API_URL` | Yes | Base URL of the KashVero website. Local: `http://localhost:3000`. Production: your deployed URL. |
| `KASHERVO_BOT_API_KEY` | Yes | Shared bot key. Must match `KASHERVO_WHATSAPP_API_KEY` on the website. |
| `AUTH_DIR` | No | Folder for Baileys login files. Default `./data/auth`. |
| `KASHERVO_WHATSAPP_NUMBER` | No | Bot number for logs only (international format). The dashboard gets the real number from the website env. |
| `BOT_PAIRING_NUMBER` | No | Phone number for pairing-code login instead of QR, e.g. `2348012345678`. |
| `LOG_LEVEL` | No | Pino log level. Default `info`. |
| `PHOTO_MAX_SIZE` | No | Longest side of a product photo in pixels. Default `960`, max `1600`. |

Secrets live only in `.env` and on the website server. Never commit `.env`, the `data/` folder or the auth folder.

## Website environment needed

The bot itself needs the website's bot key. The website also needs:

- `KASHERVO_WHATSAPP_NUMBER` — the WhatsApp number owners message after creating a connection ID.
- `KASHERVO_WHATSAPP_API_KEY` — the bot key shared with this bot.
- `APP_URL` — public URL, used to make Shop Links, Space Links and invoice links in replies.
- `RESEND_API_KEY` and `RESEND_FROM` — needed for real email delivery with `/email new product`. Without them, email actions still work but messages are only saved in "Messages sent".
- `PAYSTACK_SECRET_KEY` — for the Email plan upgrade and online invoice payments in the dashboard.
- Database variables: local uses `DATABASE_PATH`; production uses `DATABASE_URL` (Postgres) or `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`.

## Bot API endpoints used

All endpoints check the bot key and the verified sender phone. Phone numbers are sent as E.164, e.g. `+2348031234567`.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `POST` | `/api/whatsapp/verify` | Verify a connection ID and activate the owner's WhatsApp. |
| `GET` | `/api/bot/context?phone=...` | Account details, plan and shop summary (balance, sales today, unpaid invoices, low stock). |
| `GET` | `/api/bot/products?phone=...` | List product summaries. Optional `q`, `active=1|0`. |
| `POST` | `/api/bot/products` | Create a product from a photo or text. `draft: true` saves an inactive draft with a placeholder name. |
| `PATCH` | `/api/bot/products/:id` | Update name, price, stock, category, description, low stock, photo or active state. |
| `DELETE` | `/api/bot/products/:id` | Delete a product from the catalog and Shop Links. |
| `GET` | `/api/bot/links?phone=...` | Space Link and Shop Links with public URLs. |
| `POST` | `/api/bot/links` | Create a Shop Link from selected product IDs. Without `productIds` it uses every live product. |
| `PATCH` | `/api/bot/links/:id` | Pause, resume or remove a Shop Link. |
| `GET` | `/api/bot/invoices?phone=...&filter=all|unpaid|paid` | List invoices with public links. |
| `POST` | `/api/bot/invoices` | Create an unpaid invoice link (`customerName`, `itemName`, `amount`, optional `dueDate`). |
| `PATCH` | `/api/bot/invoices/:id` | Mark an invoice paid or cancel it. |
| `POST` | `/api/bot/emails` | Queue and send `product-update`, `invoice` or `reminder` emails. Requires the Email plan. Reports truthful delivery: `delivered` and `configured`. |

## Product caption formats

Photos are published immediately when the caption has a clear name and price:

- `Golden Penny Rice 50kg - ₦45,000`
- `Golden Penny Rice 50kg 45000`
- `Ankara fabric | 12000 | 5` (name, price, stock)
- `Name: Ankara | Price: 12000 | Stock: 5`
- `Rice 50kg price 45000 stock 10`

Stock is optional and defaults to `0`. Money accepts `45000`, `45,000`, `₦45,000`, `N45,000`, `NGN 45000` and `45k`.

Photos with no caption, or a caption without a clear price, are saved as drafts. Add a price with `/price <product> <price>` and publish with `/publish <product>`.

## Invoice link format

- `/create invoice link` then send `Tunde Adeyemi | Rice 50kg | 45000 | 2026-12-31`
- Or in one message: `/create invoice link Tunde Adeyemi | Rice 50kg | 45000`
- Customer name and due date are optional: `Tunde | 45000`, `45000`, `Tunde 20000`

The customer name is a placeholder until they submit the public invoice form. The invoice is `Unpaid` (`Due`) from creation. Record a payment with `/paid INV-1001 bank|cash|card|ussd`; the bot replies with a confirmation after updating.

## Deployment notes

- Run the bot as one long-lived Node process (VPS, Railway, Render worker, Docker, or a machine that stays on). It cannot run as a normal short serverless function because Baileys keeps a WebSocket open.
- Mount `AUTH_DIR` on persistent, private storage. Losing it logs the bot out; sharing it between two running processes causes a replacement conflict.
- Use one bot process per `AUTH_DIR`.
- Set `KASHERVO_API_URL` to your public HTTPS website URL and use the same bot key on both sides.
- Put `AUTH_DIR` and `.env` outside public web roots.
- WhatsApp may rate-limit new bot numbers. Use a real phone number for the bot and message it normally.

## Scripts

```bash
npm run dev        # run from TypeScript with watch mode
npm run build      # compile to dist/
npm start          # run compiled bot
npm run typecheck  # TypeScript check
npm test           # parser and command tests
```
