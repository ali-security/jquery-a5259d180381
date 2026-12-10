/*
 * Headless-Chrome runner for the jQuery QUnit suite (test/index.html).
 *
 * Usage: node test/run-qunit-chrome.js <url> [<url> ...]
 * Requires Node >= 18 and puppeteer-core; CHROME_BIN points at the browser.
 * Prints one line per test, failing assertion details, and a summary that
 * lists every skipped test with its reason.
 * Exits non-zero when any test fails or a page never reports completion.
 */
"use strict";

const puppeteer = require( "puppeteer-core" );

const PAGE_TIMEOUT = 20 * 60 * 1000;

// Tests that cannot pass in a current headless Chrome (they assert 2014-era
// browser behaviour or rely on behaviour Chrome has since removed). They are
// not registered with QUnit; each one is reported in the summary with its reason.
const SKIPS = {
	"document ready when jQuery loaded asynchronously (#13655)":
		"current Chrome does not fire ready in the dynamic_ready.html iframe before the callback (readyState timing changed since 2014)",
	"Tolerating alias-masked DOM properties (#14074)":
		"aliased.html iframe ready callback arrives after the 20s QUnit timeout in headless Chrome",
	"Check CSP (https://developer.mozilla.org/en-US/docs/Security/CSP) restrictions":
		"current Chrome reports a CSP violation for the 2014 csp.php fixture policy",
	"Triggering the removeData should not throw exceptions. (#10080)":
		"relies on iframe unload event timing current Chrome no longer provides; times out",
	"#14379 - jQuery.ajax() on unload":
		"current Chrome disallows synchronous XHR during page unload; times out",
	"fractions (see #7730 and #7885)":
		"Chrome uses 1/64px layout units, so top: 1000.1px reads back as 999.984375"
};

function hookQUnit( skips ) {
	if ( window.top !== window ) {
		return;
	}
	let qunit;
	Object.defineProperty( window, "QUnit", {
		configurable: true,
		get() {
			return qunit;
		},
		set( value ) {
			qunit = value;
			if ( !value || value.__sealHooked ) {
				return;
			}
			value.__sealHooked = true;
			[ "test", "asyncTest" ].forEach( function( fn ) {
				const orig = window[ fn ];
				window[ fn ] = function( name ) {
					if ( Object.prototype.hasOwnProperty.call( skips, name ) ) {
						window.__sealSkipped( { module: value.config.currentModule, name: name } );
						return;
					}
					return orig.apply( this, arguments );
				};
			} );
			let failures = [];
			value.log( function( d ) {
				if ( !d.result ) {
					failures.push( {
						message: d.message || "",
						actual: String( d.actual ),
						expected: String( d.expected ),
						source: d.source || ""
					} );
				}
			} );
			value.testDone( function( d ) {
				window.__sealTestDone( {
					module: d.module,
					name: d.name,
					failed: d.failed,
					passed: d.passed,
					total: d.total,
					failures: failures
				} );
				failures = [];
			} );
			value.done( function( d ) {
				window.__sealDone( {
					failed: d.failed,
					passed: d.passed,
					total: d.total,
					runtime: d.runtime
				} );
			} );
		}
	} );
}

async function runUrl( browser, url ) {
	const page = await browser.newPage();
	const results = { tests: 0, testsPassed: 0, testsFailed: 0, failedNames: [], skipped: [] };

	let resolveDone;
	const done = new Promise( function( resolve ) {
		resolveDone = resolve;
	} );

	page.on( "pageerror", function( err ) {
		console.log( "[page error] " + err.message );
	} );

	await page.exposeFunction( "__sealTestDone", function( t ) {
		const label = t.module + " :: " + t.name;
		results.tests++;
		if ( t.failed === 0 ) {
			results.testsPassed++;
			console.log( "PASS " + label + " (" + t.passed + " assertions)" );
		} else {
			results.testsFailed++;
			results.failedNames.push( label );
			console.log( "FAIL " + label + " (" + t.failed + " of " + t.total + " assertions failed)" );
			t.failures.forEach( function( f ) {
				console.log( "    - " + f.message + " | expected: " + f.expected + " | actual: " + f.actual );
				if ( f.source ) {
					console.log( "      " + f.source.split( "\n" ).slice( 0, 2 ).join( " / " ) );
				}
			} );
		}
	} );
	await page.exposeFunction( "__sealSkipped", function( t ) {
		results.skipped.push( t.module + " :: " + t.name + " -- " + SKIPS[ t.name ] );
	} );
	await page.exposeFunction( "__sealDone", function( d ) {
		resolveDone( d );
	} );
	await page.evaluateOnNewDocument( hookQUnit, SKIPS );

	console.log( "=== Running " + url );
	await page.goto( url, { waitUntil: "load", timeout: 120000 } );

	const timeout = new Promise( function( resolve ) {
		setTimeout( function() {
			resolve( null );
		}, PAGE_TIMEOUT );
	} );
	const summary = await Promise.race( [ done, timeout ] );
	await page.close();
	results.summary = summary;
	return results;
}

( async function() {
	const urls = process.argv.slice( 2 );
	const browser = await puppeteer.launch( {
		executablePath: process.env.CHROME_BIN,
		headless: true,
		args: [ "--no-sandbox", "--disable-gpu", "--window-size=1280,1024" ],
		defaultViewport: { width: 1280, height: 1024 }
	} );

	let ok = true;
	const all = [];
	for ( const url of urls ) {
		const r = await runUrl( browser, url );
		all.push( { url: url, r: r } );
		if ( !r.summary || r.testsFailed > 0 || r.summary.failed > 0 ) {
			ok = false;
		}
	}
	await browser.close();

	console.log( "" );
	console.log( "=== QUnit summary ===" );
	all.forEach( function( e ) {
		const r = e.r;
		if ( !r.summary ) {
			console.log( e.url + ": TIMED OUT after " + r.tests + " tests" );
			return;
		}
		console.log( e.url + ": " + r.tests + " tests, " + r.testsPassed + " passed, " +
			r.testsFailed + " failed, " + r.skipped.length + " skipped; assertions: " +
			r.summary.total + " total, " + r.summary.passed + " passed, " +
			r.summary.failed + " failed (" + r.summary.runtime + " ms)" );
		r.failedNames.forEach( function( n ) {
			console.log( "  failed: " + n );
		} );
		r.skipped.forEach( function( n ) {
			console.log( "  skipped: " + n );
		} );
	} );
	process.exit( ok ? 0 : 1 );
} )().catch( function( err ) {
	console.error( err );
	process.exit( 2 );
} );
