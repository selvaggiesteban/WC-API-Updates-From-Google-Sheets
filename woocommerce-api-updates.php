<?php
/**
 * Plugin Name: WooCommerce API Updates From Google Sheets
 * Description: Companion plugin for the Google Sheets sync engine. Bridges the native WooCommerce CSV importer (Spanish headers), normalizes the publication status, resolves variation galleries (image URLs to attachment IDs), stores variation short descriptions and custom variation titles, and swaps the product title and gallery on variation change (XStore theme compatible). Optionally exposes an authenticated REST endpoint to log sync executions.
 * Version: 5.0.0
 * Author: Esteban Selvaggi
 * Plugin URI: https://github.com/selvaggiesteban/WC-API-Updates-From-Google-Sheets
 * License: GPL-2.0-or-later
 *
 * Hooks used (verified on WooCommerce 11.2.1):
 *  - woocommerce_csv_product_import_mapped_columns        (class-wc-product-csv-importer-controller.php)
 *  - woocommerce_product_importer_pre_expand_data         (class-wc-product-csv-importer.php)
 *  - woocommerce_product_import_inserted_product_object   (abstract-wc-product-importer.php)
 *
 * Debug: define('WC_API_UPDATES_DEBUG', true) in wp-config.php to write
 * diagnostic entries to the PHP error log.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'WC_API_UPDATES_VERSION', '5.0.0' );

/**
 * Forces the XStore theme variation gallery on. The theme uses its own gallery
 * system (et_variation_gallery_images) that requires the "enable_variation_gallery"
 * option to be active. We force it through filters.
 */
add_filter( 'etheme_theme_variation_gallery_enabled', '__return_true' );

/**
 * Same for older XStore themes (e.g. 9.7.8) that lack
 * etheme_theme_variation_gallery_enabled() and gate the
 * tmpl-et-variation-gallery-*-template templates on this option directly.
 * Without those templates wp.template() fails and the gallery swap renders nothing.
 */
add_filter( 'etheme_single_product_variation_gallery', '__return_true' );

/**
 * Older XStore themes lack etheme_theme_variation_gallery_enabled():
 * etheme_available_variation_gallery() aborts in woo.php on
 * `! etheme_get_option('enable_variation_gallery', 0)`, so the
 * woocommerce_available_variation payload arrives WITHOUT
 * 'variation_gallery_images' and no gallery swap can work.
 * The option is forced only when the theme lacks that function
 * (sites on the new theme keep their own filter, so they stay untouched).
 */
add_filter( 'et_option_enable_variation_gallery', function( $valor ) {
	if ( ! empty( $valor ) ) {
		return $valor;
	}
	return function_exists( 'etheme_theme_variation_gallery_enabled' ) ? $valor : 1;
} );

/**
 * Ensures the theme variation gallery filter is always registered.
 * The theme removes it on 'woocommerce_product_loop_start' and restores it on
 * 'woocommerce_product_loop_end', but outside the loop (AJAX, CLI, REST) it
 * stays disabled. We register it again here.
 */
add_action( 'init', function() {
	if ( function_exists( 'etheme_available_variation_gallery' ) ) {
		add_filter( 'woocommerce_available_variation', 'etheme_available_variation_gallery', 90, 3 );
	}
}, 0 );

/**
 * Fix for a bug in the XStore theme's etheme_get_theme_variation_gallery_meta_ids().
 * The getter does not explode comma-separated strings, so it only reads the first ID.
 * We filter 'etheme_variation_gallery_image_ids' to correct the IDs.
 */
add_filter( 'etheme_variation_gallery_image_ids', function( $ids, $variation, $source ) {
	if ( 'xstore' === $source && is_string( $ids ) && '' !== $ids ) {
		// Legacy format arrives as a string: explode by commas.
		$ids = array_map( 'absint', explode( ',', $ids ) );
	}
	return array_values( array_unique( array_filter( array_map( 'absint', (array) $ids ) ) ) );
}, 10, 3 );

/**
 * Exposes the real variation title in the woocommerce_available_variation payload.
 * The footer script uses it to replace the product H1 when a variation is selected.
 *
 * @param array  $available_variation Variation data.
 * @param WC_Product $product          Parent product.
 * @param WC_Product_Variable|WC_Product $variation  Variation.
 * @return array
 */
add_filter( 'woocommerce_available_variation', 'wcapi_available_variation_title', 95, 3 );
function wcapi_available_variation_title( $available_variation, $product, $variation ) {
	if ( ! is_array( $available_variation ) || ! $variation instanceof WC_Product ) {
		return $available_variation;
	}

	$title = trim( (string) $variation->get_meta( '_et_product_variation_title', true ) );

	// Fallback: the name WooCommerce generates for the variation.
	$available_variation['variation_title'] = ( '' !== $title ) ? $title : $variation->get_name();

	return $available_variation;
}

/**
 * Swaps the product H1 and the gallery when a variation is selected
 * (and restores them on "Clear"). The XStore theme never updates the H1,
 * so this is done with a self-contained script that does not depend on
 * etTheme's timing: it waits for jQuery, wp.template and the variations
 * form on its own.
 */
add_action( 'wp_footer', function() {
	if ( ! is_product() ) {
		return;
	}
	?>
	<script>
	(function () {
		var MAX_ATTEMPTS = 200; // ~10 s checking every 50 ms; gives up silently afterwards.
		var attempts = 0;

		function conditionsReady() {
			return !!window.jQuery
				&& !!window.wp
				&& 'function' === typeof window.wp.template
				&& !!document.querySelector('form.variations_form');
		}

		function boot() {
			if (conditionsReady()) {
				try {
					init(window.jQuery);
				} catch (e) {
					// Never leak exceptions into the rest of the page.
				}
				return;
			}

			attempts++;

			if (attempts >= MAX_ATTEMPTS) {
				return;
			}

			setTimeout(boot, 50);
		}

		function init($) {
			var $form = $('form.variations_form').first();

			if (!$form.length) {
				return;
			}

			var $title = $('h1.product_title').first();
			var parentTitle = $title.length ? $title.text() : '';
			var pendingDefaultFetch = false;

			// Full replacement of the gallery HTML (1 or N images) so no stale
			// slides remain: the theme's single-image path only overwrites the
			// first slide, which is the defect avoided here.
			function paintGallery(images) {
				if (!Array.isArray(images) || !images.length) {
					return;
				}

				if (!window.wp || 'function' !== typeof window.wp.template) {
					return;
				}

				var sliderTemplate, thumbTemplate, sliderHtml, thumbHtml, i, data;

				try {
					sliderTemplate = window.wp.template('et-variation-gallery-slider-template');
					thumbTemplate = window.wp.template('et-variation-gallery-thumbnail-template');

					if ('function' !== typeof sliderTemplate || 'function' !== typeof thumbTemplate) {
						return;
					}

					sliderHtml = '';
					thumbHtml = '';

					for (i = 0; i < images.length; i++) {
						data = $.extend({}, images[i], { index: i });
						sliderHtml += sliderTemplate(data);
						thumbHtml += thumbTemplate(data);
					}
				} catch (e) {
					return;
				}

				var $main = $('.swiper-control-top .main-images');
				var $thumbs = $('.thumbnails-list');

				if ($main.length) {
					$main.html(sliderHtml);
				}

				if ($thumbs.length) {
					$thumbs.html(thumbHtml);
				}

				if (window.etTheme) {
					if ('function' === typeof window.etTheme.global_image_lazy) {
						try {
							window.etTheme.global_image_lazy();
						} catch (e) {}
					}

					if ('function' === typeof window.etTheme.resizeVideo) {
						try {
							window.etTheme.resizeVideo();
						} catch (e) {}
					}
				}

				$(window).trigger('resize');
			}

			// Product H1 + gallery on variation selection.
			$form.on('found_variation', function (event, variation) {
				if (!variation) {
					return;
				}

				if ($title.length && variation.variation_title) {
					$title.text(variation.variation_title);
				}

				paintGallery(variation.variation_gallery_images);
			});

			// Restores the parent title and the default gallery on reset ("Clear").
			$form.on('reset_data', function () {
				if ($title.length && parentTitle) {
					$title.text(parentTitle);
				}

				var cached = $form.data('et_variation_gallery_default');

				if (Array.isArray(cached) && cached.length) {
					paintGallery(cached);
					return;
				}

				if (pendingDefaultFetch) {
					return;
				}

				pendingDefaultFetch = true;

				var url = window.ajaxurl || '/wp-admin/admin-ajax.php';
				var productId = $form.data('product_id') || 0;

				$.post(url, {
					action: 'et_get_default_variation_gallery',
					product_id: productId
				}).done(function (response) {
					var images = response;

					// The response may be the array directly or wrapped in .data.
					if (!Array.isArray(images) && response && Array.isArray(response.data)) {
						images = response.data;
					}

					if ('string' === typeof images) {
						try {
							images = JSON.parse(images);
						} catch (e) {
							images = null;
						}
					}

					if (Array.isArray(images) && images.length) {
						$form.data('et_variation_gallery_default', images);
						paintGallery(images);
					}
				}).always(function () {
					// On failure the next reset retries; on success the cache
					// avoids any further requests.
					pendingDefaultFetch = false;
				});
			});
		}

		boot();
	})();
	</script>
	<?php
}, 20 );

/**
 * Disables et-woo-swatches to avoid conflicts with woo-variation-swatches
 * and to let the found_variation event fire correctly.
 */
add_action( 'wp_enqueue_scripts', function() {
	if ( is_product() ) {
		wp_dequeue_script( 'et-woo-swatches' );
		wp_deregister_script( 'et-woo-swatches' );
	}
}, 20 );

/**
 * Diagnostic log. Writes only when WC_API_UPDATES_DEBUG is true in wp-config.php.
 *
 * @param string $message Message.
 */
function wcapi_log( $message ) {
	if ( defined( 'WC_API_UPDATES_DEBUG' ) && WC_API_UPDATES_DEBUG ) {
		error_log( '[WC-API-UPDATES] ' . $message );
	}
}

/* =====================================================================
 * 1) SPANISH HEADER MAPPING
 * ===================================================================== */

/**
 * Normalizes a header: strips accents, lowercases, collapses whitespace.
 *
 * @param string $header Raw header.
 * @return string
 */
function wcapi_norm_header( $header ) {
	$header = (string) $header;
	$header = str_replace( array( "\xC2\xA0", "\xE2\x80\x8B" ), ' ', $header );
	$header = trim( $header );
	$header = preg_replace( '/\s+/u', ' ', $header );
	$header = remove_accents( $header );
	return function_exists( 'mb_strtolower' ) ? mb_strtolower( $header, 'UTF-8' ) : strtolower( $header );
}

/**
 * Normalized header -> internal WooCommerce key table.
 *
 * @return array
 */
function wcapi_header_table() {
	static $table = null;

	if ( null !== $table ) {
		return $table;
	}

	$table = array(
		'product id'                                  => 'id',
		'product variation id'                        => '', // Resolved by SKU.
		'tipo'                                        => 'type',
		'sku'                                         => 'sku',
		'gtin, upc, ean o isbn'                       => 'global_unique_id',
		'nombre'                                      => 'name',
		'publicado'                                   => 'published',
		'¿esta destacado?'                            => 'featured',
		'visibilidad en el catalogo'                  => 'catalog_visibility',
		'descripcion corta'                           => 'short_description',
		'descripcion'                                 => 'description',
		'dia en que empieza el precio rebajado'       => 'date_on_sale_from',
		'dia en que termina el precio rebajado'       => 'date_on_sale_to',
		'estado del impuesto'                         => 'tax_status',
		'clase de impuesto'                           => 'tax_class',
		'¿existencias?'                               => 'stock_status',
		'inventario'                                  => 'stock_quantity',
		'cantidad de bajo inventario'                 => 'low_stock_amount',
		'¿permitir reservas de productos agotados?'   => 'backorders',
		'¿vendido individualmente?'                   => 'sold_individually',
		'peso (kg)'                                   => 'weight',
		'longitud (cm)'                               => 'length',
		'anchura (cm)'                                => 'width',
		'altura (cm)'                                 => 'height',
		'¿permitir valoraciones de clientes?'         => 'reviews_allowed',
		'nota de compra'                              => 'purchase_note',
		'precio rebajado'                             => 'sale_price',
		'precio normal'                               => 'regular_price',
		'categorias'                                  => 'category_ids',
		'etiquetas'                                   => 'tag_ids',
		'clase de envio'                              => 'shipping_class_id',
		'imagenes'                                    => 'images',
		'limite de descargas'                         => 'download_limit',
		'dias de caducidad de la descarga'            => 'download_expiry',
		'superior'                                    => 'parent_id',
		'productos agrupados'                         => 'grouped_products',
		'ventas dirigidas'                            => 'upsell_ids',
		'ventas cruzadas'                             => 'cross_sell_ids',
		'url externa'                                 => 'product_url',
		'texto del boton'                             => 'button_text',
		'posicion'                                    => 'menu_order',
		'swatches attributes'                         => '',
		'marcas'                                      => '',
		'insert'                                      => '',
		'update'                                      => '',
		'delete'                                      => '',
	);

	return $table;
}

/**
 * Resolves the internal key for a raw header.
 *
 * @param string $raw_header Header exactly as it appears in the CSV.
 * @return string|null Internal key, '' to ignore, null when unknown.
 */
function wcapi_resolve_key( $raw_header ) {
	$raw = trim( (string) $raw_header );

	// Meta: keeps the original meta key name (case-sensitive).
	if ( preg_match( '/^meta\s*:\s*(.+)$/iu', $raw, $m ) ) {
		$key = trim( $m[1] );
		return '' === $key ? '' : 'meta:' . $key;
	}

	$norm = wcapi_norm_header( $raw );

	// Numbered attributes.
	if ( preg_match( '/^nombre del atributo (\d+)$/', $norm, $m ) ) {
		return 'attributes:name' . $m[1];
	}
	if ( preg_match( '/^valor\(es\) del atributo (\d+)$/', $norm, $m ) ) {
		return 'attributes:value' . $m[1];
	}
	if ( preg_match( '/^atributo visible (\d+)$/', $norm, $m ) ) {
		return 'attributes:visible' . $m[1];
	}
	if ( preg_match( '/^atributo global (\d+)$/', $norm, $m ) ) {
		return 'attributes:taxonomy' . $m[1];
	}
	if ( preg_match( '/^atributo predeterminado (\d+)$/', $norm, $m ) ) {
		return 'attributes:default' . $m[1];
	}

	$table = wcapi_header_table();

	return array_key_exists( $norm, $table ) ? $table[ $norm ] : null;
}

/**
 * Forces the column mapping. Priority 10000 beats auto_map_user_preferences
 * (9999), which would reuse the last manual mapping.
 */
add_filter( 'woocommerce_csv_product_import_mapped_columns', 'wcapi_force_mapping', 10000, 2 );
function wcapi_force_mapping( $headers, $raw_headers ) {
	foreach ( (array) $raw_headers as $index => $raw ) {
		$key = wcapi_resolve_key( $raw );
		if ( null !== $key ) {
			$headers[ $index ] = $key;
		}
	}

	wcapi_log( 'forced mapping: ' . wp_json_encode( $headers ) );

	return $headers;
}

/**
 * Also registers the Spanish headers as default mappings, so step 2 of the
 * importer shows them already resolved.
 */
add_filter( 'woocommerce_csv_product_import_mapping_default_columns', 'wcapi_default_columns' );
function wcapi_default_columns( $mappings ) {
	$extra = array();

	foreach ( wcapi_header_table() as $norm => $key ) {
		if ( '' !== $key ) {
			$extra[ $norm ] = $key;
		}
	}

	return array_merge( (array) $mappings, $extra );
}

/* =====================================================================
 * 2) NORMALIZATION BEFORE expand_data()
 * ===================================================================== */

/**
 * Strips a pair of wrapping double quotes from a whole value.
 * The CSV generator quotes values containing commas or line breaks.
 *
 * @param mixed $value Value.
 * @return mixed
 */
function wcapi_strip_wrapping_quotes( $value ) {
	if ( ! is_string( $value ) ) {
		return $value;
	}

	$trimmed = trim( $value );

	if ( strlen( $trimmed ) >= 2 && '"' === $trimmed[0] && '"' === substr( $trimmed, -1 ) ) {
		return substr( $trimmed, 1, -1 );
	}

	return $value;
}

/**
 * Cleans loose quotes at the edges of an already comma-split array.
 *
 * @param array $values Values.
 * @return array
 */
function wcapi_strip_array_quotes( $values ) {
	if ( ! is_array( $values ) || empty( $values ) ) {
		return $values;
	}

	$keys  = array_keys( $values );
	$first = reset( $keys );
	$last  = end( $keys );

	foreach ( $values as $k => $v ) {
		if ( ! is_string( $v ) ) {
			continue;
		}
		$v = trim( $v );
		if ( $k === $first ) {
			$v = ltrim( $v, '"' );
		}
		if ( $k === $last ) {
			$v = rtrim( $v, '"' );
		}
		$values[ $k ] = trim( $v );
	}

	return $values;
}

/**
 * Converts a "Publicado" value to the scale WooCommerce expects:
 * 1 = published, 0 = private, -1 = draft, 2 = pending.
 *
 * @param mixed $value Raw value.
 * @return int|null
 */
function wcapi_published_to_int( $value ) {
	$value = strtolower( trim( (string) $value ) );

	if ( '' === $value ) {
		return null;
	}

	if ( in_array( $value, array( '1', 'publish', 'published', 'publicado', 'true', 'yes', 'si', 'sí' ), true ) ) {
		return 1;
	}
	if ( in_array( $value, array( '0', 'private', 'privado' ), true ) ) {
		return 0;
	}
	if ( in_array( $value, array( '-1', 'draft', 'borrador', 'false', 'no' ), true ) ) {
		return -1;
	}
	if ( in_array( $value, array( '2', 'pending' ), true ) ) {
		return 2;
	}

	// Unknown value: numeric values are kept as-is, anything else publishes.
	return is_numeric( $value ) ? (int) $value : 1;
}

/**
 * Replaces the "published" column parser to accept the values WooCommerce
 * exports in Spanish ("publish", "draft", "private", "pending") in addition
 * to the native numeric scale (1, 0, -1, 2).
 *
 * The native parser does floatval( "publish" ) = 0, which turned every
 * published product into a private one.
 *
 * @param string $value Raw column value.
 * @return int|string WooCommerce scale, or '' when empty.
 */
function wcapi_parse_published( $value ) {
	if ( '' === trim( (string) $value ) ) {
		return '';
	}

	$parsed = wcapi_published_to_int( $value );

	return null === $parsed ? '' : $parsed;
}

/**
 * Injects wcapi_parse_published() into the column mapped as "published".
 *
 * Callbacks are indexed by column position, so the position is resolved
 * from the already-mapped keys.
 *
 * @param array                          $callbacks Callbacks by index.
 * @param WC_Product_CSV_Importer|object $importer  Active importer.
 * @return array
 */
add_filter( 'woocommerce_product_importer_formatting_callbacks', 'wcapi_formatting_callbacks', 10, 2 );
function wcapi_formatting_callbacks( $callbacks, $importer ) {
	if ( ! is_object( $importer ) || ! method_exists( $importer, 'get_mapped_keys' ) ) {
		return $callbacks;
	}

	foreach ( (array) $importer->get_mapped_keys() as $index => $heading ) {
		if ( 'published' === $heading ) {
			$callbacks[ $index ] = 'wcapi_parse_published';
		}
	}

	return $callbacks;
}

add_filter( 'woocommerce_product_importer_pre_expand_data', 'wcapi_pre_expand_data' );
function wcapi_pre_expand_data( $data ) {
	if ( ! is_array( $data ) ) {
		return $data;
	}

	foreach ( $data as $key => $value ) {
		if ( is_array( $value ) ) {
			$data[ $key ] = wcapi_strip_array_quotes( $value );
		} elseif ( is_string( $value ) ) {
			$data[ $key ] = wcapi_strip_wrapping_quotes( $value );
		}
	}

	// Images must point at the current site so the WooCommerce importer
	// resolves them against the local Media Library without downloading.
	if ( isset( $data['images'] ) && is_array( $data['images'] ) ) {
		foreach ( $data['images'] as $i => $image ) {
			if ( is_string( $image ) && preg_match( '#^https?://#i', $image ) ) {
				$data['images'][ $i ] = wcapi_localize_image_url( $image );
			}
		}
	}

	return $data;
}

/**
 * If the image already exists in this site's Media Library, returns its
 * canonical local URL. Otherwise returns the original URL untouched.
 *
 * @param string $url Image URL as it appears in the CSV.
 * @return string
 */
function wcapi_localize_image_url( $url ) {
	$attachment_id = wcapi_url_to_attachment_id( $url );

	if ( ! $attachment_id ) {
		return $url;
	}

	$file = get_post_meta( $attachment_id, '_wp_attached_file', true );

	if ( ! $file ) {
		return $url;
	}

	$uploads = wp_upload_dir( null, false );

	return trailingslashit( $uploads['baseurl'] ) . ltrim( $file, '/' );
}

/* =====================================================================
 * 3) POST-IMPORT PROCESSING
 * ===================================================================== */

add_action( 'woocommerce_product_import_inserted_product_object', 'wcapi_after_import', 20, 2 );
function wcapi_after_import( $product, $data ) {
	if ( ! $product instanceof WC_Product ) {
		return;
	}

	$product_id = $product->get_id();
	$needs_save = false;

	// --- Custom meta coming from the CSV -------------------------
	if ( ! empty( $data['meta_data'] ) && is_array( $data['meta_data'] ) ) {
		foreach ( $data['meta_data'] as $meta ) {
			if ( ! is_array( $meta ) || ! isset( $meta['key'] ) ) {
				continue;
			}

			$meta_key   = trim( (string) $meta['key'] );
			$meta_value = isset( $meta['value'] ) ? $meta['value'] : '';

			if ( '_wc_gfa_gallery' === $meta_key ) {
				$ids = wcapi_gallery_to_ids( $meta_value );
				if ( ! empty( $ids ) ) {
					$ids_csv = implode( ',', $ids );
					// WC Gallery For Attributes plugin (expects a CSV string)
					update_post_meta( $product_id, '_wc_gfa_gallery', $ids_csv );
					// XStore theme (et_variation_gallery_images expects an ARRAY to avoid a getter bug)
					update_post_meta( $product_id, 'et_variation_gallery_images', $ids );
					// Legacy Additional Variation Images fallback (expects a CSV string)
					update_post_meta( $product_id, '_wc_additional_variation_images', $ids_csv );
					wcapi_log( sprintf( 'gallery %s -> %s (product %d)', is_array( $meta_value ) ? wp_json_encode( $meta_value ) : $meta_value, $ids_csv, $product_id ) );
				} else {
					wcapi_log( sprintf( 'gallery unresolved on product %d: %s', $product_id, is_array( $meta_value ) ? wp_json_encode( $meta_value ) : $meta_value ) );
				}
			} elseif ( '_variation_short_description' === $meta_key ) {
				$short = wcapi_strip_wrapping_quotes( (string) $meta_value );
				if ( '' !== trim( $short ) ) {
					update_post_meta( $product_id, '_variation_short_description', wp_kses_post( $short ) );
				}
			}
		}
	}

	// --- Variations --------------------------------------------------
	if ( $product->is_type( 'variation' ) ) {
		// "Active" checkbox: in WooCommerce an active variation is post_status = publish.
		if ( 'publish' !== $product->get_status() ) {
			$product->set_status( 'publish' );
			$needs_save = true;
		}

		// Variation title: WooCommerce 11.x generates it as "Parent - attributes".
		// We store it in _et_product_variation_title (the key the XStore theme
		// expects) and apply it through the woocommerce_product_variation_title +
		// woocommerce_product_title filters at priority 20, so it runs AFTER the
		// theme filter (etheme_variation_title, priority 10).
		$name = isset( $data['name'] ) ? trim( (string) $data['name'] ) : '';
		if ( '' !== $name ) {
			$current = (string) $product->get_meta( '_et_product_variation_title', true );
			if ( $current !== $name ) {
				$product->update_meta_data( '_et_product_variation_title', $name );
				$needs_save = true;
			}
		}

		// Fallback short description (when the CSV has no explicit meta).
		if ( empty( get_post_meta( $product_id, '_variation_short_description', true ) ) && ! empty( $data['short_description'] ) ) {
			update_post_meta( $product_id, '_variation_short_description', wp_kses_post( wcapi_strip_wrapping_quotes( (string) $data['short_description'] ) ) );
		}
	}

	if ( $needs_save ) {
		$product->save();
	}

	wcapi_log( sprintf( 'post-process %d (%s) status=%s', $product_id, $product->get_type(), $product->get_status() ) );
}

/**
 * Applies the variation name coming from the CSV.
 *
 * WooCommerce 11.x generates the variation title as "Parent product - attributes",
 * so the CSV name is lost on every save. This filter restores it. It uses the
 * _et_product_variation_title meta key expected by the XStore theme and runs at
 * priority 20 to beat the theme filter (etheme_variation_title, priority 10).
 *
 * @param string     $title   Title generated by WooCommerce.
 * @param WC_Product $product Variation.
 * @return string
 */
function wcapi_variation_title( $title, $product ) {
	if ( ! $product instanceof WC_Product || ! $product->is_type( 'variation' ) ) {
		return $title;
	}

	$custom = $product->get_meta( '_et_product_variation_title', true );

	if ( is_string( $custom ) && '' !== trim( $custom ) ) {
		return $custom;
	}

	return $title;
}

// Hooked into both filters at priority 20 (after the XStore theme, which uses 10).
add_filter( 'woocommerce_product_variation_title', 'wcapi_variation_title', 20, 2 );
add_filter( 'woocommerce_product_title', 'wcapi_variation_title', 20, 2 );

/* =====================================================================
 * 4) GALLERY: URLs -> MEDIA LIBRARY IDs
 * ===================================================================== */

/**
 * Converts a _wc_gfa_gallery value (IDs or URLs) into a list of IDs.
 *
 * @param mixed $value CSV value.
 * @return int[]
 */
function wcapi_gallery_to_ids( $value ) {
	if ( is_array( $value ) ) {
		$parts = $value;
	} else {
		$raw   = wcapi_strip_wrapping_quotes( trim( (string) $value ) );
		$parts = preg_split( '/[\r\n,;]+/', $raw );
	}

	$ids = array();

	foreach ( (array) $parts as $part ) {
		$part = trim( (string) $part, " \t\n\r\0\x0B\"" );

		if ( '' === $part ) {
			continue;
		}

		if ( ctype_digit( $part ) ) {
			$ids[] = (int) $part;
			continue;
		}

		if ( preg_match( '#^https?://#i', $part ) ) {
			$attachment_id = wcapi_url_to_attachment_id( $part );
			if ( $attachment_id ) {
				$ids[] = $attachment_id;
			}
		}
	}

	return array_values( array_unique( array_filter( $ids ) ) );
}

/**
 * Resolves an image URL to an attachment ID, even when the domain does not
 * match the current site (typical case: a production CSV imported on local).
 *
 * @param string $url Image URL.
 * @return int
 */
function wcapi_url_to_attachment_id( $url ) {
	static $cache = array();

	if ( isset( $cache[ $url ] ) ) {
		return $cache[ $url ];
	}

	$id = (int) attachment_url_to_postid( $url );

	// Retry with the current site host.
	if ( ! $id ) {
		$parsed = wp_parse_url( $url );
		$home   = wp_parse_url( home_url() );

		if ( ! empty( $parsed['path'] ) && ! empty( $home['host'] ) ) {
			$scheme   = ! empty( $home['scheme'] ) ? $home['scheme'] : 'http';
			$port     = ! empty( $home['port'] ) ? ':' . $home['port'] : '';
			$rebuilt  = $scheme . '://' . $home['host'] . $port . $parsed['path'];

			$id = (int) attachment_url_to_postid( $rebuilt );
		}
	}

	// Last resort: search by relative path inside uploads.
	if ( ! $id ) {
		$parsed = wp_parse_url( $url );

		if ( ! empty( $parsed['path'] ) ) {
			$pos = strpos( $parsed['path'], '/uploads/' );

			if ( false !== $pos ) {
				$relative = ltrim( substr( $parsed['path'], $pos + strlen( '/uploads/' ) ), '/' );

				if ( '' !== $relative ) {
					global $wpdb;
					$id = (int) $wpdb->get_var( // phpcs:ignore WordPress.DB.DirectDatabaseQuery
						$wpdb->prepare(
							"SELECT post_id FROM {$wpdb->postmeta} WHERE meta_key = '_wp_attached_file' AND meta_value = %s LIMIT 1",
							$relative
						)
					);
				}
			}
		}
	}

	// Final fallback: search by file name (basename) when everything above fails.
	if ( ! $id ) {
		$parsed = wp_parse_url( $url );

		if ( ! empty( $parsed['path'] ) ) {
			$basename = basename( $parsed['path'] );

			if ( '' !== $basename ) {
				global $wpdb;
				$id = (int) $wpdb->get_var( // phpcs:ignore WordPress.DB.DirectDatabaseQuery
					$wpdb->prepare(
						"SELECT post_id FROM {$wpdb->postmeta} WHERE meta_key = '_wp_attached_file' AND meta_value LIKE %s LIMIT 1",
						'%' . $basename
					)
				);
			}
		}
	}

	$cache[ $url ] = $id;

	return $id;
}

/* =====================================================================
 * 5) OPTIONAL SYNC LOGGER (REST ENDPOINT)
 * Records sync executions reported by the Google Apps Script engine.
 *
 * Enable by defining a shared secret in wp-config.php:
 *   define( 'WC_API_UPDATES_LOG_SECRET', 'your-shared-secret' );
 *
 * Endpoint: POST /wp-json/wc-api-updates/v1/log
 * Header:   X-Sync-Secret: your-shared-secret
 * ===================================================================== */

class WC_API_Updates_Logger {
	/** @var string */
	private $table_name;

	public function __construct() {
		global $wpdb;
		$this->table_name = $wpdb->prefix . 'wc_api_updates_log';

		register_activation_hook( __FILE__, array( $this, 'activate' ) );
		add_action( 'rest_api_init', array( $this, 'register_routes' ) );
	}

	public function activate() {
		global $wpdb;
		$charset_collate = $wpdb->get_charset_collate();

		$sql = "CREATE TABLE {$this->table_name} (
			id mediumint(9) NOT NULL AUTO_INCREMENT,
			execution_date datetime DEFAULT '0000-00-00 00:00:00' NOT NULL,
			inserted int(11) DEFAULT 0 NOT NULL,
			updated int(11) DEFAULT 0 NOT NULL,
			deleted int(11) DEFAULT 0 NOT NULL,
			errors int(11) DEFAULT 0 NOT NULL,
			store varchar(100) DEFAULT '' NOT NULL,
			PRIMARY KEY  (id)
		) $charset_collate;";

		require_once( ABSPATH . 'wp-admin/includes/upgrade.php' );
		dbDelta( $sql );
	}

	public function register_routes() {
		register_rest_route( 'wc-api-updates/v1', '/log', array(
			'methods'             => 'POST',
			'callback'            => array( $this, 'handle_log' ),
			'permission_callback' => array( $this, 'check_permission' ),
		) );
	}

	/**
	 * Requires a shared secret. The endpoint stays disabled (503) until
	 * WC_API_UPDATES_LOG_SECRET is defined, and rejects requests whose
	 * X-Sync-Secret header does not match it.
	 *
	 * @param WP_REST_Request $request Request.
	 * @return true|WP_Error
	 */
	public function check_permission( $request ) {
		if ( ! defined( 'WC_API_UPDATES_LOG_SECRET' ) || '' === WC_API_UPDATES_LOG_SECRET ) {
			return new WP_Error(
				'logger_not_configured',
				'Sync logging is disabled. Define WC_API_UPDATES_LOG_SECRET in wp-config.php to enable the endpoint.',
				array( 'status' => 503 )
			);
		}

		$provided = $request->get_header( 'x_sync_secret' );

		if ( ! is_string( $provided ) || '' === $provided || ! hash_equals( WC_API_UPDATES_LOG_SECRET, $provided ) ) {
			return new WP_Error( 'forbidden', 'Invalid or missing X-Sync-Secret header.', array( 'status' => 403 ) );
		}

		return true;
	}

	public function handle_log( $request ) {
		global $wpdb;
		$params = $request->get_json_params();

		if ( empty( $params['store'] ) ) {
			return new WP_Error( 'no_store', 'Missing "store" parameter.', array( 'status' => 400 ) );
		}

		$wpdb->insert( // phpcs:ignore WordPress.DB.DirectDatabaseQuery
			$this->table_name,
			array(
				'execution_date' => sanitize_text_field( isset( $params['execution_date'] ) ? $params['execution_date'] : current_time( 'mysql' ) ),
				'inserted'       => isset( $params['inserted'] ) ? (int) $params['inserted'] : 0,
				'updated'        => isset( $params['updated'] ) ? (int) $params['updated'] : 0,
				'deleted'        => isset( $params['deleted'] ) ? (int) $params['deleted'] : 0,
				'errors'         => isset( $params['errors'] ) ? (int) $params['errors'] : 0,
				'store'          => sanitize_text_field( $params['store'] ),
			)
		);

		return new WP_REST_Response( array( 'status' => 'success', 'message' => 'Log recorded' ), 200 );
	}
}

new WC_API_Updates_Logger();