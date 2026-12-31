/**
 * Smoke test: levanta WordPress (Playground, sin Docker), activa el plugin y
 * comprueba en Chrome que cada bloque de config.json se inserta, se guarda, se
 * reabre sin invalidarse y se ve en el frontend.
 *
 * Variables:
 *   PLUGIN_DIR  carpeta del plugin a probar (por defecto, la raíz del repo)
 *   WP_VERSION  versión de WordPress (por defecto, latest)
 *   WP_DIR      carpeta con WordPress ya descargado, en lugar de WP_VERSION
 *   PORT        puerto local (por defecto, 9400)
 */
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname( fileURLToPath( import.meta.url ) );
const config = JSON.parse( readFileSync( join( here, 'config.json' ), 'utf8' ) );
const { slug } = config;
const pluginDir = resolve( process.env.PLUGIN_DIR || join( here, '../..' ) );
const port = process.env.PORT || '9400';
const base = `http://127.0.0.1:${ port }`;
const pluginPath = `/wp-content/plugins/${ slug }`;
const BOOT_TIMEOUT = 120_000;

const problems = [];
const fail = ( message ) => {
	problems.push( message );
	console.error( `✗ ${ message }` );
};

function startWordPress() {
	const args = [
		'server',
		`--port=${ port }`,
		'--login',
		`--mount=${ pluginDir }:/wordpress${ pluginPath }`,
		`--blueprint=${ join( here, 'blueprint.json' ) }`,
	];
	if ( process.env.WP_DIR ) {
		args.push(
			`--mount-before-install=${ resolve( process.env.WP_DIR ) }:/wordpress`,
			'--wordpress-install-mode=install-from-existing-files'
		);
	} else {
		args.push( `--wp=${ process.env.WP_VERSION || 'latest' }` );
	}
	const child = spawn( join( here, 'node_modules/.bin/wp-playground-cli' ), args, {
		stdio: [ 'ignore', 'pipe', 'pipe' ],
	} );
	child.stdout.pipe( process.stdout );
	child.stderr.pipe( process.stderr );
	return child;
}

/** Playground avisa por stdout cuando ya ha instalado WordPress y aplicado el blueprint. */
const waitForWordPress = ( child ) =>
	new Promise( ( ready, reject ) => {
		const timer = setTimeout(
			() => reject( new Error( 'WordPress no arrancó a tiempo' ) ),
			BOOT_TIMEOUT
		);
		let output = '';
		child.stdout.on( 'data', ( chunk ) => {
			output += chunk;
			if ( output.includes( 'WordPress is running on' ) ) {
				clearTimeout( timer );
				ready();
			}
		} );
		child.on( 'exit', ( code ) => {
			clearTimeout( timer );
			reject( new Error( `WordPress no arrancó (código ${ code })` ) );
		} );
	} );

const waitForEditor = ( page ) =>
	page.waitForFunction(
		() =>
			window.wp?.data?.select( 'core/editor' )?.getCurrentPostId() &&
			window.wp.data.select( 'core/block-editor' ).getBlockCount() >= 0 &&
			document.querySelector( '.editor-visual-editor, .edit-post-visual-editor' ),
		null,
		{ timeout: 60_000 }
	);

/** Errores del bloque que el editor ha pintado, esté o no dentro de un iframe. */
async function editorWarnings( page ) {
	const texts = await Promise.all(
		page
			.frames()
			.map( ( frame ) =>
				frame.locator( '.block-editor-warning' ).allInnerTexts().catch( () => [] )
			)
	);
	return texts.flat();
}

async function testCase( page, test ) {
	const label = test.title;
	console.log( `\n— ${ label }` );

	await page.goto( `${ base }/wp-admin/post-new.php` );
	await waitForEditor( page );

	const registered = await page.evaluate(
		( name ) => !! wp.blocks.getBlockType( name ),
		test.block
	);
	if ( ! registered ) {
		return fail( `${ label }: el bloque ${ test.block } no está registrado en el editor` );
	}

	const post = await page.evaluate( async ( { block, attributes, text, title } ) => {
		const { createBlock } = wp.blocks;
		const inner = text ? [ createBlock( 'core/paragraph', { content: text } ) ] : [];
		wp.data
			.dispatch( 'core/block-editor' )
			.insertBlocks( createBlock( block, attributes, inner ) );
		const editor = wp.data.dispatch( 'core/editor' );
		await editor.editPost( { title, status: 'publish' } );
		// Deja que el bloque se monte antes de guardar.
		await new Promise( ( done ) => setTimeout( done, 1500 ) );
		await editor.savePost();
		const select = wp.data.select( 'core/editor' );
		return {
			id: select.getCurrentPostId(),
			link: select.getPermalink(),
			saved: select.didPostSaveRequestSucceed(),
		};
	}, test );

	for ( const text of await editorWarnings( page ) ) {
		fail( `${ label }: el editor muestra un error al insertarlo: ${ text }` );
	}
	if ( ! post.saved ) {
		return fail( `${ label }: no se pudo guardar la entrada` );
	}

	await page.goto( `${ base }/wp-admin/post.php?post=${ post.id }&action=edit` );
	await waitForEditor( page );
	await page.waitForTimeout( 1500 );
	const reopened = await page.evaluate(
		( name ) =>
			wp.data
				.select( 'core/block-editor' )
				.getBlocks()
				.filter( ( block ) => block.name === name )
				.map( ( block ) => block.isValid ),
		test.block
	);
	if ( reopened.length !== 1 || ! reopened[ 0 ] ) {
		fail( `${ label }: el bloque no es válido al reabrir la entrada` );
	}
	for ( const text of await editorWarnings( page ) ) {
		fail( `${ label }: el editor muestra un error al reabrirlo: ${ text }` );
	}

	await page.goto( post.link );
	if ( test.visible ) {
		await page
			.locator( test.visible )
			.first()
			.waitFor( { state: 'visible', timeout: 15_000 } )
			.catch( () => fail( `${ label }: no aparece "${ test.visible }" en el frontend` ) );
	}
	if ( test.absent && ( await page.locator( test.absent ).count() ) > 0 ) {
		fail( `${ label }: "${ test.absent }" no debería estar en el frontend` );
	}
}

const wordpress = startWordPress();
let browser;
try {
	await waitForWordPress( wordpress );

	browser = await chromium.launch( {
		channel: process.env.CHROME_PATH ? undefined : 'chrome',
		executablePath: process.env.CHROME_PATH,
	} );
	const page = await browser.newPage();

	// Solo cuentan los errores de JS que salen del plugin o de su HTML.
	page.on( 'pageerror', ( error ) => {
		const isFrontend = ! page.url().includes( '/wp-admin/' );
		if ( isFrontend || `${ error.stack }`.includes( pluginPath ) ) {
			fail( `Error de JS en ${ page.url() }: ${ error.message }` );
		}
	} );
	page.on( 'response', ( response ) => {
		if ( response.url().includes( pluginPath ) && response.status() >= 400 ) {
			fail( `${ response.status() } en ${ response.url() }` );
		}
	} );

	await page.goto( `${ base }/wp-admin/` );
	const version = await page.evaluate( async () => {
		const response = await fetch( '/wp-admin/about.php' );
		const html = await response.text();
		return html.match( /branch-(\d+)-(\d+)/ )?.slice( 1 ).join( '.' );
	} );
	console.log( `WordPress ${ version }` );
	const expected = process.env.WP_VERSION;
	if ( expected && expected !== 'latest' && version !== expected.match( /^\d+\.\d+/ )[ 0 ] ) {
		fail( `Se esperaba WordPress ${ expected } y ha arrancado ${ version }` );
	}

	for ( const test of config.tests ) {
		await testCase( page, test ).catch( ( error ) =>
			fail( `${ test.title }: ${ error.message }` )
		);
	}

	// Avisos y errores de PHP del plugin, que mu-plugin deja en un log propio.
	const log = await ( await page.request.get( `${ base }/?smoke-php-log=1` ) ).text();
	for ( const line of new Set( log.split( '\n' ).filter( Boolean ) ) ) {
		fail( `PHP: ${ line }` );
	}
} catch ( error ) {
	fail( error.message );
} finally {
	await browser?.close();
	wordpress.kill();
}

if ( process.env.GITHUB_STEP_SUMMARY ) {
	appendFileSync(
		process.env.GITHUB_STEP_SUMMARY,
		problems.length
			? `### ✗ ${ slug }\n\n${ problems.map( ( p ) => `- ${ p }` ).join( '\n' ) }\n`
			: `### ✓ ${ slug }: ${ config.tests.length } pruebas correctas\n`
	);
}
console.log( problems.length ? `\n${ problems.length } problemas` : '\nTodo correcto' );
process.exit( problems.length ? 1 : 0 );
