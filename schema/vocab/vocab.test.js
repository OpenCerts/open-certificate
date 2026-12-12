// Keeps the OpenCerts vocabulary and the W3C VC contexts in step: every term a
// context maps into the opencerts namespace must be defined in vocab.jsonld,
// and every definition must belong to a term some context uses.

// jsonld comes with @trustvc/trustvc (a devDependency)
// eslint-disable-next-line import/no-extraneous-dependencies
const jsonld = require("jsonld");
const fs = require("fs");
const path = require("path");

const SCHEMA_DIR = path.resolve(__dirname, "..");
const VOCAB_PATH = path.join(__dirname, "vocab.jsonld");

const VOCAB_URL = "https://schema.opencerts.io/vocab";
const NAMESPACE = `${VOCAB_URL}#`;
const PREFIX = "opencerts:";

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

// Every context.json under schema/, as { file, url }.
const findContexts = () =>
  fs
    .readdirSync(SCHEMA_DIR, { withFileTypes: true })
    .filter((type) => type.isDirectory())
    .flatMap((type) =>
      fs
        .readdirSync(path.join(SCHEMA_DIR, type.name), { withFileTypes: true })
        .filter((version) => version.isDirectory())
        .map((version) => `${type.name}/${version.name}`)
    )
    .filter((dir) => fs.existsSync(path.join(SCHEMA_DIR, dir, "context.json")))
    .sort()
    .map((dir) => ({
      dir,
      file: path.join(SCHEMA_DIR, dir, "context.json"),
      url: `https://schema.opencerts.io/${dir}/context.json`,
    }));

// The term an IRI names in the opencerts namespace, or undefined.
const opencertsTerm = (iri) => {
  if (typeof iri !== "string") return undefined;
  if (iri.startsWith(PREFIX)) return iri.slice(PREFIX.length);
  if (iri.startsWith(NAMESPACE)) return iri.slice(NAMESPACE.length);
  return undefined;
};

// Lists the opencerts terms one context defines.
//
// Each use is { term, key, path, documentType, context, nested, json, set }:
// - documentType is the class the context scopes its terms under
//   (Transcript, Testimonial, CertificateOfAward);
// - path is where the term appears in a credential: the type-scoped terms sit
//   on credentialSubject, and the top-level ones (such as uen, used on the
//   issuer) apply to any object.
// A term definition in a context is either an IRI string or an object with
// "@id" (and possibly "@context", "@type", "@container").
const asDefinition = (value) =>
  typeof value === "string" ? { "@id": value } : value || {};

const termPath = (term, key, parentPath, documentType) => {
  if (term === documentType) return "credentialSubject.type";
  if (parentPath === null) return key;
  return `${parentPath}.${key}`;
};

const contextUses = ({ file, url }) => {
  const root = readJson(file)["@context"];
  const classes = Object.entries(root).filter(
    ([key, value]) => !key.startsWith("@") && asDefinition(value)["@context"]
  );
  if (classes.length !== 1) {
    throw new Error(
      `${file}: expected exactly one type-scoped class, found ${classes.length}`
    );
  }
  const documentType = opencertsTerm(classes[0][1]["@id"]);

  const uses = [];
  const walk = (ctx, parentPath) => {
    Object.entries(ctx).forEach(([key, value]) => {
      const definition = asDefinition(value);
      const term = key.startsWith("@")
        ? undefined
        : opencertsTerm(definition["@id"]);
      // The prefix declaration itself ("opencerts": ".../vocab#") names no term.
      if (!term) return;

      const isClass = term === documentType;
      const usePath = termPath(term, key, parentPath, documentType);
      uses.push({
        term,
        key,
        path: usePath,
        documentType,
        context: url,
        // a nested object: the context scopes further terms under it
        nested: Boolean(definition["@context"]) && !isClass,
        // a JSON literal, carried as-is
        json: definition["@type"] === "@json",
        // may be given more than once
        set: definition["@container"] === "@set",
      });

      if (definition["@context"]) {
        walk(definition["@context"], isClass ? "credentialSubject" : usePath);
      }
    });
  };
  walk(root, null);
  return uses;
};

// Every use of an opencerts term across every context.
const allUses = () => findContexts().flatMap(contextUses);

// The vocabulary's term definitions (everything but the ontology header), keyed
// by term name.
const readVocab = () => {
  const vocab = readJson(VOCAB_PATH);
  const header = vocab["@graph"].find((node) => node["@id"] === VOCAB_URL);
  const terms = {};
  vocab["@graph"]
    .filter((node) => node !== header)
    .forEach((node) => {
      terms[opencertsTerm(node["@id"])] = node;
    });
  return { vocab, header, terms };
};

const { vocab, header, terms } = readVocab();
const uses = allUses();
const usedTerms = [...new Set(uses.map((use) => use.term))].sort();

// Terms the vocabulary defines for its own use, not used by any context.
const ANNOTATIONS = ["usedIn"];

const RANGES = [
  "schema:Text",
  "schema:Number",
  "schema:Date",
  "schema:DateTime",
  "schema:URL",
  "rdf:JSON",
  "rdfs:Resource",
  "rdfs:Class",
];

describe("OpenCerts vocabulary", () => {
  it("is read from at least the three W3C VC contexts", () => {
    expect(findContexts().map((context) => context.dir)).toEqual(
      expect.arrayContaining([
        "certificate-of-awards/2.0",
        "testimonials/2.0",
        "transcripts/3.0",
      ])
    );
    expect(usedTerms.length).toBeGreaterThan(0);
  });

  it("maps the opencerts prefix to the namespace the contexts use", () => {
    expect(vocab["@context"].opencerts).toBe(NAMESPACE);
    findContexts().forEach(({ file }) => {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      expect(require(file)["@context"].opencerts).toBe(NAMESPACE);
    });
  });

  it("has an ontology header for the vocabulary itself", () => {
    expect(header).toBeDefined();
    expect(header["@type"]).toBe("owl:Ontology");
    expect(header.label).toBeTruthy();
    expect(header.comment).toBeTruthy();
  });

  it.each(usedTerms)("defines opencerts:%s, which a context uses", (term) => {
    expect(terms[term]).toBeDefined();
  });

  it("defines no term that no context uses", () => {
    const unused = Object.keys(terms).filter(
      (term) => !usedTerms.includes(term) && !ANNOTATIONS.includes(term)
    );
    expect(unused).toEqual([]);
  });

  it("is valid JSON-LD, every term expanding into the opencerts namespace", async () => {
    // safe mode throws on anything that would be dropped, such as an
    // undefined prefix or a key with no IRI
    const quads = await jsonld.toRDF(vocab, {
      format: "application/n-quads",
      safe: true,
    });
    Object.keys(terms).forEach((term) => {
      expect(quads).toContain(
        `<${NAMESPACE}${term}> <http://www.w3.org/2000/01/rdf-schema#label>`
      );
    });
  });

  it("defines each term once", () => {
    const ids = vocab["@graph"].map((node) => node["@id"]);
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
  });

  describe.each(Object.keys(terms).sort())("opencerts:%s", (term) => {
    const node = terms[term];
    const termUses = uses.filter((use) => use.term === term);
    const isClass = node["@type"] === "rdfs:Class";

    it("has a label, a definition and a link back to the vocabulary", () => {
      expect(node.label).toEqual(expect.any(String));
      expect(node.label.trim()).not.toBe("");
      expect(node.comment).toEqual(expect.any(String));
      expect(node.comment.trim()).not.toBe("");
      expect(node.isDefinedBy).toBe(VOCAB_URL);
    });

    it("is a class, a property or an annotation", () => {
      expect([
        "rdfs:Class",
        "rdf:Property",
        "owl:AnnotationProperty",
      ]).toContain(node["@type"]);
    });

    if (isClass) {
      it("is the type-scoped class of a context", () => {
        expect(termUses.every((use) => use.documentType === term)).toBe(true);
      });
    } else {
      it("states its expected value", () => {
        expect(node.range.length).toBeGreaterThan(0);
        node.range.forEach((range) => expect(RANGES).toContain(range));
      });
    }

    if (node["@type"] === "rdf:Property") {
      it("lists exactly the document types whose context uses it", () => {
        const expected = [
          ...new Set(termUses.map((use) => `opencerts:${use.documentType}`)),
        ].sort();
        expect([...node.usedIn].sort()).toEqual(expected);
      });

      it("has an object range exactly when a context nests terms under it", () => {
        expect(node.range.includes("rdfs:Resource")).toBe(
          termUses.some((use) => use.nested)
        );
      });

      it("has a JSON range exactly when a context types it @json", () => {
        expect(node.range.includes("rdf:JSON")).toBe(
          termUses.some((use) => use.json)
        );
      });
    }
  });
});
