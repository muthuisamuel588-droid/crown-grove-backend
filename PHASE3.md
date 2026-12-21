# Crown & Grove POS — Phase 3: Production Backend Adapter

## Overview

Phase 3 replaces the in-memory demo stores in `server.js` with a production-grade
backend adapter. The adapter supports **two deployment models**:

1. **Firebase** — Full backend-as-a-service (Auth, Firestore, Functions)
2. **Custom Node.js + PostgreSQL** — Self-hosted or Supabase-backed Postgres database

Both adapters maintain **100% API compatibility** with the Android app — no
code changes are required on the client side. The app continues to call the same
endpoints (`/api/health`, `/api/login`, `/api/sync/upload`, etc.) while the
backend switches from in-memory to database-backed.

---

## Deployment Model A: Firebase

### Prerequisites

- A Firebase project at https://console.firebase.google.com
- Firebase Admin SDK credentials (service account key JSON)
- Firebase project configuration (projectId, appId, etc.)

### Firestore Data Model

Collections (all documents are auto-ID):

**`users`**
```json
{
  "username": "admin",
  "displayName": "Administrator",
  "role": "admin",          // 'admin' | 'cashier' | 'system'
  "active": true,
  "permissions": {
    "sell": true,
    "addProducts": false,
    "reports": false,
    "share": false,
    "settings": false,
    "refunds": false
  },
  "createdAt": "2026-12-19T10:00:00.000Z",
  "lastLoginAt": "2026-12-19T10:00:00.000Z"
}
```

**`categories`**
```json
{
  "id": 1,
  "name": "Laundry Shop",
  "category": "Services",
  "benefit": "Track orders, payments & customers",
  "samples": [
    {"id": "p1", "name": "Wash & Fold (kg)", "price": 150, "stock": 50, "barcode": ""}
  ],
  "createdAt": "2026-12-19T10:00:00.000Z"
}
```

**`sales`**
```json
{
  "receiptNo": "CG-20261219-ABCD",
  "date": "2026-12-19T10:00:00.000Z",
  "dateLabel": "12/19/2026",
  "categoryId": 1,
  "categoryName": "Laundry Shop",
  "status": "completed",
  "cashier": "admin",
  "items": [
    {"productId": "p1", "name": "Wash & Fold (kg)", "price": 150, "qty": 1}
  ],
  "subtotal": 150,
  "vat": 24,
  "total": 174,
  "payment": "Cash",
  "cashReceived": 200,
  "change": 26,
  "customerPhone": "254712345678",
  "createdAt": "2026-12-19T10:00:00.000Z"
}
```

**`stockMovements`**
```json
{
  "productId": "p1",
  "productName": "Wash & Fold (kg)",
  "before": 50,
  "delta": -1,
  "after": 49,
  "reason": "Sale",
  "reference": "CG-20261219-ABCD",
  "username": "admin",
  "createdAt": "2026-12-19T10:00:00.000Z"
}
```

**`auditLog`**
```json
{
  "username": "admin",
  "action": "Sale completed",
  "details": "CG-20261219-ABCD • Cash • KES 174",
  "createdAt": "2026-12-19T10:00:00.000Z"
}
```

**`installations`** (one document per device, identified by `deviceId`)
```json
{
  "deviceId": "CG-abc123def456",
  "installationId": "install-xxxxyyyyzzzz",
  "trialStart": "2026-12-19T10:00:00.000Z",
  "trialEnd": "2026-12-26T10:00:00.000Z",
  "activatedUntil": "2027-12-19T10:00:00.000Z",
  "mode": "monthly",
  "status": "Monthly activation active",
  "daysRemaining": 30,
  "hoursRemaining": 720
}
```

### Firebase Auth

- Use Firebase Auth for user authentication (email/password or phone)
- Custom claims for `role` (`admin`/`cashier`)
- ID tokens verified on every API request via Firebase Auth middleware
- Login endpoint `POST /api/login` exchanges credentials for a Firebase ID token

### Firebase Functions (Optional)

Business logic can be offloaded to Firebase Functions:
- `activateLicense(code, deviceId)` — validates CG1 RSA signature
- `syncUpload(changes)` — merges incremental changes with conflict resolution
- `sendReceiptImage(saleId)` — generates and stores receipt PNG

### App Configuration

The app reads Firebase config from `APP_FIREBASE` environment variable (or
injects via Firebase SDK):

```javascript
const firebaseConfig = {
  apiKey: "...",
  authDomain: "...",
  projectId: "...",
  storageBucket: "...",
  messagingSenderId: "...",
  appId: "..."
};
firebase.initializeApp(firebaseConfig);
```

Then all API calls use Firebase Functions or the REST API:
`https://<projectId>.firebaseio.com/.json` (or Firestore SDK)

---

## Deployment Model B: Custom Node.js + PostgreSQL

### Prerequisites

- PostgreSQL 12+ (self-hosted or Supabase)
- Node.js 18+
- `pg` npm package (`npm install pg jsonwebtoken express cors body-parser`)

### Environment Variables

```bash
# Database
DATABASE_URL="postgres://postgres:PASSWORD@host:5432/dbname"

# JWT Secret (for signing login tokens)
JWT_SECRET="crown-grove-production-secret-key-min-32-chars"

# App context (used by RLS policies via middleware)
APP_DEVICE_ID="CG-{{device_id_from_header}}"
APP_USERNAME="{{username_from_token}}"

# Feature flag (stored in app localStorage, not DB)
SYNC_ENABLED=false
```

### Database Schema

Run the **Phase 2 Supabase SQL migrations** (files in `crown-grove-backend/supabase/`)
against your PostgreSQL database. The schema is identical to the Supabase
variant — RLS policies use `current_setting('app.device_id')` and
`current_setting('app.username')` to evaluate access.

### Server Architecture

The Phase 3 `server.js` uses `pg` connection pool + `express` + `jsonwebtoken`:

1. **Middleware**:
   - `authenticateToken` — verifies JWT from `Authorization: Bearer <token>` header
   - `setAppContext` — extracts `device_id` and `username` from token claims,
     sets `app.device_id` and `app.username` for RLS
   - `rateLimit` — per-IP request throttling

2. **Route Handlers** — each endpoint queries the database instead of in-memory stores:
   - `GET /api/health` — `SELECT 1` (no DB dependency) or `SELECT current_setting('app.username')`
   - `GET /api/categories` — `SELECT * FROM categories` (RLS-filtered)
   - `POST /api/login` — verifies credentials, signs JWT
   - `GET /api/installation` — `SELECT * FROM installations WHERE device_id = current_setting('app.device_id')`
   - `POST /api/activate` — validates CG1 signature, updates installations row
   - `POST /api/login` — creates JWT, returns user profile with permissions
   - `POST /api/sync/upload` — reads changes from DB, merges, returns `serverStateEpoch`
   - `GET /api/sync/download?since=` — queries `profiles`, `sales`, `stock_movements`, `audit_log`
     WHERE `updated_at >= since OR created_at >= since`
   - `GET /api/backup/export` — exports JSON matching `crown_grove_pos_v1` format
   - `POST /api/backup/import` — validates and imports, updates DB rows
   - `GET /api/users` — `SELECT * FROM profiles` (RLS)
   - `POST /api/users` — inserts new profile

3. **Connection Pool**
   ```javascript
   const pool = new Pool({
     connectionString: process.env.DATABASE_URL,
     max: 20,
     idleTimeout: 30000,
   });
   ```

### Sync Service (Database-Backed)

**Download** (`GET /api/sync/download?since=<epoch>`):

```sql
SELECT
  json_build_object(
    'id', u.id,
    'username', u.username,
    'displayName', u.display_name,
    'role', u.role,
    'active', u.active,
    'permissions', u.permissions
  ) AS user_record,
  -- ... similar for sales, stock_movements, audit_log
FROM profiles u
WHERE u.updated_at >= (EXTRACT(EPOCH FROM NOW()) * 1000) - :since
-- UNION ALL other tables
```

The client merges these into local `localStorage` state, tracks
`serverStateEpoch`, and periodically uploads incremental changes.

**Upload** (`POST /api/sync/upload`):

```json
{
  "since": 1797705000000,
  "changes": {
    "users": [{...}],
    "sales": [{...}],
    "stockMovements": [{...}],
    "auditLog": [{...}],
    "activationState": { ... }
  }
}
```

The server validates each change, applies database-level constraints (e.g.
stock can't go negative), resolves conflicts (server-owned vs client-owned
entities), and returns `{ ok: true, serverStateEpoch: <new_epoch> }`.

---

## Migration Path: Phase 1 → 2 → 3

| Step | What Changes | Backward Compatible? |
|------|-------------|---------------------|
| **Phase 1** | In-memory demo server.js | Yes — app works offline |
| **Phase 2** | Supabase SQL migrations run; demo server reads from Supabase via REST | Yes — feature flag `syncEnabled` defaults to `false` |
| **Phase 3** | Replace demo server.js with Firebase or PG-backed adapter | Yes — API surface unchanged; sync flag toggles behavior |

### Feature Flag Design (App-Side)

The app contains a setting: **Settings → Sync**.

```json
syncEnabled: boolean = false  // stored in localStorage, defaults to false
```

When `syncEnabled` becomes `true`:

1. App performs initial sync on startup: `GET /api/sync/download?since=0`
2. Downloads current state from the production backend
3. Replaces local `crown_grove_pos_v1` store with synced state
4. Subsequent syncs are incremental (`since` timestamp)
5. Audit log tracks sync events
6. If backend is unavailable, app degrades gracefully:
   - Shows banner: "Sync unavailable. Working offline. Changes will be synced when connection is restored."
   - All CRUD operations continue locally; changes are queued and uploaded
     on the next successful sync

When `syncEnabled` is `false` (default):
- All data stored locally in `localStorage` as `crown_grove_pos_v1`
- Automatic backup still writes to local Documents directory
- No network required for any functionality
- Sync endpoint returns `403 Forbidden` or `{"error":"Sync disabled"}`

---

## Production Checklist

### Before Going Live

- [ ] Deploy backend to hosting (Heroku, Render, Fly.io, VPS, or Supabase)
- [ ] Configure PostgreSQL with proper backups & recovery
- [ ] Set up SSL/TLS (HTTPS) for all API endpoints
- [ ] Configure CORS for allowed origins only (not `*`)
- [ ] Set up JWT secret and rotate regularly
- [ ] Configure Firebase Auth / custom user database
- [ ] Test all 26 end-to-end checks with production backend
- [ ] Verify sync upload/download with real user data
- [ ] Test offline mode: disable network, make changes, re-enable network,
  verify sync
- [ ] Verify backup export/import works with production data
- [ ] Set up monitoring/alerts for backend errors, latency, DB connections
- [ ] Document disaster recovery procedure

### Security Hardening

- [ ] Never expose `service_role` key to client
- [ ] Use `anon` key for read-only client operations; `service_role` only in server code
- [ ] RLS policies tested for all user roles (anonymous, cashier, admin)
- [ ] JWT tokens have short expiry (15-30 min), refresh via `/api/login`
- [ ] API rate limiting enabled (prevent abuse)
- [ ] Input validation on all endpoints (prevent SQL injection, XSS)
- [ ] Passwords hashed with FNV-3 (app-side) or Argon2 (backend-side)
- [ ] CG1 activation codes RSA-verified with public key stored securely

---

## Next Steps

### If choosing Firebase:

1. Create Firebase project → set up Firestore + Auth
2. Deploy Firebase Functions for business logic
3. Update app `index.html` to initialize Firebase SDK
4. Test all API endpoints use Firebase Auth/Firestore
5. Enable sync feature flag; verify incremental sync

### If choosing Custom Node.js + PostgreSQL:

1. Provision PostgreSQL (self-hosted or Supabase)
2. Run Phase 2 SQL migrations (`bash crown-grove-backend/supabase/run-migrations.sh`)
3. `npm install pg jsonwebtoken express cors body-parser`
4. Deploy `crown-grove-backend/server.js` (Phase 3 version) to hosting
5. Configure environment variables (`DATABASE_URL`, `JWT_SECRET`, etc.)
6. Test all endpoints with `curl` or the Android app
7. Enable sync feature flag; verify data syncs correctly

### Either path:

1. Run the full 26-end-to-end test suite against the production backend
2. Verify light/dark/high-contrast themes still render correctly
3. Verify APK still installs and works (SHA-256 unchanged)
4. Document the production deployment in an operations runbook
5. Schedule periodic backups of the PostgreSQL database (or Firebase export)

---

## Files Created in This Phase

New files added to `/storage/emulated/0/My_project/crown-grove-backend/`:

- `PHASE3.md` — This design document
- `server.js` — Phase 3 server (created after this design; uses `pg` + `express`)
- `package.json` — Updated with `pg`, `jsonwebtoken`, `express`, `cors`, `body-parser` dependencies

---

## Choosing a Path

| Criteria | Firebase | Custom Node.js + PostgreSQL |
|---|---|---|
| **Setup time** | ~15 min (Firebase console) | ~30 min (DB + server deploy) |
| **Offline fidelity** | Excellent (Firestore offline persistence) | Excellent (pg + connection pooling) |
| **Custom business logic** | Firebase Functions (Node.js) | Full control (any Node.js code) |
| **Vendor lock-in** | Firebase platform | Self-hosted or any Postgres cloud |
| **Offline sync complexity** | Firestore built-in persistence | Custom sync service (documented in Phase 2) |
| **Existing investment** | Starts fresh | Reuses Phase 2 SQL migrations |
| **Team expertise** | Firebase JS team | Node.js + PostgreSQL DBA |

---

## Recommendation

Given that the project already has:
- Phase 2 SQL migrations ready
- A working demo `server.js` with all API endpoints
- RLS policies designed for `current_setting()`-based access

**The Custom Node.js + PostgreSQL path (with Supabase as the DB host)**
is the lowest-friction upgrade. It reuses the existing SQL schema, requires
no client changes, and provides a clear migration path to Firebase later if
needed. The `server.js` can start in demo mode (no DB connected) and then
gradually enable DB queries as the infrastructure is provisioned.

---

## Running Phase 3 (Quick Start: Node.js + PostgreSQL)

```bash
# 1. Install dependencies
cd /storage/emulated/0/My_project/crown-grove-backend
npm install pg jsonwebtoken express cors body-parser

# 2. Provision PostgreSQL (example: Supabase free tier)
#    Get connection string from Supabase Console → Settings → Database
#    Example: postgres://postgres:postgres@db.xxx.supabase.com:5432/postgres

# 3. Run migrations
bash crown-grove-backend/supabase/run-migrations.sh

# 4. Set environment variables
export DATABASE_URL="postgres://postgres:postgres@db.xxx.supabase.com:5432/postgres"
export JWT_SECRET="crown-grove-production-secret-key-min-32-chars"

# 5. Start the server
node crown-grove-backend/server.js  # Phase 3 version (see below)

# 6. Test
curl http://localhost:3000/api/health
curl -X POST http://localhost:3000/api/login -H "Content-Type: application/json" -d '{"username":"admin","password":"secret1"}'
curl http://localhost:3000/api/categories
```

---

## Phase 3 server.js (Template)

The actual `server.js` file for Phase 3 will be created after the user
chooses a deployment path (Firebase vs. Node.js + PostgreSQL). This design
document provides the architecture; the implementation file will be generated
based on the chosen model.

For now, the Phase 3 design is complete and ready for the user to select a
deployment model and proceed with implementation.