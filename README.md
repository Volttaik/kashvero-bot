# KashVero WhatsApp Bot

The KashVero personal assistant for shop owners. It runs on WhatsApp through [Baileys](https://github.com/WhiskeySockets/Baileys) and manages the shop through the KashVero website API.

The bot does **not** open the database directly and needs no database or R2 credentials. The KashVero website owns the shared Turso database and Cloudflare R2 image storage. The bot calls secured `/api/bot/*` and `/api/bot/runtime/*` endpoints on the website. Both sides use the same Turso data: owners, shops, products, bot runtime, messages and emails.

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
Owner's WhatsApp  ⇄  Baileys bot process  ⇄  KashVero website API  ⇄  Turso database
                            │                        │
                            │                        ├─ /api/whatsapp/verify
                            │                        ├─ /api/bot/context
                            │                        ├─ /api/bot/products
                            │                        ├─ /api/bot/links
                            │                        ├─ /api/bot/invoices
                            │                        ├─ /api/bot/emails
                            │                        └─ /api/bot/runtime/*  (heartbeat, commands, log)
                            │
                            └─ polls console commands and reports QR / pairing / status
```

- Every bot API request needs `Authorization: Bearer <KASHERVO_WHATSAPP_API_KEY>`.
- Every bot request also sends the sender's WhatsApp number. The website checks that the number has a verified connection and that the owner has not disconnected it.
- If the owner disconnects WhatsApp in KashVero, the bot stops serving that number immediately.
- Incoming photos are downloaded from WhatsApp, resized to JPEG, and sent as small data URLs to the website. The website uploads them to Cloudflare R2 and saves only the image URL with the product.
- Guided flows (`/create shop link`, `/create invoice link`) are kept in memory for 30 minutes. They reset if the bot restarts; the owner can simply start the command again.
- The bot checks messages from direct chats only. It ignores groups, broadcasts and its own messages.

## Bot console and login control

The website has a password-protected console at `/bot` → `/bot/console`. Only the bot operator needs this password (`BOT_ADMIN_PASSWORD` on the website; the bot never needs it).

- **QR login:** Open Overview in the console and scan the live QR code with **WhatsApp → Linked devices → Link a device**. The QR refreshes on its own.
- **Phone pairing:** Switch to phone pairing, enter the bot phone's number in international format, and approve the pairing code in WhatsApp. No terminal access is needed.
- **Live control:** The bot sends a heartbeat to `/api/bot/runtime/heartbeat` every `BOT_HEARTBEAT_MS` (default 4s) and polls `/api/bot/runtime/commands` every `BOT_COMMAND_POLL_MS` (default 2s). The console treats the bot as online for 25s after the last heartbeat. Commands: `connect_qr`, `connect_pairing`, `logout`, `restart`, `send_message`.
- **Logs:** Inbound and outbound WhatsApp messages are posted to `/api/bot/runtime/log` and shown in the console message log. Customer emails are shown from the shared `sent_messages` table.
- **People:** The console lists verified shops and lets you disconnect one. Disconnecting revokes the connection immediately, so the bot stops serving that number.
- **What the bot reports:** status (`offline`, `starting`, `qr`, `pairing`, `connected`, `logged_out`, `replaced`, `error`), its WhatsApp number, QR or pairing code, and last error. It reconnects on its own and does not exit the process when WhatsApp logs it out or replaces the session.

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

   Optional: set `BOT_PAIRING_NUMBER=2348012345678` for automatic startup pairing, or use `/bot/console` to choose QR or phone login at any time. Heartbeat and poll intervals can be tuned with `BOT_HEARTBEAT_MS` and `BOT_COMMAND_POLL_MS`.

3. Start the website with `KASHERVO_WHATSAPP_NUMBER` and `KASHERVO_WHATSAPP_API_KEY` set.

4. Start the bot:

   ```bash
   npm run dev        # development with auto-restart
   # or
   npm run build && npm start
   ```

5. Open the website console at `/bot`, enter the console password, and connect the bot on Overview:
   - **QR code:** scan the QR with **WhatsApp → Linked devices → Link a device**.
   - **Phone number:** choose phone pairing, enter the bot phone number, then enter the pairing code in **WhatsApp → Linked devices → Link with phone number**.
   You can also scan the QR printed in the terminal. The login is saved in `AUTH_DIR`. Keep this folder private and persistent. Do not commit it.

6. In KashVero, open **WhatsApp → Connect WhatsApp**, choose the owner's number and tap **Create connection ID**. Send that ID to the bot's WhatsApp number from the owner's phone.

7. The bot verifies the connection and replies with a welcome message, the account links and the command menu.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `KASHERVO_API_URL` | Yes | Base URL of the KashVero website. Local: `http://localhost:3000`. Production: your deployed URL. |
| `KASHERVO_BOT_API_KEY` | Yes | Shared bot key. Must match `KASHERVO_WHATSAPP_API_KEY` on the website. |
| `AUTH_DIR` | No | Folder for Baileys login files. Default `./data/auth`. |
| `KASHERVO_WHATSAPP_NUMBER` | No | Bot number for logs only (international format). The console receives the real number when the bot connects. |
| `BOT_PAIRING_NUMBER` | No | Startup phone number for pairing-code login instead of QR, e.g. `2348012345678`. |
| `BOT_HEARTBEAT_MS` | No | Heartbeat interval in ms. Default `4000`; the console shows the bot offline after 25s. |
| `BOT_COMMAND_POLL_MS` | No | Console command poll interval in ms. Default `2000`. |
| `LOG_LEVEL` | No | Pino log level. Default `info`. |
| `PHOTO_MAX_SIZE` | No | Longest side of a product photo in pixels. Default `960`, max `1600`. |

Secrets live only in `.env` and on the website server. Never commit `.env`, the `data/` folder or the auth folder.

## Website environment needed

The bot itself needs the website's bot key. The website also needs:

- `KASHERVO_WHATSAPP_API_KEY` — the bot key shared with this bot (same value as `KASHERVO_BOT_API_KEY`).
- `KASHERVO_WHATSAPP_NUMBER` — optional fallback bot number; once the bot connects, the console shows its live number.
- `BOT_ADMIN_PASSWORD` — password for the `/bot` console. Required to open the bot manager.
- `BOT_ADMIN_SESSION_SECRET` — optional cookie signing secret for the console.
- `APP_URL` — public URL, used to make Shop Links, Space Links and invoice links in replies.
- `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` — the shared Turso database used by the website and indirectly by this bot through the API.
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` and optional `R2_PUBLIC_URL` — Cloudflare R2 image storage; the website uploads product photos here.
- `RESEND_API_KEY` and `RESEND_FROM` — needed for real email delivery with `/email new product`. Without them, email actions still work but messages are only saved in "Messages sent".
- `PAYSTACK_SECRET_KEY` — for the Email plan upgrade and online invoice payments in the dashboard.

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
| `POST` | `/api/bot/runtime/heartbeat` | Report bot status, WhatsApp number, QR, pairing code and last error. |
| `GET` | `/api/bot/runtime/commands` | Fetch the next pending console command. |
| `POST` | `/api/bot/runtime/commands/:id` | Mark a console command done or failed with a short result. |
| `POST` | `/api/bot/runtime/log` | Save an inbound or outbound WhatsApp message for the console log. |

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
- The bot only needs `KASHERVO_API_URL` and `KASHERVO_BOT_API_KEY`; do not copy the Turso token, R2 keys or `BOT_ADMIN_PASSWORD` into the bot repo.
- Set `APP_URL` on the website to the public HTTPS URL so links in replies are correct.
- Keep the website's `/api/bot/runtime/*` routes reachable over HTTPS; the bot sends heartbeats even while WhatsApp is disconnected.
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
