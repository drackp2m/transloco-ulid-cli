import { readBarrel } from '../catalogue/collect.mjs';
import { isUlid, toPascalCase } from '../catalogue/config.mjs';
import { matchesKey, readContext } from '../catalogue/context.mjs';
import { freshnessOf, readState } from '../catalogue/freshness.mjs';
import { paramTag, signatureDiff, spotsIn } from '../catalogue/message.mjs';
import { buildScopeParams, entryLineOf, fieldLineOf, paramsName } from '../catalogue/params.mjs';

import { problemsIn } from './icu.mjs';

const PARAMS = 'params';
const CONTEXT = 'context';
const FILE_START = { line: 1, col: 1 };

const finding = (type, scope, file, message, where = {}) => ({
	type,
	scope,
	file,
	message,
	line: where.line ?? null,
	col: where.col ?? null,
	lang: where.lang ?? null,
	column: where.column ?? null,
	key: where.key ?? null,
	ulid: where.ulid ?? null,
});

const keyOf = (entry) => (entry ? { key: entry.name, ulid: entry.ulid } : {});

const labelOf = (scope, name) => `${scope.name}.${name}`;

const joined = (items) =>
	items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

const isBlank = (value) => '' === String(value).trim();

const JSON_POSITION = /\bline (\d+) column (\d+)\b/;

function jsonAt(error) {
	const found = JSON_POSITION.exec(String(error));

	return found ? { line: Number(found[1]), col: Number(found[2]) } : {};
}

const expectedValue = (scope, ulid) => (scope.prefixed ? `${scope.name}.${ulid}` : ulid);

function checkLangFiles(scope, langs) {
	const findings = [];

	for (const lang of langs) {
		const { file, exists, error } = scope.translations.get(lang);

		if (!exists) {
			findings.push(finding('missing-lang-file', scope.name, file, 'file not found', { lang }));
		} else if (error) {
			findings.push(finding('invalid-json', scope.name, file, error, { ...jsonAt(error), lang }));
		}
	}

	return findings;
}

function checkStructure(scope, langs) {
	const findings = checkLangFiles(scope, langs);

	if (!scope.keys) {
		findings.push(finding('missing-keys-file', scope.name, scope.keysFile, 'keys.ts not found'));

		return findings;
	}

	const expected = `${toPascalCase(scope.name)}I18n`;

	if (scope.keys.constName !== expected) {
		const message = `exports "${scope.keys.constName}", expected "${expected}"`;
		const at = scope.keys.constAt ?? {};

		findings.push(finding('bad-const-name', scope.name, scope.keysFile, message, at));
	}

	return findings;
}

function checkKeys(scope, seenUlids) {
	const findings = [];

	for (const { name, value, ulid, line, col } of scope.keys.entries) {
		const previous = seenUlids.get(ulid);
		const at = { line, col, key: name, ulid };

		if (!isUlid(ulid)) {
			const message = `${name} = "${value}", not a ULID`;

			findings.push(finding('invalid-ulid', scope.name, scope.keysFile, message, at));
		} else if (value !== expectedValue(scope, ulid)) {
			const message = `${name} = "${value}", expected "${expectedValue(scope, ulid)}"`;

			findings.push(finding('bad-scope-prefix', scope.name, scope.keysFile, message, at));
		} else if (previous) {
			const message = `${name} reuses the ULID of ${previous}`;

			findings.push(finding('duplicate-ulid', scope.name, scope.keysFile, message, at));
		} else {
			seenUlids.set(ulid, `${scope.name}.${name}`);
		}
	}

	return findings;
}

function positionOf(text, ulid) {
	const lines = String(text ?? '').split('\n');
	const line = lines.findIndex((content) => content.includes(`"${ulid}"`));

	return -1 === line ? {} : { line: line + 1, col: lines[line].indexOf(`"${ulid}"`) + 1 };
}

// Nothing to point at in the file that lacks the entry, so the location is where the check
// read it from: the default language, or keys.ts when that lacks it too.
function missingAt(scope, entry, source) {
	if (source?.data && entry.ulid in source.data) {
		return { file: source.file, ...positionOf(source.text, entry.ulid) };
	}

	return { file: scope.keysFile, line: entry.line, col: entry.col };
}

const pendingAtSource = (source, ulid) =>
	Boolean(source?.data) && (!(ulid in source.data) || isBlank(source.data[ulid]));

function checkDeclared(scope, translation, lang, source) {
	const findings = [];

	for (const entry of scope.keys.entries) {
		const value = translation.data[entry.ulid];

		if ((undefined !== value && !isBlank(value)) || pendingAtSource(source, entry.ulid)) {
			continue;
		}

		const label = labelOf(scope, entry.name);

		if (undefined === value) {
			const at = { ...missingAt(scope, entry, source), ...keyOf(entry), lang };
			const message = `${label} has no ${lang} translation`;

			findings.push(finding('missing-translation', scope.name, at.file, message, at));
		} else {
			const at = { ...positionOf(translation.text, entry.ulid), ...keyOf(entry), lang };
			const message = `${label} is empty`;

			findings.push(finding('empty-translation', scope.name, translation.file, message, at));
		}
	}

	return findings;
}

const ORPHAN = 'this ULID is not declared in keys.ts';

function checkOrphans(declared, { file, data, text }, lang, scopeName) {
	return Object.keys(data)
		.filter((ulid) => !declared.has(ulid))
		.map((ulid) =>
			finding('orphan-translation', scopeName, file, ORPHAN, {
				...positionOf(text, ulid),
				lang,
				ulid,
			}),
		);
}

function checkTranslations(scope, langs, defaultLang) {
	const declared = new Set(scope.keys.entries.map(({ ulid }) => ulid));
	const source = scope.translations.get(defaultLang);
	const findings = [];

	for (const lang of langs) {
		const translation = scope.translations.get(lang);
		const origin = lang === defaultLang ? null : source;

		if (translation.data) {
			findings.push(...checkDeclared(scope, translation, lang, origin));
			findings.push(...checkOrphans(declared, translation, lang, scope.name));
		}
	}

	return findings;
}

function staleFinding(scope, { ulid, name, lang }) {
	const translation = scope.translations.get(lang);
	const message = `${labelOf(scope, name)} was translated from an older text`;
	const at = { ...positionOf(translation.text, ulid), lang, key: name, ulid };

	return finding('stale-translation', scope.name, translation.file, message, at);
}

function checkFreshness(scope, { langs, defaultLang, i18nDir }) {
	const state = readState(i18nDir, scope.name);

	if (state.error) {
		return [finding('invalid-json', scope.name, state.file, state.error, jsonAt(state.error))];
	}

	return freshnessOf(scope, state, { langs, defaultLang })
		.filter((entry) => 'stale' === entry.status)
		.map((entry) => staleFinding(scope, entry));
}

function checkUsage(scope, usages, commented) {
	return scope.keys.entries
		.filter(({ name }) => !usages.has(`${scope.name}:${name}`))
		.map(({ name, ulid, line, col }) => {
			const at = { line, col, key: name, ulid };

			const label = labelOf(scope, name);

			if (commented.has(`${scope.name}:${name}`)) {
				const message = `${label} is only used in a comment`;

				return finding('commented-usage', scope.name, scope.keysFile, message, at);
			}

			return finding('unused-key', scope.name, scope.keysFile, `${label} is never used`, at);
		});
}

const listOf = (names) => joined(names.map(paramTag));

const extraOf = (items, noun = '') => {
	const nouns = '' === noun ? '' : `${noun}s`;

	return 1 === items.length ? `an extra ${items[0]}${noun}` : `extra ${joined(items)}${nouns}`;
};

const KINDS = {
	plain: 'a plain value',
	plural: 'a plural',
	select: 'a select',
	selectordinal: 'an ordinal',
};

const kindOf = (type) => KINDS[type] ?? type;

// A param the source does not have is this language's own to answer for. One it lacks is
// part of what a stale translation still owes, and the stale finding already says so.
// What never gets a pass is the signature: a name both sides write, written as another
// kind of argument or with a branch the source never declares.
export function comparePair(base, value, label, pending) {
	const { dropped, added, retyped, surplus } = signatureDiff(base, value);
	const drops = pending ? [] : dropped;
	const casesOf = (keys) => extraOf(keys.map((key) => `"${key}"`), ' case');

	return [
		...(drops.length ? [`${label} has no ${listOf(drops)}`] : []),
		...(added.length ? [`${label} has ${extraOf(added.map(paramTag))}`] : []),
		...retyped.map(
			({ name, expected, actual }) =>
				`${label} uses ${paramTag(name)} as ${kindOf(actual)}, not as ${kindOf(expected)}`,
		),
		...surplus.map(({ name, cases }) => `${label} has ${casesOf(cases)} in ${paramTag(name)}`),
	];
}

function comparePairs(base, translation, lang, { scope, stale }) {
	const findings = [];

	for (const [ulid, value] of Object.entries(translation.data)) {
		if (!(ulid in base) || isBlank(value)) {
			continue;
		}

		const pending = stale.has(`${lang}:${ulid}`);
		const entry = scope.keys.entries.find((key) => key.ulid === ulid);
		const label = entry ? labelOf(scope, entry.name) : ulid;

		for (const message of comparePair(base[ulid], value, label, pending)) {
			const where = { ...positionOf(translation.text, ulid), lang, ulid, ...keyOf(entry) };

			findings.push(finding('param-mismatch', scope.name, translation.file, message, where));
		}
	}

	return findings;
}

const lineAt = (text, line) => String(text ?? '').split('\n')[line - 1] ?? '';

// Where the argument is written inside the value, so a long sentence does not send the
// developer hunting for the one interpolation that moved. A category points at the branch
// that opens it, and falls back to the argument heading: one that is missing has no branch
// of its own to be pointed at.
export function spotPositionOf(text, ulid, { name, key = null }) {
	const at = positionOf(text, ulid);
	const spots = spotsIn(lineAt(text, at.line)).filter((spot) => spot.name === name);
	const found = spots.find((spot) => spot.key === key) ?? spots.find((spot) => null === spot.key);

	return found ? { line: at.line, col: found.index + 1 } : at;
}

const paramPositionOf = (text, ulid, name) => spotPositionOf(text, ulid, { name });

const VALUE_OPENING = '": "';

const escapedLength = (value) => JSON.stringify(value).length - 2;

// The parser counts characters of the decoded string; the file counts columns of the line
// it is written on, ULID and JSON escapes included. So the part of the value that comes
// before the error is re-encoded to learn how wide it is on disk.
export function syntaxPositionOf(text, ulid, at, value) {
	const { line } = positionOf(text, ulid);
	const opening = lineAt(text, line).indexOf(VALUE_OPENING);
	const start = -1 === opening ? 0 : opening + VALUE_OPENING.length;
	const lines = String(value ?? '').split('\n');
	const head = [...lines.slice(0, at.line - 1), (lines[at.line - 1] ?? '').slice(0, at.col - 1)];

	return { line, col: start + escapedLength(head.join('\n')) + 1 };
}

function messageFinding(scope, translation, lang, ulid, item) {
	const entry = scope.keys.entries.find((key) => key.ulid === ulid);
	const label = entry ? labelOf(scope, entry.name) : ulid;
	const at = item.at
		? syntaxPositionOf(translation.text, ulid, item.at, translation.data[ulid])
		: spotPositionOf(translation.text, ulid, item);
	const message = `${label} ${item.message}`;
	const where = { ...at, lang, ulid, ...keyOf(entry) };

	return finding(item.type, scope.name, translation.file, message, where);
}


// Every language answers for its own strings here, the source one included: a plural the
// developer wrote by hand in "es-ES" is exactly what this pass exists to catch.
function checkMessages(scope, langs, defaultLang) {
	const findings = [];

	for (const lang of langs) {
		const translation = scope.translations.get(lang);
		const source = lang === defaultLang;

		for (const [ulid, value] of Object.entries(translation.data ?? {})) {
			if (isBlank(value)) {
				continue;
			}

			for (const item of problemsIn(value, lang, { langs, source })) {
				findings.push(messageFinding(scope, translation, lang, ulid, item));
			}
		}
	}

	return findings;
}

function staleTargetsOf(scope, { langs, defaultLang, i18nDir }) {
	const state = readState(i18nDir, scope.name);

	if (state.error) {
		return new Set();
	}

	return new Set(
		freshnessOf(scope, state, { langs, defaultLang })
			.filter((entry) => 'stale' === entry.status)
			.map((entry) => `${entry.lang}:${entry.ulid}`),
	);
}

function checkParams(scope, params, options) {
	const { langs, defaultLang } = options;
	const base = scope.translations.get(defaultLang)?.data;
	const findings = [];

	if (!base || (params.required && !params.exists)) {
		return findings;
	}

	const stale = staleTargetsOf(scope, options);

	for (const lang of langs.filter((entry) => entry !== defaultLang)) {
		const translation = scope.translations.get(lang);

		if (translation.data) {
			findings.push(...comparePairs(base, translation, lang, { scope, stale }));
		}
	}

	return findings;
}

const declaresFindings = (scope, params, drift, label) =>
	drift.extra.map((name) => {
		const message = `${paramsName(scope.name)} declares ${paramTag(name)} for ${label}, not in its source text`;
		const at = { ...FILE_START, ...fieldLineOf(params.current, drift.key, name), column: PARAMS };

		return finding('stale-params', scope.name, params.file, message, at);
	});

const retypedFindings = (scope, params, drift, label) =>
	drift.retyped.map(({ name, type, declared }) => {
		const message = `${paramsName(scope.name)} declares ${paramTag(name)} for ${label} as ${declared}, not as ${type}`;
		const at = { ...FILE_START, ...fieldLineOf(params.current, drift.key, name), column: PARAMS };

		return finding('stale-params', scope.name, params.file, message, at);
	});

const usesFindings = (scope, source, drift, entry, label) =>
	drift.missing.map((name) => {
		const message = `${label} uses ${paramTag(name)}, not in ${paramsName(scope.name)}`;
		const where = paramPositionOf(source.text, entry.ulid, name);
		const at = { ...where, column: PARAMS, ...keyOf(entry) };

		return finding('stale-params', scope.name, source.file, message, at);
	});

// A key whose params moved is one problem per param, in the file that can answer
// for it: what the source writes where it is written, what params.ts still
// declares on the very field that declares it.
function driftFindings(scope, params, source, drift) {
	const entry = scope.keys.entries.find((item) => item.value === drift.key);
	const label = entry ? labelOf(scope, entry.name) : drift.key;

	if (drift.removed) {
		const at = { ...FILE_START, ...entryLineOf(params.current, drift.key), column: PARAMS };
		const message = 'this ULID is no longer declared in keys.ts';

		return [finding('stale-params', scope.name, params.file, message, at)];
	}

	return [
		...usesFindings(scope, source, drift, entry, label),
		...declaresFindings(scope, params, drift, label),
		...retypedFindings(scope, params, drift, label),
	];
}

function checkParamsFile(scope, params, source) {
	if (!params.exists) {
		const message = `params.ts not found, ${paramsName(scope.name)} is not generated yet`;

		return params.required
			? [finding('missing-params-file', scope.name, params.file, message, { column: PARAMS })]
			: [];
	}

	if (!params.stale) {
		return [];
	}

	if (0 === params.drift.length) {
		const message = `${paramsName(scope.name)} needs regenerating`;
		const at = { ...FILE_START, column: PARAMS };

		return [finding('stale-params', scope.name, params.file, message, at)];
	}

	return params.drift.flatMap((item) => driftFindings(scope, params, source, item));
}

// Only what the barrel itself can be blamed for: a params file that is not there
// yet is reported where it is missing, not as an import nobody could have written.
function barrelFindings(scope, barrel, params) {
	const findings = [];

	if (!barrel.scopes.has(scope.name)) {
		const message = `${toPascalCase(scope.name)}I18n is never added to the I18n barrel`;

		findings.push(finding('unregistered-scope', scope.name, barrel.file, message, barrel));
	}

	if (params.exists && !barrel.params.has(paramsName(scope.name))) {
		const message = `${paramsName(scope.name)} is never added to the I18nParams union`;
		const at = { line: barrel.line, col: barrel.col, ...barrel.paramsAt, column: PARAMS };

		findings.push(finding('unregistered-params', scope.name, barrel.file, message, at));
	}

	return findings;
}

const GLOSSARY = 'glossary';

// A name nobody can reach: the constant was renamed, or the pattern never
// caught anything. Silent otherwise, so a scope with no context file is fine.
function unknownNameFindings(scopeName, file, keyNames) {
	return file.sections.flatMap(({ names, line }) =>
		names
			.filter(({ name }) => !keyNames.some((key) => matchesKey(name, key)))
			.map(({ name, col }) => {
				const message = `"${name}" matches no key of the "${scopeName}" scope`;

				const at = { line, col, column: CONTEXT };

				return finding('unknown-context-key', scopeName, file.file, message, at);
			}),
	);
}

const namesIn = (sections) => sections.flatMap(({ names }) => names.map(({ name }) => name));

function emptyFinding(scopeName, file, section, run) {
	const heading = `"## ${section.heading}" has no text`;
	const list = null === run ? null : `"## ${namesIn(run).join(', ')}"`;
	const message =
		null === list ? heading : `${heading}: keys that share one go in a single heading, ${list}`;
	const at = { line: section.line, col: 1, column: CONTEXT };

	return finding('empty-context-section', scopeName, file, message, at);
}

function emptySectionFindings(scopeName, file) {
	const findings = [];
	let empty = [];

	for (const section of file.sections) {
		if ('' === section.text) {
			empty.push(section);
			continue;
		}

		const run = [...empty, section];

		findings.push(...empty.map((each) => emptyFinding(scopeName, file.file, each, run)));
		empty = [];
	}

	return [...findings, ...empty.map((each) => emptyFinding(scopeName, file.file, each, null))];
}

function checkContextKeys(context, scopes) {
	return [...context.scopes].flatMap(([name, file]) => {
		const scope = scopes.find((entry) => entry.name === name);
		const keyNames = scope?.keys?.entries.map((entry) => entry.name) ?? [];

		return [...unknownNameFindings(name, file, keyNames), ...emptySectionFindings(name, file)];
	});
}

// A term with no entry for a language is an error: every string that uses the word would
// be translated without it. It lands in the column of the language that still needs it.
function checkGlossary({ glossary }, langs, defaultLang) {
	if (glossary.error) {
		const at = jsonAt(glossary.error);

		return [finding('invalid-json', GLOSSARY, glossary.file, glossary.error, at)];
	}

	return glossary.terms.flatMap(({ term, translations, line, col }) =>
		langs
			.filter((lang) => lang !== defaultLang && '' === String(translations?.[lang] ?? '').trim())
			.map((lang) => {
				const message = `"${term}" has no "${lang}" translation`;

				return finding('glossary-term-missing-lang', GLOSSARY, glossary.file, message, {
					line,
					col,
					lang,
				});
			}),
	);
}

const NOTES = 'notes';

function checkNotes({ notes }) {
	return notes.problems.map(({ type, message, line, col }) => {
		const at = 'invalid-json' === type ? jsonAt(message) : { line, col };

		return finding(type, NOTES, notes.file, message, at);
	});
}

function checkContext(options, scopes) {
	const context = readContext(options);

	if (!context.exists) {
		return checkNotes(context);
	}

	return [
		...checkContextKeys(context, scopes),
		...checkGlossary(context, options.langs, options.defaultLang),
		...checkNotes(context),
	];
}

// A constant is only taken for a scope's when that scope exists: `SomethingI18n.NAME` may
// well be code of the project that has nothing to do with the catalogue. Through the barrel
// there is no such doubt, and a scope nobody declared is as unknown as a key.
function unknownMessage({ scope, key, barrel }, owner) {
	if (undefined === owner) {
		return barrel ? `${scope}.${key} names a scope the catalogue does not have` : null;
	}

	const declared = null === owner.keys || owner.keys.entries.some((entry) => entry.name === key);

	return declared ? null : `${scope}.${key} is not declared in keys.ts`;
}

function checkSites(sites, byName) {
	return sites.flatMap((site) => {
		const message = unknownMessage(site, byName.get(site.scope));
		const at = { line: site.line, col: site.col, key: site.key };

		return null === message ? [] : [finding('unknown-key', site.scope, site.file, message, at)];
	});
}

const entryOf = (scope, name) => scope?.keys?.entries.find((entry) => entry.name === name);

// Only a key the catalogue has can render as itself: one it lacks is already reported as
// unknown, and a constant of some other scope-looking name is not the catalogue's to judge.
function checkPipes(bare, pipe, byName) {
	return bare.flatMap(({ file, scope, key, line, col }) => {
		const entry = entryOf(byName.get(scope), key);
		const detail = `is interpolated without "| ${pipe}", so the key itself is what renders`;
		const at = { line, col, ...keyOf(entry) };

		return entry ? [finding('missing-pipe', scope, file, `${scope}.${key} ${detail}`, at)] : [];
	});
}

function checkBarrel(scopes, barrel, paramsOfScope) {
	if (!barrel.exists) {
		return [finding('missing-barrel', 'all', barrel.file, 'index.ts not found')];
	}

	return scopes
		.filter((scope) => scope.keys)
		.flatMap((scope) => barrelFindings(scope, barrel, paramsOfScope.get(scope.name)));
}

export function buildFindings(options) {
	const { scopes, usages, commented, langs, defaultLang, i18nDir, notesLang } = options;
	const { bare = [], sites = [], pipe } = options;
	const seenUlids = new Map();
	const byName = new Map(scopes.map((scope) => [scope.name, scope]));
	const paramsOfScope = new Map(
		scopes
			.filter((scope) => scope.keys)
			.map((scope) => [scope.name, buildScopeParams(scope, defaultLang)]),
	);
	const findings = checkBarrel(scopes, readBarrel(i18nDir), paramsOfScope);

	findings.push(...checkContext({ i18nDir, langs, defaultLang, notesLang }, scopes));
	findings.push(...checkPipes(bare, pipe, byName));
	findings.push(...checkSites(sites, byName));

	for (const scope of scopes) {
		findings.push(...checkStructure(scope, langs));

		if (!scope.keys) {
			continue;
		}

		const params = paramsOfScope.get(scope.name);

		findings.push(...checkKeys(scope, seenUlids));
		findings.push(...checkTranslations(scope, langs, defaultLang));
		findings.push(...checkMessages(scope, langs, defaultLang));
		findings.push(...checkFreshness(scope, { langs, defaultLang, i18nDir }));
		findings.push(...checkUsage(scope, usages, commented));
		findings.push(...checkParamsFile(scope, params, scope.translations.get(defaultLang)));
		findings.push(...checkParams(scope, params, { langs, defaultLang, i18nDir }));
	}

	return findings;
}
