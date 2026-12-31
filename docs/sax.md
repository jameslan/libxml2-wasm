---
title: Streaming with SAX
---

# Streaming XML with the SAX Push Parser

{@link libxml2-wasm!XmlSaxParser | `XmlSaxParser`} exposes libxml2's push parser together with its SAX2 callback interface.
Instead of building an {@link libxml2-wasm!XmlDocument | `XmlDocument`} in memory,
the parser reports the content of the document through callbacks while it is being fed,
chunk by chunk.
Memory usage therefore does not grow proportionally with the document size,
which makes it the right tool for documents that are too large to hold as a DOM tree.

```js
import fs from 'node:fs';
import { XmlSaxParser } from 'libxml2-wasm';

const decoder = new TextDecoder();
let inTitle = false;
let title = '';
using parser = XmlSaxParser.create({
    onStartElement(localName) { inTitle = localName === 'title'; },
    onEndElement() { inTitle = false; },
    onCharacters(data) {
        if (inTitle) title += decoder.decode(data, { stream: true });
    },
});
const stream = fs.createReadStream('doc.xml');
for await (const chunk of stream) {
    parser.push(chunk);
}
parser.finish();
```

All callbacks of the {@link libxml2-wasm!XmlSaxHandler | `XmlSaxHandler`} are optional;
events without a callback are skipped without even crossing the WebAssembly boundary.
The set of reported events is fixed when the parser is created,
but the callback for a reported event is looked up on the handler object at every delivery:
adding a callback that was absent at creation does not enable its event,
while replacing or removing one that was present takes effect at once.

Callbacks run while the parser is busy - all but `onEndDocument` on top of libxml2's own frames.
Calling `push`, `finish` or `dispose` on the parser from within one of its callbacks
therefore throws an {@link libxml2-wasm!XmlError | `XmlError`} instead of corrupting the parse.

# Feeding the Parser

{@link libxml2-wasm!XmlSaxParser.push | `push`} accepts raw bytes (`Uint8Array`), never pre-decoded strings;
a Node.js `Buffer` is a `Uint8Array` and is accepted as-is.
The chunks may be split at arbitrary byte positions:
tags, entity references and even multi-byte characters may be cut in half between two pushes.
Chunk boundaries are also unrelated to event boundaries -
a single `push` may deliver zero, one or many callbacks,
and one text node may span several pushes.
The parser detects the encoding of the document itself, from its BOM or XML declaration,
unless the `encoding` option of `create` sets it,
and always delivers UTF-8 data to the callbacks.

Call {@link libxml2-wasm!XmlSaxParser.finish | `finish`} after the last chunk;
it processes pending data
and reports the errors an incomplete document would otherwise hide.
When the document was parsed successfully, it then invokes `onEndDocument` as the last callback;
unlike `onStartDocument`, which comes before the outcome is known,
it is never delivered for a parse that fails or is aborted.
Anything to release whatever the outcome belongs in a `finally` around the feeding loop,
not in `onEndDocument`.

# Character Data

The `onCharacters` and `onCdata` callbacks receive their data as a `Uint8Array` of UTF-8 bytes.
The array is a view into the WebAssembly memory and is **valid only during the callback** -
and only until the WebAssembly memory grows:
calling into any API of this library, even on another document or parser,
may grow the memory and silently detach the view.
Copy the bytes (for example with `data.slice()`) if they need to be retained,
or before the callback calls into the library.

libxml2 may deliver one text node as several consecutive callbacks,
and there is no guarantee that the split falls on a UTF-8 character boundary.
Decode the concatenated bytes, or use a streaming `TextDecoder`:

```js
const decoder = new TextDecoder();
let text = '';
const parser = XmlSaxParser.create({
    onCharacters(data) { text += decoder.decode(data, { stream: true }); },
});
```

Passing bytes instead of strings lets the application decode only what it needs:
skipping a node with hundreds of megabytes of embedded base64 content costs
no more than reading `data.length`,
without any string allocation.
Element and attribute names, attribute values, comments and processing instructions
are small, so they are delivered as JavaScript strings.

# Entities

Predefined entities (`&amp;` …), character references (`&#xA9;` …) and
entities declared in the DTD are substituted in element content,
and their replacement text is reported through the regular callbacks:
`onCharacters` for character data and,
should the entity contain markup, the element callbacks for that markup.

The DTD is processed by libxml2 itself, exactly as in DOM parsing,
and is the one part of the input that the parser keeps in memory, until it is disposed.
Its comments and processing instructions are not reported.
The internal subset is always read, parameter entities included.
Anything external follows libxml2's usual rules:
nothing is loaded by default - the WebAssembly module has no I/O of its own.
libxml2 attempts to load the external DTD subset and external parameter entities when
{@link libxml2-wasm!ParseOption.XML_PARSE_DTDLOAD | `XML_PARSE_DTDLOAD`} or
{@link libxml2-wasm!ParseOption.XML_PARSE_DTDATTR | `XML_PARSE_DTDATTR`} is set,
and external entities of either kind when
{@link libxml2-wasm!ParseOption.XML_PARSE_NOENT | `XML_PARSE_NOENT`} is set,
through the registered
[Virtual IO input providers](io.md#virtualio-and-xinclude-experimental);
set {@link libxml2-wasm!ParseOption.XML_PARSE_NO_XXE | `XML_PARSE_NO_XXE`}
to forbid that for untrusted documents.

A reference to an entity that was not read is left out of the reported content.
For an external entity without `XML_PARSE_NOENT`, that happens silently.
For an entity declared in an external subset or parameter entity that was not loaded,
libxml2 reports `Entity 'name' not defined`, as it does in DOM parsing:
as an error, which makes `finish` throw, when `XML_PARSE_DTDLOAD` or `XML_PARSE_DTDATTR` is set,
or `XML_PARSE_NOENT` without `XML_PARSE_NO_XXE`, and as a warning otherwise.

Two quirks are inherited from libxml2's SAX interface, both in **attribute** values:
an ampersand - however it is written, `&amp;` or `&#38;` -
is reported as the character reference `&#38;`,
to protect a later re-expansion against double substitution,
and a reference to an entity declared in the DTD is passed through
literally (`&e;`), not substituted.
Set {@link libxml2-wasm!ParseOption.XML_PARSE_NOENT | `XML_PARSE_NOENT`}
to receive fully substituted attribute values instead:

```xml
<!DOCTYPE doc [<!ENTITY e "value">]>
<doc a="x&amp;y" b="&e;"/>
```

`a` is reported as `x&#38;y` and `b` as `&e;`;
with `XML_PARSE_NOENT` they are `x&y` and `value`.

# Errors

{@link libxml2-wasm!XmlSaxParser.push | `push`} throws an
{@link libxml2-wasm!XmlParseError | `XmlParseError`} as soon as a chunk makes the document unparsable,
and {@link libxml2-wasm!XmlSaxParser.finish | `finish`} additionally fails on
error-level diagnostics (for example namespace errors), like DOM parsing does.
Warning-level diagnostics never interrupt parsing;
they are collected in {@link libxml2-wasm!XmlSaxParser.warnings | `warnings`}.
An exception thrown by a callback is rethrown in place of the `XmlParseError`,
so error-level diagnostics collected up to that point are then only available through
{@link libxml2-wasm!XmlSaxParser.errors | `errors`}.

# Parser Options and Large Content

Plain character data is streamed through `onCharacters` incrementally,
so a text node of any size can be processed without special options.
However, libxml2 buffers a few constructs completely before reporting them -
CDATA sections in particular - and limits them to 10MB.
Set {@link libxml2-wasm!ParseOption.XML_PARSE_HUGE | `XML_PARSE_HUGE`} to lift this limit:

```js
import { ParseOption, XmlSaxParser } from 'libxml2-wasm';

const parser = XmlSaxParser.create(handler, { option: ParseOption.XML_PARSE_HUGE });
```

{@link libxml2-wasm!ParseOption.XML_PARSE_DTDVALID | `XML_PARSE_DTDVALID`} is rejected by
`create`: libxml2 validates against the document tree, which this parser deliberately does not
build, so the option would silently accept invalid documents.
Default attributes declared in the DTD are added to `onStartElement`'s
`attributes` array only when
{@link libxml2-wasm!ParseOption.XML_PARSE_DTDATTR | `XML_PARSE_DTDATTR`} is set,
matching DOM parsing; otherwise they are omitted.
As noted above, the option implies `XML_PARSE_DTDLOAD`,
so it also brings in the defaults declared in the external subset.

The options that {@link libxml2-wasm!ParseOption | `ParseOption`} documents as
not supported by the push parser cannot be relied on here either.
{@link libxml2-wasm!ParseOption.XML_PARSE_NOBLANKS | `XML_PARSE_NOBLANKS`} has no effect.
{@link libxml2-wasm!ParseOption.XML_PARSE_RECOVER | `XML_PARSE_RECOVER`} does change what is
reported - libxml2 keeps parsing past a fatal error, so the events of the chunk being pushed
run to its end and the thrown error carries every diagnostic instead of the first -
but the call still throws and the parser still accepts no further input,
so it cannot be used to read a broken document to its end.

# Stopping Early

To end parsing before the end of the document,
for example when the interesting part of it has already been seen, throw from a callback.
No further events are delivered,
and the `push` or `finish` call being processed rethrows the exception,
so an aborted parse never looks like a successful one.
An aborted parser accepts no further input.

```js
class Done extends Error {}

using parser = XmlSaxParser.create({
    onStartElement(localName) {
        if (localName === 'body') throw new Done();
    },
});
try {
    for await (const chunk of stream) {
        parser.push(chunk);
    }
    parser.finish();
} catch (err) {
    if (!(err instanceof Done)) throw err;
}
```

# Memory Management

Like all wrapper objects owning libxml2 memory,
the parser must be released with {@link libxml2-wasm!disposable.XmlDisposable#dispose | `dispose`},
or by declaring it with `using`.
Disposing is required whether parsing completed, failed, or was aborted -
see [Memory Management](mem.md).
