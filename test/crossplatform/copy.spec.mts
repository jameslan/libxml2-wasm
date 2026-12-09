import { expect } from 'chai';

import { XmlDocument } from '@libxml2-wasm/lib/index.mjs';
import {
    xmlCopyDoc,
    xmlCopyNode,
    xmlDocCopyNode,
    xmlDocGetRootElement,
    xmlFreeDoc,
    xmlFreeNode,
    xmlNodeGetContent,
} from '@libxml2-wasm/lib/libxml2.mjs';

describe('copy bindings', () => {
    it('xmlCopyDoc deep-copies a document', () => {
        using doc = XmlDocument.fromString('<a><b>text</b></a>');
        const copy = xmlCopyDoc(doc._ptr, 1);
        try {
            expect(copy).to.not.equal(0);
            expect(copy).to.not.equal(doc._ptr);
            expect(xmlNodeGetContent(xmlDocGetRootElement(copy))).to.equal('text');
        } finally {
            xmlFreeDoc(copy);
        }
    });

    it('xmlCopyDoc with recursive=0 copies no children', () => {
        using doc = XmlDocument.fromString('<a><b>text</b></a>');
        const copy = xmlCopyDoc(doc._ptr, 0);
        try {
            expect(xmlDocGetRootElement(copy)).to.equal(0);
        } finally {
            xmlFreeDoc(copy);
        }
    });

    it('xmlDocCopyNode copies a node into another document', () => {
        using src = XmlDocument.fromString('<a><b>text</b></a>');
        using dest = XmlDocument.fromString('<c/>');
        const node = xmlDocCopyNode(xmlDocGetRootElement(src._ptr), dest._ptr, 1);
        try {
            expect(node).to.not.equal(0);
            expect(xmlNodeGetContent(node)).to.equal('text');
        } finally {
            xmlFreeNode(node);
        }
    });

    it('xmlCopyNode with extended=2 copies the node without its children', () => {
        using doc = XmlDocument.fromString('<a><b>text</b></a>');
        const node = xmlCopyNode(xmlDocGetRootElement(doc._ptr), 2);
        try {
            expect(node).to.not.equal(0);
            expect(xmlNodeGetContent(node)).to.equal('');
        } finally {
            xmlFreeNode(node);
        }
    });
});
