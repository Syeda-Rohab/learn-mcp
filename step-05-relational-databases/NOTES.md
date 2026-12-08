# Step 05: Relational Databases and Normal Forms

## Overview
This step demonstrates relational database design, normalization, and multi-tenant data isolation using Neon PostgreSQL.

## Database
- PostgreSQL hosted on Neon.
- Connection managed through Cloudflare Hyperdrive.
- Migrations are stored in `db/migrations/`.

## Migrations
1. `001_create_flat_sales.sql` creates the original flat sales table.
2. `002_normalize_sales.sql` creates five normalized tables:
   - customers
   - categories
   - products
   - orders
   - order_items

## Normal Forms

### First Normal Form (1NF)
Each column should contain atomic values. Multiple products stored in one cell violate 1NF.

### Second Normal Form (2NF)
Every non-key attribute must depend on the whole primary key.

### Third Normal Form (3NF)
Non-key attributes should depend only on the key, not on other non-key attributes.

## Database Anomalies
- Update anomaly: duplicated information must be updated in multiple places.
- Insert anomaly: information cannot be inserted independently.
- Delete anomaly: deleting one record may accidentally remove useful information.

## Multi-Tenant Isolation
- Better Auth identifies the signed-in user.
- D1 maps the user to their organization.
- Sales queries use the resolved organization ID.
- Composite tenant keys protect relationships across organizations.

## Deployment
- Cloudflare Worker: https://learn-mcp-step-05.syeda-rohab.workers.dev
- Neon PostgreSQL connection uses Cloudflare Hyperdrive.
- D1 provides authentication and organization membership.
- KV provides note storage.
