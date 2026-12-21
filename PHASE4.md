# Crown & Grove POS — Phase 4: Owner Dashboard

## Overview

Phase 4 adds the Owner Dashboard functionality to the Crown & Grove POS backend,
providing remote licensing management, device oversight, and usage analytics.

This phase is designed to be **backward-compatible** with both Phase 3 Modes A and B.
All new endpoints check for feature-flag status and degrade gracefully when the
backend is in Mode B (demo/in-memory).

---

## Feature Flag Design

The app contains an administrative setting (or backend-controlled flag):

```
ownerDashboardEnabled: boolean = false  // stored in app localStorage or served via /api/health
```

When `ownerDashboardEnabled` is `true`:

1. New dashboard endpoints become active (`GET /api/owner/dashboard`, etc.)
2. The `/api/health` endpoint reports `ownerDashboard: true`
3. Admin can toggle the flag via `POST /api/owner/toggle-flag`
4. All existing functionality continues uninterrupted

When `ownerDashboardEnabled` is `false` (default):
- Dashboard endpoints return `{ error: 'Feature disabled' }` or pre-canned stub data
- App UI hides dashboard menu items
- No performance impact on core POS operations

---

## API Endpoints (Phase 4)

### 1. `GET /api/health` — Extended

Returns feature flag status:

```json
{
  "status": "ok",
  "version": "1.6.1",
  "mode": "Mode A" | "Mode B",
  "sync": "feature-flag-offline-by-default",
  "ownerDashboard": false,      // newly added
  "syncEnabled": false          // app-side sync flag
}
```

---

### 2. `GET /api/owner/devices`

Lists all registered devices with their activation state.

**Mode A (DB-backed):** Queries `installations` table.

**Mode B (Demo):** Returns stub data.

```json
{
  "ok": true,
  "devices": [
    {
      "deviceId": "CG-abc123def456",
      "installationId": "install-xxxxyyyyzzzz",
      "mode": "trial" | "monthly" | "expired",
      "status": "7-day trial active" | "Monthly activation active" | "Trial ended...",
      "daysRemaining": 7,
      "hoursRemaining": 168,
      "lastSeen": "2026-12-19T10:00:00.000Z",
      "deviceType": "Android" | "iOS" | "Web"
    }
  ],
  "total": 1
}
```

---

### 3. `GET /api/owner/analytics`

Usage analytics summary.

**Mode A:** Aggregated from `sales`, `stock_movements` tables.

**Mode B:** Stub data.

```json
{
  "ok": true,
  "analytics": {
    "totalSales": 24,
    "totalRevenue": 4200,
    "topProduct": "Wash & Fold (kg)",
    "topCategory": "Services",
    "dailyAverage": 1.8,
    "peakHour": "14:00",
    "paymentBreakdown": {
      "Cash": 12,
      "M-Pesa": 8,
      "Card": 3,
      "Credit": 1
    }
  }
}
```

---

### 4. `GET /api/owner/audit-log`

Filtered audit log view.

```json
{
  "ok": true,
  "auditLog": [
    {
      "id": "a1",
      "timestamp": "2026-12-19T10:00:00.000Z",
      "username": "admin",
      "action": "Sale completed",
      "details": "CG-20261219-ABCD • Cash • KES 174"
    }
    // ... more entries
  ],
  "total": 50
}
```

---

### 5. `POST /api/owner/toggle-flag`

Admin-controlled feature flag.

```json
{
  "ok": true,
  "ownerDashboardEnabled": true
}
```

After toggling `true`, the app must restart (or re-read the flag) for dashboard endpoints to become active.

---

### 6. `POST /api/owner/send-activation`

Send a license activation code to a specific device.

**Request:**
```json
{
  "deviceId": "CG-abc123def456",
  "code": "CG1.xxxxx.yyyyy",
  "days": 30
}
```

**Response:**
```json
{
  "ok": true,
  "message": "Activation code sent to device",
  "sentAt": "2026-12-19T10:00:00.000Z"
}
```

**Mode A:** Writes to `installations` table via `app.device_id` RLS context.

**Mode B:** Logs to console + returns `ok: true` (stub implementation).

---

### 7. `GET /api/owner/permissions`

Lists all users and their permissions (admin-only view).

```json
{
  "ok": true,
  "users": [
    {
      "username": "admin",
      "displayName": "Administrator",
      "role": "admin",
      "active": true,
      "permissions": {
        "sell": true,
        "addProducts": true,
        "reports": true,
        "share": true,
        "settings": true,
        "refunds": true
      }
    }
  ],
  "total": 1
}
```

---

## Mode A vs Mode B Implementation

| Endpoint | Mode A (PostgreSQL) | Mode B (Demo) |
|----------|---------------------|---------------|
| `/api/health` | Returns true `ownerDashboard` from config table | Returns `false` stub |
| `/api/owner/devices` | `SELECT * FROM installations` with RLS | Stub: 1 device (demo-device) |
| `/api/owner/analytics` | Real SQL aggregates | Pre-canned numbers |
| `/api/owner/audit-log` | `SELECT * FROM audit_log` with filters | 10 stub entries |
| `/api/owner/toggle-flag` | Updates config table + notifies app | Sets local flag + returns ok |
| `/api/owner/send-activation` | RSA-validated activation via Functions | Stub: logs + returns ok |
| `/api/owner/permissions` | `SELECT * FROM profiles` | Stub: admin user only |

---

## Migration Path

| Phase | Change |
|-------|--------|
| **Phase 3** | Dashboard feature flag `ownerDashboardEnabled: false` by default |
| **Phase 4** | Add endpoints, stub Mode B data, Mode A DB queries |
| **Phase 5** | Integrate with M-Pesa/WhattosApp (no dashboard changes) |
| **Phase 6** | Remote licensing activation uses dashboard endpoints |

---

## Security

- All `/api/owner/` endpoints require **JWT authentication** with `role: admin`
- RLS policies (Mode A) restrict `installations`/`profiles` to service_role
- Flag toggle is idempotent — running twice has no negative effect
- `send-activation` validates CG1 signature before sending (Mode A only)
- All endpoints log admin action to `audit_log`

---

## Production Checklist

- [ ] Add `ownerDashboardEnabled` to app Settings UI (toggle switch)
- [ ] Deploy Phase 4 endpoints to production backend
- [ ] Test Mode A: connect to PostgreSQL, verify DB queries
- [ ] Test Mode B: verify stub data, no crashes
- [ ] Verify JWT `role: admin` middleware protects all dashboard endpoints
- [ ] Test `send-activation` with real CG1 codes (Mode A)
- [ ] Verify audit log captures all owner actions
- [ ] Document the flag toggle procedure for non-technical admins
- [ ] Plan Phase 5 integration (M-Pesa/WhattosApp — no dashboard changes expected)

---

## Files Editable in This Phase

- `/storage/emulated/0/My_project/crown-grove-backend/server.js` — Add Phase 4 endpoints
- `/storage/emulated/0/My_project/crown-grove-backend/PHASE4.md` — This document
- `/storage/emulated/0/My_project/crown-grove-backend/PHASE3.md` — No changes needed
- `/storage/emulated/0/My_project/crown-grove-backend/supabase/` — No changes needed (Phase 2)

---

## Next Steps After Phase 4

1. **Deploy Phase 4 endpoints** to the production backend (Mode A or Mode B compatible)
2. **Update the Android app** — add Settings → Owner Dashboard screen with flag toggle
3. **Test both modes** — verify dashboard works in Mode A (DB) and Mode B (stub)
4. **Proceed to Phase 5** — M-Pesa / WhatsApp / eTIMS integrations (dashboard unchanged)
5. **Plan Phase 6** — Remote licensing activation, M-Pesa confirmation, eTIMS reports

---

*Phase 4 design is now complete. The server will be updated in the next step to include the actual endpoint implementations.*
---

## App-Side Integration (APK v1.6.1 Phase 4+5 build)

Added to `crown-grove-pos-android/app/src/main/assets/index.html`:

### Phase 4 — Owner Dashboard (app side)
- **New "Owner" nav tab** — visible only when logged in as `system` (role `system`).
- **Server panel** — backend base URL field, `Test Connection` (reads `/api/health`, shows version/mode/flag), `Enable/Disable Dashboard` button (POST `/api/owner/toggle-flag`, mirrors server flag into app settings).
- **Devices panel** — table from `GET /api/owner/devices` with per-row "Use" prefill; send activation via `POST /api/owner/send-activation` (device id, code prefix, days).
- **Analytics panel** — cards + payment breakdown from `GET /api/owner/analytics`.
- **Server Audit Log panel** — `GET /api/owner/audit-log`.
- **Settings → Integrations panel** — server URL + "Owner Dashboard enabled" checkbox; toggling syncs the feature flag to the server.

### Phase 5 — M-Pesa / eTIMS (app side)
- **M-Pesa STK push** (Integrations panel): `POST /api/payments/stk-push` with phone + amount.
- **Checkout hook**: completing a sale with payment method **M-Pesa** (when a server is configured and the dashboard flag is on) offers an STK push for the sale total (`contractCode` = receipt number).
- **eTIMS status check** (Integrations panel): `GET /api/etims/status`; `POST /api/etims/export` helper available for receipts.

### Notes
- App stays fully offline-first: everything works with no server configured; dashboard fields show friendly errors until a server URL is saved and reachable.
- Server flag state is mirrored to `state.settings.ownerDashboard`; the Owner tab is system-account-only and the Integrations panel is admin/system-only.
