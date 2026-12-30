/**
 * WooCommerce API Updates From Google Sheets — Sync Engine (Agnostic Template)
 *
 * Architecture v5.0: Google Sheets -> CSV -> WordPress Media Library
 *
 * FLOW
 * 1. Reads the master catalog sheet from Google Sheets.
 * 2. Generates one WooCommerce-compatible CSV per configured site. Each site
 *    declares a "mode" (e.g. retail / wholesale) that selects which master
 *    sheet columns feed prices, stock, descriptions and publication state.
 * 3. Uploads each CSV to the target site's Media Library through the
 *    WordPress REST API (Application Passwords).
 * 4. Optionally triggers a webhook so each site can run its import cron
 *    immediately instead of waiting for its scheduled run.
 *
 * CONFIGURATION — Script Properties (File > Project properties > Script properties)
 *
 * Required:
 *   MASTER_SHEET_ID   Google Sheets ID of the master catalog.
 *   SITES_JSON        JSON array of target sites (see example below).
 *   WEBHOOK_SECRET    Shared secret sent as "Authorization: Bearer <secret>".
 *
 * Optional:
 *   MASTER_SHEET_NAME Worksheet name inside the master spreadsheet (default: "Master").
 *   MODES_JSON        JSON object adding or overriding mode profiles (default: retail/wholesale).
 *   WEBHOOK_ROUTE     REST route triggered after upload, without the /wp-json prefix
 *                     (default: "wc-sync/v1/trigger"). Must match the route registered
 *                     on each WordPress site.
 *   DRIVE_FOLDER_ID   Optional Google Drive folder used for CSV history.
 *   CSV_FOLDER_NAME   Drive folder created when DRIVE_FOLDER_ID is not set
 *                     (default: "WC_CSV_Exports").
 *
 * SITES_JSON example:
 *   [
 *     { "key": "store-a", "url": "https://store-a.example", "appUser": "wc-sync",
 *       "appPass": "xxxx xxxx xxxx xxxx", "csvName": "Store A - All Products.csv", "mode": "retail" },
 *     { "key": "store-b", "url": "https://store-b.example", "appUser": "wc-sync",
 *       "appPass": "yyyy yyyy yyyy yyyy", "csvName": "Store B - All Products.csv", "mode": "wholesale" }
 *   ]
 *
 * SECURITY: this file contains no credentials and no site-specific values.
 * Everything is read from Script Properties at runtime. Never hardcode
 * secrets in this file, and never commit them to a repository.
 */

// ============================================================
// WOOCOMMERCE CSV COLUMN CONTRACT
// Headers of the generated CSV, matching the Spanish WooCommerce
// export format that the native importer expects. Adjust only
// if your WordPress installation runs a different locale.
// ============================================================
const WC_HEADERS = [
  "Tipo", "SKU", "GTIN, UPC, EAN o ISBN", "Nombre", "Publicado", "¿Está destacado?",
  "Visibilidad en el catálogo", "Descripción corta", "Descripción",
  "Día en que empieza el precio rebajado", "Día en que termina el precio rebajado",
  "Estado del impuesto", "Clase de impuesto", "¿Existencias?", "Inventario",
  "Cantidad de bajo inventario", "¿Permitir reservas de productos agotados?",
  "¿Vendido individualmente?", "Peso (kg)", "Longitud (cm)", "Anchura (cm)", "Altura (cm)",
  "¿Permitir valoraciones de clientes?", "Nota de compra", "Precio rebajado", "Precio normal",
  "Categorías", "Etiquetas", "Clase de envío", "Imágenes", "Límite de descargas",
  "Días de caducidad de la descarga", "Superior", "Productos agrupados",
  "Ventas dirigidas", "Ventas cruzadas", "URL externa", "Texto del botón", "Posición",
  "Swatches Attributes", "Marcas", "Nombre del atributo 1", "Valor(es) del atributo 1", "Atributo visible 1", "Atributo global 1",
  "Nombre del atributo 2", "Valor(es) del atributo 2", "Atributo visible 2", "Atributo global 2",
  "Nombre del atributo 3", "Valor(es) del atributo 3", "Atributo visible 3", "Atributo global 3",
  "Nombre del atributo 4", "Valor(es) del atributo 4", "Atributo visible 4", "Atributo global 4",
  "Meta: _wp_desired_post_slug", "Meta: _wp_page_template", "Meta: _product_video_gallery", "Meta: _product_video_code", "Meta: _product_video_autoplay", "Meta: _et_quantity_type", "Meta: _et_quantity_ranges", "Meta: _sale_price_dates_from", "Meta: _sale_price_dates_to", "Meta: _wc_gfa_gallery", "Meta: _variation_short_description",
  "Insert", "Update", "Delete"
];

// ============================================================
// MASTER SHEET SCHEMA
// Column names this engine expects in the master sheet, plus the
// attribute and image blocks. Adjust to match your own layout.
// ============================================================
const SCHEMA_COLUMNS = {
  item: 'Item',
  type: 'Tipo',
  parent: 'padre',
  parentFallback: 'superior',
  name: 'Nombre/titulo',
  category: 'Categoria WooCommerce',
  weight: 'Correo - Peso (kg)',
  length: 'Correo - Longitud (cm)',
  width: 'Correo - Ancho (cm)',
  height: 'Correo - Altura (cm)',
  shippingClass: 'Clase de envío',
  color: 'Color / Terminación',
  colorVariable: 'Variable Color / Terminación',
  controlInsert: 'Insert',
  controlUpdate: 'Update',
  controlDelete: 'Delete'
};

const MASTER_IMAGE_COLUMNS = [
  'Imágenes Principal', 'Imágenes Galeria 1', 'Imágenes Galeria 2',
  'Imágenes Galeria 3', 'Imágenes Galeria4'
];

const ATTRIBUTE_CONFIGS = [
  { name: 'col-ter', valueColumn: 'Variable Color / Terminación', fallbackColumn: 'Color / Terminación' },
  { name: 'diam', valueColumn: 'Variable Diametro' },
  { name: 'modelo', valueColumn: 'Variable Modelo' },
  { name: 'tamano', valueColumn: 'Variable Tamaño' }
];

// ============================================================
// MODE PROFILES (BUILT-IN DEFAULTS)
// A mode selects the master sheet columns that feed the CSV per
// site. The built-in profiles reproduce a retail/wholesale catalog
// schema; override or extend them with the MODES_JSON property.
//
// Profile fields:
//   publishedColumn          column marking the row as published ("1")
//   priceColumn              regular price column
//   salePriceColumn          sale price column
//   shortDescriptionColumn   short description column
//   longDescriptionColumn    long description column
//   stockColumn              stock status column (1/instock -> "instock")
//   stockQuantityColumn      stock quantity column, or null to omit the column
//   lowStockColumn           low stock threshold column
//   saleStartColumn          sale start date column
//   saleEndColumn            sale end date column
//   variationsForceInstock   when true, variations always get "instock"
// ============================================================
const DEFAULT_MODES = {
  retail: {
    publishedColumn: 'Publicada Minorista',
    priceColumn: 'Precios Minorista',
    salePriceColumn: 'Precios oferta minorista',
    shortDescriptionColumn: 'descripcion corta MINORISTA FINAL AUTOMATICA',
    longDescriptionColumn: 'Descripción Larga FINAL AUTOMATICA',
    stockColumn: 'Existencias Minorista',
    stockQuantityColumn: null,
    lowStockColumn: 'Cantidad de bajo inventario Minorista',
    saleStartColumn: 'Día en que empieza el precio rebajado Minorista',
    saleEndColumn: 'Día en que termina el precio rebajado Minorista',
    variationsForceInstock: true
  },
  wholesale: {
    publishedColumn: 'Publicada Mayorista',
    priceColumn: 'Precios Mayorista',
    salePriceColumn: 'Precios oferta Mayorista',
    shortDescriptionColumn: 'descripcion corta MAYORISTA FINAL AUTOMATICA',
    longDescriptionColumn: 'Descripción Larga FINAL AUTOMATICA',
    stockColumn: 'Existencias Mayorista',
    stockQuantityColumn: 'Inventario Mayorista',
    lowStockColumn: 'Cantidad de bajo inventario Mayorista',
    saleStartColumn: 'Día en que empieza el precio rebajado Mayorista',
    saleEndColumn: 'Día en que termina el precio rebajado Mayorista',
    variationsForceInstock: false
  }
};

// ============================================================
// CONFIGURATION (Script Properties, validated at startup)
// ============================================================
function getConfig() {
  const props = PropertiesService.getScriptProperties();

  const required = ['MASTER_SHEET_ID', 'SITES_JSON', 'WEBHOOK_SECRET'];
  const missing = required.filter(name => !props.getProperty(name));
  if (missing.length > 0) {
    throw new Error(
      'Missing required script properties: ' + missing.join(', ') +
      '. Set them under File > Project properties > Script properties.'
    );
  }

  const sites = parseJsonProperty(props, 'SITES_JSON');
  if (!Array.isArray(sites) || sites.length === 0) {
    throw new Error('SITES_JSON must be a non-empty JSON array of sites.');
  }

  const seenKeys = new Set();
  sites.forEach((site, index) => {
    ['key', 'url', 'appUser', 'appPass', 'csvName', 'mode'].forEach(field => {
      if (!site[field] || String(site[field]).trim() === '') {
        throw new Error('SITES_JSON entry #' + (index + 1) + ' is missing required field "' + field + '".');
      }
      site[field] = String(site[field]).trim();
    });
    if (seenKeys.has(site.key)) {
      throw new Error('Duplicate site key in SITES_JSON: "' + site.key + '".');
    }
    seenKeys.add(site.key);
  });

  let modes = DEFAULT_MODES;
  const modesJson = props.getProperty('MODES_JSON');
  if (modesJson) {
    modes = Object.assign({}, DEFAULT_MODES, parseJsonProperty(props, 'MODES_JSON'));
  }

  sites.forEach(site => {
    const profile = modes[site.mode];
    if (!profile) {
      throw new Error('Site "' + site.key + '" references mode "' + site.mode + '", which is not defined in MODES_JSON.');
    }
    validateModeProfile(site.key, profile);
  });

  return {
    masterSheetId: props.getProperty('MASTER_SHEET_ID'),
    masterSheetName: props.getProperty('MASTER_SHEET_NAME') || 'Master',
    sites: sites,
    modes: modes,
    webhookSecret: props.getProperty('WEBHOOK_SECRET'),
    webhookRoute: props.getProperty('WEBHOOK_ROUTE') || 'wc-sync/v1/trigger',
    csvFolderName: props.getProperty('CSV_FOLDER_NAME') || 'WC_CSV_Exports',
    driveFolderId: props.getProperty('DRIVE_FOLDER_ID') || null
  };
}

function parseJsonProperty(props, name) {
  const raw = props.getProperty(name);
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(name + ' is not valid JSON: ' + e.message);
  }
}

function validateModeProfile(siteKey, profile) {
  const requiredFields = [
    'publishedColumn', 'priceColumn', 'salePriceColumn', 'shortDescriptionColumn',
    'longDescriptionColumn', 'stockColumn', 'lowStockColumn', 'saleStartColumn', 'saleEndColumn'
  ];
  requiredFields.forEach(field => {
    if (!profile[field] || String(profile[field]).trim() === '') {
      throw new Error('Mode profile for site "' + siteKey + '" is missing required field "' + field + '".');
    }
  });
}

// ============================================================
// MAIN ENTRY POINT
// ============================================================
function mainSync() {
  const config = getConfig();
  console.log('Starting catalog sync (Sheets -> CSV -> WordPress Media Library).');

  const ssMaster = SpreadsheetApp.openById(config.masterSheetId);
  const sheetMaster = ssMaster.getSheetByName(config.masterSheetName);
  if (!sheetMaster) throw new Error('Worksheet "' + config.masterSheetName + '" not found in the master spreadsheet.');

  const data = sheetMaster.getDataRange().getValues();
  if (data.length < 2) throw new Error('Master sheet is empty (no data rows).');

  const headers = data[0].map(h => String(h || '').trim());
  const rows = data.slice(1);
  console.log('Master sheet rows: ' + rows.length);

  const results = [];
  config.sites.forEach(site => {
    const profile = config.modes[site.mode];
    console.log('Generating CSV for site "' + site.key + '" (mode: ' + site.mode + ')...');
    const transformed = transformData(headers, rows, profile);
    const csv = arrayToCsv(transformed.data);
    console.log(
      '  -> ' + (transformed.data.length - 1) + ' product rows, ' +
      transformed.mappedColsCount + ' mapped columns, ' +
      'quality: ' + transformed.quality.brokenParents + ' broken parents, ' +
      transformed.quality.missingShortDesc + ' missing short descriptions.'
    );
    results.push({ site: site, csv: csv });
  });

  results.forEach(result => {
    console.log('Uploading CSV to ' + result.site.url + ' Media Library...');
    uploadCsvToWP(result.site, result.csv);
  });

  saveCsvToDrive(config, results);

  config.sites.forEach(site => triggerWebhook(config, site));

  console.log('Sync completed. Sites will process the CSVs via their import cron or webhook.');
}

// Canonical entry point for time-based triggers.
function main() {
  return mainSync();
}

// Manual test entry point from the Apps Script editor.
function testSync() {
  return mainSync();
}

// ============================================================
// DATA TRANSFORMATION
// Master sheet rows -> WooCommerce CSV rows for one mode profile.
// ============================================================
function transformData(masterHeaders, masterRows, profile) {
  const normHeaders = masterHeaders.map(h => String(h || '').trim());

  const parents = [];
  const variations = [];
  const mappedIndices = new Set();
  const quality = { brokenParents: 0, missingShortDesc: 0 };
  const variableSkus = new Set();
  const variationsByParent = new Map();

  // Declared before first use: SKUs published for the active mode.
  const publishedParentSkus = new Set();
  const publishedVariationSkus = new Set();

  const publishedIdx = normHeaders.indexOf(profile.publishedColumn);
  const itemIdx = normHeaders.indexOf(SCHEMA_COLUMNS.item);
  const tipoIdx = normHeaders.indexOf(SCHEMA_COLUMNS.type);
  const padreIdx = normHeaders.indexOf(SCHEMA_COLUMNS.parent);
  const superiorIdx = normHeaders.indexOf(SCHEMA_COLUMNS.parentFallback);

  const normalizeStock = (val) => {
    const v = String(val || '').trim().toLowerCase();
    return (v === '1' || v === 'instock' || v === 'si' || v === 'sí' || v === 'yes' || v === 'true') ? 'instock' : 'outofstock';
  };

  const cleanPrice = (val) => {
    if (val === null || val === undefined || val === '') return '';
    let price = String(val).trim();
    price = price.replace(/[$\s]/g, '');
    if (price.includes('.') && price.includes(',')) {
      const dotIdx = price.indexOf('.');
      const commaIdx = price.indexOf(',');
      if (dotIdx < commaIdx) {
        price = price.replace(/\./g, '').replace(',', '.');
      } else {
        price = price.replace(/,/g, '');
      }
    } else if (price.includes(',')) {
      price = price.replace(',', '.');
    }
    price = price.replace(/[^0-9.]/g, '');
    if (price !== '' && !isNaN(parseFloat(price))) {
      price = parseFloat(price).toFixed(2);
    }
    return price;
  };

  const parseDateToTimestamp = (dateStr, defaultHour) => {
    if (!dateStr || String(dateStr).trim() === '') return '';
    const str = String(dateStr).trim();
    if (/^\d+$/.test(str)) {
      const day = parseInt(str, 10);
      if (day >= 1 && day <= 31) {
        const now = new Date();
        return Math.floor(new Date(now.getFullYear(), now.getMonth(), day, defaultHour || 0, 0, 0).getTime() / 1000);
      }
      if (day > 31) return day;
    }
    const parsed = new Date(str.replace(/(\d{2})\/(\d{2})\/(\d{4})/, '$2/$1/$3'));
    if (!isNaN(parsed.getTime())) return Math.floor(parsed.getTime() / 1000);
    return '';
  };

  const hasValidSalePrice = (rowObj) => {
    const salePrice = cleanPrice(rowObj[profile.salePriceColumn]);
    const regularPrice = cleanPrice(rowObj[profile.priceColumn]);
    return salePrice !== '' && regularPrice !== '' && parseFloat(salePrice) < parseFloat(regularPrice);
  };

  const normalizeControlValue = (value, columnHeader, sku) => {
    const strVal = String(value || '').trim();
    if (strVal === '1') return '1';
    if (strVal === '0') return '0';
    if (strVal !== '') {
      console.warn('SKU [' + sku + '] has value [\"' + strVal + '\"] in ' + columnHeader + '. Forced to \"0\".');
    }
    return '0';
  };

  // ---- STEP 1: collect SKUs published for the active mode ----
  masterRows.forEach(row => {
    const itemVal = itemIdx !== -1 ? String(row[itemIdx] || '').trim().toUpperCase() : '';
    const tipoVal = tipoIdx !== -1 ? String(row[tipoIdx] || '').toLowerCase() : '';
    const parentVal = padreIdx !== -1 ? String(row[padreIdx] || '').trim().toUpperCase()
      : (superiorIdx !== -1 ? String(row[superiorIdx] || '').trim().toUpperCase() : '');

    if (!itemVal) return;

    const pubVal = publishedIdx !== -1 ? String(row[publishedIdx] || '').trim() : '0';
    const isPublished = pubVal === '1';

    if (tipoVal === 'variable') {
      if (isPublished) {
        publishedParentSkus.add(itemVal);
        variableSkus.add(itemVal);
      }
    } else if (tipoVal === 'variation' && parentVal) {
      if (isPublished) publishedVariationSkus.add(itemVal);
    }
  });

  // ---- STEP 2: transform every row to WooCommerce format ----
  masterRows.forEach(row => {
    const rowObj = {};
    normHeaders.forEach((header, index) => { if (header) rowObj[header] = row[index]; });

    const transformedRow = new Array(WC_HEADERS.length).fill('');
    const setVal = (wcColName, value) => {
      const idx = WC_HEADERS.indexOf(wcColName);
      if (idx !== -1) {
        let finalVal = value || '';
        if (typeof finalVal === 'string' && (finalVal.includes(',') || finalVal.includes('"') || finalVal.includes('\n') || finalVal.includes('\r'))) {
          finalVal = '"' + finalVal.replace(/"/g, '""') + '"';
        }
        transformedRow[idx] = finalVal;
        if (value && String(value).trim() !== '') mappedIndices.add(idx);
      }
    };

    const productType = rowObj[SCHEMA_COLUMNS.type] ? String(rowObj[SCHEMA_COLUMNS.type]).toLowerCase() : '';

    // Early filters
    const itemVal = String(rowObj[SCHEMA_COLUMNS.item] || '').trim();
    const nombreVal = String(rowObj[SCHEMA_COLUMNS.name] || '').trim();

    if (!itemVal) return;
    if (!nombreVal) return;
    if (!productType || !['variable', 'variation', 'simple'].includes(productType)) return;

    setVal('Visibilidad en el catálogo', 'visible');
    const generatedSku = itemVal.toUpperCase();
    setVal('SKU', generatedSku);

    let parentVal = '';
    if (padreIdx !== -1) parentVal = String(row[padreIdx] || '').trim();
    if (!parentVal && superiorIdx !== -1) parentVal = String(row[superiorIdx] || '').trim();
    const finalParent = parentVal ? parentVal.toUpperCase() : '';

    if (productType === 'variation' && !parentVal) return;

    const pubVal = publishedIdx !== -1 ? String(row[publishedIdx] || '').trim() : '0';
    const isPublished = pubVal === '1';

    if (productType === 'variable') {
      if (!publishedParentSkus.has(generatedSku)) return;
    } else if (productType === 'variation') {
      if (!publishedParentSkus.has(finalParent) || !publishedVariationSkus.has(generatedSku)) return;
      if (!variableSkus.has(finalParent)) quality.brokenParents++;
    }

    setVal('Superior', finalParent);
    setVal('Tipo', rowObj[SCHEMA_COLUMNS.type]);
    setVal('Nombre', rowObj[SCHEMA_COLUMNS.name]);
    setVal('Categorías', rowObj[SCHEMA_COLUMNS.category] || '');

    // ---- Mode-driven fields ----
    const shortDesc = rowObj[profile.shortDescriptionColumn] || '';
    if (isPublished && !shortDesc) quality.missingShortDesc++;

    setVal('Descripción corta', shortDesc);
    setVal('Descripción', rowObj[profile.longDescriptionColumn] || '');
    setVal('Precio normal', cleanPrice(rowObj[profile.priceColumn]));
    setVal('Precio rebajado', cleanPrice(rowObj[profile.salePriceColumn]));
    setVal('Publicado', String(rowObj[profile.publishedColumn] || '').trim() === '1' ? 'publish' : 'draft');

    if (productType === 'variation' && profile.variationsForceInstock === true) {
      setVal('¿Existencias?', 'instock');
    } else {
      setVal('¿Existencias?', normalizeStock(rowObj[profile.stockColumn]));
    }
    if (profile.stockQuantityColumn) {
      setVal('Inventario', rowObj[profile.stockQuantityColumn] || '');
    }
    setVal('Cantidad de bajo inventario', rowObj[profile.lowStockColumn] || '');

    // Raw sale date columns (consumed by the native importer mapping);
    // the mode's own columns are used so retail and wholesale never leak
    // sale dates into each other.
    setVal('Día en que empieza el precio rebajado', rowObj[profile.saleStartColumn] || '');
    setVal('Día en que termina el precio rebajado', rowObj[profile.saleEndColumn] || '');
    setVal('Peso (kg)', rowObj[SCHEMA_COLUMNS.weight] || '');
    setVal('Longitud (cm)', rowObj[SCHEMA_COLUMNS.length] || '');
    setVal('Anchura (cm)', rowObj[SCHEMA_COLUMNS.width] || '');
    setVal('Altura (cm)', rowObj[SCHEMA_COLUMNS.height] || '');
    setVal('Clase de envío', rowObj[SCHEMA_COLUMNS.shippingClass] || '');

    const images = MASTER_IMAGE_COLUMNS
      .filter(col => rowObj[col] && String(rowObj[col]).trim() !== '')
      .map(col => String(rowObj[col]).trim());
    setVal('Imágenes', images.join(', '));

    const colorVal = rowObj[SCHEMA_COLUMNS.color] || rowObj[SCHEMA_COLUMNS.colorVariable] || '';
    if (colorVal) setVal('Swatches Attributes', 'Color|' + colorVal);

    ATTRIBUTE_CONFIGS.forEach((cfg, i) => {
      const val = rowObj[cfg.valueColumn] || (cfg.fallbackColumn ? rowObj[cfg.fallbackColumn] : '');
      setVal('Nombre del atributo ' + (i + 1), cfg.name);
      setVal('Valor(es) del atributo ' + (i + 1), val);
      setVal('Atributo visible ' + (i + 1), '1');
      setVal('Atributo global ' + (i + 1), '1');
    });

    const hasSale = hasValidSalePrice(rowObj);
    const saleStartTs = hasSale ? parseDateToTimestamp(rowObj[profile.saleStartColumn], 0) : '';
    const saleEndTs = hasSale ? parseDateToTimestamp(rowObj[profile.saleEndColumn], 23) : '';

    setVal('Meta: _sale_price_dates_from', saleStartTs);
    setVal('Meta: _sale_price_dates_to', saleEndTs);
    setVal('Insert', normalizeControlValue(rowObj[SCHEMA_COLUMNS.controlInsert], 'Insert', generatedSku));
    setVal('Update', normalizeControlValue(rowObj[SCHEMA_COLUMNS.controlUpdate], 'Update', generatedSku));
    setVal('Delete', normalizeControlValue(rowObj[SCHEMA_COLUMNS.controlDelete], 'Delete', generatedSku));

    if (productType === 'variation') {
      if (images.length > 0) setVal('Meta: _wc_gfa_gallery', images.join(', '));
      if (shortDesc) setVal('Meta: _variation_short_description', shortDesc);

      variations.push(transformedRow);
      if (finalParent) {
        if (!variationsByParent.has(finalParent)) variationsByParent.set(finalParent, []);
        variationsByParent.get(finalParent).push(transformedRow);
      }
    } else {
      if (images.length > 0) setVal('Meta: _wc_gfa_gallery', images.join(', '));
      parents.push(transformedRow);
    }
  });

  // ---- STEP 3: saturate variable parents with their children's attribute values ----
  const skuIdx = WC_HEADERS.indexOf('SKU');
  const typeIdx = WC_HEADERS.indexOf('Tipo');

  ATTRIBUTE_CONFIGS.forEach((cfg, i) => {
    const attrValIdx = WC_HEADERS.indexOf('Valor(es) del atributo ' + (i + 1));
    if (attrValIdx === -1) return;

    parents.forEach(parentRow => {
      const parentSku = parentRow[skuIdx];
      const parentType = parentRow[typeIdx];
      if (!parentSku || String(parentType).toLowerCase() !== 'variable') return;

      const childVariations = variationsByParent.get(parentSku) || [];
      if (childVariations.length === 0) return;

      const values = new Set();
      childVariations.forEach(varRow => {
        const val = varRow[attrValIdx];
        if (val && String(val).trim() !== '') values.add(String(val).trim());
      });

      if (values.size > 0) parentRow[attrValIdx] = [...values].join(', ');
    });
  });

  // ---- STEP 4: propagate sale windows from variations to their parent ----
  const saleFromIdx = WC_HEADERS.indexOf('Meta: _sale_price_dates_from');
  const saleToIdx = WC_HEADERS.indexOf('Meta: _sale_price_dates_to');

  if (saleFromIdx !== -1 && saleToIdx !== -1) {
    parents.forEach(parentRow => {
      const parentSku = parentRow[skuIdx];
      const parentType = parentRow[typeIdx];
      if (!parentSku || String(parentType).toLowerCase() !== 'variable') return;

      const childVariations = variationsByParent.get(parentSku) || [];
      if (childVariations.length === 0) return;

      let minFrom = null;
      let maxTo = null;
      let hasAnySale = false;

      childVariations.forEach(varRow => {
        const fromVal = varRow[saleFromIdx];
        const toVal = varRow[saleToIdx];

        if (fromVal && String(fromVal).trim() !== '') {
          const ts = parseInt(String(fromVal).trim(), 10);
          if (!isNaN(ts)) { hasAnySale = true; if (minFrom === null || ts < minFrom) minFrom = ts; }
        }
        if (toVal && String(toVal).trim() !== '') {
          const ts = parseInt(String(toVal).trim(), 10);
          if (!isNaN(ts)) { hasAnySale = true; if (maxTo === null || ts > maxTo) maxTo = ts; }
        }
      });

      if (hasAnySale) {
        if (minFrom !== null) parentRow[saleFromIdx] = minFrom;
        if (maxTo !== null) parentRow[saleToIdx] = maxTo;
      }
    });
  }

  // ---- STEP 5: order parents followed by their variations ----
  const finalData = [WC_HEADERS];
  const processedSkus = new Set();

  parents.forEach(parentRow => {
    const pSku = parentRow[skuIdx];
    finalData.push(parentRow);
    processedSkus.add(pSku);
    const children = variationsByParent.get(pSku) || [];
    children.forEach(cRow => { finalData.push(cRow); processedSkus.add(cRow[skuIdx]); });
  });

  variations.forEach(vRow => {
    if (!processedSkus.has(vRow[skuIdx])) finalData.push(vRow);
  });

  return { data: finalData, mappedColsCount: mappedIndices.size, quality: quality };
}

// ============================================================
// ARRAY -> CSV STRING (RFC 4180)
// ============================================================
function arrayToCsv(data) {
  return data.map(row =>
    row.map(cell => {
      const str = String(cell ?? '');
      if (str.includes(',') || str.includes('\n') || str.includes('"') || str.includes(';')) {
        return '"' + str.replace(/"/g, '""') + '"';
      }
      return str;
    }).join(',')
  ).join('\n');
}

// ============================================================
// UPLOAD CSV TO MEDIA LIBRARY VIA WP REST API
// The attachment is created as "private" first (always valid), then
// flipped to "inherit" with a PATCH override. Three attempts with
// backoff; a 401 is surfaced with an actionable message.
// ============================================================
function uploadCsvToWP(site, csvContent) {
  const url = site.url + '/wp-json/wp/v2/media';
  const fileName = site.csvName;

  const boundary = '----WCSyncBoundary' + Date.now();
  const payload = Utilities.newBlob(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="file"; filename="' + fileName + '"\r\n' +
    'Content-Type: text/csv\r\n\r\n' +
    csvContent + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="title"\r\n\r\n' +
    fileName + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="status"\r\n\r\n' +
    'private\r\n' +
    '--' + boundary + '--\r\n',
    'multipart/form-data; boundary=' + boundary
  );

  const auth = 'Basic ' + Utilities.base64Encode(site.appUser + ':' + site.appPass);

  const options = {
    method: 'post',
    payload: payload,
    contentType: 'multipart/form-data; boundary=' + boundary,
    headers: { Authorization: auth },
    muteHttpExceptions: true,
    timeout: 60000
  };

  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = UrlFetchApp.fetch(url, options);
      const code = response.getResponseCode();
      const body = response.getContentText();

      if (code === 201) {
        const result = JSON.parse(body);
        const mediaId = result.id;

        // Second step: update the attachment to "inherit" via PATCH.
        const updateUrl = site.url + '/wp-json/wp/v2/media/' + mediaId;
        const updateOptions = {
          method: 'post', // WP REST API uses POST with X-HTTP-Method-Override for PATCH.
          payload: JSON.stringify({ status: 'inherit' }),
          contentType: 'application/json',
          headers: {
            Authorization: auth,
            'X-HTTP-Method-Override': 'PATCH'
          },
          muteHttpExceptions: true,
          timeout: 30000
        };

        try {
          const updateResponse = UrlFetchApp.fetch(updateUrl, updateOptions);
          if (updateResponse.getResponseCode() === 200) {
            console.log('CSV uploaded and set to "inherit": attachment ' + mediaId + ', URL ' + result.source_url);
          } else {
            console.log('CSV uploaded but could not be set to "inherit": ' + updateResponse.getContentText());
          }
        } catch (e) {
          console.log('CSV uploaded but update to "inherit" failed: ' + e.toString());
        }

        console.log('CSV uploaded to ' + site.url + ': attachment ' + mediaId + ', URL ' + result.source_url);
        return result;
      }

      if (code === 401) {
        throw new Error('Authentication failed (401) for user "' + site.appUser + '" on ' + site.url + '. Check the Application Password.');
      }

      lastError = 'HTTP ' + code + ': ' + body;
      console.log('Attempt ' + attempt + '/3 failed for site "' + site.key + '": ' + lastError);

    } catch (e) {
      lastError = e.toString();
      console.log('Attempt ' + attempt + '/3 error for site "' + site.key + '": ' + lastError);
    }

    if (attempt < 3) Utilities.sleep(2000 * attempt);
  }

  throw new Error('Upload to ' + site.url + ' failed after 3 attempts: ' + lastError);
}

// ============================================================
// SAVE CSV HISTORY TO DRIVE (NON-BLOCKING, 7-DAY RETENTION)
// ============================================================
function saveCsvToDrive(config, results) {
  try {
    let folder;
    if (config.driveFolderId) {
      folder = DriveApp.getFolderById(config.driveFolderId);
    } else {
      const folders = DriveApp.getFoldersByName(config.csvFolderName);
      folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(config.csvFolderName);
    }

    const timestamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd_HHmmss');
    results.forEach(result => {
      folder.createFile(Utilities.newBlob(result.csv, 'text/csv', result.site.key + '_' + timestamp + '.csv'));
    });

    const cutoff = new Date(Date.now() - 7 * 86400000);
    const files = folder.getFiles();
    while (files.hasNext()) {
      const file = files.next();
      if (file.getDateCreated() < cutoff) file.setTrashed(true);
    }

    console.log('CSV history saved to Drive.');
  } catch (e) {
    console.log('Drive history save skipped (non-blocking): ' + e.toString());
  }
}

// ============================================================
// TRIGGER WEBHOOK FOR AN IMMEDIATE IMPORT RUN
// The site must expose POST /wp-json/<WEBHOOK_ROUTE> and accept
// requests carrying "Authorization: Bearer <WEBHOOK_SECRET>".
// ============================================================
function triggerWebhook(config, site) {
  const url = site.url + '/wp-json/' + config.webhookRoute;

  try {
    UrlFetchApp.fetch(url, {
      method: 'post',
      headers: { Authorization: 'Bearer ' + config.webhookSecret },
      muteHttpExceptions: true,
      timeout: 10000
    });
    console.log('Webhook triggered for site "' + site.key + '" (' + site.url + ').');
  } catch (e) {
    console.log('Webhook failed for site "' + site.key + '" (non-blocking; the site cron will pick it up): ' + e.toString());
  }
}