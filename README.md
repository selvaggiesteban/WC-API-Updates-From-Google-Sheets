# WooCommerce API Updates From Google Sheets

A client-agnostic toolkit that synchronizes WooCommerce product catalogs from a master Google Sheet. The Google Apps Script engine generates native WooCommerce CSV files, transports them to each store through the WordPress Media Library, and a companion WordPress plugin makes the native CSV importer handle variable products, variation galleries, and custom variation titles reliably.

## Architecture

```
Google Sheet (master catalog)
        |
        v
Apps Script sync engine --------> one CSV per site (retail / wholesale modes)
        |                                   |
        |        upload via WP REST API     |
        +--------------------------> Media Library of each site
        |
        +---- webhook (Bearer secret) ----> optional immediate import run
                                            (otherwise the site cron handles it)
        |
        v
WordPress: native CSV importer + companion plugin
```

1. The engine reads the master catalog sheet.
2. It generates one WooCommerce-compatible CSV per configured site. Each site declares a **mode** (e.g. `retail` / `wholesale`) that selects which sheet columns feed prices, stock, descriptions, and publication state.
3. Each CSV is uploaded to the target site's Media Library through the WordPress REST API using Application Passwords.
4. A webhook (or the site's scheduled cron) triggers the import routine.

## Repository contents

| File | Role |
|---|---|
| `WC_API_Updates_From_Google_Sheets.gs` | Google Apps Script engine: reads the master sheet, generates the CSVs, uploads them, and triggers the webhooks. |
| `woocommerce-api-updates.php` | WordPress companion plugin: CSV importer bridge (Spanish headers, publication normalization, variation galleries, variation titles, XStore theme support) plus an optional authenticated sync logger. |

## Requirements

- WordPress 6.x with WooCommerce 11.x (bridge hooks verified on WooCommerce 11.2.1).
- Application Passwords (core WordPress feature, WordPress 5.6+).
- A Google Apps Script project with access to the master sheet.
- Optional: XStore theme, for the variation gallery swap on the product page.

## Setup

### 1. Master sheet contract

The engine expects the following columns in the master sheet (column names are defined as constants at the top of the script and can be adjusted):

| Column | Purpose |
|---|---|
| `Item` | Product SKU. |
| `Tipo` | `simple`, `variable`, or `variation`. |
| `padre` (or `superior`) | Parent SKU for variations. |
| `Nombre/titulo` | Product name. |
| `Categoria WooCommerce` | Category names/paths. |
| `descripcion corta ...` / `Descripción Larga ...` | Short and long descriptions (per mode). |
| `Precios ...` / `Precios oferta ...` | Regular and sale prices (per mode). |
| `Publicada ...` | `1` publishes the row for that mode, anything else keeps it as draft. |
| `Existencias ...` | Stock status (`1`/`instock`/`si`/`yes`/`true` = in stock). |
| `Inventario ...` | Stock quantity (only emitted when the mode declares a column). |
| `Cantidad de bajo inventario ...` | Low stock threshold. |
| `Día en que empieza/termina el precio rebajado ...` | Sale windows (per mode). |
| `Imágenes Principal` + `Imágenes Galeria 1..4` | Image URLs (main + gallery). |
| `Correo - Peso/Longitud/Ancho/Altura` | Shipping dimensions. |
| `Clase de envío` | Shipping class. |
| `Variable Color / Terminación`, `Variable Diametro`, `Variable Modelo`, `Variable Tamaño` | Variation attribute values. |
| `Insert`, `Update`, `Delete` | Import control flags (`1`/`0`). |

### 2. Google Apps Script

1. Create a Google Apps Script project and paste the contents of `WC_API_Updates_From_Google_Sheets.gs`.
2. Set the script properties under **File > Project properties > Script properties**:

| Property | Required | Default | Description |
|---|---|---|---|
| `MASTER_SHEET_ID` | Yes | — | Google Sheets ID of the master catalog. |
| `SITES_JSON` | Yes | — | JSON array of target sites (see below). |
| `WEBHOOK_SECRET` | Yes | — | Shared secret sent as `Authorization: Bearer <secret>`. |
| `MASTER_SHEET_NAME` | No | `Master` | Worksheet name inside the master spreadsheet. |
| `MODES_JSON` | No | built-in `retail`/`wholesale` | Adds or overrides mode profiles. |
| `WEBHOOK_ROUTE` | No | `wc-sync/v1/trigger` | Route triggered after upload (without the `/wp-json` prefix). Must match the route registered on each site. |
| `DRIVE_FOLDER_ID` | No | — | Optional Drive folder for CSV history. |
| `CSV_FOLDER_NAME` | No | `WC_CSV_Exports` | Drive folder created when `DRIVE_FOLDER_ID` is not set. |

3. `SITES_JSON` example:

```json
[
  {
    "key": "store-a",
    "url": "https://store-a.example",
    "appUser": "wc-sync",
    "appPass": "xxxx xxxx xxxx xxxx",
    "csvName": "Store A - All Products.csv",
    "mode": "retail"
  },
  {
    "key": "store-b",
    "url": "https://store-b.example",
    "appUser": "wc-sync",
    "appPass": "yyyy yyyy yyyy yyyy",
    "csvName": "Store B - All Products.csv",
    "mode": "wholesale"
  }
]
```

4. `MODES_JSON` example (only needed when your sheet uses different column names):

```json
{
  "retail": {
    "publishedColumn": "Publicada Minorista",
    "priceColumn": "Precios Minorista",
    "salePriceColumn": "Precios oferta minorista",
    "shortDescriptionColumn": "descripcion corta MINORISTA FINAL AUTOMATICA",
    "longDescriptionColumn": "Descripción Larga FINAL AUTOMATICA",
    "stockColumn": "Existencias Minorista",
    "stockQuantityColumn": null,
    "lowStockColumn": "Cantidad de bajo inventario Minorista",
    "saleStartColumn": "Día en que empieza el precio rebajado Minorista",
    "saleEndColumn": "Día en que termina el precio rebajado Minorista",
    "variationsForceInstock": true
  }
}
```

Built-in profiles:

- `retail`: retail price/stock/description columns; variations are always `instock`; no stock quantity column.
- `wholesale`: wholesale columns; stock quantity emitted from `Inventario Mayorista`.

5. Add a time-based trigger for `mainSync` (the canonical entry point; `main` and `testSync` are aliases).

### 3. WordPress plugin

1. Upload `woocommerce-api-updates.php` to `wp-content/plugins/` and activate it.
2. Create an Application Password for the sync user (**Users > Profile > Application Passwords**). The user needs the ability to upload media (`upload_files`) and edit products.
3. The site's import routine (cron or webhook handler) must:
   - Pick up the newest CSV from the Media Library.
   - Run the native WooCommerce product CSV importer against it.
   - Expose `POST /wp-json/<WEBHOOK_ROUTE>` (default `wc-sync/v1/trigger`) that validates `Authorization: Bearer <WEBHOOK_SECRET>` and runs the import immediately. The receiving endpoint lives in your site's custom code; the plugin does not register it.
4. Enable debug logging by defining `WC_API_UPDATES_DEBUG` as `true` in `wp-config.php`.

### 4. Optional sync logger

The plugin can record sync executions through an authenticated REST endpoint:

1. Define a shared secret in `wp-config.php`:

```php
define( 'WC_API_UPDATES_LOG_SECRET', 'your-shared-secret' );
```

2. The endpoint is disabled (HTTP 503) until the constant exists. When enabled, it accepts:

```
POST /wp-json/wc-api-updates/v1/log
X-Sync-Secret: your-shared-secret
Content-Type: application/json

{ "store": "store-a", "inserted": 10, "updated": 5, "deleted": 0, "errors": 0 }
```

3. Activating the plugin creates the `{prefix}wc_api_updates_log` table automatically.

## Engine behavior

- **Publication gate**: a variable parent is only exported when its mode's published column is `1`; variations are exported only when both the parent and the variation are published for that mode. Orphan variations (parent not a variable product) are counted as broken parents in the execution log.
- **Hierarchical ordering**: every parent is followed immediately by its variations, which WooCommerce requires to link them during import.
- **Attribute saturation**: all attribute values found in a parent's variations are injected into the parent row, so variable products are recognized correctly.
- **Sale windows**: sale prices are only honored when the sale price is lower than the regular price; start/end dates are converted to Unix timestamps and the parent inherits the widest window of its children (`_sale_price_dates_from` / `_sale_price_dates_to` meta).
- **Price cleaning**: currency symbols and spaces are stripped, European/US decimal formats are normalized, and prices are rounded to two decimals.
- **CSV escaping**: values containing commas, quotes, or line breaks are quoted per RFC 4180.
- **Control flags**: `Insert`/`Update`/`Delete` are normalized to `1`/`0`; unexpected values are forced to `0` with a warning in the execution log.
- **Gallery meta**: image columns are emitted as `Imágenes` plus the `Meta: _wc_gfa_gallery` column consumed by the companion plugin.
- **Variation short description**: emitted as `Meta: _variation_short_description` when present.

## Plugin behavior

- **Forced header mapping**: Spanish CSV headers are mapped to WooCommerce keys at priority 10000, beating the importer's user-preference auto-mapping. Numbered attribute columns and `Meta:` columns are resolved dynamically.
- **Publication normalization**: `publish`/`draft`/`private`/`pending` and numeric values are all accepted (the native parser would turn `publish` into a private product).
- **Quote handling**: wrapping quotes added by the CSV generator are stripped before expansion.
- **Image resolution**: image URLs are localized to the current site and resolved to attachment IDs through four strategies (exact URL, host rewrite, relative uploads path, basename match), so CSVs produced on one domain work on another.
- **Variation galleries**: `_wc_gfa_gallery` values are converted to attachment IDs and stored in the three meta keys used by the gallery plugins and the XStore theme.
- **Variation titles**: the CSV name is stored in `_et_product_variation_title` and restored through the title filters at priority 20, after the theme's own filter.
- **Frontend swap**: on single product pages, the H1 and the gallery are swapped when a variation is selected (and restored on "Clear"), with XStore compatibility filters and a swatch-conflict fix.
- **Sync logger**: optional authenticated endpoint described above.

## Security

- This repository contains **no credentials and no site-specific values**. All configuration lives in Google Apps Script properties and WordPress constants.
- Never hardcode Application Passwords, secrets, or sheet IDs in the script; never commit them.
- Use a dedicated WordPress user for the sync bot with the minimum required capabilities, and rotate its Application Password periodically.
- Keep `WEBHOOK_SECRET` and `WC_API_UPDATES_LOG_SECRET` out of version control; both endpoints reject unauthenticated requests.
- If a secret is ever exposed (a commit, a shared file, a screenshot), rotate it immediately and purge the history (`git filter-repo`), then contact GitHub Support to clear cached views.

## Troubleshooting

| Problem | Solution |
|---|---|
| `Missing required script properties` error | Set `MASTER_SHEET_ID`, `SITES_JSON`, and `WEBHOOK_SECRET` under File > Project properties > Script properties. |
| `Site ... references mode ... not defined` | Add the mode to `MODES_JSON` or change the site's `mode` to `retail`/`wholesale`. |
| Upload fails with 401 | The Application Password is wrong, revoked, or belongs to a user without upload rights. Regenerate it and update `SITES_JSON`. |
| Variations not linked to parent | Ensure the `padre` column contains the exact parent SKU and that both parent and variation are published for the mode. |
| Products appear private after import | Keep the companion plugin active: it normalizes the `Publicado` column, which the native parser mishandles. |
| Variation gallery does not swap | Verify the XStore variation gallery options are enabled and that `Meta: _wc_gfa_gallery` resolved (check the debug log with `WC_API_UPDATES_DEBUG`). |
| Webhook returns 404 | The site must register `POST /wp-json/<WEBHOOK_ROUTE>`; align `WEBHOOK_ROUTE` with the registered route. |
| Logger endpoint returns 503 | Define `WC_API_UPDATES_LOG_SECRET` in `wp-config.php` and send the `X-Sync-Secret` header. |
| Engine timeout on large catalogs | Upload is retried three times with backoff; split the catalog across modes or run `mainSync` again (uploads are idempotent per run). |

## Compatibility

- WooCommerce CSV importer: 11.x (hooks verified on 11.2.1).
- Themes: works with any theme for the import bridge; the frontend gallery swap targets XStore (both current and 9.x variants) and degrades silently elsewhere.
- PHP 7.2+ / Google Apps Script V8 runtime.

## License

GPL-2.0-or-later.