import { disposeBy, XmlDisposable } from './disposable.mjs';
import { buildParseError, ParseOption } from './document.mjs';
import {
    error,
    XML_ERR_ERROR,
    xmlCreatePushParserCtxt,
    xmlCtxtCloseInputs,
    xmlCtxtSetErrorHandler,
    xmlCtxtSetOptions,
    XmlError,
    xmlFreeSaxParserCtxt,
    xmlParseChunk,
    xmlSwitchEncodingName,
} from './libxml2.mjs';

import type { ParseOptions } from './document.mjs';
import type { ErrorDetail, SaxParserContext, XmlSaxHandler } from './libxml2.mjs';
import type { XmlParserCtxtPtr } from './libxml2raw.mjs';

// Per-context index of the collected ErrorDetail storage,
// kept out of the instance so that it can be released
// when the context is freed through garbage collection.
const errorIndices = new Map<XmlParserCtxtPtr, number>();

function freeSaxParser(ctxt: XmlParserCtxtPtr) {
    // the context first: freeing it may still report a (defensive)
    // diagnostic into the error storage
    xmlFreeSaxParserCtxt(ctxt);
    const errIndex = errorIndices.get(ctxt);
    if (errIndex !== undefined) {
        error.storage.free(errIndex);
        errorIndices.delete(ctxt);
    }
}

// %TypedArray%.prototype[@@toStringTag] is a getter reading the internal
// [[TypedArrayName]] slot: unlike instanceof it identifies a genuine
// Uint8Array from any realm (node:vm, a worker), and unlike
// Object.prototype.toString it cannot be forged with a Symbol.toStringTag
// property on a plain object.
const typedArrayTag = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(Uint8Array.prototype),
    Symbol.toStringTag,
);

function isUint8Array(chunk: unknown): chunk is Uint8Array {
    return chunk instanceof Uint8Array
        || typedArrayTag?.get?.call(chunk) === 'Uint8Array';
}

/**
 * A streaming (push) XML parser.
 *
 * `XmlSaxParser` wraps libxml2's push parser with SAX2 callbacks:
 * the document is fed incrementally, as raw bytes, with {@link push},
 * and its content is reported through the {@link XmlSaxHandler} callbacks
 * as soon as it has been parsed, without building an {@link XmlDocument}.
 * Memory usage therefore does not grow proportionally with the document size.
 *
 * The input may be split into chunks at arbitrary byte positions.
 * The encoding of the document is detected automatically,
 * from its BOM or XML declaration, unless {@link ParseOptions#encoding} is set;
 * the callbacks always receive UTF-8 data.
 *
 * Entity references - predefined (`&amp;` …), character references
 * (`&#xA9;` …) and entities declared in the DTD -
 * are substituted in element content, and their replacement text is
 * reported through the regular callbacks:
 * {@link XmlSaxHandler#onCharacters} for character data,
 * and the element callbacks for any markup it contains.
 * In attribute values, references to DTD-declared entities are passed
 * through literally unless {@link ParseOption.XML_PARSE_NOENT} is set -
 * see {@link XmlSaxAttribute#value}.
 *
 * The DTD is processed by libxml2 as it is for {@link XmlDocument}, and is
 * the one part of the input that the parser keeps, until it is disposed.
 * Nothing external - the external subset, external entities - is read
 * unless a {@link ParseOption} asks for it.
 *
 * Like other objects owning libxml2 memory, the parser must be released with
 * {@link dispose}, or a `using` declaration.
 *
 * Re-entering the parser from one of its handler callbacks with {@link push}
 * or {@link finish}, or freeing it with {@link dispose}, throws an
 * {@link XmlError}; to end parsing early, throw from the callback instead
 * (see {@link XmlSaxHandler}).
 *
 * @example
 * ```js
 * const decoder = new TextDecoder();
 * let title = '';
 * let inTitle = false;
 * using parser = XmlSaxParser.create({
 *     onStartElement(localName) { inTitle = localName === 'title'; },
 *     onEndElement() { inTitle = false; },
 *     onCharacters(data) {
 *         if (inTitle) title += decoder.decode(data, { stream: true });
 *     },
 * });
 * for (const chunk of chunks) { // Uint8Array chunks, e.g. from a file stream
 *     parser.push(chunk);
 * }
 * parser.finish();
 * ```
 *
 * @see {@link XmlSaxHandler}
 * @alpha
 */
@disposeBy(freeSaxParser)
export class XmlSaxParser extends XmlDisposable<XmlSaxParser> {
    /** No more input is accepted: finish() was called, or parsing failed
     * or was aborted by a handler callback. */
    private terminated = false;

    /** A handler callback may be running, during which the parser can be
     * neither re-entered nor freed (see dispatch). */
    private inCallback = false;

    /** The callback dispatch context, handed to libxml2.mts with each chunk. */
    private saxContext!: SaxParserContext;

    /**
     * Release the parser.
     *
     * @throws {@link XmlError} when called from within a handler callback,
     * where freeing the context would leave libxml2 parsing on freed memory;
     * dispose the parser after the {@link push} or {@link finish} call returns.
     */
    override [Symbol.dispose](): void {
        if (this.inCallback) {
            throw new XmlError('The parser cannot be disposed from a handler callback');
        }
        super[Symbol.dispose]();
    }

    /**
     * Create a push parser reporting to the given SAX handler.
     *
     * @param handler The callbacks receiving the parsing events
     * @param options Parsing options;
     * {@link ParseOptions#url} is used as the document URL in diagnostics,
     * {@link ParseOptions#encoding} overrides the encoding declared by the
     * document, and {@link ParseOptions#option} is applied to the parser context.
     * Note: {@link ParseOption.XML_PARSE_HUGE} lifts libxml2's 10MB limit on a
     * single construct that has to be buffered before it can be reported,
     * such as a CDATA section.
     * Plain character data is streamed incrementally and is not subject to
     * this limit.
     * The options documented as not supported by the push parser cannot be
     * relied on: {@link ParseOption.XML_PARSE_NOBLANKS} has no effect, and
     * {@link ParseOption.XML_PARSE_RECOVER} only lets the events of the chunk
     * being pushed run to its end before the call throws all the same.
     * @throws {@link XmlError} when {@link ParseOptions#encoding} isn't an
     * encoding that libxml2 supports.
     * @throws {@link XmlError} when
     * {@link ParseOption.XML_PARSE_DTDVALID} is requested: libxml2 validates
     * the elements against the tree that this parser deliberately doesn't
     * build, so the option would silently accept invalid documents.
     * @throws {@link XmlError} when {@link ParseOptions#option} contains bits
     * that this build of libxml2 doesn't support, which it would otherwise
     * silently ignore.
     */
    static create(handler: XmlSaxHandler, options: ParseOptions = {}): XmlSaxParser {
        const optionBits = options.option ?? ParseOption.XML_PARSE_DEFAULT;
        if ((optionBits & ParseOption.XML_PARSE_DTDVALID) !== 0) {
            throw new XmlError(
                'DTD validation is not supported, it needs the document tree',
            );
        }
        const [ctxt, context] = xmlCreatePushParserCtxt(
            handler,
            options.url ?? null,
            (optionBits & ParseOption.XML_PARSE_DTDATTR) !== 0,
        );
        /* c8 ignore next 3, defensive: the context creation fails only when out of memory */
        if (!ctxt) {
            throw new XmlError('Failed to create the parser context');
        }
        try {
            // xmlCtxtSetOptions returns the option bits it doesn't support.
            // XML_PARSE_SKIP_IDS is reported unknown but nonetheless applied
            // (through ctxt->loadsubset), so it is masked out before the check.
            const rejected = xmlCtxtSetOptions(ctxt, optionBits);
            const unsupported = rejected & ~ParseOption.XML_PARSE_SKIP_IDS;
            if (unsupported !== 0) {
                throw new XmlError(`Unsupported parser options: 0x${unsupported.toString(16)}`);
            }
            const errIndex = error.storage.allocate([]);
            errorIndices.set(ctxt, errIndex);
            xmlCtxtSetErrorHandler(ctxt, error.errorCollector, errIndex);
            if (options.encoding) {
                xmlSwitchEncodingName(ctxt, options.encoding);
            }
            const parser = XmlSaxParser.getInstance(ctxt);
            parser.saxContext = context;
            return parser;
        } catch (err) {
            freeSaxParser(ctxt);
            throw err;
        }
    }

    /**
     * Non-fatal diagnostics (warning-level, {@link ErrorDetail#level} === 1)
     * emitted by libxml2 so far.
     * Fatal diagnostics are thrown by {@link push} or {@link finish}
     * as {@link XmlParseError}.
     *
     * @throws {@link XmlError} when the parser is disposed;
     * the diagnostics are released with it, so read them before.
     */
    get warnings(): ErrorDetail[] {
        return this.details.filter((d) => d.level < XML_ERR_ERROR);
    }

    /**
     * Error-level diagnostics ({@link ErrorDetail#level} >= 2)
     * emitted by libxml2 so far.
     * {@link push} and {@link finish} already throw these as
     * {@link XmlParseError}; this getter exists for a parse aborted by a
     * handler callback, whose exception is rethrown in place of the
     * {@link XmlParseError}: libxml2 may have reported errors before that
     * callback ran - one that isn't fatal, such as a namespace error,
     * or any under {@link ParseOption.XML_PARSE_RECOVER}.
     *
     * @throws {@link XmlError} when the parser is disposed;
     * the diagnostics are released with it, so read them before.
     */
    get errors(): ErrorDetail[] {
        return this.details.filter((d) => d.level >= XML_ERR_ERROR);
    }

    /**
     * Feed a chunk of the document to the parser.
     *
     * The handler callbacks are invoked, synchronously,
     * for everything that can be parsed with the data available so far.
     * Call {@link finish} after the last chunk.
     *
     * @param chunk The next raw bytes of the document, as a `Uint8Array`
     * (a Node.js `Buffer` is one and is accepted as-is);
     * a decoded string is not accepted, the parser needs the bytes to detect
     * the encoding of the document
     * @throws {@link XmlParseError} when the chunk is malformed;
     * rethrows the exception if a handler callback throws one,
     * in which case parsing is aborted.
     * @throws {@link XmlError} when the chunk is not a `Uint8Array`.
     */
    push(chunk: Uint8Array): void {
        if (!isUint8Array(chunk)) {
            throw new XmlError('The chunk must be a Uint8Array of the raw document bytes');
        }
        this.ensureAcceptingInput();
        const err = this.parseChunk(chunk, false);
        if (err !== 0) {
            this.halt();
            throw buildParseError(this.details);
        }
    }

    /**
     * Terminate parsing, processing any pending data.
     *
     * When the document was parsed successfully,
     * {@link XmlSaxHandler#onEndDocument} is invoked as the last callback,
     * right before this method returns; it is not invoked when this method
     * throws.
     * The parser cannot be reused afterwards; it still has to be
     * {@link dispose}d.
     *
     * @throws {@link XmlParseError} when the document is incomplete or
     * otherwise malformed;
     * rethrows the exception if a handler callback throws one.
     */
    finish(): void {
        this.ensureAcceptingInput();
        const err = this.parseChunk(null, true);
        // libxml2 returns 0 for error-level diagnostics that aren't fatal,
        // such as namespace errors: returning cleanly still has to mean the
        // input was well-formed
        if (err !== 0 || this.errors.length > 0) {
            this.halt();
            throw buildParseError(this.details);
        }
        this.terminated = true;
        // delivered here, after the check above, rather than by libxml2,
        // which also calls endDocument for some malformed documents
        if (this.saxContext.reportEndDocument) {
            this.dispatch(() => this.saxContext.handler.onEndDocument?.());
        }
    }

    private get details(): ErrorDetail[] {
        this.ensureNotDisposed();
        const errIndex = errorIndices.get(this._ptr);
        /* c8 ignore next, defensive: a live context always has its error storage */
        return errIndex === undefined ? [] : error.storage.get(errIndex);
    }

    private ensureNotDisposed(): void {
        if (this._ptr === 0) {
            throw new XmlError('The parser is disposed');
        }
    }

    private ensureAcceptingInput(): void {
        this.ensureNotDisposed();
        // before the terminated check: finish() has terminated the parser by
        // the time it delivers onEndDocument, and being inside a callback is
        // then the more useful diagnostic
        if (this.inCallback) {
            throw new XmlError('The parser cannot be re-entered from a handler callback');
        }
        if (this.terminated) {
            throw new XmlError('Parsing is already terminated');
        }
    }

    private parseChunk(chunk: Uint8Array | null, terminate: boolean): number {
        try {
            return this.dispatch(() => xmlParseChunk(
                this._ptr,
                this.saxContext,
                chunk,
                terminate,
            ));
        } catch (err) {
            // a handler callback threw (the trampoline already stopped the
            // parser) or marshalling the chunk failed
            this.halt();
            throw err;
        }
    }

    /** End a parse that failed or was aborted: accept no more input, and close
     * the inputs libxml2 still has open - an external parameter entity it
     * stopped in - now, while the input providers reading them are registered
     * for sure, rather than when the parser is freed. Their close callbacks
     * can no more free the parser than its handler callbacks. */
    private halt(): void {
        this.terminated = true;
        this.dispatch(() => xmlCtxtCloseInputs(this._ptr, this.saxContext));
    }

    /** Run code that may invoke a handler callback - libxml2 parsing, or
     * finish() delivering onEndDocument - with inCallback set: from libxml2's
     * callbacks, re-entering or freeing the parser would leave libxml2 parsing
     * corrupted or freed state. */
    private dispatch<T>(run: () => T): T {
        this.inCallback = true;
        try {
            return run();
        } finally {
            this.inCallback = false;
        }
    }
}
