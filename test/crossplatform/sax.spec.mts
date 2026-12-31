import { expect } from 'chai';

import {
    diag,
    ParseOption,
    XmlBufferInputProvider,
    xmlCleanupInputProvider,
    XmlDocument,
    XmlError,
    XmlParseError,
    xmlRegisterInputProvider,
    XmlSaxParser,
} from '@libxml2-wasm/lib/index.mjs';

import type { ErrorDetail, ParseOptions, XmlSaxHandler } from '@libxml2-wasm/lib/index.mjs';

const encoder = new TextEncoder();

type SaxEvent = [name: string, ...args: unknown[]];

function recordingHandler(events: SaxEvent[]): XmlSaxHandler {
    const decoder = new TextDecoder();
    return {
        onStartDocument: () => events.push(['startDocument']),
        onEndDocument: () => events.push(['endDocument']),
        onStartElement: (localName, prefix, namespaceUri, namespaces, attributes) => events
            .push(['startElementNs', localName, prefix, namespaceUri, namespaces, attributes]),
        onEndElement: (localName, prefix, namespaceUri) => events
            .push(['endElementNs', localName, prefix, namespaceUri]),
        onCharacters: (data) => events.push(['characters', decoder.decode(data)]),
        onCdata: (data) => events.push(['cdataBlock', decoder.decode(data)]),
        onComment: (text) => events.push(['comment', text]),
        onProcessingInstruction: (target, data) => events
            .push(['processingInstruction', target, data]),
    };
}

function parse(
    xml: string | Uint8Array,
    handler: XmlSaxHandler,
    option?: ParseOption | ParseOptions,
    chunkSize?: number,
): ErrorDetail[] {
    const bytes = typeof xml === 'string' ? encoder.encode(xml) : xml;
    const size = chunkSize ?? bytes.length;
    using parser = XmlSaxParser.create(handler, typeof option === 'object' ? option : { option });
    for (let offset = 0; offset < bytes.length; offset += size) {
        parser.push(bytes.subarray(offset, offset + size));
    }
    parser.finish();
    return parser.warnings;
}

function textOf(
    xml: string | Uint8Array,
    option?: ParseOption | ParseOptions,
    chunkSize?: number,
    callbacks: XmlSaxHandler = {},
): string {
    const decoder = new TextDecoder();
    let text = '';
    parse(xml, {
        ...callbacks,
        onCharacters: (data) => {
            text += decoder.decode(data, { stream: true });
        },
    }, option, chunkSize);
    return text;
}

function attributesOf(xml: string, option?: ParseOption) {
    const attributes: unknown[] = [];
    parse(xml, {
        onStartElement: (localName, prefix, namespaceUri, namespaces, attrs) => attributes
            .push(...attrs),
    }, option);
    return attributes;
}

describe('XmlSaxParser', () => {
    describe('create', () => {
        it('overrides the declared encoding with the encoding option', () => {
            // the helper encodes the string in UTF-8
            expect(textOf(
                '<?xml version="1.0" encoding="ISO-8859-1"?><doc>é</doc>',
                { encoding: 'utf-8' },
            )).to.equal('é');
        });

        it('applies the encoding option to a document that declares none', () => {
            const latin1 = new Uint8Array([
                ...encoder.encode('<doc>'), 0xE9, ...encoder.encode('</doc>'),
            ]);
            expect(textOf(latin1, { encoding: 'iso-8859-1' })).to.equal('é');
        });

        it('rejects an unknown encoding', () => {
            expect(() => XmlSaxParser.create({}, { encoding: 'no-such-encoding' })).to.throw(
                XmlError,
                'Unsupported encoding "no-such-encoding"',
            );
        });

        it('rejects DTD validation', () => {
            // libxml2 validates against the tree, which this parser doesn't
            // build, so the option would silently accept invalid documents
            expect(() => XmlSaxParser.create({}, {
                option: ParseOption.XML_PARSE_DTDVALID,
            })).to.throw(XmlError, 'DTD validation is not supported');
        });

        it('accepts DTD driven default attributes', () => {
            expect(attributesOf(
                '<!DOCTYPE d [<!ELEMENT d EMPTY><!ATTLIST d a CDATA "dflt">]><d/>',
                ParseOption.XML_PARSE_DTDATTR,
            )).to.deep.equal([{
                localName: 'a', prefix: null, namespaceUri: null, value: 'dflt',
            }]);
        });

        it('omits DTD driven default attributes without XML_PARSE_DTDATTR', () => {
            expect(attributesOf(
                '<!DOCTYPE d [<!ELEMENT d EMPTY><!ATTLIST d a CDATA "dflt">]><d b="x"/>',
            )).to.deep.equal([{
                localName: 'b', prefix: null, namespaceUri: null, value: 'x',
            }]);
        });

        it('rejects options this build of libxml2 does not support', () => {
            // SAX1 support is compiled out; without the check libxml2 would
            // silently ignore the option
            expect(() => XmlSaxParser.create({}, {
                option: ParseOption.XML_PARSE_SAX1,
            })).to.throw(XmlError, 'Unsupported parser options');
        });

        it('accepts XML_PARSE_SKIP_IDS although libxml2 reports it unknown', () => {
            using parser = XmlSaxParser.create({}, {
                option: ParseOption.XML_PARSE_SKIP_IDS,
            });
            parser.push(encoder.encode('<doc/>'));
            parser.finish();
        });
    });

    describe('push', () => {
        it('rejects anything but a Uint8Array', () => {
            using parser = XmlSaxParser.create({});
            ['<doc/>', null, undefined, [0x3C], new ArrayBuffer(2)].forEach((bad) => {
                expect(() => parser.push(bad as unknown as Uint8Array)).to.throw(
                    XmlError,
                    'The chunk must be a Uint8Array of the raw document bytes',
                );
            });
        });

        it('rejects a plain object forging the Uint8Array string tag', () => {
            // Object.prototype.toString would report it as a Uint8Array,
            // but its content would be coerced garbage in the wasm memory
            using parser = XmlSaxParser.create({});
            const forged = { [Symbol.toStringTag]: 'Uint8Array', length: 1, 0: 0x3C };
            expect(() => parser.push(forged as unknown as Uint8Array)).to.throw(
                XmlError,
                'The chunk must be a Uint8Array of the raw document bytes',
            );
        });
    });

    describe('events', () => {
        it('reports document, element, text, comment and PI events in order', () => {
            const events: SaxEvent[] = [];
            parse(
                '<?xml version="1.0"?><!--note--><doc a="1"><child>text</child><?pi data?></doc>',
                recordingHandler(events),
            );
            expect(events).to.deep.equal([
                ['startDocument'],
                ['comment', 'note'],
                ['startElementNs', 'doc', null, null, [], [
                    {
                        localName: 'a', prefix: null, namespaceUri: null, value: '1',
                    },
                ]],
                ['startElementNs', 'child', null, null, [], []],
                ['characters', 'text'],
                ['endElementNs', 'child', null, null],
                ['processingInstruction', 'pi', 'data'],
                ['endElementNs', 'doc', null, null],
                ['endDocument'],
            ]);
        });

        it('reports CDATA sections through onCdata', () => {
            const events: SaxEvent[] = [];
            parse('<doc><![CDATA[raw <>&]]></doc>', recordingHandler(events));
            expect(events).to.deep.include(['cdataBlock', 'raw <>&']);
        });

        it('reports CDATA sections through onCharacters when onCdata is not set', () => {
            expect(textOf('<doc><![CDATA[raw <>&]]></doc>')).to.equal('raw <>&');
        });

        it('stops reporting onStartElement when it is removed mid-parse', () => {
            const names: string[] = [];
            const handler: XmlSaxHandler = {
                onStartElement: (localName) => {
                    names.push(localName);
                    delete handler.onStartElement;
                },
            };
            using parser = XmlSaxParser.create(handler);
            parser.push(encoder.encode('<doc><a/><b/></doc>'));
            parser.finish();
            expect(names).to.deep.equal(['doc']);
        });

        it('parses documents with a handler without callbacks', () => {
            parse('<doc><child>text</child><!--c--></doc>', {});
        });
    });

    describe('namespaces', () => {
        it('reports namespace declarations and resolved names', () => {
            const events: SaxEvent[] = [];
            parse(
                '<doc xmlns="urn:default" xmlns:p="urn:p" p:a="1"><p:child b="2"/></doc>',
                recordingHandler(events),
            );
            expect(events).to.deep.equal([
                ['startDocument'],
                ['startElementNs', 'doc', null, 'urn:default', [
                    [null, 'urn:default'],
                    ['p', 'urn:p'],
                ], [
                    {
                        localName: 'a', prefix: 'p', namespaceUri: 'urn:p', value: '1',
                    },
                ]],
                ['startElementNs', 'child', 'p', 'urn:p', [], [
                    {
                        localName: 'b', prefix: null, namespaceUri: null, value: '2',
                    },
                ]],
                ['endElementNs', 'child', 'p', 'urn:p'],
                ['endElementNs', 'doc', null, 'urn:default'],
                ['endDocument'],
            ]);
        });
    });

    describe('attributes', () => {
        it('substitutes entities and character references in values', () => {
            expect(attributesOf('<doc a="A &lt;&gt; &#65;"/>')).to.deep.equal([{
                localName: 'a', prefix: null, namespaceUri: null, value: 'A <> A',
            }]);
        });

        it('reports ampersands as &#38; without XML_PARSE_NOENT', () => {
            // libxml2's SAX interface reports the ampersand unexpanded,
            // as a character reference, to prevent double expansion
            expect(attributesOf('<doc a="x&amp;y&#38;z"/>')).to.deep.equal([{
                localName: 'a', prefix: null, namespaceUri: null, value: 'x&#38;y&#38;z',
            }]);
        });

        it('reports plain ampersands with XML_PARSE_NOENT', () => {
            expect(attributesOf(
                '<doc a="x&amp;y&#38;z"/>',
                ParseOption.XML_PARSE_NOENT,
            )).to.deep.equal([{
                localName: 'a', prefix: null, namespaceUri: null, value: 'x&y&z',
            }]);
        });

        it('reports empty values', () => {
            expect(attributesOf('<doc a=""/>')).to.deep.equal([{
                localName: 'a', prefix: null, namespaceUri: null, value: '',
            }]);
        });

        it('passes DTD-declared entity references through without XML_PARSE_NOENT', () => {
            expect(attributesOf('<!DOCTYPE doc [<!ENTITY e "xyz">]><doc a="q&e;r"/>'))
                .to.deep.equal([{
                    localName: 'a', prefix: null, namespaceUri: null, value: 'q&e;r',
                }]);
        });

        it('substitutes DTD-declared entities with XML_PARSE_NOENT', () => {
            expect(attributesOf(
                '<!DOCTYPE doc [<!ENTITY e "xyz">]><doc a="q&e;r"/>',
                ParseOption.XML_PARSE_NOENT,
            )).to.deep.equal([{
                localName: 'a', prefix: null, namespaceUri: null, value: 'qxyzr',
            }]);
        });
    });

    describe('chunked input', () => {
        it('parses one-byte pushes, split inside tags, entities and UTF-8 sequences', () => {
            const events: SaxEvent[] = [];
            let bytes = new Uint8Array(0);
            parse('<doc łđ="češće">A&amp;š&#x1F600;<!--čob--></doc>', {
                ...recordingHandler(events),
                // splits between onCharacters callbacks are not guaranteed to
                // fall on UTF-8 character boundaries: collect raw bytes and
                // decode once at the end
                onCharacters: (data) => {
                    const grown = new Uint8Array(bytes.length + data.length);
                    grown.set(bytes);
                    grown.set(data, bytes.length);
                    bytes = grown;
                },
            }, undefined, 1);
            const text = new TextDecoder().decode(bytes);
            expect(text).to.equal('A&š😀');
            expect(events).to.deep.equal([
                ['startDocument'],
                ['startElementNs', 'doc', null, null, [], [
                    {
                        localName: 'łđ', prefix: null, namespaceUri: null, value: 'češće',
                    },
                ]],
                ['comment', 'čob'],
                ['endElementNs', 'doc', null, null],
                ['endDocument'],
            ]);
        });

        it('decodes character data with a streaming TextDecoder', () => {
            expect(textOf('<doc>šđčćž €😀</doc>', undefined, 1)).to.equal('šđčćž €😀');
        });

        it('detects the encoding of UTF-16 input from its BOM', () => {
            const body = '<doc č="ž">tešt</doc>';
            const bytes = new Uint8Array(2 + body.length * 2);
            bytes[0] = 0xFF; // UTF-16LE BOM
            bytes[1] = 0xFE;
            for (let i = 0; i < body.length; i += 1) {
                const code = body.charCodeAt(i);
                bytes[2 + 2 * i] = code % 256;
                bytes[3 + 2 * i] = Math.floor(code / 256);
            }
            const decoder = new TextDecoder();
            const names: string[] = [];
            let attributes: unknown[] = [];
            let text = '';
            parse(bytes, {
                onStartElement: (localName, prefix, namespaceUri, namespaces, attrs) => {
                    names.push(localName);
                    attributes = attrs;
                },
                onCharacters: (data) => {
                    text += decoder.decode(data, { stream: true });
                },
            }, undefined, 3);
            // the callbacks receive UTF-8 regardless of the input encoding
            expect(names).to.deep.equal(['doc']);
            expect(attributes).to.deep.equal([{
                localName: 'č', prefix: null, namespaceUri: null, value: 'ž',
            }]);
            expect(text).to.equal('tešt');
        });
    });

    describe('entities', () => {
        it('substitutes predefined entities and character references', () => {
            expect(textOf('<doc>a&amp;b&lt;c&gt;d&#64;e&#x40;f</doc>')).to.equal('a&b<c>d@e@f');
        });

        it('substitutes entities declared in the internal DTD subset', () => {
            expect(textOf('<!DOCTYPE doc [<!ENTITY e "xyz">]><doc>a&e;b</doc>'))
                .to.equal('axyzb');
        });

        it('substitutes entities split across pushes', () => {
            expect(textOf('<doc>a&amp;b</doc>', undefined, 1)).to.equal('a&b');
        });

        it('reports markup in entity replacement text as element events', () => {
            const events: SaxEvent[] = [];
            parse(
                '<!DOCTYPE doc [<!ENTITY m "<b>t</b>">]><doc>&m;</doc>',
                recordingHandler(events),
            );
            expect(events).to.deep.equal([
                ['startDocument'],
                ['startElementNs', 'doc', null, null, [], []],
                ['startElementNs', 'b', null, null, [], []],
                ['characters', 't'],
                ['endElementNs', 'b', null, null],
                ['endElementNs', 'doc', null, null],
                ['endDocument'],
            ]);
        });
    });

    describe('DTD', () => {
        // what was asked of the input provider
        const loaded: string[] = [];

        class RecordingProvider extends XmlBufferInputProvider {
            override match(filename: string): boolean {
                loaded.push(filename);
                return super.match(filename);
            }
        }

        beforeEach(() => {
            loaded.length = 0;
            xmlRegisterInputProvider(new RecordingProvider({
                'ext.dtd': encoder.encode('<!ATTLIST doc ext CDATA "dflt"><!ENTITY e "DTD">'),
                'pe.ent': encoder.encode('<!ATTLIST doc pe CDATA "dflt"><!ENTITY e "PE">'),
                'e.xml': encoder.encode('<b>entity</b>'),
                'loop.ent': encoder.encode('%loop;'),
                'commented.dtd': encoder.encode('<!--external subset--><?pi external?>'),
                'commented.ent': encoder.encode('<!--parameter entity--><?pi entity?>'),
            }));
        });

        afterEach(() => {
            xmlCleanupInputProvider();
        });

        interface Content {
            text: string;
            // of the root element
            attributes: [name: string, value: string][];
            warnings: string[];
        }

        function contentOf(xml: string, option?: ParseOption, chunkSize?: number): Content {
            const decoder = new TextDecoder();
            let text = '';
            let attributes: Content['attributes'] | undefined;
            const warnings = parse(xml, {
                onStartElement: (localName, prefix, namespaceUri, namespaces, attrs) => {
                    attributes ??= attrs.map((a) => [a.localName, a.value]);
                },
                onCharacters: (data) => {
                    text += decoder.decode(data, { stream: true });
                },
            }, option, chunkSize);
            return {
                text,
                attributes: attributes ?? [],
                warnings: warnings.map((w) => w.message),
            };
        }

        const internalPe = '<!DOCTYPE doc ['
            + '<!ENTITY % p "<!ATTLIST doc a CDATA \'dflt\'><!ENTITY e \'PE\'>">%p;'
            + ']><doc>1&e;2</doc>';
        const standalonePe = `<?xml version="1.0" standalone="yes"?>${internalPe}`;
        const recursivePe = '<!DOCTYPE doc [<!ENTITY % p "&#37;p;">%p;]><doc/>';
        const externalSubset = '<!DOCTYPE doc SYSTEM "ext.dtd"><doc>1&e;2</doc>';
        const externalPe = '<!DOCTYPE doc [<!ENTITY % p SYSTEM "pe.ent">%p;]><doc>1&e;2</doc>';
        const externalEntity = '<!DOCTYPE doc [<!ENTITY e SYSTEM "e.xml">]><doc>1&e;2</doc>';

        it('expands parameter entities of the internal subset', () => {
            expect(contentOf(internalPe)).to.deep.equal({
                text: '1PE2', attributes: [], warnings: [],
            });
            expect(loaded).to.be.empty;
        });

        it('reports default attributes declared through a parameter entity', () => {
            expect(contentOf(internalPe, ParseOption.XML_PARSE_DTDATTR).attributes)
                .to.deep.equal([['a', 'dflt']]);
        });

        it('keeps the DTD when the handler has onStartDocument', () => {
            // libxml2 creates the document that holds the DTD in its own
            // startDocument callback, which the one of the handler replaces
            expect(textOf(internalPe, undefined, undefined, { onStartDocument: () => {} }))
                .to.equal('1PE2');
        });

        it('accepts a standalone document using a parameter entity', () => {
            expect(contentOf(standalonePe).text).to.equal('1PE2');
        });

        it('rejects a parameter entity referring to itself', () => {
            expect(() => contentOf(recursivePe))
                .to.throw(XmlParseError, 'Detected an entity reference loop');
        });

        it('does not load the external subset by default', () => {
            expect(contentOf(externalSubset)).to.deep.equal({
                text: '12', attributes: [], warnings: ['Entity \'e\' not defined\n'],
            });
            expect(loaded).to.be.empty;
        });

        it('loads the external subset with XML_PARSE_DTDLOAD', () => {
            expect(contentOf(externalSubset, ParseOption.XML_PARSE_DTDLOAD)).to.deep.equal({
                text: '1DTD2', attributes: [], warnings: [],
            });
            expect(loaded).to.deep.equal(['ext.dtd']);
        });

        it('reports default attributes of the external subset with XML_PARSE_DTDATTR', () => {
            expect(contentOf(externalSubset, ParseOption.XML_PARSE_DTDATTR)).to.deep.equal({
                text: '1DTD2', attributes: [['ext', 'dflt']], warnings: [],
            });
            expect(loaded).to.deep.equal(['ext.dtd']);
        });

        it('loads the external subset of a document pushed byte by byte', () => {
            expect(contentOf(externalSubset, ParseOption.XML_PARSE_DTDATTR, 1)).to.deep.equal({
                text: '1DTD2', attributes: [['ext', 'dflt']], warnings: [],
            });
        });

        it('warns about an external subset that cannot be loaded', () => {
            const { text, warnings } = contentOf(
                '<!DOCTYPE doc SYSTEM "missing.dtd"><doc>1</doc>',
                ParseOption.XML_PARSE_DTDLOAD,
            );
            expect(text).to.equal('1');
            expect(warnings).to.have.lengthOf(1);
            expect(warnings[0]).to.contain('failed to load "missing.dtd"');
        });

        it('loads external parameter entities with XML_PARSE_DTDLOAD', () => {
            expect(contentOf(externalPe).text).to.equal('12');
            expect(loaded).to.be.empty;
            expect(contentOf(externalPe, ParseOption.XML_PARSE_DTDATTR)).to.deep.equal({
                text: '1PE2', attributes: [['pe', 'dflt']], warnings: [],
            });
            expect(loaded).to.deep.equal(['pe.ent']);
        });

        it('leaves out a reference to an external entity without XML_PARSE_NOENT', () => {
            expect(contentOf(externalEntity)).to.deep.equal({
                text: '12', attributes: [], warnings: [],
            });
            expect(loaded).to.be.empty;
        });

        it('loads external entities with XML_PARSE_NOENT', () => {
            const events: SaxEvent[] = [];
            parse(externalEntity, recordingHandler(events), ParseOption.XML_PARSE_NOENT);
            expect(events).to.deep.equal([
                ['startDocument'],
                ['startElementNs', 'doc', null, null, [], []],
                ['characters', '1'],
                ['startElementNs', 'b', null, null, [], []],
                ['characters', 'entity'],
                ['endElementNs', 'b', null, null],
                ['characters', '2'],
                ['endElementNs', 'doc', null, null],
                ['endDocument'],
            ]);
            expect(loaded).to.deep.equal(['e.xml']);
        });

        it('loads nothing external with XML_PARSE_NO_XXE', () => {
            const option = ParseOption.XML_PARSE_DTDATTR
                | ParseOption.XML_PARSE_NOENT
                | ParseOption.XML_PARSE_NO_XXE;
            expect(contentOf('<!DOCTYPE doc SYSTEM "ext.dtd"><doc>1</doc>', option).attributes)
                .to.be.empty;
            expect(contentOf(externalEntity, option).text).to.equal('12');
            expect(loaded).to.be.empty;
        });

        it('aborts while the content of an external entity is reported', () => {
            const failure = new Error('boom');
            const names: string[] = [];
            using parser = XmlSaxParser.create({
                onStartElement: (localName) => {
                    names.push(localName);
                    if (localName === 'b') {
                        throw failure;
                    }
                },
            }, { option: ParseOption.XML_PARSE_NOENT });
            expect(() => parser.push(encoder.encode(`${externalEntity}<!-- more -->`)))
                .to.throw(failure);
            expect(names).to.deep.equal(['doc', 'b']);
        });

        it('rejects xmlCleanupInputProvider while an external entity is reported', () => {
            // libxml2 still reads and closes the open entity through the
            // function-table entries the cleanup would release
            let cleanupError: unknown;
            parse(externalEntity, {
                onStartElement: (localName) => {
                    if (localName === 'b') {
                        try {
                            xmlCleanupInputProvider();
                        } catch (err) {
                            cleanupError = err;
                        }
                    }
                },
            }, ParseOption.XML_PARSE_NOENT);
            expect(cleanupError).to.be.an.instanceOf(XmlError);
        });

        it('lets xmlCleanupInputProvider run once a parse failed in a parameter entity', () => {
            // the loop is detected while the entity is open: freeing the
            // parser must not close it through the released callbacks
            const parser = XmlSaxParser.create({}, { option: ParseOption.XML_PARSE_DTDLOAD });
            expect(() => parser.push(encoder.encode(
                '<!DOCTYPE doc [<!ENTITY % loop SYSTEM "loop.ent"> %loop;]><doc/>',
            ))).to.throw(XmlParseError, 'Detected an entity reference loop');
            xmlCleanupInputProvider();
            parser.dispose();
        });

        it('rejects releasing the parser or the providers while it closes its inputs', () => {
            // a failed parse closes its inputs right away, through the providers
            const refused: unknown[] = [];
            let parser: XmlSaxParser | undefined;
            xmlRegisterInputProvider(new class extends XmlBufferInputProvider {
                override close(fd: number): boolean {
                    [() => parser?.dispose(), xmlCleanupInputProvider].forEach((release) => {
                        try {
                            release();
                        } catch (err) {
                            refused.push(err);
                        }
                    });
                    return super.close(fd);
                }
            }({ 'closing.ent': encoder.encode('%loop;') }));
            parser = XmlSaxParser.create({}, { option: ParseOption.XML_PARSE_DTDLOAD });
            expect(() => parser?.push(encoder.encode(
                '<!DOCTYPE doc [<!ENTITY % loop SYSTEM "closing.ent"> %loop;]><doc/>',
            ))).to.throw(XmlParseError, 'Detected an entity reference loop');
            expect(refused).to.have.lengthOf(2);
            refused.forEach((err) => expect(err).to.be.an.instanceOf(XmlError));
            parser.dispose();
        });

        it('leaves out the comments and processing instructions of the DTD', () => {
            const events: SaxEvent[] = [];
            parse(
                '<!--before--><!DOCTYPE doc SYSTEM "commented.dtd" [<!--in dtd--><?pi in dtd?>'
                    + '<!ENTITY % pe SYSTEM "commented.ent"> %pe;]><!--after--><doc/>',
                recordingHandler(events),
                ParseOption.XML_PARSE_DTDLOAD,
            );
            expect(events).to.deep.equal([
                ['startDocument'],
                ['comment', 'before'],
                ['comment', 'after'],
                ['startElementNs', 'doc', null, null, [], []],
                ['endElementNs', 'doc', null, null],
                ['endDocument'],
            ]);
        });

        describe('processes the DTD as the tree parser does', () => {
            const documents = {
                'internal subset': '<!DOCTYPE doc ['
                    + '<!ATTLIST doc a CDATA "dflt" t NMTOKENS #IMPLIED><!ENTITY e "v">'
                    + ']><doc t=" x  y ">1&e;2</doc>',
                'internal parameter entity': internalPe,
                'parameter entity in a standalone document': standalonePe,
                'parameter entity referring to itself': recursivePe,
                'undeclared parameter entity': '<!DOCTYPE doc [%p;]><doc>1&e;2</doc>',
                'external subset': externalSubset,
                'external subset of a standalone document':
                    `<?xml version="1.0" standalone="yes"?>${externalSubset}`,
                'external subset that cannot be loaded':
                    '<!DOCTYPE doc SYSTEM "missing.dtd"><doc>1&e;2</doc>',
                'external parameter entity': externalPe,
                'external entity': externalEntity,
                'unparsed entity': '<!DOCTYPE doc ['
                    + '<!NOTATION n SYSTEM "n"><!ENTITY e SYSTEM "e.gif" NDATA n>'
                    + ']><doc>1&e;2</doc>',
                'xml:id declared with another type than ID':
                    '<!DOCTYPE doc [<!ATTLIST doc xml:id CDATA #IMPLIED>]><doc xml:id="i"/>',
                'undeclared entity without DTD': '<doc>1&e;2</doc>',
            };
            const options = {
                'no option': ParseOption.XML_PARSE_DEFAULT,
                XML_PARSE_DTDLOAD: ParseOption.XML_PARSE_DTDLOAD,
                XML_PARSE_DTDATTR: ParseOption.XML_PARSE_DTDATTR,
                XML_PARSE_NOENT: ParseOption.XML_PARSE_NOENT,
                'XML_PARSE_NOENT | XML_PARSE_DTDATTR':
                    ParseOption.XML_PARSE_NOENT | ParseOption.XML_PARSE_DTDATTR,
                'XML_PARSE_NOENT | XML_PARSE_DTDATTR | XML_PARSE_NO_XXE':
                    ParseOption.XML_PARSE_NOENT
                    | ParseOption.XML_PARSE_DTDATTR
                    | ParseOption.XML_PARSE_NO_XXE,
            };

            type Outcome = Omit<Content, 'warnings'> | { error: string };

            function attempt(read: () => Outcome): Outcome {
                try {
                    return read();
                } catch (err) {
                    if (!(err instanceof XmlParseError)) {
                        throw err;
                    }
                    return { error: err.details[0].message };
                }
            }

            Object.entries(documents).forEach(([name, xml]) => {
                Object.entries(options).forEach(([optionName, option]) => {
                    it(`${name}, ${optionName}`, () => {
                        const tree = attempt(() => {
                            using doc = XmlDocument.fromString(xml, { option });
                            return {
                                text: doc.root.content,
                                attributes: doc.root.attrs.map((a) => [a.name, a.value]),
                            };
                        });
                        const treeLoaded = [...loaded];
                        loaded.length = 0;
                        const sax = attempt(() => {
                            const { text, attributes } = contentOf(xml, option);
                            return { text, attributes };
                        });
                        expect(sax).to.deep.equal(tree);
                        expect(loaded).to.deep.equal(treeLoaded);
                    });
                });
            });
        });
    });

    describe('large content', () => {
        // libxml2 limits constructs it has to buffer to 10MB (XML_MAX_TEXT_LENGTH,
        // XML_MAX_LOOKUP_LIMIT) unless XML_PARSE_HUGE is set
        const bigLength = 11 * 1024 * 1024;
        const chunk = new Uint8Array(256 * 1024).fill(0x61); // "a"

        function pushBig(parser: XmlSaxParser, prologue: string, epilogue: string): void {
            parser.push(encoder.encode(prologue));
            for (let pushed = 0; pushed < bigLength; pushed += chunk.length) {
                parser.push(chunk);
            }
            parser.push(encoder.encode(epilogue));
            parser.finish();
        }

        it('reports every name of a document using thousands of them', () => {
            // far more names than the parser remembers the decoded form of,
            // each used by a start tag, an end tag and an attribute, twice
            const names = Array.from({ length: 10000 }, (unused, i) => `n${i}`);
            const elements = names.map((name) => `<${name} ${name}="v"></${name}>`).join('');
            const started: string[] = [];
            const ended: string[] = [];
            const attributes: string[] = [];
            parse(`<doc>${elements}${elements}</doc>`, {
                onStartElement: (localName, prefix, namespaceUri, namespaces, attrs) => {
                    started.push(localName);
                    attributes.push(...attrs.map((a) => a.localName));
                },
                onEndElement: (localName) => {
                    ended.push(localName);
                },
            });
            expect(started).to.deep.equal(['doc', ...names, ...names]);
            expect(ended).to.deep.equal([...names, ...names, 'doc']);
            expect(attributes).to.deep.equal([...names, ...names]);
        });

        it('streams a text node larger than 10MB without XML_PARSE_HUGE', () => {
            let length = 0;
            using parser = XmlSaxParser.create({
                onCharacters: (data) => {
                    length += data.length;
                },
            });
            pushBig(parser, '<doc>', '</doc>');
            expect(length).to.equal(bigLength);
        });

        it('rejects a CDATA section larger than 10MB without XML_PARSE_HUGE', () => {
            using parser = XmlSaxParser.create({});
            expect(() => pushBig(parser, '<doc><![CDATA[', ']]></doc>')).to.throw(
                XmlParseError,
                /CData section too big|Buffer size limit exceeded/,
            );
        });

        it('accepts a CDATA section larger than 10MB with XML_PARSE_HUGE', () => {
            let length = 0;
            using parser = XmlSaxParser.create(
                {
                    onCdata: (data) => {
                        length += data.length;
                    },
                },
                { option: ParseOption.XML_PARSE_HUGE },
            );
            pushBig(parser, '<doc><![CDATA[', ']]></doc>');
            expect(length).to.equal(bigLength);
        });
    });

    describe('errors', () => {
        it('throws XmlParseError with detail from finish on premature end', () => {
            using parser = XmlSaxParser.create({});
            parser.push(encoder.encode('<doc>'));
            expect(() => parser.finish()).to.throw(
                XmlParseError,
                'Premature end of data in tag doc line 1\n',
            ).with.deep.property('details', [{
                message: 'Premature end of data in tag doc line 1\n',
                level: 3,
                line: 1,
                col: 6,
            }]);
        });

        it('throws XmlParseError from push on a malformed chunk', () => {
            using parser = XmlSaxParser.create({});
            parser.push(encoder.encode('<doc>'));
            expect(() => parser.push(encoder.encode('</wrong>'))).to.throw(
                XmlParseError,
                'Opening and ending tag mismatch: doc line 1 and wrong\n',
            ).with.nested.property('details[0].level', 3);
            // parsing cannot continue afterwards
            expect(() => parser.push(encoder.encode('x'))).to.throw(
                XmlError,
                'Parsing is already terminated',
            );
        });

        it('throws XmlParseError on an empty document', () => {
            using parser = XmlSaxParser.create({});
            expect(() => parser.finish()).to.throw(XmlParseError, 'Document is empty\n');
        });

        it('fails the parse on error-level diagnostics at finish', () => {
            // an undeclared namespace prefix is a non-fatal (level 2) error:
            // events are still delivered, and finish() fails like DOM parsing does
            const names: string[] = [];
            using parser = XmlSaxParser.create({
                onStartElement: (localName) => {
                    names.push(localName);
                },
            });
            parser.push(encoder.encode('<doc><p:child/></doc>'));
            expect(() => parser.finish()).to.throw(
                XmlParseError,
                'Namespace prefix p on child is not defined\n',
            ).with.nested.property('details[0].level', 2);
            expect(names).to.deep.equal(['doc', 'child']);
        });

        it('collects warning-level diagnostics without failing', () => {
            using parser = XmlSaxParser.create({});
            parser.push(encoder.encode('<doc xmlns="relative"/>'));
            parser.finish();
            expect(parser.warnings).to.deep.equal([{
                message: 'xmlns: URI relative is not absolute\n',
                level: 1,
                line: 1,
                col: 22,
            }]);
        });

        it('attributes diagnostics to the document url', () => {
            using parser = XmlSaxParser.create({}, { url: 'invoice.xml' });
            parser.push(encoder.encode('<doc>'));
            expect(() => parser.finish()).to.throw(XmlParseError)
                .with.nested.property('details[0].file', 'invoice.xml');
        });
    });

    describe('finish', () => {
        it('rejects further input after finish', () => {
            using parser = XmlSaxParser.create({});
            parser.push(encoder.encode('<doc/>'));
            parser.finish();
            expect(() => parser.push(encoder.encode('<doc/>'))).to.throw(
                XmlError,
                'Parsing is already terminated',
            );
            expect(() => parser.finish()).to.throw(XmlError, 'Parsing is already terminated');
        });

        it('decides at creation whether onEndDocument is reported', () => {
            const ended: string[] = [];
            const without: XmlSaxHandler = {};
            using parser1 = XmlSaxParser.create(without);
            without.onEndDocument = () => ended.push('added after creation');
            parser1.push(encoder.encode('<doc/>'));
            parser1.finish();

            const handler: XmlSaxHandler = { onEndDocument: () => ended.push('removed') };
            using parser2 = XmlSaxParser.create(handler);
            delete handler.onEndDocument;
            parser2.push(encoder.encode('<doc/>'));
            parser2.finish();

            expect(ended).to.be.empty;
        });

        describe('does not deliver onEndDocument for a parse that fails', () => {
            // libxml2 itself calls endDocument for several of these
            const malformed = {
                'empty input': '',
                'whitespace only': '   ',
                'not XML': 'nonsense',
                'truncated in character data': '<doc>text',
                'truncated after a tag': '<doc><item/>',
                'truncated in a start tag': '<doc><item id="1"',
                'truncated in an end tag': '<doc><item></it',
                'truncated in a comment': '<doc><!-- c',
                'truncated in a CDATA section': '<doc><![CDATA[abc',
                'truncated in a processing instruction': '<doc><?pi d',
                'mismatched tags': '<doc><a></b></doc>',
                'extra content': '<doc/><extra/>',
                'undeclared namespace prefix': '<doc><p:x/></doc>',
            };

            Object.entries(malformed).forEach(([name, xml]) => {
                it(name, () => {
                    let ended = false;
                    expect(() => parse(xml, {
                        onEndDocument: () => {
                            ended = true;
                        },
                    })).to.throw(XmlParseError);
                    expect(ended).to.be.false;
                });
            });

            it('aborted by a handler callback', () => {
                const failure = new Error('boom');
                let ended = false;
                expect(() => parse('<doc/>', {
                    onStartElement: () => {
                        throw failure;
                    },
                    onEndDocument: () => {
                        ended = true;
                    },
                })).to.throw(failure);
                expect(ended).to.be.false;
            });
        });
    });

    describe('re-entrancy', () => {
        it('rejects push from within a callback', () => {
            const parser = XmlSaxParser.create({
                onStartElement: () => parser.push(encoder.encode('<nested/>')),
            });
            expect(() => parser.push(encoder.encode('<doc><child/></doc>'))).to.throw(
                XmlError,
                'The parser cannot be re-entered from a handler callback',
            );
            parser.dispose();
        });

        it('rejects finish from within a callback', () => {
            const parser = XmlSaxParser.create({
                onEndDocument: () => parser.finish(),
            });
            parser.push(encoder.encode('<doc/>'));
            expect(() => parser.finish()).to.throw(
                XmlError,
                'The parser cannot be re-entered from a handler callback',
            );
            parser.dispose();
        });

        it('rejects dispose from within a callback', () => {
            // freeing the context here would leave libxml2 parsing on freed memory
            const parser = XmlSaxParser.create({
                onCharacters: () => parser.dispose(),
            });
            expect(() => parser.push(encoder.encode('<doc>text</doc>'))).to.throw(
                XmlError,
                'The parser cannot be disposed from a handler callback',
            );
            // the parser survived and can be released now that parsing is over
            parser.dispose();
            expect(() => parser.push(encoder.encode('x'))).to.throw(
                XmlError,
                'The parser is disposed',
            );
        });

        it('rejects dispose from onEndDocument', () => {
            // delivered by finish() rather than libxml2, with the same guards
            const parser = XmlSaxParser.create({
                onEndDocument: () => parser.dispose(),
            });
            parser.push(encoder.encode('<doc/>'));
            expect(() => parser.finish()).to.throw(
                XmlError,
                'The parser cannot be disposed from a handler callback',
            );
            parser.dispose();
        });

        it('allows driving another parser from within a callback', () => {
            // the guard is per parser, not global
            const inner: SaxEvent[] = [];
            using nested = XmlSaxParser.create(recordingHandler(inner));
            const outer: SaxEvent[] = [];
            const handler = recordingHandler(outer);
            using parser = XmlSaxParser.create({
                ...handler,
                onStartElement: (...args) => {
                    handler.onStartElement!(...args);
                    nested.push(encoder.encode('<nested/>'));
                },
            });
            parser.push(encoder.encode('<doc/>'));
            parser.finish();
            nested.finish();
            expect(outer).to.deep.equal([
                ['startDocument'],
                ['startElementNs', 'doc', null, null, [], []],
                ['endElementNs', 'doc', null, null],
                ['endDocument'],
            ]);
            expect(inner).to.deep.equal([
                ['startDocument'],
                ['startElementNs', 'nested', null, null, [], []],
                ['endElementNs', 'nested', null, null],
                ['endDocument'],
            ]);
        });

        it('accepts the parser again once the callback has returned', () => {
            const names: string[] = [];
            using parser = XmlSaxParser.create({
                onStartElement: (localName) => {
                    names.push(localName);
                    expect(() => parser.push(encoder.encode('x'))).to.throw(
                        XmlError,
                        'The parser cannot be re-entered from a handler callback',
                    );
                },
            });
            parser.push(encoder.encode('<doc>'));
            parser.push(encoder.encode('<child/></doc>'));
            parser.finish();
            expect(names).to.deep.equal(['doc', 'child']);
        });
    });

    describe('garbage collection', () => {
        it('collects a parser whose handler refers back to it', async () => {
            // a handler may reference its own parser, to read its diagnostics
            // for example; that must not keep the parser from being collected
            diag.configure({ enabled: true });
            try {
                {
                    const parser: XmlSaxParser = XmlSaxParser.create({
                        onStartElement: () => {
                            expect(parser.warnings).to.be.empty;
                        },
                    });
                    parser.push(encoder.encode('<doc><child/></doc>'));
                }
                expect(diag.report().XmlSaxParser.totalInstances).to.equal(1);

                for (let i = 0; i < 3; i += 1) { // try 3 times
                    (global as any).gc();
                    // allow the finalizer to run
                    // eslint-disable-next-line no-await-in-loop
                    await new Promise((resolve) => {
                        setTimeout(resolve, 0);
                    });
                }

                expect(diag.report().XmlSaxParser.garbageCollected).to.equal(1);
            } finally {
                diag.configure({ enabled: false });
            }
        });
    });

    describe('handler exceptions', () => {
        const failure = new Error('boom');

        it('rethrows the exception from push and aborts parsing', () => {
            const names: string[] = [];
            using parser = XmlSaxParser.create({
                onStartElement: (localName) => {
                    names.push(localName);
                    if (localName === 'b') {
                        throw failure;
                    }
                },
            });
            expect(() => parser.push(encoder.encode('<doc><a/><b/><c/></doc>')))
                .to.throw(failure);
            expect(names).to.deep.equal(['doc', 'a', 'b']);
            expect(() => parser.push(encoder.encode('x'))).to.throw(
                XmlError,
                'Parsing is already terminated',
            );
            expect(() => parser.finish()).to.throw(XmlError, 'Parsing is already terminated');
        });

        it('rethrows the exception from finish', () => {
            using parser = XmlSaxParser.create({
                onEndDocument: () => {
                    throw failure;
                },
            });
            parser.push(encoder.encode('<doc/>'));
            expect(() => parser.finish()).to.throw(failure);
        });

        it('rethrows the exception from finish for a truncated document', () => {
            // the character data at the end of the chunk is held back until
            // finish(), whose check for the premature end the exception preempts
            using parser = XmlSaxParser.create({
                onCharacters: () => {
                    throw failure;
                },
            });
            parser.push(encoder.encode('<doc>text'));
            expect(() => parser.finish()).to.throw(failure);
        });

        describe('keeps the errors reported before the exception', () => {
            const cases: Record<string, {
                xml: string;
                abortAt: string;
                option?: ParseOption;
                errors: string[];
            }> = {
                'an error-level diagnostic': {
                    xml: '<doc><p:child/></doc>',
                    abortAt: 'child',
                    errors: ['Namespace prefix p on child is not defined\n'],
                },
                'fatal errors under XML_PARSE_RECOVER': {
                    xml: '<doc><a></b><c/></doc>',
                    abortAt: 'c',
                    option: ParseOption.XML_PARSE_RECOVER,
                    errors: ['Opening and ending tag mismatch: a line 1 and b\n'],
                },
            };

            Object.entries(cases).forEach(([name, {
                xml, abortAt, option, errors,
            }]) => {
                it(name, () => {
                    using parser = XmlSaxParser.create({
                        onStartElement: (localName) => {
                            if (localName === abortAt) {
                                throw failure;
                            }
                        },
                    }, { option });
                    expect(() => parser.push(encoder.encode(xml))).to.throw(failure);
                    expect(parser.warnings).to.be.empty;
                    expect(parser.errors.map((d) => d.message)).to.deep.equal(errors);
                });
            });
        });
    });

    describe('instance isolation', () => {
        it('keeps interleaved parsers independent', () => {
            const first: SaxEvent[] = [];
            const second: SaxEvent[] = [];
            using parser1 = XmlSaxParser.create(recordingHandler(first));
            using parser2 = XmlSaxParser.create(recordingHandler(second));
            parser1.push(encoder.encode('<one><a>'));
            parser2.push(encoder.encode('<two>'));
            parser1.push(encoder.encode('1</a>'));
            parser2.push(encoder.encode('2</two>'));
            parser2.finish();
            parser1.push(encoder.encode('</one>'));
            parser1.finish();
            expect(first).to.deep.equal([
                ['startDocument'],
                ['startElementNs', 'one', null, null, [], []],
                ['startElementNs', 'a', null, null, [], []],
                ['characters', '1'],
                ['endElementNs', 'a', null, null],
                ['endElementNs', 'one', null, null],
                ['endDocument'],
            ]);
            expect(second).to.deep.equal([
                ['startDocument'],
                ['startElementNs', 'two', null, null, [], []],
                ['characters', '2'],
                ['endElementNs', 'two', null, null],
                ['endDocument'],
            ]);
        });
    });

    describe('disposal', () => {
        it('is idempotent', () => {
            const parser = XmlSaxParser.create({});
            parser.dispose();
            parser.dispose();
        });

        it('rejects input after dispose', () => {
            const parser = XmlSaxParser.create({});
            parser.dispose();
            expect(() => parser.push(encoder.encode('<doc/>'))).to.throw(
                XmlError,
                'The parser is disposed',
            );
            expect(() => parser.finish()).to.throw(XmlError, 'The parser is disposed');
            // the diagnostics are released with the parser, rather than
            // silently reported as none
            expect(() => parser.warnings).to.throw(XmlError, 'The parser is disposed');
            expect(() => parser.errors).to.throw(XmlError, 'The parser is disposed');
        });

        it('supports using declarations', () => {
            let leaked: XmlSaxParser;
            {
                using parser = XmlSaxParser.create({});
                parser.push(encoder.encode('<doc/>'));
                parser.finish();
                leaked = parser;
            }
            expect(() => leaked.push(encoder.encode('x'))).to.throw(
                XmlError,
                'The parser is disposed',
            );
        });
    });
});
