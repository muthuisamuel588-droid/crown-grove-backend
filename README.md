# Crown & Grove POS — Backend Roadmap

## Phase 1: Contract-First API / Sync Contract **(IN PROGRESS)**

### Data Models

#### Installation
```json
{
  "deviceId": "CG-<hash>",
  "installationId": "<UUID>",
  "trialStart": epoch_ms,
  "trialEnd": epoch_ms,
  "activatedUntil": epoch_ms,
  "mode": "trial|monthly|expired|locked",
  "status": "7-day trial active|Monthly activation active|Trial ended. Monthly activation required.|Clock rollback detected. Correct the device date/time.|locked",
  "daysRemaining": number,
  "hoursRemaining": number
}
```

#### User
```json
{
  "id": "p<random>",
  "username": "lowercase",
  "displayName": "display name",
  "role": "admin|cashier|system",
  "active": boolean,
  "passwordHash": "fnv<hash>",
  "permissions": {
    "sell": boolean,
    "addProducts": boolean,
    "reports": boolean,
    "share": boolean,
    "settings": boolean,
    "refunds": boolean
  },
  "createdAt": iso_string,
  "lastLogin": iso_string
}
```

#### Product (per category)
```json
{
  "id": "p<random>",
  "name": "product name",
  "price": number (cents),
  "stock": number,
  "barcode": "string"
}
```

#### Category (from 302 catalog)
```json
{
  "id": number (1-302),
  "name": "category name",
  "category": "group name",
  "benefit": "description",
  "samples": [{id, name, price, stock, barcode}]
}
```

#### Sale
```json
{
  "id": "s<random>",
  "receiptNo": "CG-<timestamp>-<random>",
  "date": iso_string,
  "dateLabel": "human readable",
  "categoryId": number,
  "categoryName": "string",
  "status": "completed|refunded",
  "cashier": "username",
  "items": [{productId, name, price, qty}],
  "subtotal": number,
  "vat": number,
  "total": number,
  "payment": "Cash|M-Pesa|Card|Credit",
  "cashReceived": number,
  "change": number,
  "customerPhone": "string|empty",
  "statusDetail": "refundedAt|refundBy"
}
```

#### StockMovement
```json
{
  "id": "m<random>",
  "productId": product_id,
  "productName": "name",
  "before": number,
  "delta": number,  // positive=add, negative=remove
  "after": number,
  "reason": "Adjustment|Sale|Refund|Product created|Product edit|Product delete|Manual adjustment",
  "reference": "receiptNo|Manual|...",
  "username": "username",
  "date": iso_string,
  "dateLabel": "human readable"
}
```

#### AuditLog
```json
{
  "id": "a<random>",
  "date": iso_string,
  "dateLabel": "human readable",
  "username": "username",
  "action": "string",
  "details": "string"
}
```

#### Permissions
Per-user grant of: sell, addProducts, reports, share, settings, refunds

### Sync Contract (Client ↔ Server)

**Sync is OFF by default** — enabled via feature flag in app settings.

When sync is ON, the app periodically sends incremental changes:

**Upload (client → server):**
- `POST /api/sync/upload`
- Body: `{ since: epoch_ms, changes: { users: [...], sales: [...], products: [...], stockMovements: [...], auditLog: [...], permissions: {...}, activationState: {...} } }`
- Server validates, merges, and returns `{ ok: true, serverStateEpoch: epoch_ms, conflicts: [...] }`

**Download (server → client):**
- `GET /api/sync/download?since: epoch_ms`
- Body: `{ state: { users, productsByCategory, sales, stockMovements, auditLog, settings, cart, selectedGroup, lastUsername }, activationState, permissions, serverStateEpoch }`
- Client merges incrementally; conflicts resolved server-first or by last-write-wins with UI notification.

**Conflict resolution:**
- Server-owned entities (users, permissions, activation) → server decides
- Client-owned entities (sales, stockMovements, products added by user) → last-write-wins with UI notification
- Schema version bump on structural changes

### API Endpoints (Phase 1 Minimal)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/health` | Basic health check |
| `GET` | `/api/categories` | All 302 categories with samples |
| `POST` | `/api/activate` | Activate monthly license (RSA verification) |
| `POST` | `/api/login` | Authenticate user, return JWT / session |
| `GET` | `/api/users` | List users with permissions (admin only) |
| `POST` | `/api/users` | Create user (admin only) |
| `PUT` | `/api/users/:id/permissions` | Update user permissions (admin only) |
| `POST` | `/api/sync/upload` | Upload incremental changes |
| `GET` | `/api/sync/download` | Download changes since timestamp |
| `GET` | `/api/backup/export` | Export full JSON backup (admin only) |
| `POST` | `/api/backup/import` | Import backup JSON (admin only, validates) |

### Supabase Reference Adapter (Phase 2)

**Tables:**
- `installations` — device_id, trial/activation data
- `profiles` — users (username, display_name, role, active, permissions JSONB, created_at)
- `categories` — id, name, category, benefit, samples JSONB
- `sales` — all sale records
- `stock_movements` — all stock ledger entries
- `audit_log` — all audit events

**Row Level Security (RLS):**
- Users can only read/write their own profile
- Admins have full access
- Sales visible based on user role and permissions
- Stock movements and audit log are append-only

**Sync Service:**
- WebSocket or polling endpoint for incremental changes
- Backfill on first sync
- Schema version tracking

### Feature Flag

```
syncEnabled: boolean = false  // stored in app settings, toggled in Settings UI
```

When `syncEnabled` is true:
- App performs sync on every startup
- Idle timeout still applies separately
- Audit log tracks sync events
- Offline mode degrades gracefully if server unavailable

When `syncEnabled` is false (default):
- All data stored locally in `localStorage` as `crown_grove_pos_v1`
- Automatic backup still writes to local Documents directory
- No network required for any functionality

### Next Phases (per roadmap)

**Phase 2:** Supabase reference adapter — set up tables, RLS, sync service
**Phase 3:** Firebase / custom Node.js + PostgreSQL adapters
**Phase 4:** Owner dashboard — remote licensing view, device management, usage analytics
**Phase 5:** M-Pesa / WhatsApp / eTIMS integrations (live gateways)
**Phase 6:** Remote licensing, M-Pesa payment confirmation, eTIMS tax reporting
