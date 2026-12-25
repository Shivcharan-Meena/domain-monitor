# Domain Monitor — Technical Documentation

## 1. Overview

Domain Monitor is a full-stack web application for monitoring websites and subdomains, managing personal domain inventories, collaborating through groups, and administering users and service data.

The application supports:

- Public guest monitoring without account creation
- Authenticated personal domain monitoring
- HTTP/HTTPS domain and subdomain checks
- Status history and response-time tracking
- Excel-based bulk import
- Group dashboards and membership
- Group-level permissions and approval workflows
- Secure password reset through email
- Contact form and administrator message review
- Platform administration
- Group-scoped administrator roles
- Responsive web UI

---

## 2. Architecture

### Frontend

- React 19
- Vite
- React Router
- Axios
- Recharts
- XLSX

The frontend runs independently from the API during development.

Default development URL:

```text
http://localhost:5173
```

### Backend

- Node.js
- Express 5
- PostgreSQL
- JWT authentication
- bcryptjs
- Nodemailer
- Multer
- XLSX
- node-cron
- Axios

Default development API:

```text
http://localhost:5000
```

### Data flow

```text
Browser
   │
   ├── React UI
   │
   └── /api requests
          │
          ▼
      Express API
          │
     ┌────┴────┐
     ▼         ▼
PostgreSQL   External websites
     │         │
     └────┬────┘
          ▼
     Status/history
```

Guest monitoring does not write monitoring results to PostgreSQL.

---

## 3. Project Structure

```text
domain-monitor-fullstack-with-login-groups/
│
├── backend/
│   ├── server.js
│   ├── monitor.js
│   ├── db.js
│   ├── schema.sql
│   ├── package.json
│   └── .env.example
│
├── frontend/
│   ├── src/
│   │   ├── App.jsx
│   │   ├── api.js
│   │   ├── index.css
│   │   ├── components/
│   │   │   ├── StatCard.jsx
│   │   │   └── StatusBadge.jsx
│   │   └── pages/
│   │       ├── Home.jsx
│   │       ├── Login.jsx
│   │       ├── Dashboard.jsx
│   │       ├── Domains.jsx
│   │       ├── Groups.jsx
│   │       ├── Admin.jsx
│   │       ├── About.jsx
│   │       ├── Contact.jsx
│   │       ├── ForgotPassword.jsx
│   │       ├── ResetPassword.jsx
│   │       └── CustomDashboards.jsx
│   ├── vite.config.js
│   ├── package.json
│   └── .env.example
│
└── README.md
```

---

## 4. Installation

### Prerequisites

Install:

- Node.js
- npm
- PostgreSQL

A PostgreSQL database must be available before starting the backend.

### Backend

```bash
cd backend
npm install
```

### Frontend

Open another terminal:

```bash
cd frontend
npm install
```

---

## 5. Environment Configuration

Create:

```text
backend/.env
```

from:

```text
backend/.env.example
```

Recommended local configuration:

```env
PORT=5000

DATABASE_URL=postgresql://postgres:password@localhost:5432/domain_monitor

FRONTEND_URL=http://localhost:5173
PUBLIC_APP_URL=http://localhost:5173

JWT_SECRET=replace-with-a-long-random-secret


CHECK_INTERVAL_MINUTES=5
REQUEST_TIMEOUT_MS=10000
RESET_TOKEN_MINUTES=30

SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-email@gmail.com
SMTP_PASS=your-google-app-password
MAIL_FROM=your-email@gmail.com
```

For a separately hosted frontend, `FRONTEND_URL` may contain multiple comma-separated origins.

### Frontend environment

Create:

```text
frontend/.env
```

Optional:

```env
VITE_API_URL=
```

Leave it empty during normal local development. Vite proxies `/api` requests to `http://localhost:5000`.

---

## 6. Database

The backend initializes the schema through `db.js` using `schema.sql`.

Main tables:

| Table | Purpose |
|---|---|
| `users` | User accounts and platform-admin flag |
| `groups` | Group definitions and join codes |
| `group_members` | Membership and group permissions |
| `domains` | Monitored domain records |
| `status_history` | Historical monitoring results |
| `edit_requests` | Approval-based group domain edits |
| `permission_requests` | Requests for elevated group permissions |
| `domain_add_requests` | Approval-based domain additions |
| `password_reset_tokens` | One-time password reset tokens |
| `contact_messages` | Contact form submissions |
| `dashboards` | Persisted dashboard records |

### Important relationships

```text
users
  ├── domains
  ├── groups (as owner)
  ├── group_members
  ├── permission_requests
  ├── edit_requests
  ├── domain_add_requests
  └── password_reset_tokens

groups
  ├── group_members
  ├── domains
  ├── permission_requests
  ├── edit_requests
  └── domain_add_requests

domains
  └── status_history
```

---

## 7. Running the Application

### Backend

```bash
cd backend
npm start
```

Development mode:

```bash
npm run dev
```

### Frontend

```bash
cd frontend
npm run dev
```

Open:

```text
http://localhost:5173
```

---

## 8. Routing

### Public routes

| Route | Purpose |
|---|---|
| `/` | Landing page for guests; authenticated users see Dashboard |
| `/login` | Login |
| `/forgot-password` | Start password reset |
| `/reset-password/:token` | Complete password reset |
| `/about` | About page |
| `/contact` | Contact form |

### Authenticated routes

| Route | Purpose |
|---|---|
| `/` | Personal Dashboard |
| `/domains` | Domain management |
| `/groups` | Group management |
| `/admin` | Platform administrator console |

---

## 9. Domain Model

A domain record contains:

- URL
- owner
- optional group
- enabled/disabled state
- latest status
- latest HTTP status code
- response time
- error message
- last checked timestamp
- created/updated timestamps

### URL normalization

The monitor accepts:

```text
google.com
www.google.com
h1.google.com
h1.h2.google.com
http://google.com
https://google.com
```

URLs are normalized using the URL parser. Subdomains are not restricted to a fixed number of levels.

---

## 10. Monitoring

The monitor checks websites from the backend using Axios.

### Result categories

| HTTP code | Status |
|---|---|
| 2xx | `OK` |
| 3xx | `Redirect` |
| 4xx | `Client Error` |
| 5xx | `Server Error` |
| Network/timeout failure | `Unreachable` |

### Request behavior

- HTTPS/HTTP URLs are supported.
- Redirects are followed up to five times.
- HTTP keep-alive agents are used.
- Request timeout is configurable through `REQUEST_TIMEOUT_MS`.
- Monitoring uses browser-like request headers.
- HEAD is attempted first; selected responses fall back to GET.
- A real remote `403` is preserved as a 403 result and is not converted into a fake success.

### Persistence

For authenticated domains:

1. The current domain record is updated.
2. A status-history row is inserted.

The update and history insert are performed in one database round trip.

---

## 11. Guest Monitoring

Guests can:

- add unlimited domains/subdomains
- upload an Excel file
- check domains
- view status results

Guest checks use server-side monitoring but deliberately do not write domain records or status history to the database.

A browser refresh clears the guest state.

Guest uploads are treated as session data and should be merged by the frontend instead of replacing previously entered guest domains.

---

## 12. Personal Dashboard

The normal Dashboard represents the logged-in user's own domain inventory.

Dashboard features:

- status statistics
- monitored-domain table
- clickable domain links
- individual Check
- Check All
- recent persistent history

### Dashboard restriction

Delete is intentionally not a Dashboard action.

The Dashboard is for monitoring.

Domain management actions belong on the Domains page.

---

## 13. Domains Management

The Domains page is the management interface for domains owned by the logged-in user.

Supported actions:

- add domain
- upload Excel
- edit
- save
- check
- history
- toggle monitoring
- delete
- delete all

### Delete

Individual delete is available for manageable domain records.

Delete All removes all domains owned by the authenticated user.

The backend, not the frontend, enforces ownership.

### Monitoring flag

`enabled = true` means the domain participates in scheduled monitoring and Check All.

`enabled = false` means it is skipped.

---

## 14. History

The Domains page replaces the domain list with the selected domain's history.

History contains:

- status
- HTTP status code
- response time
- timestamp
- error information

A Back to domains control returns to the domain list.

---

## 15. Groups

Users can:

- create groups
- join groups with a join code
- view groups they own or belong to

Joining a group initially creates:

```text
view
```

permission.

### Group membership

```text
Owner
  └── group administrator

Member
  └── view / edit / edit_privileged
```

The group dashboard is the only location where group-scoped domains should be presented to members.

---

## 16. Group Permissions

| Permission | View | Check | Edit | Add | Upload | Delete |
|---|---:|---:|---:|---:|---:|---:|
| `view` | Yes | Yes | No | No | No | No |
| `edit` | Yes | Yes | Approval required | Approval required | Approval required | No |
| `edit_privileged` | Yes | Yes | Immediate | Yes | Yes | Yes |
| `admin` | Yes | Yes | Immediate | Yes | Yes | Yes |

The group owner is treated as `admin` for that group.

---

## 17. Group Approval Workflow

### Edit permission

A member with `edit` permission cannot directly overwrite a group domain.

The flow is:

```text
Member edits domain
      ↓
edit_requests row created
      ↓
Current domain remains unchanged
      ↓
Group admin reviews request
      ↓
Approve / Reject
```

On approval:

```text
edit_requests.status = approved
domains.url = proposed URL
```

The updated domain is then checked and its current status is refreshed.

The member and the administrator can both see the request state.

### Add domain

For members without direct-add privileges:

```text
Member submits domain
      ↓
domain_add_requests row
      ↓
Domain is NOT added to live group inventory
      ↓
Admin approves
      ↓
Domain record is created
```

This prevents an unapproved domain from becoming visible as an active group domain.

---

## 18. Permission Requests

Members can request:

- `edit`
- `edit_privileged`

The request contains:

- group
- requesting user
- requested permission
- optional message
- status
- reviewer
- timestamps

Possible statuses:

```text
pending
approved
rejected
```

On approval, the user's `group_members.permission` is updated.

---

## 19. Group Synchronization

Group dashboards fetch:

- group metadata
- domains
- recent history
- statistics
- member information
- applicable approval requests

The application is designed so that changes made to shared group data are reflected from the database rather than stored only in client state.

---

## 20. Group-Scoped Administrator

There are two different administrator concepts.

### Platform administrator

Stored as:

```text
users.is_admin = true
```

This role has service-wide administrative access.

### Group administrator

Stored as:

```text
group_members.permission = 'admin'
```

This role is limited to the assigned group.

A group administrator is therefore not a platform administrator.

Example:

```text
User A
 ├── Group A → admin
 ├── Group B → view
 └── Platform → normal user
```

---

## 21. Platform Administration

The `/admin` route is protected by authentication and a server-side `adminOnly` middleware.

The platform administrator can manage:

- users
- groups
- domains
- group administrators
- contact messages

### Protected administrator accounts

Platform administrators are protected from self-removal and other destructive administrator operations according to the backend authorization rules.

---

## 22. Password Reset

Password reset uses Nodemailer and SMTP.

### Flow

```text
User enters email
       ↓
Generic response
       ↓
Secure random token generated
       ↓
Token hash stored in PostgreSQL
       ↓
Reset email sent
       ↓
User opens reset URL
       ↓
Token checked for validity and expiry
       ↓
Password changed
       ↓
Outstanding reset tokens invalidated
```

### Security requirements

- Passwords are hashed with bcryptjs.
- Reset tokens are generated using cryptographically secure random bytes.
- Only the token hash is persisted.
- Tokens expire.
- Tokens are single-use.
- Forgot-password responses do not reveal whether an account exists.
- Reset requests are rate-limited.
- SMTP credentials stay on the backend.
- Reset URLs are not returned to the browser as a development fallback.

---

## 23. Contact Form

The Contact page collects:

- name
- email
- concern/message

Submissions are stored in:

```text
contact_messages
```

Validation requires:

- non-empty name
- valid email format
- concern length of at least five characters

Administrators can review submitted messages through the admin console.

---

## 24. API Reference

All protected endpoints require:

```http
Authorization: Bearer <JWT>
```

### Health

```http
GET /api/health
```

### Guest

```http
POST /api/guest/check
POST /api/guest/upload
```

### Authentication

```http
POST /api/auth/register
POST /api/auth/login
GET  /api/auth/me
POST /api/auth/forgot-password
POST /api/auth/reset-password
```

### Personal domains

```http
GET    /api/domains
POST   /api/domains
PUT    /api/domains/:id
PATCH  /api/domains/:id/toggle
DELETE /api/domains
DELETE /api/domains/:id
POST   /api/domains/:id/check
POST   /api/domains/check-all
GET    /api/domains/:id/history
POST   /api/domains/upload
```

### Dashboard

```http
GET /api/dashboard
GET /api/history/recent
```

### Groups

```http
GET    /api/groups
POST   /api/groups
POST   /api/groups/join
GET    /api/groups/:id
POST   /api/groups/:id/members
PATCH  /api/groups/:id/members/:userId
DELETE /api/groups/:id/members/:userId
POST   /api/groups/:id/domain
POST   /api/groups/:id/domains
DELETE /api/groups/:id/domains/:domainId
POST   /api/groups/:id/check-all
POST   /api/groups/:id/upload
```

### Group approvals

```http
POST /api/groups/:id/edit-requests/:requestId
POST /api/groups/:id/domain-add-requests/:requestId
POST /api/groups/:id/permission-requests
POST /api/groups/:id/permission-requests/:requestId
```

### Contact

```http
POST /api/contact
```

### Persisted dashboards

```http
GET    /api/dashboards
POST   /api/dashboards
GET    /api/dashboards/:id
DELETE /api/dashboards/:id
```

### Platform administration

```http
GET    /api/admin/stats
GET    /api/admin/users
PATCH  /api/admin/users/:id
DELETE /api/admin/users/:id

GET    /api/admin/groups
DELETE /api/admin/groups/:id

GET    /api/admin/domains
DELETE /api/admin/domains/:id

GET    /api/admin/group-admins
POST   /api/admin/group-admins
DELETE /api/admin/group-admins

GET    /api/admin/contacts
```

---

## 25. API Authorization Model

Authorization is evaluated server-side using:

1. authenticated user identity
2. database ownership
3. group membership
4. group permission
5. platform-admin status

Client-provided values such as `userId`, permission, or owner information must not be trusted for authorization.

### Domain ownership

A normal personal-domain operation uses:

```text
domains.owner_id = authenticated user id
```

### Group access

A group operation requires either:

- group owner
- group member

with the required group permission.

### Group edit approval

`edit` members can submit changes but cannot apply them directly.

---

## 26. File Uploads

Excel uploads are parsed from the first worksheet.

Accepted property names include:

```text
domain
Domain
URL
url
```

Upload constraints:

- maximum file size: 10 MB
- invalid rows are skipped
- normalized duplicates are avoided

Guest uploads remain session-only.

Authenticated uploads create persistent domain records.

---

## 27. Performance

The implementation includes several latency optimizations:

- PostgreSQL connection pooling
- HTTP keep-alive agents
- parallel domain checking with `Promise.all`
- combined domain status/history database write
- targeted frontend state updates after checks
- dashboard data loaded through consolidated queries where possible
- no automatic full-domain check when an individual domain is checked

Check All intentionally performs multiple checks; an individual Check endpoint checks one requested domain.

---

## 28. Button and Loading Behavior

Async controls should distinguish between:

### Disabled

The action is unavailable.

Example:

```text
Check All
```

when there are no domains.

### Processing

The action is currently running.

Examples:

```text
Checking…
Saving…
Uploading…
Deleting…
Approving…
Rejecting…
Loading…
```

Only the active operation should show a spinner.

Unrelated domain rows remain usable during an individual operation.

---

## 29. Security Practices

The application should be operated with these requirements:

- Never commit `.env` files.
- Use a strong JWT secret.
- Use HTTPS in production.
- Use a real SMTP provider for password reset.
- Restrict CORS to trusted frontend origins.
- Keep database credentials server-side.
- Validate uploaded files and input data.
- Enforce permissions in backend middleware/routes.
- Use parameterized SQL.
- Do not expose reset tokens through API responses.
- Do not treat UI restrictions as authorization.

---

## 30. Deployment

### Frontend

The React/Vite frontend can be deployed to a static hosting platform such as Vercel.

The production frontend must point its API requests to the deployed backend rather than:

```text
localhost:5000
```

### Backend

The Express API requires a Node-compatible backend environment and access to PostgreSQL.

Required environment values:

```text
DATABASE_URL
JWT_SECRET
FRONTEND_URL
PUBLIC_APP_URL
SMTP_HOST
SMTP_PORT
SMTP_SECURE
SMTP_USER
SMTP_PASS
MAIL_FROM
```

### Database

The production database must be reachable by the backend.

Run the backend once after deployment so the startup schema initialization can create/update the required tables and indexes.

---

## 31. Troubleshooting

### Frontend cannot call API

Check:

```text
frontend/.env
frontend/vite.config.js
backend FRONTEND_URL
```

During local development the browser should call:

```text
/api/...
```

and Vite should proxy those requests to:

```text
http://localhost:5000
```

### CORS error

Verify that the browser's origin is included in:

```env
FRONTEND_URL=http://localhost:5173
```

Restart the backend after changing `.env`.

### Password reset email not sent

Verify:

```text
SMTP_HOST
SMTP_PORT
SMTP_SECURE
SMTP_USER
SMTP_PASS
MAIL_FROM
```

For Gmail, `SMTP_PASS` must be an App Password, not the normal Gmail password.

### Domains disappear after refresh

For authenticated users, verify the API is connected to the correct PostgreSQL database and that the logged-in user owns the records.

Guest data is intentionally not persistent across refreshes.

### Group has no domains

A domain must have:

```text
domains.group_id = group.id
```

Only domains assigned to a group appear in that group's dashboard.

### 403 from a monitored website

A real HTTP 403 means the remote site rejected the monitoring request. The application should preserve the true response rather than fabricate a successful status.

---

## 32. Production Checklist

Before production release:

- [ ] Replace development JWT secret
- [ ] Configure production PostgreSQL
- [ ] Configure production SMTP
- [ ] Set production frontend URL
- [ ] Set production public app URL
- [ ] Enable HTTPS
- [ ] Restrict CORS
- [ ] Verify password reset email delivery
- [ ] Verify platform-admin account protection
- [ ] Verify group permission enforcement
- [ ] Verify edit approvals
- [ ] Verify domain ownership rules
- [ ] Verify Excel upload limits
- [ ] Verify backup/restore strategy for PostgreSQL
- [ ] Remove development credentials from the repository
- [ ] Run frontend production build
- [ ] Run backend syntax/tests

---

## 33. Maintenance

### Add a new domain-check status

Update the status categorization logic in:

```text
backend/monitor.js
```

and update the frontend status presentation accordingly.

### Add an API endpoint

Recommended process:

1. Add route in `backend/server.js`
2. Add authentication/authorization checks
3. Add frontend function in `frontend/src/api.js`
4. Connect it to the appropriate page/component
5. Update this API reference
6. Test success and failure paths

### Modify the database

1. Update `backend/schema.sql`
2. Make the change idempotent where possible
3. Preserve existing data
4. Validate foreign keys/indexes
5. Test against an existing database, not only a fresh database

---

## 34. Design Principles

The project should preserve these boundaries:

```text
Dashboard
    = user's monitoring view

Domains
    = user's domain management

Groups
    = shared group monitoring and collaboration

Administrator
    = platform-wide administration
```

The most important ownership rule is:

```text
User-owned domain
    → Dashboard + Domains

Group domain
    → Group dashboard

Platform-wide data
    → Administrator
```

These boundaries prevent cross-user and cross-group data from appearing in the wrong part of the application.


## Updated deployment and security notes

### Folder layout

- `frontend/src/pages/` contains one file per route/page (Login, About, Contact, Dashboard, 404 and Maintenance).
- `frontend/src/components/` contains reusable UI components.
- `frontend/src/api.js` centralizes API calls.
- `backend/server.js` contains API routing, CORS, authentication and security middleware.

### Render backend environment

Set these values in Render → your backend service → Environment:

```env
NODE_ENV=production
FRONTEND_URL=https://domain-monitor-eight.vercel.app
PUBLIC_APP_URL=https://domain-monitor-eight.vercel.app
JWT_SECRET=<a unique random value of at least 32 characters>
DATABASE_URL=<your PostgreSQL connection string>
MAINTENANCE_MODE=false
```

Generate a secret locally with `openssl rand -base64 48`. Do not commit `.env` files or share secrets in chat. Add SMTP variables only if password reset email is enabled.

### Vercel frontend environment

Set `VITE_API_URL` to `https://domain-monitor-dkh1.onrender.com/api`. Set `VITE_MAINTENANCE_MODE=false`. Redeploy after changing Vercel environment variables. The included `vercel.json` routes client-side paths to `index.html`, so `/about`, `/login`, and other routes load directly.

### Fixing CORS

The backend now handles CORS and OPTIONS preflight requests before routes. `FRONTEND_URL` must match the browser origin exactly (scheme + hostname, no path), for example `https://domain-monitor-eight.vercel.app`. For a Vercel preview domain, add that exact origin as another comma-separated value. Save Render environment changes and redeploy/restart the backend. Do not use `*`.

Test the API with `https://domain-monitor-dkh1.onrender.com/api/health`, then open the frontend, DevTools → Network, and inspect the OPTIONS request for `/api/auth/me`. It should return an `Access-Control-Allow-Origin` value matching the Vercel origin.

### Administrator account protection

An email address is not a secret. The previous `ADMIN_EMAIL` startup promotion was unsafe because anyone could register that address before its real owner. The app no longer promotes users by email and no longer makes the first registrant an administrator. Existing `is_admin=true` accounts remain administrators. To promote an account whose mailbox and ownership you have independently confirmed, register it first, then run this SQL in the production database console (replace the address):

```sql
UPDATE users SET is_admin = TRUE WHERE email = 'your-verified-admin@example.com';
```

To revoke admin access: `UPDATE users SET is_admin = FALSE WHERE email = '...';`. Keep database credentials private.

### Maintenance mode and 404

For a frontend maintenance screen, set `VITE_MAINTENANCE_MODE=true` in Vercel and redeploy. For the API, set `MAINTENANCE_MODE=true` in Render and restart. Turn both back to `false` when maintenance is complete. Unknown frontend routes now show a 404 page; unknown API routes return JSON 404.

### Security/performance notes

The backend now requires an explicitly configured JWT secret, uses an exact CORS allow-list, adds common security headers, limits login/register/password-reset attempts per process, and returns generic production errors. Static assets remain Vite-built and the app retains its existing lazy image loading. Rate limits are in-memory and reset on restart; use Redis or a gateway-level limiter before scaling to multiple backend instances. Tokens remain in browser `localStorage`; this is convenient but exposed if an XSS vulnerability is introduced. For a higher-security deployment, migrate to Secure, HttpOnly, SameSite cookies and add CSRF protection.

These checks are code-level hardening, not a formal penetration test. Review dependency advisories (`npm audit`) and rotate any credentials that have ever been committed or shared.
