# Step 21 Capstone 25-Prompt Evaluation Results

- **Endpoint Tested:** `https://learn-mcp-step-21.syedarohaba.workers.dev/mcp`
- **Eval Set:** [prompts.json](prompts.json) (`25` prompts: `15` read-only, `10` write/stateful; covering `StockTable`, `ReorderForm`, `PurchaseOrderCard`, and `InventoryKpis`)
- **Automated Zero-Cost Schema Check:** `npm run evals` validated `25/25` prompt schemas (`$0`, no `ANTHROPIC_API_KEY`).

## Live Client & Unit Execution Coverage

| ID | Role | Expected Tool & Screen | Automated / Live Result | Claude Free | ChatGPT Free |
| --- | --- | --- | --- | --- | --- |
| `INV01`–`INV04` | Staff | `list_stock` (`StockTable`) | **PASS** (live `/mcp` + unit) | **PASS** ([claude.png](claude.png)) | **PASS** ([chatgpt-stock.png](chatgpt-stock.png)) |
| `INV05` | Staff | `get_product` | **PASS** (cross-tenant blocked live + unit) | Schema ready | Schema ready |
| `INV06` | Staff | `list_suppliers` (KV cache) | **PASS** (`database` -> `kv-cache` live + unit) | **PASS** ([claude-po-and-tools.png](claude-po-and-tools.png)) | **PASS** (Turn 5 verified) |
| `INV07`–`INV08` | Staff | `open_reorder_form` (`ReorderForm`) | **PASS** (live `/mcp` + unit) | **PASS** ([claude.png](claude.png)) | **PASS** ([chatgpt.png](chatgpt.png)) |
| `INV09`–`INV10` | Staff | `list_purchase_orders` / `get_purchase_order` (`PurchaseOrderCard`) | **PASS** (live `/mcp` + unit) | **PASS** ([claude-po-and-tools.png](claude-po-and-tools.png)) | **PASS** ([chatgpt-po.png](chatgpt-po.png)) |
| `INV11` | Manager | `get_inventory_kpis` (`InventoryKpis`) | **PASS** (`$870.50`, `4` SKUs live + unit) | **PASS** ([claude-kpis.png](claude-kpis.png)) | **PASS** ([chatgpt-kpis.png](chatgpt-kpis.png)) |
| `INV12` | Staff | `list_stock_movements` | **PASS** (unit tests) | Schema ready | Schema ready |
| `INV13`–`INV16` | Staff | `view_po_draft` / `add_to_po_draft` / `clear_po_draft` / `submit_po_draft` | **PASS** (`UserState` DO live + unit) | `view_po_draft` **PASS** | `view_po_draft` **PASS** |
| `INV17`–`INV18` | Staff | `create_purchase_order` / `receive_stock` | **PASS** (`approve -> ordered -> received` unit) | Schema ready | Schema ready |
| `INV19`–`INV22` | Manager | `approve_purchase_order` / `cancel_purchase_order` / `adjust_stock` / `create_supplier` | **PASS** (role gate + HMAC confirmations unit) | Role-gated (verified) | Role-gated (verified) |
| `INV23`–`INV25` | Manager/Staff | `get_company_settings` / `update_company_settings` / `list_my_companies` | **PASS** (KV invalidation + D1 live + unit) | `get_company_settings` **PASS** | `get_company_settings` **PASS** |
