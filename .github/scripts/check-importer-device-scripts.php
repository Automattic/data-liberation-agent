<?php

// Run the importer's default policy on the generated pages read from stdin.
$importer = $argv[1];
define( 'ABSPATH', $importer . '/' );
require $importer . '/vendor/autoload.php';
require $importer . '/includes/class-static-site-importer-client-script-policy.php';

$pages = json_decode( stream_get_contents( STDIN ), true, 512, JSON_THROW_ON_ERROR );
if ( ! is_array( $pages ) || $pages === array() ) {
	fwrite( STDERR, "No generated device pages to check.\n" );
	exit( 1 );
}

$failed = false;
foreach ( $pages as $page ) {
	$name = $page['name'];
	$html = $page['html'];
	$result = Static_Site_Importer_Client_Script_Policy::apply(
		array(
			'schema' => 'blocks-engine/php-transformer/site-artifact/v1',
			'entrypoint' => 'website/index.html',
			'files' => array( array( 'path' => 'website/index.html', 'mime_type' => 'text/html', 'content' => $html ) ),
		),
		array()
	);
	$filtered = $result['artifact']['files'][0]['content'] ?? '';

	foreach ( array( 'selection', 'body' ) as $kind ) {
		$marker = "data-blocks-engine-capture-device-$kind";
		$pattern = "~<script\\b[^>]*\\s$marker(?=[\\s=>])[^>]*>.*?</script>~s";
		preg_match_all( $pattern, $html, $generated );
		preg_match_all( $pattern, $filtered, $retained );

		if ( count( $generated[0] ) !== 1 ) {
			fwrite( STDERR, "$name must generate exactly one $marker script.\n" );
			exit( 1 );
		}
		if ( $generated[0] !== $retained[0] ) {
			fwrite( STDERR, "Static Site Importer did not preserve the $name $marker script byte for byte.\n" );
			$failed = true;
		} else {
			echo "$name $marker preserved byte for byte.\n";
		}
	}
}

if ( $failed ) {
	fwrite( STDERR, "Land support for the new form in Static Site Importer first, keep support for the old form, then rerun this check.\n" );
	exit( 1 );
}
